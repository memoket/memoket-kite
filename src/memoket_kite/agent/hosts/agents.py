"""Connect every coding agent on this computer to the shared memory."""

from __future__ import annotations

import io
import json
import os
import re
import subprocess
import sys
import zipfile
import zlib
from collections.abc import Callable, Mapping, Sequence
from contextlib import suppress
from functools import partial
from pathlib import Path
from typing import TextIO

from memoket_kite import _platform, _process
from memoket_kite._durable import remove_own_file
from memoket_kite.agent.hosts import catalog, configfile
from memoket_kite.agent.hosts.catalog import (
    AGENTS,
    BY_NAME,
    HOST_LABELS,
    NAMES,
    HostDefinition,
    Machine,
    found_agents,
)
from memoket_kite.agent.hosts.catalog import (
    Agent as Agent,
)
from memoket_kite.agent.hosts.project import find_project
from memoket_kite.agent.hosts.registration import INSTALL_HINT
from memoket_kite.agent.hosts.setup import (
    EditedSkill,
    Runner,
    SetupError,
    host_command_line,
    install_skill,
    is_kite_skill,
    kite_executable,
    location_args,
    publish_copy,
    run_command,
    setup,
    setup_folder,
    skill_text,
    stage_copy,
)
from memoket_kite.agent.sdk import load_sdk

MARKETPLACE = "memoket/memoket-kite"
PLUGIN = "kite@memoket"
SKILL = Path("kite-memory") / "SKILL.md"
# KITE's repository as a GitHub owner/name or an https or ssh clone URL, at any ref.
KITE_MARKETPLACE = re.compile(
    r"(?:(?:https?|ssh|git)://(?:git@)?github\.com/|git@github\.com:)?"
    + re.escape(MARKETPLACE)
    + r"(?:\.git)?/?(?:[#@].*)?",
    re.IGNORECASE,
)
# What stops one agent's setup; the next agent still runs.
FAILURES = (SetupError, OSError, ValueError, subprocess.SubprocessError, RecursionError)


class Result:
    def __init__(self, label: str, name: str) -> None:
        self.label = label
        self.name = name
        self.done: list[str] = []
        self.notes: list[str] = []
        self.problem: str | None = None

    def retry(self) -> str | None:
        """The command that finishes this agent, unless its problem already names it."""
        command = f"kite setup {self.name}"
        if self.problem is None or command in self.problem:
            return None
        return command + (" --force" if "--force" in self.problem else "")


def _run(runner: Runner, command: list[str]) -> str:
    try:
        result = runner(command)
    except subprocess.TimeoutExpired as error:
        raise SetupError(f"{host_command_line(command)} did not finish") from error
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        raise SetupError(f"could not run {host_command_line(command)}: {error}") from error
    if result.returncode != 0:
        detail = (result.stderr or result.stdout or "").strip().splitlines()
        raise SetupError(
            f"{host_command_line(command)} failed" + (f": {detail[-1]}" if detail else "")
        )
    return result.stdout


def _listing(runner: Runner, command: list[str], key: str | None) -> list[dict[str, object]]:
    """The objects a host lists as JSON, under `key` when it wraps the list in an object."""
    try:
        data = json.loads(_run(runner, command))
        items = data if key is None else data.get(key, [])
        if not isinstance(items, list):
            raise ValueError("not a list")
    except (ValueError, AttributeError) as error:
        raise SetupError(f"could not read what {host_command_line(command)} printed") from error
    return [item for item in items if isinstance(item, dict)]


def _plugin_installed(runner: Runner, exe: str, host: str) -> bool:
    command = [exe, "plugin", "list", "--json"]
    if host == "claude":
        # Claude lists one row per installation; one for another project does not count.
        return any(
            plugin.get("id") == PLUGIN and plugin.get("scope", "user") == "user"
            for plugin in _listing(runner, command, None)
        )
    return any(
        plugin.get("pluginId") == PLUGIN for plugin in _listing(runner, command, "installed")
    )


def _memoket_source(runner: Runner, exe: str, host: str) -> tuple[bool, str] | None:
    """Whether the marketplace named memoket is KITE's, and where it comes from; None if absent."""
    command = [exe, "plugin", "marketplace", "list", "--json"]
    listed = _listing(runner, command, None if host == "claude" else "marketplaces")
    entry = next((item for item in listed if item.get("name") == "memoket"), None)
    if entry is None:
        return None
    if host == "claude":
        kind = entry.get("source")
        where = entry.get("repo") or entry.get("url") or entry.get("path")
        remote = kind in ("github", "git")
    else:
        source = entry.get("marketplaceSource")
        source = source if isinstance(source, dict) else {}
        where = source.get("source")
        remote = source.get("sourceType") == "git"
    if not isinstance(where, str) or not where:
        return False, "a source setup cannot read"
    return remote and KITE_MARKETPLACE.fullmatch(where.strip()) is not None, where


def install_plugin(runner: Runner, exe: str, host: str) -> None:
    """Install kite@memoket unless it is installed, adding KITE's marketplace when none is listed.

    An installed plugin stays as it is, enabled or not. A marketplace named memoket from another
    source would serve another publisher's plugin under KITE's name, so nothing is installed.
    """
    if _plugin_installed(runner, exe, host):
        return
    found = _memoket_source(runner, exe, host)
    if found is None:
        _run(runner, [exe, "plugin", "marketplace", "add", MARKETPLACE])
    elif not found[0]:
        remove = host_command_line([exe, "plugin", "marketplace", "remove", "memoket"])
        raise SetupError(
            f"the memoket marketplace comes from {found[1]}, not {MARKETPLACE}, so {PLUGIN} "
            f"was not installed; to use KITE's, run {remove}, then kite setup {host}"
        )
    _run(runner, [exe, "plugin", "install" if host == "claude" else "add", PLUGIN])


def _connect_host(result: Result, m: Machine, kite: Path, force: bool, runner: Runner) -> None:
    host = result.name
    exe = catalog.host_command(m, host)
    if exe is None:
        result.problem = f"install the {host} command, then run kite setup {host}"
        return
    # Codex adds a trusted project's servers to what it reports; from home it reports the user's.
    run = partial(runner, cwd=m.home) if host == "codex" else runner
    out = io.StringIO()

    def through(arguments: Sequence[str]) -> subprocess.CompletedProcess[str]:
        return run([exe, *arguments[1:]])

    try:
        setup(
            host,
            force=force,
            executable=kite,
            environ=m.environ,
            home=m.home,
            runner=through,
            out=out,
        )
    finally:
        result.notes += [
            line for line in out.getvalue().splitlines() if line.startswith("Warning: ")
        ]
    result.done.append("memory server")
    install_plugin(run, exe, host)
    result.done.append(f"plugin {PLUGIN}")
    if host == "codex" and m.platform == "win32" and not m.runs("node"):
        result.notes.append(
            "Codex starts the KITE plugin with node, which is not on PATH; install Node.js "
            "so its hook can run"
        )


def _file_edit(
    agent: HostDefinition, text: str, kite: Path, args: list[str], *, force: bool
) -> tuple[str | tuple[str, ...], dict[str, object], str | configfile.Outcome]:
    container, entry = agent.container, agent.entry
    if agent.layout is not None:
        container, entry = agent.layout(configfile.load_jsonc(text) if text.strip() else {})
    value = entry(str(kite), args)
    edit = configfile.set_yaml_entry if agent.yaml else configfile.set_json_entry
    return container, value, edit(text, container, agent.server, value, force=force)


def _connect_file_agent(
    result: Result, agent: HostDefinition, m: Machine, kite: Path, force: bool, location: list[str]
) -> None:
    args = agent.args(location)
    for path in agent.files(m):
        shown = _tilde(path, m)
        try:
            text = configfile.read_text(path)
            _, _, new = _file_edit(agent, text, kite, args, force=force)
        except (OSError, ValueError, RecursionError) as error:
            result.problem = f"could not read {shown} ({error}); nothing was changed there"
            return
        if new is configfile.CONFLICT:
            result.problem = (
                f"{shown} already has a different {agent.server}; "
                f"run kite setup {agent.name} --force to replace it"
            )
            return
        if new is not configfile.UNCHANGED:
            try:
                configfile.write_atomically(path, new, expected=text)
            except configfile.ChangedMeanwhile:
                result.problem = (
                    f"{shown} changed while setup ran; run kite setup {agent.name} again"
                )
                return
            except OSError as error:
                result.problem = f"could not write {shown} ({error})"
                return
        result.done.append(shown)
    own = agent.skills(m) if agent.skills else None
    if own is not None:
        _install_skill(own / SKILL, force, agent.name, m)
        result.done.append(_tilde(own / SKILL, m))
    if not agent.shared_skill:
        upload = _skill_zip(m)
        shown = _tilde(upload, m)
        kept = None if force else _kept_upload(upload)
        if kept is not None:
            result.problem = (
                f"{shown} {kept}; keep your edits, "
                f"or delete it and run kite setup {agent.name} again"
            )
            return
        try:
            _write_skill_zip(upload)
        except OSError as error:
            result.problem = f"could not write {shown} ({error})"
            return
        result.done.append(shown)
        result.notes.append(f"For the kite-memory skill, upload {upload} in Customize > Skills")


def _install_skill(skill: Path, force: bool, name: str, m: Machine) -> None:
    """Install the skill, keeping an edited copy without pointing to --force.

    `kite setup NAME --force` would also replace the agent's server entry, which may be the
    person's own.
    """
    try:
        install_skill(skill, force)
    except EditedSkill as error:
        raise SetupError(
            f"{_tilde(skill, m)} differs from KITE's skill; keep your edits, "
            f"or delete it and run kite setup {name} again"
        ) from error


def _zipped_skill() -> bytes:
    """The skill as Claude's upload takes it: a ZIP whose top level is the kite-memory folder.

    Fixed timestamps keep the bytes the same from run to run, so a current ZIP is left untouched.
    """
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        folder = zipfile.ZipInfo(f"{SKILL.parent.as_posix()}/")
        folder.external_attr = (0o40755 << 16) | 0x10
        archive.writestr(folder, b"")
        skill = zipfile.ZipInfo(SKILL.as_posix())
        skill.compress_type = zipfile.ZIP_DEFLATED
        skill.external_attr = 0o100644 << 16
        archive.writestr(skill, skill_text())
    return buffer.getvalue()


def _kept_upload(path: Path) -> str | None:
    """Why the upload ZIP at `path` stays as it is, or None when setup may write KITE's there.

    Like an edited skill folder, a ZIP whose skill someone edited stays. So does one setup cannot
    read as KITE's, since it may be someone's own archive.
    """
    try:
        with zipfile.ZipFile(path) as archive:
            data = archive.read(SKILL.as_posix())
    except (FileNotFoundError, NotADirectoryError):
        return None
    except KeyError:
        return f"holds no {SKILL.as_posix()}"
    except (OSError, EOFError, RuntimeError, ValueError, zipfile.BadZipFile, zlib.error) as error:
        return f"could not be read ({error})"
    text = data.decode("utf-8", "surrogateescape").replace("\r\n", "\n")
    if is_kite_skill(text):
        return None
    return "holds a kite-memory skill that differs from KITE's"


def _write_skill_zip(path: Path) -> None:
    data = _zipped_skill()
    before = None
    with suppress(OSError):
        before = path.read_bytes()
        if before == data:
            return
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    staged = (
        stage_copy(path, data) if _platform.windows() else path.with_name(f".{path.name}.staged")
    )
    try:
        if not _platform.windows():
            staged.write_bytes(data)
        ours = _platform.windows() and _kept_upload(path) is None
        publish_copy(staged, path, before, ours=ours)
    finally:
        with suppress(OSError):
            remove_own_file(staged)


def _tilde(path: Path, m: Machine) -> str:
    try:
        return "~/" + path.relative_to(m.home).as_posix()
    except ValueError:
        return str(path)


def _skill_zip(m: Machine) -> Path:
    """Where setup leaves the skill for Claude Desktop, which takes it only as an upload."""
    return setup_folder(m.home, m.environ) / "kite-memory.zip"


def _host_plan(host: str, m: Machine, kite: Path) -> list[str]:
    out = io.StringIO()
    exe = catalog.host_command(m, host)
    if m.platform == "win32" and exe:
        # PowerShell can choose a different shim when given only the program name.
        shown = exe if os.path.dirname(exe) else m.which(exe) or exe
    else:
        shown = exe if exe and exe != m.which(host) else host
    setup(
        host,
        print_only=True,
        preview_host=shown,
        executable=kite,
        environ=m.environ,
        home=m.home,
        out=out,
    )
    install = "install" if host == "claude" else "add"
    recorded = setup_folder(m.home, m.environ) / "kite.json"
    return [
        *(line for line in out.getvalue().splitlines() if line),
        f"# then write {json.dumps({'kite': str(kite)})} to {recorded}",
        # A memoket marketplace from another source would serve another publisher's plugin.
        host_command_line([shown, "plugin", "marketplace", "add", MARKETPLACE])
        + f"  # unless the listed memoket marketplace comes from {MARKETPLACE}",
        host_command_line([shown, "plugin", install, PLUGIN])
        + f"  # unless {PLUGIN} is already installed",
    ]


def _file_plan(agent: HostDefinition, m: Machine, kite: Path, location: list[str]) -> list[str]:
    lines = []
    for path in agent.files(m):
        shown = _tilde(path, m)
        try:
            text = configfile.read_text(path)
            container, value, _ = _file_edit(agent, text, kite, agent.args(location), force=False)
        except (OSError, ValueError, RecursionError) as error:
            raise SetupError(
                f"could not read {shown} ({error}); fix it, then run kite setup {agent.name}"
            ) from error
        under = container if isinstance(container, str) else ".".join(container)
        lines.append(f"# {agent.label}: in {shown}, under {under}")
        if agent.yaml:
            lines += configfile.yaml_block(agent.server, value, "")
        else:
            lines.append(f"{json.dumps(agent.server)}: {json.dumps(value, ensure_ascii=False)}")
    own = agent.skills(m) if agent.skills else None
    copies = [own / SKILL] if own else []
    shared = m.home / ".agents" / "skills" / SKILL
    # A profile folder at ~/.agents makes the agent's own skill the shared one.
    if agent.shared_skill and shared not in copies:
        copies.append(shared)
    lines += [
        f"# {'then copy the kite-memory skill' if i == 0 else 'and'} to {copy}"
        for i, copy in enumerate(copies)
    ]
    if not agent.shared_skill:
        lines += [
            f"# then zip a kite-memory folder holding the skill as {_skill_zip(m)}",
            "# and upload that ZIP in Customize > Skills",
        ]
    return lines


def plan(names: Sequence[str], m: Machine, kite: Path) -> tuple[list[str], bool]:
    """What setup would change, written so a person can make the same changes by hand.

    An agent whose plan cannot be made gets one line saying why and the others still print;
    the flag is True only when every plan printed.
    """
    location = location_args(m.environ)
    lines: list[str] = []
    complete = True
    for name in names:
        agent = BY_NAME.get(name)
        try:
            if agent is None:
                lines += _host_plan(name, m, kite)
            else:
                lines += _file_plan(agent, m, kite, location)
        except FAILURES as error:
            label = agent.label if agent else HOST_LABELS[name]
            lines.append(f"# {label}: {str(error) or type(error).__name__}")
            complete = False
    return lines, complete


def _mcp_missing() -> bool:
    """Reject missing and incompatible SDKs before publishing any registration."""
    try:
        load_sdk()
    except (ImportError, ValueError, RecursionError):
        return True
    return False


def _shared_skill(results: list[Result], m: Machine, force: bool) -> Result | None:
    """Install the skill most agents read, as a result of its own."""
    users = [r for r in results if r.name in BY_NAME and BY_NAME[r.name].shared_skill]
    if not users:
        return None
    # Its retry names an agent that is already set up, so running it again redoes nothing else.
    result = Result("Shared skill", next((r for r in users if r.problem is None), users[0]).name)
    shared = m.home / ".agents" / "skills" / SKILL
    try:
        _install_skill(shared, force, result.name, m)
        result.done.append(_tilde(shared, m))
    except FAILURES as error:
        result.problem = str(error)
    return result


def print_grok_bot_connector(
    directory: str | os.PathLike[str] = ".",
    *,
    executable: Path | None = None,
    environ: Mapping[str, str] = os.environ,
) -> None:
    """Print a connector to paste, because Grok Bot keeps connectors in the person's account.

    The server is read-only: the Bot also reads mail and web pages, which could tell it what
    to write.
    """
    project = find_project(directory)
    if project is None:
        raise SetupError("run kite setup grok-bot in the folder of the project to share")
    if _mcp_missing():
        raise SetupError(f"{INSTALL_HINT}, then kite setup grok-bot again")
    # The server resolves the folder again. A root inside another repository would become that one.
    folder = project.root if find_project(project.root) == project else Path(directory).resolve()
    title = re.sub(r"[^A-Za-z0-9]+", "-", project.name).strip("-") or "memory"
    command = str(executable or kite_executable())
    location = location_args(environ)
    args = [
        "mcp",
        "--agent=grok-bot",
        f"--project={folder}",
        "--read-only",
        *(f"{flag}={path}" for flag, path in zip(location[::2], location[1::2])),
    ]
    if any(value != value.strip() or len(value.splitlines()) > 1 for value in (command, *args)):
        raise SetupError("a folder name with a line break or a space at its end cannot be pasted")
    print(
        "Paste this into a chat with your personal Grok Bot:\n\n"
        "Add a custom connector that runs on my computer, not on yours. Use these exact values:\n"
        f"Name: kite-{title}\n"
        f"Command: {command}\n"
        "Arguments, one per line:"
    )
    print("\n".join(args))
    print(
        "\nIf the card it shows offers This computer, choose that and add the connector. If not, "
        "open Connect apps > Add a custom connector, set Type to Command and Run on to This "
        "computer, and enter the values there. If This computer is missing there too, your "
        "account doesn't have local connectors yet."
    )


def connect(
    names: Sequence[str] = (),
    *,
    print_only: bool = False,
    force: bool = False,
    executable: Path | None = None,
    environ: Mapping[str, str] = os.environ,
    home: Path | None = None,
    which: Callable[[str], str | None] = _process.which,
    platform: str = sys.platform,
    applications: Path = Path("/Applications"),
    runner: Runner = run_command,
    out: TextIO | None = None,
) -> bool:
    """Set up the named agents, or every agent found on this computer. True when all succeeded."""
    m = Machine(home or Path.home(), environ, platform, which, applications)
    chosen = list(dict.fromkeys(names)) or found_agents(m)
    if not chosen:
        print("No supported agent was found. Name one: kite setup " + "|".join(NAMES), file=out)
        return False
    kite = executable or kite_executable()
    if print_only:
        lines, complete = plan(chosen, m, kite)
        for line in lines:
            print(line, file=out)
        return complete
    if _mcp_missing():
        again = " ".join(["kite setup", *names])
        print(f"{INSTALL_HINT}, then {again} again. Nothing was changed.", file=out)
        return False

    location = location_args(m.environ)
    results = []
    for name in chosen:
        agent = BY_NAME.get(name)
        result = Result(agent.label if agent else HOST_LABELS[name], name)
        results.append(result)
        try:
            if agent is None:
                _connect_host(result, m, kite, force, runner)
            else:
                _connect_file_agent(result, agent, m, kite, force, location)
        except FAILURES as error:
            result.problem = str(error) or type(error).__name__
    shared = _shared_skill(results, m, force)
    if shared is not None:
        results.append(shared)

    width = max(len(result.label) for result in results) + 2
    indent = " " * (width + 2)
    for result in sorted(results, key=lambda result: result.problem is not None):
        if result.problem is None:
            print(f"  {result.label:<{width}}{', '.join(result.done)}", file=out)
        else:
            print(f"! {result.label:<{width}}{result.problem}", file=out)
            if result.done:
                print(f"{indent}done: {', '.join(result.done)}", file=out)
            if retry := result.retry():
                print(f"{indent}to retry, run: {retry}", file=out)
        for note in result.notes:
            print(f"{indent}{note}", file=out)
    for agent in AGENTS:
        if agent.note and agent.name in chosen:
            print(f"{agent.label}: {agent.note}.", file=out)
    if any(result.name == "codex" and result.problem is None for result in results):
        print(
            "In Codex, review and trust KITE's hook in the hook settings for memory notices.",
            file=out,
        )
    print("Restart agents that are open so they load the memory.", file=out)
    return not any(result.problem for result in results)
