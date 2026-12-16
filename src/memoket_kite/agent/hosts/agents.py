"""Connect every coding agent on this computer to the shared memory."""

from __future__ import annotations

import io
import json
import os
import re
import shutil
import subprocess
import sys
import zipfile
import zlib
from collections.abc import Callable, Mapping, Sequence
from contextlib import suppress
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from typing import TextIO

from memoket_kite.agent.hosts import configfile
from memoket_kite.agent.hosts.setup import (
    EditedSkill,
    Runner,
    SetupError,
    command_line,
    install_skill,
    is_kite_skill,
    kite_executable,
    location_args,
    run_command,
    same_folder,
    setup,
    skill_text,
)
from memoket_kite.agent.mcp import INSTALL_HINT, SERVER_NAME
from memoket_kite.governance.policy import kite_home
from memoket_kite.handoff.server import APP_CODEX

MARKETPLACE = "memoket/memoket-kite"
PLUGIN = "kite@memoket"
SKILL = Path("kite-memory") / "SKILL.md"
CODEX_BUNDLE = APP_CODEX.relative_to("/Applications")
# KITE's repository as a GitHub owner/name or an https or ssh clone URL, at any ref.
KITE_MARKETPLACE = re.compile(
    r"(?:(?:https?|ssh|git)://(?:git@)?github\.com/|git@github\.com:)?"
    + re.escape(MARKETPLACE)
    + r"(?:\.git)?/?(?:[#@].*)?",
    re.IGNORECASE,
)
# What stops one agent's setup; the next agent still runs.
FAILURES = (SetupError, OSError, ValueError, subprocess.SubprocessError, RecursionError)


@dataclass(frozen=True)
class Machine:
    home: Path
    environ: Mapping[str, str]
    platform: str = sys.platform
    which: Callable[[str], str | None] = shutil.which
    applications: Path = Path("/Applications")

    def env(self, name: str) -> Path | None:
        """The path a variable names. A relative one would land wherever setup runs, so it stops."""
        value = self.environ.get(name)
        if not value:
            return None
        path = Path(value).expanduser()
        if not path.is_absolute():
            raise SetupError(f"{name} is not an absolute path ({value}); make it one or unset it")
        return path

    def absolute(self, name: str) -> Path | None:
        """The path a variable names when it is absolute; agents that ignore other values pass here."""
        value = self.environ.get(name)
        path = Path(value).expanduser() if value else None
        return path if path is not None and path.is_absolute() else None

    def xdg(self) -> Path:
        """XDG_CONFIG_HOME, or ~/.config. The XDG spec has a relative value ignored."""
        return self.absolute("XDG_CONFIG_HOME") or self.home / ".config"

    def config(self) -> Path:
        """Where agents that follow XDG_CONFIG_HOME on Linux only keep cross-platform settings."""
        return self.xdg() if self.platform.startswith("linux") else self.home / ".config"

    def appdata(self) -> Path:
        return self.env("APPDATA") or self.home / "AppData" / "Roaming"

    def has_app(self, *names: str) -> bool:
        if self.platform != "darwin":
            return False
        folders = (self.applications, self.home / "Applications")
        return any((folder / name).is_dir() for folder in folders for name in names)

    def has(self, *paths: Path) -> bool:
        return any(path.exists() for path in paths)

    def runs(self, *commands: str) -> bool:
        return any(self.which(command) for command in commands)


Entry = Callable[[str, list[str]], dict[str, object]]


def _stdio(kite: str, args: list[str]) -> dict[str, object]:
    return {"command": kite, "args": args}


@dataclass(frozen=True)
class Agent:
    name: str
    label: str
    found: Callable[[Machine], bool]
    files: Callable[[Machine], list[Path]]
    entry: Entry = _stdio
    container: str = "mcpServers"
    server: str = SERVER_NAME
    yaml: bool = False
    # A skill folder of the agent's own, for agents that do not read ~/.agents/skills.
    skills: Callable[[Machine], Path | None] | None = None
    shared_skill: bool = True
    # Chooses the container and entry from the settings already in the file.
    layout: Callable[[object], tuple[str | tuple[str, ...], Entry]] | None = None
    note: str = ""

    def args(self, location: list[str]) -> list[str]:
        return ["mcp", "--agent", self.name, *location]


def _cursor_entry(kite: str, args: list[str]) -> dict[str, object]:
    return {"type": "stdio", "command": kite, "args": [*args, "--project", "${workspaceFolder}"]}


def _copilot_entry(kite: str, args: list[str]) -> dict[str, object]:
    return {
        "type": "local",
        "command": kite,
        "args": [*args, "--project-env", "KITE_PROJECT_DIR"],
        "env": {"KITE_PROJECT_DIR": "${COPILOT_SESSION_CWD}"},
        "tools": ["*"],
    }


def _opencode_entry(kite: str, args: list[str]) -> dict[str, object]:
    return {"type": "local", "command": [kite, *args], "enabled": True}


def _opencode2_entry(kite: str, args: list[str]) -> dict[str, object]:
    return {"type": "local", "command": [kite, *args]}


def _opencode_layout(settings: object) -> tuple[str | tuple[str, ...], Entry]:
    """OpenCode 2 takes a server from mcp.servers before the OpenCode 1 entry beside it.

    An OpenCode 1 server may itself be named servers; like OpenCode, setup tells it apart by
    the fields a server entry has.
    """
    mcp = settings.get("mcp") if isinstance(settings, dict) else None
    servers = mcp.get("servers") if isinstance(mcp, dict) else None
    registry = isinstance(servers, dict) and not any(
        field in servers for field in ("type", "command", "url", "enabled", "disabled")
    )
    if registry and (SERVER_NAME in servers or SERVER_NAME not in mcp):
        return ("mcp", "servers"), _opencode2_entry
    return "mcp", _opencode_entry


def _desktop_entry(kite: str, args: list[str]) -> dict[str, object]:
    # Claude Desktop starts servers in a system or program folder, which is no project.
    return {"command": kite, "args": [*args, "--no-project"]}


def _goose_entry(kite: str, args: list[str]) -> dict[str, object]:
    return {
        "enabled": True,
        "type": "stdio",
        "name": SERVER_NAME,
        "description": "KITE shared memory",
        "cmd": kite,
        "args": args,
        "envs": {},
        "timeout": 300,
    }


def _first_existing(*paths: Path) -> list[Path]:
    return [next((path for path in paths if path.exists()), paths[-1])]


def _copilot_home(m: Machine) -> Path:
    return m.env("COPILOT_HOME") or m.home / ".copilot"


def _copilot_found(m: Machine) -> bool:
    # Copilot Chat in VS Code can be the only Copilot installed, without the CLI or ~/.copilot.
    editors = (m.home / ".vscode", m.home / ".vscode-insiders")
    return (
        m.has(_copilot_home(m))
        or m.runs("copilot")
        or any(any((editor / "extensions").glob("github.copilot-chat-*")) for editor in editors)
    )


def _gemini_home(m: Machine) -> Path:
    return m.env("GEMINI_CLI_HOME") or m.home


def _gemini_skills(m: Machine) -> Path | None:
    """Gemini reads skills only under its own home, so a separate profile needs its own copy."""
    home = _gemini_home(m)
    return None if home == m.home else home / ".gemini" / "skills"


def _claude_desktop(m: Machine) -> Path:
    if m.platform == "darwin":
        return m.home / "Library" / "Application Support" / "Claude"
    if m.platform == "win32":
        return m.appdata() / "Claude"
    return m.config() / "Claude"


def _zed(m: Machine) -> Path:
    return m.appdata() / "Zed" if m.platform == "win32" else m.config() / "zed"


def _goose(m: Machine) -> Path:
    root = m.absolute("GOOSE_PATH_ROOT")
    if root:
        return root / "config"
    return (
        m.appdata() / "Block" / "goose" / "config" if m.platform == "win32" else m.xdg() / "goose"
    )


def _devin(m: Machine) -> Path:
    return m.appdata() / "devin" if m.platform == "win32" else m.xdg() / "devin"


def _cline_files(m: Machine) -> list[Path]:
    # Once a higher-priority variable decides the file, a lower one goes unused, so a relative
    # value there must not stop setup.
    settings = m.env("CLINE_MCP_SETTINGS_PATH")
    if settings is None:
        data = m.env("CLINE_DATA_DIR") or (m.env("CLINE_DIR") or m.home / ".cline") / "data"
        settings = data / "settings" / "cline_mcp_settings.json"
    files = [settings]
    if m.platform == "darwin":
        code = m.home / "Library" / "Application Support" / "Code"
    elif m.platform == "win32":
        code = m.appdata() / "Code"
    else:
        code = m.config() / "Code"
    legacy = code / "User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json"
    return files + [legacy] if legacy.exists() else files


def _kiro_files(m: Machine) -> list[Path]:
    files = [m.home / ".kiro" / "settings" / "mcp.json"]
    kiro_home = m.absolute("KIRO_HOME")
    if kiro_home is None:
        return files
    # Kiro ignores a KIRO_HOME at or above the home folder, also when `..` or a link spells it.
    kiro_home = Path(os.path.normpath(kiro_home))
    forms = {kiro_home, kiro_home.resolve()} if kiro_home.exists() else {kiro_home}
    ignored = {Path(kiro_home.anchor)}
    for home in (m.home, m.home.resolve()):
        ignored.update((home / ".kiro", home, *home.parents))
    # A filesystem that ignores letter case lets another spelling name the same folder.
    if forms.isdisjoint(ignored) and not any(same_folder(kiro_home, p) for p in ignored):
        files.append(kiro_home / "settings" / "mcp.json")
    return files


AGENTS: tuple[Agent, ...] = (
    Agent(
        "cursor",
        "Cursor",
        lambda m: (
            m.has_app("Cursor.app", "Grok Build.app")
            or m.has(m.home / ".cursor", m.home / ".grok")
            or m.runs("cursor-agent")
        ),
        lambda m: [m.home / ".cursor" / "mcp.json"],
        _cursor_entry,
    ),
    Agent(
        "copilot",
        "GitHub Copilot",
        _copilot_found,
        lambda m: [_copilot_home(m) / "mcp-config.json"],
        _copilot_entry,
        skills=lambda m: _copilot_home(m) / "skills",
    ),
    Agent(
        "opencode",
        "OpenCode",
        lambda m: (
            m.has_app("OpenCode.app")
            or m.has(m.xdg() / "opencode", m.home / ".opencode" / "bin" / "opencode")
            or m.runs("opencode")
        ),
        lambda m: _first_existing(
            m.xdg() / "opencode" / "opencode.jsonc", m.xdg() / "opencode" / "opencode.json"
        ),
        _opencode_entry,
        container="mcp",
        layout=_opencode_layout,
    ),
    Agent(
        "gemini",
        "Gemini CLI",
        lambda m: m.runs("gemini") or m.has(_gemini_home(m) / ".gemini" / "settings.json"),
        lambda m: [_gemini_home(m) / ".gemini" / "settings.json"],
        server="kite-memory",
        skills=_gemini_skills,
    ),
    Agent(
        "antigravity",
        "Antigravity",
        lambda m: (
            m.has_app("Antigravity.app")
            or m.has(m.home / ".local" / "bin" / "agy")
            or m.runs("agy")
        ),
        lambda m: [m.home / ".gemini" / "config" / "mcp_config.json"],
        skills=lambda m: m.home / ".gemini" / "config" / "skills",
    ),
    Agent(
        "zed",
        "Zed",
        lambda m: m.has_app("Zed.app", "Zed Preview.app") or m.has(_zed(m)) or m.runs("zed"),
        lambda m: [_zed(m) / "settings.json"],
        container="context_servers",
    ),
    Agent(
        "kiro",
        "Kiro",
        lambda m: (
            m.has_app("Kiro.app")
            or m.has(m.home / ".kiro", m.home / ".local" / "bin" / "kiro-cli")
            or m.runs("kiro-cli", "kiro")
        ),
        _kiro_files,
        skills=lambda m: m.home / ".kiro" / "skills",
    ),
    Agent(
        "amp",
        "Amp",
        lambda m: (
            m.has_app("Amp.app")
            or m.has(m.config() / "amp", m.home / ".amp" / "bin" / "amp")
            or m.runs("amp")
        ),
        lambda m: _first_existing(
            m.config() / "amp" / "settings.jsonc", m.config() / "amp" / "settings.json"
        ),
        container="amp.mcpServers",
    ),
    Agent(
        "goose",
        "Goose",
        # Another tool installs a `goose` command too, also in ~/.local/bin, so only Goose's
        # own settings folder and app count.
        lambda m: m.has_app("Goose.app") or m.has(_goose(m)),
        lambda m: [_goose(m) / "config.yaml"],
        _goose_entry,
        container="extensions",
        yaml=True,
    ),
    Agent(
        "devin",
        "Devin Desktop (Windsurf)",
        lambda m: (
            m.has_app("Devin.app", "Windsurf.app")
            or m.has(_devin(m), m.home / ".local" / "bin" / "devin")
            or m.runs("devin")
        ),
        lambda m: [_devin(m) / "mcp_config.json"],
    ),
    Agent(
        "cline",
        "Cline",
        lambda m: (
            m.has(m.home / ".cline", *_cline_files(m))
            or any((m.home / ".vscode" / "extensions").glob("saoudrizwan.claude-dev-*"))
            or m.runs("cline")
        ),
        _cline_files,
    ),
    Agent(
        "claude-desktop",
        "Claude Desktop",
        lambda m: m.has_app("Claude.app") or m.has(_claude_desktop(m)) or m.runs("claude-desktop"),
        lambda m: [_claude_desktop(m) / "claude_desktop_config.json"],
        _desktop_entry,
        # Chat takes skills from the account, not from a folder on this computer.
        shared_skill=False,
        note="chat has no project folder, so its notes belong to no project",
    ),
)
BY_NAME = {agent.name: agent for agent in AGENTS}
HOST_LABELS = {"claude": "Claude Code", "codex": "Codex"}
NAMES = (*HOST_LABELS, *BY_NAME)


def _bundled(m: Machine, host: str) -> str | None:
    """The host command an app ships, for people who never put it on PATH."""
    if m.platform != "darwin":
        return None
    if host == "codex":
        candidates = [folder / CODEX_BUNDLE for folder in (m.applications, m.home / "Applications")]
    else:
        versions = m.home / "Library" / "Application Support" / "Claude" / "claude-code"
        candidates = sorted(
            versions.glob("*/*/claude.app/Contents/MacOS/claude"),
            key=lambda path: path.stat().st_mtime,
            reverse=True,
        )
    return next((str(path) for path in candidates if os.access(path, os.X_OK)), None)


def host_command(m: Machine, host: str) -> str | None:
    configured = m.environ.get("KITE_CODEX") if host == "codex" else None
    if configured and not any(sep and sep in configured for sep in (os.sep, os.altsep)):
        # A bare name is for the runner to look up on PATH.
        return configured
    # Codex commands run from home, so a relative path, configured or found through a relative
    # PATH entry, is read against the folder setup started in.
    found = configured or m.which(host)
    if found and not os.path.isabs(found):
        # Joined, not normalised: "a/../b" must still follow a linked "a".
        found = os.path.join(os.getcwd(), found)
    return found or _bundled(m, host)


def _host_found(m: Machine, host: str) -> bool:
    if host_command(m, host):
        return True
    variable = "CLAUDE_CONFIG_DIR" if host == "claude" else "CODEX_HOME"
    return (m.absolute(variable) or m.home / f".{host}").is_dir()


def _found(agent: Agent, m: Machine) -> bool:
    try:
        return agent.found(m)
    except SetupError:
        # A variable only this agent reads is set, so setup goes on to say what is wrong with it.
        return True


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
        raise SetupError(f"{command_line(command)} did not finish") from error
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        raise SetupError(f"could not run {command_line(command)}: {error}") from error
    if result.returncode != 0:
        detail = (result.stderr or result.stdout or "").strip().splitlines()
        raise SetupError(f"{command_line(command)} failed" + (f": {detail[-1]}" if detail else ""))
    return result.stdout


def _listing(runner: Runner, command: list[str], key: str | None) -> list[dict[str, object]]:
    """The objects a host lists as JSON, under `key` when it wraps the list in an object."""
    try:
        data = json.loads(_run(runner, command))
        items = data if key is None else data.get(key, [])
        if not isinstance(items, list):
            raise ValueError("not a list")
    except (ValueError, AttributeError) as error:
        raise SetupError(f"could not read what {command_line(command)} printed") from error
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
        remove = command_line([exe, "plugin", "marketplace", "remove", "memoket"])
        raise SetupError(
            f"the memoket marketplace comes from {found[1]}, not {MARKETPLACE}, so {PLUGIN} "
            f"was not installed; to use KITE's, run {remove}, then kite setup {host}"
        )
    _run(runner, [exe, "plugin", "install" if host == "claude" else "add", PLUGIN])


def _connect_host(result: Result, m: Machine, kite: Path, force: bool, runner: Runner) -> None:
    host = result.name
    exe = host_command(m, host)
    if exe is None:
        result.problem = f"install the {host} command, then run kite setup {host}"
        return
    # Codex adds a trusted project's servers to what it reports; from home it reports the user's.
    run = partial(runner, cwd=m.home) if host == "codex" else runner
    out = _Lines()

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
        result.notes += [line for line in out.lines if line.startswith("Warning: ")]
    result.done.append("memory server")
    install_plugin(run, exe, host)
    result.done.append(f"plugin {PLUGIN}")


class _Lines:
    def __init__(self) -> None:
        self.lines: list[str] = []

    def write(self, text: str) -> int:
        self.lines += [line for line in text.splitlines() if line]
        return len(text)

    def flush(self) -> None:
        pass


def _layout(agent: Agent, text: str) -> tuple[str | tuple[str, ...], Entry]:
    if agent.layout is None:
        return agent.container, agent.entry
    return agent.layout(configfile.load_jsonc(text) if text.strip() else {})


def _connect_file_agent(
    result: Result, agent: Agent, m: Machine, kite: Path, force: bool, location: list[str]
) -> None:
    args = agent.args(location)
    for path in agent.files(m):
        shown = _tilde(path, m)
        try:
            text = configfile.read_text(path)
            container, entry = _layout(agent, text)
            edit = configfile.set_yaml_entry if agent.yaml else configfile.set_json_entry
            new = edit(text, container, agent.server, entry(str(kite), args), force=force)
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
    with suppress(OSError):
        if path.read_bytes() == data:
            return
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    staged = path.with_name(f".{path.name}.staged")
    try:
        staged.write_bytes(data)
        os.replace(staged, path)
    finally:
        with suppress(OSError):
            staged.unlink(missing_ok=True)


def _tilde(path: Path, m: Machine) -> str:
    try:
        return "~/" + path.relative_to(m.home).as_posix()
    except ValueError:
        return str(path)


def _kite_folder(m: Machine) -> Path:
    """The folder setup keeps its own files in, with the machine's home standing in for ~."""
    if m.environ.get("KITE_HOME"):
        return kite_home(environ=m.environ)
    return m.home / ".local" / "share" / "kite"


def _recorded(m: Machine) -> Path:
    """Where setup records the kite command."""
    return _kite_folder(m) / "kite.json"


def _skill_zip(m: Machine) -> Path:
    """Where setup leaves the skill for Claude Desktop, which takes it only as an upload."""
    return _kite_folder(m) / "kite-memory.zip"


def _host_plan(host: str, m: Machine, kite: Path) -> list[str]:
    out = _Lines()
    setup(host, print_only=True, executable=kite, environ=m.environ, home=m.home, out=out)
    exe = host_command(m, host)
    # A command found through KITE_CODEX or an app bundle does not run under its bare name.
    shown = command_line([exe]) if exe and exe != m.which(host) else host
    install = "install" if host == "claude" else "add"
    return [
        *(shown + line[len(host) :] if line.startswith(f"{host} ") else line for line in out.lines),
        f"# then write {json.dumps({'kite': str(kite)})} to {_recorded(m)}",
        # A memoket marketplace from another source would serve another publisher's plugin.
        f"{shown} plugin marketplace add {MARKETPLACE}"
        f"  # unless the listed memoket marketplace comes from {MARKETPLACE}",
        f"{shown} plugin {install} {PLUGIN}  # unless {PLUGIN} is already installed",
    ]


def _file_plan(agent: Agent, m: Machine, kite: Path, location: list[str]) -> list[str]:
    lines = []
    edit = configfile.set_yaml_entry if agent.yaml else configfile.set_json_entry
    for path in agent.files(m):
        shown = _tilde(path, m)
        try:
            text = configfile.read_text(path)
            container, entry = _layout(agent, text)
            value = entry(str(kite), agent.args(location))
            # Setup refuses a file it cannot edit, and where the entry goes may depend on what
            # the file holds, so the plan says so instead of guessing.
            edit(text, container, agent.server, value, force=False)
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


def found_agents(m: Machine) -> list[str]:
    hosts = [host for host in HOST_LABELS if _host_found(m, host)]
    return hosts + [agent.name for agent in AGENTS if _found(agent, m)]


def _mcp_missing() -> bool:
    """Whether the MCP SDK every registered server needs fails to import here.

    These are the imports of `create_server`; an older SDK has `mcp.server` without them.
    """
    try:
        import anyio  # noqa: F401
        from mcp import MCPError  # noqa: F401
        from mcp.server import MCPServer  # noqa: F401
        from mcp.server.elicitation import render_elicitation_schema  # noqa: F401
        from mcp.server.mcpserver import Context  # noqa: F401
        from mcp.server.mcpserver.exceptions import ToolError  # noqa: F401
        from mcp.server.mcpserver.tools import Tool  # noqa: F401
        from mcp.shared.exceptions import NoBackChannelError  # noqa: F401
        from mcp.types import (  # noqa: F401
            ElicitRequest,
            ElicitRequestFormParams,
            ElicitResult,
            InputRequiredResult,
            ToolAnnotations,
        )
        from pydantic import BaseModel, ConfigDict, Field, ValidationError  # noqa: F401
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


def connect(
    names: Sequence[str] = (),
    *,
    print_only: bool = False,
    force: bool = False,
    executable: Path | None = None,
    environ: Mapping[str, str] = os.environ,
    home: Path | None = None,
    which: Callable[[str], str | None] = shutil.which,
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
            "In Codex, review and trust KITE's hooks in the hook settings to get alerts.", file=out
        )
    print("Restart agents that are open so they load the memory.", file=out)
    return not any(result.problem for result in results)
