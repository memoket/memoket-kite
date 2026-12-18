"""Detect coding agents and describe their configuration entries."""

from __future__ import annotations

import os
import sys
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path

from memoket_kite import _process
from memoket_kite._durable import same_folder
from memoket_kite.agent.hosts.registration import APP_CODEX, SERVER_NAME
from memoket_kite.agent.hosts.setup import SetupError

CODEX_BUNDLE = APP_CODEX.relative_to("/Applications")


@dataclass(frozen=True)
class Machine:
    home: Path
    environ: Mapping[str, str]
    platform: str = sys.platform
    which: Callable[[str], str | None] = _process.which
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
    """Host definition for setup through a configuration file."""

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
    if forms.isdisjoint(ignored) and not any(
        same_folder(kiro_home, p, resolve_missing=True) for p in ignored
    ):
        files.append(kiro_home / "settings" / "mcp.json")
    return files


HostDefinition = Agent

AGENTS: tuple[HostDefinition, ...] = (
    HostDefinition(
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
    HostDefinition(
        "copilot",
        "GitHub Copilot",
        _copilot_found,
        lambda m: [_copilot_home(m) / "mcp-config.json"],
        _copilot_entry,
        skills=lambda m: _copilot_home(m) / "skills",
    ),
    HostDefinition(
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
    HostDefinition(
        "gemini",
        "Gemini CLI",
        lambda m: m.runs("gemini") or m.has(_gemini_home(m) / ".gemini" / "settings.json"),
        lambda m: [_gemini_home(m) / ".gemini" / "settings.json"],
        server="kite-memory",
        skills=_gemini_skills,
    ),
    HostDefinition(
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
    HostDefinition(
        "zed",
        "Zed",
        lambda m: m.has_app("Zed.app", "Zed Preview.app") or m.has(_zed(m)) or m.runs("zed"),
        lambda m: [_zed(m) / "settings.json"],
        container="context_servers",
    ),
    HostDefinition(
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
    HostDefinition(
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
    HostDefinition(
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
    HostDefinition(
        "devin",
        "Devin Desktop (Windsurf)",
        lambda m: (
            m.has_app("Devin.app", "Windsurf.app")
            or m.has(_devin(m), m.home / ".local" / "bin" / "devin")
            or m.runs("devin")
        ),
        lambda m: [_devin(m) / "mcp_config.json"],
    ),
    HostDefinition(
        "cline",
        "Cline",
        lambda m: (
            m.has(m.home / ".cline", *_cline_files(m))
            or any((m.home / ".vscode" / "extensions").glob("saoudrizwan.claude-dev-*"))
            or m.runs("cline")
        ),
        _cline_files,
    ),
    HostDefinition(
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


def _found(agent: HostDefinition, m: Machine) -> bool:
    try:
        return agent.found(m)
    except SetupError:
        # A variable only this agent reads is set, so setup goes on to say what is wrong with it.
        return True


def found_agents(m: Machine) -> list[str]:
    hosts = [host for host in HOST_LABELS if _host_found(m, host)]
    return hosts + [agent.name for agent in AGENTS if _found(agent, m)]
