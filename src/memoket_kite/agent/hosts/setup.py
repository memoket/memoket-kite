"""Register the memory server through the host CLI and install its skill."""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import tempfile
from collections.abc import Mapping, Sequence
from contextlib import suppress
from importlib import resources
from pathlib import Path
from typing import NamedTuple, Protocol, TextIO

from memoket_kite import __version__, _platform, _process
from memoket_kite._durable import remove_own_file, replace_file, same_folder
from memoket_kite.agent.diagnostics import command_line, powershell_literal
from memoket_kite.agent.hosts.registration import SERVER_NAME
from memoket_kite.agent.storage.files import memory_location
from memoket_kite.errors import KiteError
from memoket_kite.governance.policy import kite_home

HOSTS = {
    "claude": (
        "CLAUDE_CONFIG_DIR",
        "user",
        ("--agent", "claude-code", "--project-env", "CLAUDE_PROJECT_DIR"),
    ),
    "codex": ("CODEX_HOME", None, ("--agent", "codex")),
}

# The message is case-insensitive, but host registry names are case-sensitive.
NOT_REGISTERED = re.compile(
    rf"(?i:no mcp server named) "
    rf"(?:(?P<quote>[\"'`]){SERVER_NAME}(?P=quote)|{SERVER_NAME}(?=[.,;:!]?(?:\s|$)))"
)
# Claude starts the server to fill its Status line; these words mean it could not.
FAILED_STATUS = re.compile(r"(?i)fail|error")


class Runner(Protocol):
    def __call__(
        self, arguments: Sequence[str], cwd: str | os.PathLike[str] | None = None
    ) -> subprocess.CompletedProcess[str]: ...


# Every SKILL.md KITE has installed, so setup can upgrade a copy nobody edited.
SHIPPED_SKILLS = frozenset(
    {
        "dcc1d3c02373636786b6404246e73e82b3071bdf350552980f8f46f5e358c760",
        "2191aa09bef50d7f71936b2d4d27a61c470fce3f3faf7e93597f8655395e6994",
        "75237524bda354133e5af0d32702bf5ca909bc4f14adf9c809ba96ac0603aec1",
        "36e18844568d79cb91a6dfdab56cb45a1460044063cd234155d16ee234d8ca2f",
        "f3e609646448f0424246205a0569840f596be8eeba49377d0c8e450740404968",
        "5b29cd43eb93f6dac47fd5bfb0ca5c0a8905d133e084a28c47575031e59bcf71",
        "72925b7e9e7f682dfa742fa034df9d0791fed26195fa9fe48ca27739cdf74c47",
        "23a1c1bdbd2d7f4337c60f8b4a470168f68c2d8fcb5dd759c4769df7e009a262",
        "c172b1a9471faa00e637d1ebc29180371db749fea1877476cf1bc26e2c3e9299",
        "d6255f2a1fe91e2a7207c71bc005bb58395df00d09444e8eda040a10be213c5e",
        "848b807418314aaa2bf10c4f9a478a911dfe4c9fd3a7374dcee6eb963fe26fe3",
        "be3ca0343cbb06a490cf906a2aca391f10a455ef34420f7c1ae8a8b8fdef5fa6",
        "17473f98f9ea6da85efaad58108b42ab56a9dbd95db7fce887109bb490ca47a1",
        "9ef5bea7b95d42d548722029b80bbd2910ee8dd99b28796f2cb44add1550f14d",
        "617620a2c8b24bb444c18b906d50d474ddeef284ca81e5d0d32e7615d2f9c384",
        "543551170abfaee6d3dda270e4043957991a56b647e2bb3caf05913982bd080f",
    }
)


class SetupError(KiteError):
    """The host registration or skill installation could not finish."""


class EditedSkill(SetupError):
    """An installed skill differs from every skill KITE has shipped, so it stays."""


class _Changed(SetupError):
    """A file changed after setup read it, so replacing it now would undo that change."""


def kite_executable() -> Path:
    found = _process.kite_program()
    if found is None:
        raise SetupError("cannot find the kite command of this installation; is it on PATH?")
    if _platform.windows() and not found.lower().endswith(".exe"):
        raise SetupError(
            f"{found} is not a program agents can start; install KITE with pip, which makes "
            "kite.exe, and run kite setup again"
        )
    return Path(found).absolute()


def _check_paths(arguments: Sequence[str]) -> None:
    """Reject invalid Windows names in the program and KITE registration paths."""
    for index, word in enumerate(arguments):
        if (
            index == 0
            or arguments[index - 1] in ("--home", "--memory")
            or (arguments[index - 1] == "--" and tuple(arguments[1:3]) == ("mcp", "add"))
        ) and any(ch in word for ch in '"\r\n\0'):
            raise SetupError("a Windows path cannot contain a double quote, newline or NUL")


def run_command(
    arguments: Sequence[str], cwd: str | os.PathLike[str] | None = None
) -> subprocess.CompletedProcess[str]:
    if _platform.windows():
        _check_paths(arguments)
    try:
        command, env = _process.launch(arguments)
    except ValueError as error:
        raise SetupError(f"{error}. Check the program and folder names.") from error
    return subprocess.run(
        command,
        capture_output=True,
        text=True,
        timeout=120,
        cwd=cwd,
        env=env,
        **_process.host_output(),
    )


def host_command_line(arguments: Sequence[str]) -> str:
    """`arguments` quoted for PowerShell on Windows and for a POSIX shell elsewhere."""
    words = list(arguments)
    if _platform.windows() and words:
        _check_paths(words)
        # PowerShell can drop literal quotes and empty arguments.
        if words[0].lower().endswith((".bat", ".cmd")):
            return _process_line(*_process.batch_command(words))
        if any(not w or '"' in w or (w.endswith("\\") and " " in w) for w in words[1:]):
            return _process_line(words[0], subprocess.list2cmdline(words[1:]), {})
    return command_line(words)


def _process_line(executable: str, params: str, variables: Mapping[str, str]) -> str:
    """A PowerShell command with the same arguments and child environment as setup."""
    steps = [
        "$s = [System.Diagnostics.ProcessStartInfo]::new()",
        "$s.UseShellExecute = $false",
        f"$s.FileName = {powershell_literal(executable)}",
        f"$s.Arguments = {powershell_literal(params)}",
        *(
            f"$s.EnvironmentVariables['{k}'] = {powershell_literal(v)}"
            for k, v in variables.items()
        ),
        "$p = [System.Diagnostics.Process]::Start($s)",
        "$p.WaitForExit()",
        "if ($p.ExitCode) { throw ('Host exited with code ' + $p.ExitCode) }",
    ]
    return "& { " + "; ".join(steps) + " }"


def location_args(environ: Mapping[str, str]) -> list[str]:
    args = []
    for variable, flag in (("KITE_HOME", "--home"), ("KITE_MEMORY", "--memory")):
        value = environ.get(variable)
        if value:
            path = (
                kite_home(environ=environ)
                if variable == "KITE_HOME"
                else memory_location(environ=environ)
            )
            args += [flag, str(path.absolute())]
    return args


def _run_host(
    runner: Runner, command: Sequence[str], recovery: str, *, missing_ok: bool = False
) -> str | None:
    host = command[0]
    try:
        result = runner(command)
    except FileNotFoundError as error:
        raise SetupError(f"{host} is not installed or not on PATH{recovery}") from error
    except OSError as error:
        raise SetupError(f"cannot run {host}: {error}{recovery}") from error
    except subprocess.TimeoutExpired as error:
        raise SetupError(f"{host_command_line(command)} did not finish{recovery}") from error
    if result.returncode == 0:
        return result.stdout
    detail = (result.stderr or result.stdout or "").strip()
    failure = f"exit {result.returncode}" + (f": {detail}" if detail else "")
    if missing_ok:
        if NOT_REGISTERED.search(f"{result.stdout}\n{result.stderr}"):
            return None
        raise SetupError(
            f"could not tell whether {host} already has an MCP server named {SERVER_NAME} "
            f"({failure}){recovery}"
        )
    raise SetupError(f"{host} mcp failed ({failure}){recovery}")


def _profile(host_name: str, environ: Mapping[str, str], home: Path) -> Path:
    """The folder the host keeps its settings and skills in, found the way the host finds it."""
    return Path(environ.get(HOSTS[host_name][0]) or home / f".{host_name}").expanduser()


def _change_command(host: str, action: str, scope: str | None) -> tuple[str, ...]:
    flags = ("--scope", scope) if scope else ()
    return (host, "mcp", action, *flags, SERVER_NAME)


class _Registration(NamedTuple):
    scope: str | None
    matches: bool
    # The host's own report that the server did not start, when it gives one.
    failure: str | None = None

    def conflict(self, host: str) -> SetupError:
        where = f" at {self.scope} scope" if self.scope else ""
        remove = _change_command(host, "remove", self.scope)
        return SetupError(
            f"{host} already has an MCP server named {SERVER_NAME}{where}; "
            f"run {host_command_line(remove)} or kite setup {host} --force"
        )

    def cannot_start(self, host: str, server: Sequence[str], recovery: str) -> SetupError:
        return SetupError(
            f"{host} reports that {SERVER_NAME} does not start ({self.failure}); "
            f"run {host_command_line(server)} by hand to see why{recovery}"
        )


def _lookup(
    runner: Runner, host: str, server: tuple[str, ...], recovery: str
) -> _Registration | None:
    command = (host, "mcp", "get", SERVER_NAME)
    if host == "codex":
        command += ("--json",)
    output = _run_host(runner, command, recovery, missing_ok=True)
    if output is None:
        return None
    if host == "codex":
        with suppress(ValueError, KeyError, TypeError):
            entry = json.loads(output)
            transport = entry["transport"]
            if entry["name"] == SERVER_NAME:
                return _Registration(
                    None,
                    entry["enabled"] is True
                    and transport["type"] == "stdio"
                    and transport["command"] == server[0]
                    and transport["args"] == list(server[1:]),
                )
    elif output.startswith(f"{SERVER_NAME}:\n"):
        fields = dict(
            re.findall(r"^  (Scope|Status|Issue|Type|Command|Args): (.*)$", output, re.MULTILINE)
        )
        scope = fields.get("Scope", "").partition(" ")[0].lower()
        if scope in ("local", "project", "user"):
            status = fields.get("Status", "")
            issue = fields.get("Issue")
            # Claude displays arguments joined with spaces, including paths containing spaces,
            # so a stored argument holding a space looks right; only its Status gives it away.
            return _Registration(
                scope,
                fields.get("Type") == "stdio"
                and fields.get("Command") == server[0]
                and fields.get("Args") == " ".join(server[1:]),
                status + (f": {issue}" if issue else "") if FAILED_STATUS.search(status) else None,
            )
    raise SetupError(f"could not read the {SERVER_NAME} registration from {host}{recovery}")


class _Staged(NamedTuple):
    path: Path
    # What the skill held when this copy was staged, None when there was no skill.
    before: str | None


def stage_copy(target: Path, data: bytes) -> Path:
    """Write a sibling file. On Windows use a fresh name, never a leftover reparse point."""
    if not _platform.windows():
        staged = target.with_name(f".{target.name}.staged")
        staged.write_bytes(data)
        return staged
    handle, name = tempfile.mkstemp(dir=target.parent, prefix=f".{target.name}.", suffix=".staged")
    try:
        with os.fdopen(handle, "wb") as stream:
            stream.write(data)
    except BaseException:
        with suppress(OSError):
            remove_own_file(Path(name))
        raise
    return Path(name)


def _stage_skill(skill: Path, force: bool) -> _Staged | None:
    """Stage KITE's skill beside `skill`, or return None when `skill` already holds it."""
    content = skill_text()
    try:
        installed = _installed(skill)
    except OSError as error:
        raise SetupError(f"cannot read the installed skill at {skill}: {error}") from error
    if installed == content:
        # Replacing it would turn a linked or private copy into a plain one with LF endings.
        return None
    if installed is not None and not force and _digest(installed) not in SHIPPED_SKILLS:
        raise EditedSkill(
            f"{skill} differs from KITE's skill; keep your edits, or use --force to replace it"
        )
    # Stage before changing the host so an unwritable skill folder cannot strand a server.
    try:
        skill.parent.mkdir(parents=True, exist_ok=True)
        staged = stage_copy(skill, content.encode("utf-8"))
    except OSError as error:
        raise SetupError(
            f"cannot write the skill to {skill.parent} ({error}); nothing was registered"
        ) from error
    return _Staged(staged, installed)


def _put(staged: _Staged | None, skill: Path) -> None:
    """Move a staged skill into place; None means the installed copy already matches."""
    if staged is None:
        return
    # Host commands run between staging and here, and a skill saved meanwhile is the person's.
    installed = _installed(skill)
    # A copy saved with KITE's own text, by another setup run, is no edit to keep.
    if installed != staged.before and installed != skill_text():
        raise _Changed(f"{skill} changed while setup ran")
    publish_copy(
        staged.path,
        skill,
        installed,
        ours=_platform.windows() and installed is not None and is_kite_skill(installed),
    )


def publish_copy(staged: Path, target: Path, before: str | bytes | None, *, ours: bool) -> None:
    """Check the installed text or ZIP again after each Windows sharing delay."""
    if not _platform.windows():
        replace_file(staged, target)
        return

    def check_expected() -> None:
        current = target.read_bytes() if isinstance(before, bytes) else _installed(target)
        if current != before:
            raise _Changed(f"{target} changed while setup ran")

    if before is None:
        try:
            _platform.rename(staged, target)
        except FileExistsError as error:
            raise _Changed(f"{target} changed while setup ran") from error
    else:
        replace_file(staged, target, ours=ours, before_attempt=check_expected)


def _discard(staged: _Staged | None) -> None:
    if staged is not None:
        with suppress(OSError):
            remove_own_file(staged.path)


def skill_text() -> str:
    return (resources.files(__package__) / "skill" / "SKILL.md").read_text(encoding="utf-8")


def _lf_text(path: Path) -> str:
    """The file's text with CRLF read as LF, so line endings alone never count as an edit."""
    return path.read_bytes().decode("utf-8", "surrogateescape").replace("\r\n", "\n")


def _installed(path: Path) -> str | None:
    """The file's text as `_lf_text` reads it, or None when there is no file."""
    try:
        return _lf_text(path)
    except FileNotFoundError:
        return None


def _recorded_text(path: Path) -> str | None:
    """kite.json as `_lf_text` reads it, or None when it is missing or cannot be read."""
    with suppress(OSError):
        return _lf_text(path)
    return None


def _digest(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8", "surrogateescape")).hexdigest()


def is_kite_skill(text: str) -> bool:
    """Whether `text`, read with LF endings, is a skill some KITE release installed."""
    return text == skill_text() or _digest(text) in SHIPPED_SKILLS


def install_skill(skill: Path, force: bool) -> None:
    """Install or upgrade the skill at `skill`, keeping a copy someone edited unless forced."""
    staged = _stage_skill(skill, force)
    try:
        _put(staged, skill)
    except OSError as error:
        raise SetupError(f"could not install the skill at {skill} ({error})") from error
    finally:
        _discard(staged)


def _linked(path: Path) -> bool:
    """Whether `path` is a symbolic link or a junction, on every Python version."""
    try:
        return _platform.is_link_at(path)
    except (OSError, ValueError):
        # An unreadable ancestor cannot authorize removing a Windows skill.
        return _platform.windows() or path.is_symlink()


def _reached_through_link(path: Path, home: Path) -> bool:
    """Whether `path`, or a folder above it short of `home` and its ancestors, is a link."""
    # The home folder and the folders above it are often system links, such as /var on macOS,
    # and say nothing about where the person keeps their agent profiles.
    stop = {home, *home.parents}
    while path not in stop and path != path.parent:
        if _linked(path):
            return True
        path = path.parent
    return False


def _retire(
    legacy: Path | None,
    skill: Path,
    home: Path,
    environ: Mapping[str, str],
    out: TextIO | None,
) -> None:
    """Remove a duplicate Codex skill when it matches an unedited KITE template.

    A copy in the shared skill's folder or in Claude Code's is that skill itself and is left
    alone, as is a file one of them links to. A link to one of them, a copy someone edited, or
    one reached through a link below the home folder stays, and a warning says what to do.
    """
    if legacy is None:
        return
    claude = _profile("claude", environ, home) / "skills" / "kite-memory" / "SKILL.md"
    # CODEX_HOME at ~/.agents or at Claude Code's folder, in another letter case or through a
    # linked skills folder, makes the copy that skill. A hard link elsewhere is a second name
    # and may go.
    if any(
        same_folder(legacy.parent, kept.parent, resolve_missing=True) for kept in (skill, claude)
    ):
        return
    try:
        text = _lf_text(legacy)
    except OSError:
        return
    two = "Codex will list two kite-memory skills;"
    linked = _reached_through_link(legacy, home)
    if os.path.realpath(legacy) in {os.path.realpath(skill), os.path.realpath(claude)}:
        if not _linked(legacy):
            # The other skill reaches this file through a link, so deleting it would break that.
            return
        # Deleting at the link's source would remove a skill an agent reads.
        warning = f"{two} the link at {legacy} can be removed"
    elif _digest(text) not in SHIPPED_SKILLS:
        where = " at its source, since it is reached through a link" if linked else ""
        warning = f"{two} merge your edits from {legacy} into {skill} and remove {legacy}{where}"
    elif linked:
        # Deleting through the link would remove its source, which may be the person's dotfiles.
        warning = (
            f"{two} KITE left {legacy} because it is reached through a link; "
            "if you do not need it, delete it at its source"
        )
    else:
        try:
            remove_own_file(legacy)
        except OSError:
            warning = f"{two} remove {legacy}"
        else:
            with suppress(OSError):
                legacy.parent.rmdir()
            return
    print(f"Warning: {warning}", file=out)


def _record_command(path: Path, kite: str, before: str | None) -> None:
    """Save the executable path in `kite.json` for handoff in Claude Code.

    `before` is what the file held before the host commands ran; a file changed since stays.
    """
    text = json.dumps({"kite": kite, "version": __version__}) + "\n"
    current = _recorded_text(path)
    if current == text:
        return
    if current != before:
        raise _Changed(f"{path} changed while setup ran")
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    ours = False
    if _platform.windows() and current:
        with suppress(ValueError):
            entry = json.loads(current)
            ours = (
                isinstance(entry, dict)
                and set(entry) == {"kite", "version"}
                and isinstance(entry["version"], str)
                and isinstance(entry["kite"], str)
            )
    staged = stage_copy(path, text.encode("utf-8"))
    try:
        publish_copy(staged, path, current, ours=ours)
    except (OSError, _Changed):
        if _platform.windows():
            with suppress(OSError):
                remove_own_file(staged)
        raise


def _refresh(skill: Path, recorded: Path, kite: str, before: str | None, force: bool) -> None:
    """Install the skill and kite.json beside a registration that already matches."""
    staged = _stage_skill(skill, force)
    try:
        try:
            _put(staged, skill)
        except OSError as error:
            raise SetupError(f"could not refresh the skill at {skill} ({error})") from error
        try:
            _record_command(recorded, kite, before)
        except OSError as error:
            raise SetupError(f"could not write {recorded} ({error})") from error
    finally:
        _discard(staged)


def setup_folder(home: Path, environ: Mapping[str, str]) -> Path:
    """Where setup records the executable and leaves the skill ZIP."""
    if environ.get("KITE_HOME"):
        return kite_home(environ=environ)
    return home / ".local" / "share" / "kite"


def _register_and_verify(
    runner: Runner,
    entry: _Registration | None,
    scope: str | None,
    server: tuple[str, ...],
    register: tuple[str, ...],
    retry: str,
    finish: str,
) -> None:
    host_name = register[0]
    recovery = ""
    removed = set()
    while entry:
        if entry.scope in removed:
            raise entry.conflict(host_name)
        remove = _change_command(host_name, "remove", entry.scope)
        _run_host(runner, remove, f"; to try again, run: {retry}")
        removed.add(entry.scope)
        recovery = f"; the old {SERVER_NAME} was removed, so to finish, run: {retry}"
        if entry.scope == scope:
            break
        entry = _lookup(runner, host_name, server, recovery)

    _run_host(runner, register, recovery)
    entry = _lookup(runner, host_name, server, finish)
    if entry and entry.scope != scope:
        raise entry.conflict(host_name)
    if not entry or not entry.matches:
        raise SetupError(f"{host_name} did not confirm the {SERVER_NAME} command and args{finish}")
    if entry.failure:
        raise entry.cannot_start(host_name, server, finish)


def setup(
    host_name: str,
    *,
    print_only: bool = False,
    preview_host: str | None = None,
    force: bool = False,
    executable: Path | None = None,
    environ: Mapping[str, str] = os.environ,
    home: Path | None = None,
    runner: Runner = run_command,
    out: TextIO | None = None,
) -> None:
    config_var, scope, options = HOSTS[host_name]
    server = (str(executable or kite_executable()), "mcp", *options, *location_args(environ))
    register = (*_change_command(host_name, "add", scope), "--", *server)
    config = _profile(host_name, environ, home or Path.home())
    if not config.is_absolute():
        raise SetupError(f"{config_var} is not an absolute path; set it to the full folder path")
    skill = config / "skills" / "kite-memory" / "SKILL.md"
    if host_name == "codex":
        # Codex also reads the shared folder the other agents use; one copy keeps one skill.
        legacy, skill = (
            skill,
            (home or Path.home()) / ".agents" / "skills" / "kite-memory" / "SKILL.md",
        )
    else:
        legacy = None
    if print_only:
        if preview_host is None and _platform.windows():
            preview_host = _process.which(host_name, environ)
        print(host_command_line([preview_host or host_name, *register[1:]]), file=out)
        print(f"# then copy the kite-memory skill to {skill}", file=out)
        return

    # Read before any host command, so a kite.json saved while one runs is not overwritten.
    recorded = setup_folder(home or Path.home(), environ) / "kite.json"
    recorded_before = _recorded_text(recorded)
    entry = _lookup(runner, host_name, server, "; nothing was changed")
    retry = f"kite setup {host_name} --force"
    again = f"run kite setup {host_name} again"
    # A display can match while the stored arguments differ, so --force registers it anew.
    if entry and entry.matches and entry.scope == scope and not (force and entry.failure):
        if entry.failure:
            raise entry.cannot_start(host_name, server, f", then run {retry}")
        try:
            _refresh(skill, recorded, server[0], recorded_before, force)
        except _Changed as error:
            raise SetupError(f"{error}; {again}") from error
        print(f"{SERVER_NAME} is already set up with {host_name}.", file=out)
        print(f"Refreshed the skill at {skill}", file=out)
        print(f"Recorded the kite command in {recorded}", file=out)
        _retire(legacy, skill, home or Path.home(), environ, out)
        return
    if entry and not force:
        raise entry.conflict(host_name)
    staged = _stage_skill(skill, force)
    finish = f"; to finish, run: {retry}"
    try:
        _register_and_verify(runner, entry, scope, server, register, retry, finish)
        try:
            _put(staged, skill)
        except OSError as error:
            raise SetupError(
                f"registered {SERVER_NAME} with {host_name}, but could not install the skill "
                f"at {skill} ({error}){finish}"
            ) from error
        try:
            _record_command(recorded, server[0], recorded_before)
        except OSError as error:
            raise SetupError(
                f"registered {SERVER_NAME} with {host_name}, but could not write {recorded} "
                f"({error}){finish}"
            ) from error
    except _Changed as error:
        raise SetupError(
            f"registered {SERVER_NAME} with {host_name}, but {error}; {again}"
        ) from error
    finally:
        _discard(staged)
    print(f"Registered {SERVER_NAME} with {host_name}.", file=out)
    print(f"Installed the skill at {skill}", file=out)
    print(f"Recorded the kite command in {recorded}", file=out)
    _retire(legacy, skill, home or Path.home(), environ, out)
