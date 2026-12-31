"""Connect every supported agent through its settings file or host command."""

from __future__ import annotations

import hashlib
import io
import json
import os
import subprocess
import sys
import types
import zipfile
from pathlib import Path

import pytest

from memoket_kite.agent.hosts import agents, catalog, configfile
from memoket_kite.agent.hosts.agents import MARKETPLACE, connect
from memoket_kite.agent.hosts.catalog import AGENTS, NAMES
from memoket_kite.agent.hosts.configfile import CONFLICT, UNCHANGED, load_jsonc, set_json_entry
from memoket_kite.agent.hosts.project import find_project, launch_directory
from memoket_kite.agent.hosts.setup import SHIPPED_SKILLS, skill_text
from memoket_kite.cli import _parser, main
from tests.fake_windows import windows_environment

KITE = Path("/opt/tools/kite-env/bin/kite")
ENTRY = {"command": "/opt/kite", "args": ["mcp", "--agent", "x"]}


def _set(text: str, **options) -> str:
    result = set_json_entry(text, "mcpServers", "kite_memory", ENTRY, force=False, **options)
    assert isinstance(result, str)
    return result


def test_a_new_entry_keeps_comments_trailing_commas_and_every_other_setting():
    text = '// Zed settings\n{\n  "theme": "One", // mine\n  "size": 15,\n}\n'
    new = _set(text)
    assert new.startswith('// Zed settings\n{\n  "mcpServers": {\n    "kite_memory": {\n')
    assert new.endswith('  "theme": "One", // mine\n  "size": 15,\n}\n')
    assert load_jsonc(new) == {"mcpServers": {"kite_memory": ENTRY}, "theme": "One", "size": 15}


@pytest.mark.parametrize(
    "text,step",
    [
        ('{\n    "mcpServers": {\n        "other": 1\n    }\n}\n', "    "),
        ('{\n\t"mcpServers": {\n\t\t"other": 1\n\t}\n}\n', "\t"),
    ],
)
def test_a_new_entry_follows_the_files_own_indentation(text, step):
    new = _set(text)
    assert f'\n{step * 2}"kite_memory": {{\n{step * 3}"command"' in new
    assert f'\n{step * 2}"other": 1\n' in new
    assert load_jsonc(new)["mcpServers"] == {"kite_memory": ENTRY, "other": 1}


def test_a_compact_file_stays_on_one_line():
    new = _set('{"mcpServers":{"o":1},"z":true}')
    assert "\n" not in new
    assert json.loads(new) == {"mcpServers": {"kite_memory": ENTRY, "o": 1}, "z": True}


@pytest.mark.parametrize("text", ["", "  \n", "{}", '{\n  "mcpServers": {}\n}'])
def test_an_empty_file_or_object_gets_the_entry(text):
    assert json.loads(_set(text))["mcpServers"] == {"kite_memory": ENTRY}


def test_the_same_entry_is_left_alone_and_a_different_one_needs_force():
    text = _set('{"mcpServers": {"other": 1}}')
    assert set_json_entry(text, "mcpServers", "kite_memory", ENTRY, force=False) is UNCHANGED
    other = {"command": "/elsewhere/kite"}
    assert set_json_entry(text, "mcpServers", "kite_memory", other, force=False) is CONFLICT
    forced = set_json_entry(text, "mcpServers", "kite_memory", other, force=True)
    assert load_jsonc(forced) == {"mcpServers": {"kite_memory": other, "other": 1}}


def test_a_repeated_key_is_edited_where_readers_take_it_from():
    text = '{"mcpServers": {"a": 1}, "mcpServers": {"b": 2}}'
    assert load_jsonc(_set(text)) == {"mcpServers": {"kite_memory": ENTRY, "b": 2}}


@pytest.mark.parametrize(
    "text",
    [
        "[1]",
        '{"mcpServers": []}',
        '{"mcpServers": {',
        '{"a": 1 "b": 2}',
        '{"a": "unterminated}',
        "/* open comment",
    ],
)
def test_a_file_that_is_not_a_settings_object_is_refused(text):
    with pytest.raises(ValueError):
        set_json_entry(text, "mcpServers", "kite_memory", ENTRY, force=False)


def test_text_that_looks_like_a_comment_inside_a_string_is_kept():
    text = '{"url": "http://example.test/*x*/", "path": "a//b"}'
    assert load_jsonc(_set(text)) == {
        "mcpServers": {"kite_memory": ENTRY},
        "url": "http://example.test/*x*/",
        "path": "a//b",
    }


GOOSE = {"enabled": True, "type": "stdio", "cmd": "/opt/kite", "args": ["mcp"], "envs": {}}


def test_a_yaml_entry_goes_under_the_existing_mapping_and_keeps_the_rest():
    text = "GOOSE_PROVIDER: openai\nextensions:\n  developer:\n    enabled: true\n\n  # mine\n  other:\n    cmd: x\nGOOSE_MODEL: m\n"
    new = configfile.set_yaml_entry(text, "extensions", "kite_memory", GOOSE, force=False)
    assert new == text.replace(
        "extensions:\n",
        'extensions:\n  kite_memory:\n    enabled: true\n    type: "stdio"\n'
        '    cmd: "/opt/kite"\n    args: ["mcp"]\n    envs: {}\n',
    )
    assert (
        configfile.set_yaml_entry(new, "extensions", "kite_memory", GOOSE, force=False) is UNCHANGED
    )
    changed = {**GOOSE, "cmd": "/other"}
    assert (
        configfile.set_yaml_entry(new, "extensions", "kite_memory", changed, force=False)
        is CONFLICT
    )
    forced = configfile.set_yaml_entry(new, "extensions", "kite_memory", changed, force=True)
    assert forced.count("kite_memory:") == 1 and 'cmd: "/other"' in forced
    assert forced.endswith("  other:\n    cmd: x\nGOOSE_MODEL: m\n")


@pytest.mark.parametrize("text", ["GOOSE_MODEL: m\n", "extensions: {}\n", ""])
def test_a_yaml_file_without_the_mapping_gets_one(text):
    new = configfile.set_yaml_entry(text, "extensions", "kite_memory", GOOSE, force=False)
    assert "extensions:\n  kite_memory:\n    enabled: true\n" in new
    assert new.startswith(text.replace("extensions: {}\n", "")) and "{}\n" not in new[:12]


@pytest.mark.parametrize("text", ["extensions: {a: 1}\n", "extensions:\n\ta: 1\n"])
def test_a_yaml_mapping_in_flow_style_or_with_tabs_is_refused(text):
    with pytest.raises(ValueError):
        configfile.set_yaml_entry(text, "extensions", "kite_memory", GOOSE, force=False)


@pytest.mark.skipif(os.name == "nt", reason="POSIX modes and symlinks")
def test_writing_keeps_the_mode_and_writes_through_a_symlink(tmp_path):
    real = tmp_path / "dotfiles" / "mcp.json"
    real.parent.mkdir()
    real.write_text("{}", "utf-8")
    real.chmod(0o640)
    link = tmp_path / "mcp.json"
    link.symlink_to(real)
    configfile.write_atomically(link, '{"a": 1}')
    assert link.is_symlink() and real.read_text("utf-8") == '{"a": 1}'
    assert real.stat().st_mode & 0o777 == 0o640
    fresh = tmp_path / "new" / "settings.json"
    configfile.write_atomically(fresh, "{}")
    assert fresh.stat().st_mode & 0o777 == 0o600
    assert sorted(p.name for p in real.parent.iterdir()) == ["mcp.json"]


def _flat(out: str) -> str:
    return " ".join(out.split())


def _connect(
    home: Path, names=(), *, which=None, runner=None, platform="darwin", environ=None, **kw
):
    out = io.StringIO()
    ok = connect(
        names,
        executable=KITE,
        environ=environ or {},
        home=home,
        which=which or (lambda command: None),
        platform=platform,
        applications=home / "Applications",
        runner=runner or (lambda command, cwd=None: pytest.fail(f"ran {command}")),
        out=out,
        **kw,
    )
    return ok, out.getvalue()


EXPECTED = {
    "cursor": (".cursor/mcp.json", "mcpServers", "kite_memory"),
    "copilot": (".copilot/mcp-config.json", "mcpServers", "kite_memory"),
    "opencode": (".config/opencode/opencode.json", "mcp", "kite_memory"),
    "gemini": (".gemini/settings.json", "mcpServers", "kite-memory"),
    "antigravity": (".gemini/config/mcp_config.json", "mcpServers", "kite_memory"),
    "zed": (".config/zed/settings.json", "context_servers", "kite_memory"),
    "kiro": (".kiro/settings/mcp.json", "mcpServers", "kite_memory"),
    "amp": (".config/amp/settings.json", "amp.mcpServers", "kite_memory"),
    "devin": (".config/devin/mcp_config.json", "mcpServers", "kite_memory"),
    "cline": (".cline/data/settings/cline_mcp_settings.json", "mcpServers", "kite_memory"),
    "claude-desktop": (
        "Library/Application Support/Claude/claude_desktop_config.json",
        "mcpServers",
        "kite_memory",
    ),
}


@pytest.mark.parametrize("name", sorted(EXPECTED))
def test_each_agent_gets_a_server_that_runs_kite_for_that_agent(tmp_path, name):
    ok, out = _connect(tmp_path, [name])
    assert ok, out
    file, container, server = EXPECTED[name]
    entry = load_jsonc((tmp_path / file).read_text("utf-8"))[container][server]
    command = (
        entry["command"]
        if isinstance(entry["command"], list)
        else [
            entry["command"],
            *entry["args"],
        ]
    )
    assert command[:4] == [str(KITE), "mcp", "--agent", name]
    shared = tmp_path / ".agents/skills/kite-memory/SKILL.md"
    if name != "claude-desktop":
        assert shared.read_text("utf-8") == skill_text()


def test_goose_gets_an_extension_in_its_yaml(tmp_path):
    ok, _ = _connect(tmp_path, ["goose"])
    text = (tmp_path / ".config/goose/config.yaml").read_text("utf-8")
    assert ok and text.startswith("extensions:\n  kite_memory:\n    enabled: true\n")
    assert f'    cmd: {json.dumps(str(KITE))}\n    args: ["mcp", "--agent", "goose"]\n' in text


def test_project_folders_reach_the_server_where_the_agent_documents_a_way(tmp_path):
    _connect(tmp_path, ["cursor", "copilot"])
    cursor = json.loads((tmp_path / ".cursor/mcp.json").read_text("utf-8"))["mcpServers"]
    assert cursor["kite_memory"]["args"][-2:] == ["--project", "${workspaceFolder}"]
    copilot = json.loads((tmp_path / ".copilot/mcp-config.json").read_text("utf-8"))
    entry = copilot["mcpServers"]["kite_memory"]
    assert entry["args"][-2:] == ["--project-env", "KITE_PROJECT_DIR"]
    assert entry["env"] == {"KITE_PROJECT_DIR": "${COPILOT_SESSION_CWD}"}


def test_claude_desktop_binds_no_project_and_gets_its_skill_through_the_app(tmp_path):
    roaming = tmp_path / "Roaming"
    ok, out = _connect(
        tmp_path, ["claude-desktop"], platform="win32", environ={"APPDATA": str(roaming)}
    )
    assert ok, out
    settings = json.loads((roaming / "Claude/claude_desktop_config.json").read_text("utf-8"))
    args = _parser().parse_args(settings["mcpServers"]["kite_memory"]["args"])
    assert args.agent == "claude-desktop" and args.no_project
    assert not (tmp_path / ".agents").exists()
    assert "Customize > Skills" in out and "Shared skill" not in out
    assert (tmp_path / ".local/share/kite/kite-memory.zip").is_file()
    ok, preview = _connect(tmp_path / "preview", ["claude-desktop"], print_only=True)
    assert ok and "Customize > Skills" in preview and ".agents" not in preview


def test_claude_desktop_gets_the_skill_as_a_zip_to_upload_written_once(tmp_path):
    state = tmp_path / "state"
    environ = {"KITE_HOME": str(state)}
    upload = state / "kite-memory.zip"
    ok, preview = _connect(tmp_path, ["claude-desktop"], print_only=True, environ=environ)
    assert ok and f"holding the skill as {upload}" in preview
    assert "upload that ZIP in Customize > Skills" in preview and not state.exists()
    ok, out = _connect(tmp_path, ["claude-desktop"], environ=environ)
    assert ok and f"upload {upload} in Customize > Skills" in out
    with zipfile.ZipFile(upload) as archive:
        assert archive.namelist() == ["kite-memory/", "kite-memory/SKILL.md"]
        assert archive.read("kite-memory/SKILL.md").decode("utf-8") == skill_text()
    before = upload.stat()
    assert _connect(tmp_path, ["claude-desktop"], environ=environ)[0]
    after = upload.stat()
    assert (after.st_ino, after.st_mtime_ns) == (before.st_ino, before.st_mtime_ns)


def _pack(path: Path, members: dict[str, str]) -> bytes:
    path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(path, "w") as archive:
        for name, text in members.items():
            archive.writestr(name, text)
    return path.read_bytes()


def test_an_upload_zip_holding_an_edited_skill_is_kept_unless_forced(tmp_path):
    environ = {"KITE_HOME": str(tmp_path / "state")}
    upload = tmp_path / "state/kite-memory.zip"
    edited = skill_text() + "\nPrefer the fictional release calendar.\n"
    packed = _pack(upload, {"kite-memory/SKILL.md": edited})
    ok, out = _connect(tmp_path, ["claude-desktop"], environ=environ)
    flat = _flat(out)
    assert not ok and upload.read_bytes() == packed
    assert (
        "! Claude Desktop ~/state/kite-memory.zip holds a kite-memory skill that differs from "
        "KITE's; keep your edits, or delete it and run kite setup claude-desktop again"
    ) in flat
    assert "done: ~/Library/Application Support/Claude/claude_desktop_config.json" in flat
    assert "--force" not in flat and "to retry" not in flat
    ok, out = _connect(tmp_path, ["claude-desktop"], environ=environ, force=True)
    assert ok, out
    with zipfile.ZipFile(upload) as archive:
        assert archive.read("kite-memory/SKILL.md").decode("utf-8") == skill_text()


@pytest.mark.parametrize(
    "members,reason",
    [
        (None, "could not be read (File is not a zip file)"),
        ({"notes/README.md": "fictional notes\n"}, "holds no kite-memory/SKILL.md"),
    ],
)
def test_an_upload_zip_setup_cannot_read_as_kites_is_kept(tmp_path, members, reason):
    environ = {"KITE_HOME": str(tmp_path / "state")}
    upload = tmp_path / "state/kite-memory.zip"
    if members is None:
        upload.parent.mkdir()
        upload.write_bytes(b"fictional bytes, not an archive")
        packed = upload.read_bytes()
    else:
        packed = _pack(upload, members)
    ok, out = _connect(tmp_path, ["claude-desktop"], environ=environ)
    assert not ok and upload.read_bytes() == packed
    assert f"~/state/kite-memory.zip {reason}; keep your edits" in _flat(out)


def test_an_upload_zip_from_an_earlier_kite_is_upgraded(tmp_path, monkeypatch):
    environ = {"KITE_HOME": str(tmp_path / "state")}
    upload = tmp_path / "state/kite-memory.zip"
    earlier = "an earlier KITE skill\r\n"
    _pack(upload, {"kite-memory/SKILL.md": earlier})
    digest = hashlib.sha256(earlier.replace("\r\n", "\n").encode()).hexdigest()
    monkeypatch.setattr("memoket_kite.agent.hosts.setup.SHIPPED_SKILLS", SHIPPED_SKILLS | {digest})
    ok, out = _connect(tmp_path, ["claude-desktop"], environ=environ)
    assert ok, out
    with zipfile.ZipFile(upload) as archive:
        assert archive.read("kite-memory/SKILL.md").decode("utf-8") == skill_text()


def test_an_unexpanded_placeholder_falls_back_to_the_launch_folder(tmp_path):
    for explicit, environ in (
        ("${workspaceFolder}", {}),
        ("", {}),
        (None, {"KITE_PROJECT_DIR": "${COPILOT_SESSION_CWD}"}),
    ):
        assert launch_directory(explicit, "KITE_PROJECT_DIR", environ, tmp_path) == tmp_path
    assert launch_directory("/work/app", None, {}, tmp_path) == Path("/work/app")


def test_an_agent_specific_skill_folder_is_filled_too(tmp_path):
    _connect(tmp_path, ["copilot", "antigravity", "kiro"])
    for folder in (".copilot/skills", ".gemini/config/skills", ".kiro/skills"):
        assert (tmp_path / folder / "kite-memory/SKILL.md").read_text("utf-8") == skill_text()


def test_a_separate_gemini_profile_gets_the_skill_where_gemini_reads_it(tmp_path):
    profile = tmp_path / "profile"
    ok, out = _connect(tmp_path, ["gemini"], environ={"GEMINI_CLI_HOME": str(profile)})
    assert ok, out
    assert (profile / ".gemini/skills/kite-memory/SKILL.md").read_text("utf-8") == skill_text()
    assert (profile / ".gemini/settings.json").exists()
    plain = tmp_path / "plain"
    plain.mkdir()
    assert _connect(plain, ["gemini"])[0] and not (plain / ".gemini/skills").exists()


@pytest.mark.parametrize(
    "platform,environ,name,expected",
    [
        ("linux", {"XDG_CONFIG_HOME": "/xdg"}, "zed", "/xdg/zed/settings.json"),
        ("darwin", {"XDG_CONFIG_HOME": "/xdg"}, "zed", "HOME/.config/zed/settings.json"),
        ("linux", {"XDG_CONFIG_HOME": "xdg"}, "zed", "HOME/.config/zed/settings.json"),
        ("darwin", {"XDG_CONFIG_HOME": "/xdg"}, "opencode", "/xdg/opencode/opencode.json"),
        ("win32", {"XDG_CONFIG_HOME": "/xdg"}, "opencode", "/xdg/opencode/opencode.json"),
        ("darwin", {"XDG_CONFIG_HOME": "/xdg"}, "devin", "/xdg/devin/mcp_config.json"),
        ("darwin", {"XDG_CONFIG_HOME": "/xdg"}, "goose", "/xdg/goose/config.yaml"),
        ("win32", {"APPDATA": "/roaming"}, "zed", "/roaming/Zed/settings.json"),
        (
            "win32",
            {"APPDATA": "/roaming"},
            "claude-desktop",
            "/roaming/Claude/claude_desktop_config.json",
        ),
        ("linux", {}, "claude-desktop", "HOME/.config/Claude/claude_desktop_config.json"),
        ("linux", {"GOOSE_PATH_ROOT": "/g"}, "goose", "/g/config/config.yaml"),
        ("linux", {"GOOSE_PATH_ROOT": "g"}, "goose", "HOME/.config/goose/config.yaml"),
        ("win32", {"APPDATA": "/roaming"}, "goose", "/roaming/Block/goose/config/config.yaml"),
        ("darwin", {"COPILOT_HOME": "/c"}, "copilot", "/c/mcp-config.json"),
        ("darwin", {"GEMINI_CLI_HOME": "/gh"}, "gemini", "/gh/.gemini/settings.json"),
        ("darwin", {"CLINE_MCP_SETTINGS_PATH": "/c.json"}, "cline", "/c.json"),
        ("darwin", {"CLINE_DIR": "/cl"}, "cline", "/cl/data/settings/cline_mcp_settings.json"),
        (
            "darwin",
            {"CLINE_MCP_SETTINGS_PATH": "/c.json", "CLINE_DATA_DIR": "d", "CLINE_DIR": "cl"},
            "cline",
            "/c.json",
        ),
        (
            "darwin",
            {"CLINE_DATA_DIR": "/d", "CLINE_DIR": "cl"},
            "cline",
            "/d/settings/cline_mcp_settings.json",
        ),
    ],
)
def test_settings_files_follow_the_platform_and_the_agents_own_variables(
    tmp_path, platform, environ, name, expected
):
    def local(value):
        return str(tmp_path / value[1:]) if value.startswith("/") else value

    m = catalog.Machine(
        tmp_path, {k: local(v) for k, v in environ.items()}, platform, lambda c: None
    )
    agent = next(a for a in AGENTS if a.name == name)
    want = local(expected).replace("HOME", str(tmp_path))
    assert [p.as_posix() for p in agent.files(m)] == [Path(want).as_posix()]


@pytest.mark.parametrize("where", ["home", "parent", "root", "relative", "dotdot"])
def test_kiro_home_is_followed_only_where_kiro_would_follow_it(tmp_path, where):
    value = {
        "home": str(tmp_path),
        "parent": str(tmp_path.parent),
        "root": tmp_path.anchor,
        "relative": "kiro",
        "dotdot": os.path.join(tmp_path, "projects", ".."),
    }[where]
    kiro = next(a for a in AGENTS if a.name == "kiro")
    m = catalog.Machine(tmp_path, {"KIRO_HOME": value}, "linux", lambda command: None)
    assert kiro.files(m) == [tmp_path / ".kiro/settings/mcp.json"]
    m = catalog.Machine(tmp_path, {"KIRO_HOME": str(tmp_path / "work")}, "linux", lambda c: None)
    assert kiro.files(m)[1] == tmp_path / "work/settings/mcp.json"


@pytest.mark.skipif(os.name == "nt", reason="POSIX symlinks")
def test_a_kiro_home_that_links_to_the_home_folder_is_ignored(tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    (tmp_path / "profile").symlink_to(home, target_is_directory=True)
    kiro = next(a for a in AGENTS if a.name == "kiro")
    m = catalog.Machine(home, {"KIRO_HOME": str(tmp_path / "profile")}, "linux", lambda c: None)
    assert kiro.files(m) == [home / ".kiro/settings/mcp.json"]


@pytest.mark.parametrize("where", ["home", "parent"])
def test_a_kiro_home_naming_the_home_folder_in_another_letter_case_is_ignored(tmp_path, where):
    home = tmp_path / "home"
    home.mkdir()
    named = {"home": home, "parent": tmp_path}[where]
    alias = named.with_name(named.name.upper())
    if not alias.exists() or not alias.samefile(named):
        pytest.skip("needs a filesystem that ignores letter case")
    kiro = next(a for a in AGENTS if a.name == "kiro")
    m = catalog.Machine(home, {"KIRO_HOME": str(alias)}, "darwin", lambda c: None)
    assert kiro.files(m) == [home / ".kiro/settings/mcp.json"]


@pytest.mark.parametrize(
    "variable,name,platform",
    [
        ("COPILOT_HOME", "copilot", "darwin"),
        ("GEMINI_CLI_HOME", "gemini", "darwin"),
        ("CLINE_DIR", "cline", "darwin"),
        ("APPDATA", "zed", "win32"),
    ],
)
def test_a_relative_profile_variable_stops_only_that_agent(
    tmp_path, monkeypatch, variable, name, platform
):
    launch = tmp_path / "launch"
    launch.mkdir()
    monkeypatch.chdir(launch)
    home = tmp_path / "home"
    ok, out = _connect(home, [name, "cursor"], environ={variable: "profile"}, platform=platform)
    assert not ok and f"{variable} is not an absolute path (profile)" in out
    assert f"to retry, run: kite setup {name}" in _flat(out)
    assert not any(launch.iterdir()) and (home / ".cursor/mcp.json").exists()


OPENCODE_1 = {
    "type": "local",
    "command": [str(KITE), "mcp", "--agent", "opencode"],
    "enabled": True,
}
OPENCODE_2 = {"type": "local", "command": [str(KITE), "mcp", "--agent", "opencode"]}


@pytest.mark.parametrize(
    "settings,where,entry",
    [
        ({}, ["mcp"], OPENCODE_1),
        ({"mcp": {"other": {"type": "remote"}}}, ["mcp"], OPENCODE_1),
        ({"mcp": {"servers": {"other": {"type": "remote"}}}}, ["mcp", "servers"], OPENCODE_2),
        ({"mcp": {"kite_memory": OPENCODE_1, "servers": {}}}, ["mcp"], OPENCODE_1),
    ],
)
def test_opencode_gets_the_entry_where_and_how_its_settings_hold_servers(
    tmp_path, settings, where, entry
):
    path = tmp_path / ".config/opencode/opencode.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps(settings))
    ok, out = _connect(tmp_path, ["opencode"])
    assert ok, out
    data = json.loads(path.read_text("utf-8"))
    for key in where:
        data = data[key]
    assert data["kite_memory"] == entry
    assert json.loads(path.read_text("utf-8"))["mcp"].get("servers", {}).get("kite_memory") in (
        None,
        entry,
    )


def test_opencode_2_has_its_own_entry_replaced_not_shadowed(tmp_path):
    path = tmp_path / ".config/opencode/opencode.json"
    path.parent.mkdir(parents=True)
    other = {"type": "local", "command": ["other"], "disabled": True}
    path.write_text(json.dumps({"mcp": {"servers": {"kite_memory": other}}}))
    ok, out = _connect(tmp_path, ["opencode"])
    assert not ok and "already has a different kite_memory" in out
    assert "under mcp.servers" in _connect(tmp_path, ["opencode"], print_only=True)[1]
    ok, out = _connect(tmp_path, ["opencode"], force=True)
    assert ok, out
    assert json.loads(path.read_text("utf-8")) == {"mcp": {"servers": {"kite_memory": OPENCODE_2}}}


@pytest.mark.parametrize("force", [False, True])
def test_an_opencode_1_server_named_servers_keeps_its_fields_and_gets_a_sibling(tmp_path, force):
    path = tmp_path / ".config/opencode/opencode.json"
    path.parent.mkdir(parents=True)
    calendar = {"type": "local", "command": ["fictional-calendar"], "enabled": True}
    path.write_text(json.dumps({"mcp": {"servers": calendar}}))
    ok, out = _connect(tmp_path, ["opencode"], force=force)
    assert ok, out
    assert json.loads(path.read_text("utf-8")) == {
        "mcp": {"kite_memory": OPENCODE_1, "servers": calendar}
    }


def test_an_existing_jsonc_or_legacy_file_is_the_one_changed(tmp_path):
    (tmp_path / ".config/opencode").mkdir(parents=True)
    (tmp_path / ".config/opencode/opencode.jsonc").write_text('{\n  // mine\n  "a": 1\n}\n')
    legacy = (
        tmp_path / "Library/Application Support/Code/User/globalStorage/"
        "saoudrizwan.claude-dev/settings/cline_mcp_settings.json"
    )
    legacy.parent.mkdir(parents=True)
    legacy.write_text('{"mcpServers": {}}')
    ok, _ = _connect(tmp_path, ["opencode", "cline"])
    assert ok and not (tmp_path / ".config/opencode/opencode.json").exists()
    assert "// mine" in (tmp_path / ".config/opencode/opencode.jsonc").read_text("utf-8")
    assert "kite_memory" in json.loads(legacy.read_text("utf-8"))["mcpServers"]
    assert (tmp_path / ".cline/data/settings/cline_mcp_settings.json").exists()


def test_setup_again_changes_nothing(tmp_path):
    _connect(tmp_path, ["cursor", "goose"])
    before = {p: p.read_bytes() for p in tmp_path.rglob("*") if p.is_file()}
    ok, out = _connect(tmp_path, ["cursor", "goose"])
    assert ok and {p: p.read_bytes() for p in tmp_path.rglob("*") if p.is_file()} == before
    assert "Cursor ~/.cursor/mcp.json" in _flat(out)


def test_one_agent_failing_does_not_stop_the_others(tmp_path):
    (tmp_path / ".cursor").mkdir()
    (tmp_path / ".cursor/mcp.json").write_text(
        '{"mcpServers": {"kite_memory": {"command": "old"}}}'
    )
    (tmp_path / ".gemini").mkdir()
    (tmp_path / ".gemini/settings.json").write_text("{not json")
    ok, out = _connect(tmp_path, ["cursor", "gemini", "zed"])
    assert not ok
    assert (
        "! Cursor ~/.cursor/mcp.json already has a different kite_memory; run kite setup cursor --force"
        in _flat(out)
    )
    assert "! Gemini CLI could not read ~/.gemini/settings.json" in _flat(out)
    assert "to retry, run: kite setup gemini" in _flat(out)
    assert (tmp_path / ".gemini/settings.json").read_text() == "{not json"
    assert (tmp_path / ".config/zed/settings.json").exists()
    ok, _ = _connect(tmp_path, ["cursor"], force=True)
    assert ok and json.loads((tmp_path / ".cursor/mcp.json").read_text())["mcpServers"][
        "kite_memory"
    ]["command"] == str(KITE)


def test_an_unexpected_failure_of_one_agent_leaves_the_next_running(tmp_path, monkeypatch):
    real = agents.install_skill

    def install(skill, force):
        if ".copilot" in skill.parts:
            raise RecursionError("maximum recursion depth exceeded")
        real(skill, force)

    monkeypatch.setattr(agents, "install_skill", install)
    ok, out = _connect(tmp_path, ["copilot", "zed"])
    flat = _flat(out)
    assert not ok and "! GitHub Copilot maximum recursion depth exceeded" in flat
    assert "done: ~/.copilot/mcp-config.json" in flat
    assert "to retry, run: kite setup copilot" in flat
    assert (tmp_path / ".config/zed/settings.json").exists()


def test_a_result_lists_the_files_done_before_a_later_one_failed(tmp_path):
    alternate = tmp_path / "alternate"
    (alternate / "settings").mkdir(parents=True)
    (alternate / "settings/mcp.json").write_text(
        '{"mcpServers": {"kite_memory": {"command": "x"}}}'
    )
    ok, out = _connect(tmp_path, ["kiro"], environ={"KIRO_HOME": str(alternate)})
    flat = _flat(out)
    assert not ok and "! Kiro ~/alternate/settings/mcp.json already has a different" in flat
    assert "done: ~/.kiro/settings/mcp.json" in flat


def test_settings_an_agent_saves_during_setup_are_kept_for_another_run(tmp_path, monkeypatch):
    path = tmp_path / ".config/zed/settings.json"
    path.parent.mkdir(parents=True)
    path.write_text('{"theme": "One"}')
    real = configfile.set_json_entry

    def edit(text, *args, **options):
        new = real(text, *args, **options)
        path.write_text('{"theme": "Two"}')
        return new

    monkeypatch.setattr(configfile, "set_json_entry", edit)
    ok, out = _connect(tmp_path, ["zed"])
    assert not ok and path.read_text() == '{"theme": "Two"}'
    assert "~/.config/zed/settings.json changed while setup ran; run kite setup zed again" in out


def test_an_edited_skill_is_kept_and_an_earlier_kite_skill_is_upgraded(tmp_path, monkeypatch):
    shared = tmp_path / ".agents/skills/kite-memory/SKILL.md"
    shared.parent.mkdir(parents=True)
    shared.write_text("my own notes\n")
    ok, out = _connect(tmp_path, ["zed"])
    assert not ok and "differs from KITE's skill" in out and shared.read_text() == "my own notes\n"
    earlier = "an earlier KITE skill\r\n"
    shared.write_bytes(earlier.encode())
    digest = hashlib.sha256(earlier.replace("\r\n", "\n").encode()).hexdigest()
    monkeypatch.setattr("memoket_kite.agent.hosts.setup.SHIPPED_SKILLS", SHIPPED_SKILLS | {digest})
    ok, out = _connect(tmp_path, ["zed"])
    assert ok, out
    assert shared.read_text("utf-8") == skill_text()


def test_a_kept_shared_skill_is_its_own_result_beside_every_agent(tmp_path):
    shared = tmp_path / ".agents/skills/kite-memory/SKILL.md"
    shared.parent.mkdir(parents=True)
    shared.write_text("my own notes\n")
    (tmp_path / ".gemini").mkdir()
    (tmp_path / ".gemini/settings.json").write_text('{"theme":')
    ok, out = _connect(tmp_path, ["gemini", "zed"])
    flat = _flat(out)
    assert not ok and "Zed ~/.config/zed/settings.json" in flat
    assert "! Gemini CLI could not read ~/.gemini/settings.json" in flat
    assert (
        "! Shared skill ~/.agents/skills/kite-memory/SKILL.md differs from KITE's skill; "
        "keep your edits, or delete it and run kite setup zed again"
    ) in flat
    assert "--force" not in flat


def test_an_edited_skill_never_points_to_force_which_also_replaces_the_entry(tmp_path):
    entry = tmp_path / ".cursor/mcp.json"
    entry.parent.mkdir()
    entry.write_text('{"mcpServers": {"kite_memory": {"command": "personal"}}}')
    shared = tmp_path / ".agents/skills/kite-memory/SKILL.md"
    own = tmp_path / ".copilot/skills/kite-memory/SKILL.md"
    for skill in (shared, own):
        skill.parent.mkdir(parents=True)
        skill.write_text("my own notes\n")
    ok, out = _connect(tmp_path, ["cursor", "copilot"])
    forced = [_flat(line) for line in out.splitlines() if "--force" in line]
    assert not ok and forced == [
        "! Cursor ~/.cursor/mcp.json already has a different kite_memory; "
        "run kite setup cursor --force to replace it"
    ]
    for skill, name in ((own, "copilot"), (shared, "cursor")):
        assert (
            f"~/{skill.relative_to(tmp_path).as_posix()} differs from KITE's skill; "
            f"keep your edits, or delete it and run kite setup {name} again"
        ) in out
        assert skill.read_text() == "my own notes\n"
    assert "personal" in entry.read_text()
    own.unlink()
    ok, out = _connect(tmp_path, ["copilot"])
    assert not ok and own.read_text("utf-8") == skill_text()


def test_setup_stops_before_any_change_without_the_mcp_extra(tmp_path, monkeypatch):
    # Submodules other tests imported would still load, unlike a missing extra.
    for name in [name for name in sys.modules if name.partition(".")[0] == "mcp"]:
        monkeypatch.setitem(sys.modules, name, None)
    monkeypatch.setitem(sys.modules, "mcp", None)
    ok, out = _connect(tmp_path, ["zed"])
    assert not ok and not any(tmp_path.iterdir())
    assert 'pip install "memoket-kite[mcp]", then kite setup zed again' in out
    ok, out = _connect(tmp_path, ["zed"], print_only=True)
    assert ok and "context_servers" in out


def test_setup_stops_before_any_change_with_an_sdk_too_old_for_the_server(tmp_path, monkeypatch):
    server = types.ModuleType("mcp.server")
    package = types.ModuleType("mcp")
    package.__path__ = []
    package.server = server
    monkeypatch.setitem(sys.modules, "mcp", package)
    monkeypatch.setitem(sys.modules, "mcp.server", server)
    ok, out = _connect(tmp_path, ["zed"])
    assert not ok and not any(tmp_path.iterdir())
    assert 'pip install "memoket-kite[mcp]", then kite setup zed again' in out


def test_missing_anyio_stops_setup_and_propagates_from_server(home, monkeypatch, open_as):
    from memoket_kite.agent.mcp import create_server

    monkeypatch.setitem(sys.modules, "anyio", None)
    ok, out = _connect(home, ["zed"])
    assert not ok and not home.exists()
    assert 'pip install "memoket-kite[mcp]", then kite setup zed again' in out
    with pytest.raises(ModuleNotFoundError) as caught:
        create_server(open_as())
    assert caught.value.name == "anyio"


def test_server_without_the_mcp_extra_reports_the_install_command(monkeypatch, open_as):
    from memoket_kite.agent.mcp import INSTALL_HINT, create_server
    from memoket_kite.errors import ConfigurationError

    monkeypatch.setitem(sys.modules, "mcp", None)
    monkeypatch.setitem(sys.modules, "anyio", None)
    with pytest.raises(ConfigurationError) as caught:
        create_server(open_as())
    assert str(caught.value) == INSTALL_HINT


def test_the_packaged_skill_is_listed_as_shipped():
    skill = skill_text()
    assert "`remember_conversation`" in skill and "kite-mcp" not in skill
    assert hashlib.sha256(skill.encode("utf-8")).hexdigest() in SHIPPED_SKILLS


def _marketplace(host: str, name: str, source: str) -> dict[str, object]:
    """A marketplace as each host lists it: a folder, a Git URL, or a GitHub owner/name."""
    if host == "codex":
        kind = "local" if source.startswith("/") else "git"
        return {"name": name, "marketplaceSource": {"sourceType": kind, "source": source}}
    if source.startswith("/"):
        return {"name": name, "source": "directory", "path": source}
    if "://" in source or source.startswith("git@"):
        return {"name": name, "source": "git", "url": source}
    return {"name": name, "source": "github", "repo": source}


class FakeHosts:
    """Answers `claude` and `codex`: MCP registration, plugins and marketplaces."""

    def __init__(self, marketplaces=None, plugins=(), fail=None):
        self.marketplaces = {host: dict(marketplaces or {}) for host in ("claude", "codex")}
        self.servers: dict[str, list[str]] = {}
        self.plugins = {host: set(plugins) for host in ("claude", "codex")}
        self.fail = fail
        self.calls: list[list[str]] = []
        self.folders: list[Path | None] = []

    def __call__(self, command, cwd=None):
        command = list(command)
        self.calls.append(command)
        self.folders.append(cwd)
        host = Path(command[0]).name
        rest = command[1:]
        done = subprocess.CompletedProcess(command, 0, "", "")
        if self.fail and self.fail in " ".join(rest):
            return subprocess.CompletedProcess(command, 1, "", "network is down")
        if rest[:2] == ["mcp", "get"]:
            server = self.servers.get(host)
            if server is None:
                return subprocess.CompletedProcess(
                    command, 1, "", "No MCP server named 'kite_memory' found"
                )
            if host == "codex":
                transport = {"type": "stdio", "command": server[0], "args": server[1:]}
                done.stdout = json.dumps(
                    {"name": "kite_memory", "enabled": True, "transport": transport}
                )
            else:
                done.stdout = (
                    f"kite_memory:\n  Scope: User config\n  Type: stdio\n"
                    f"  Command: {server[0]}\n  Args: {' '.join(server[1:])}\n"
                )
        elif rest[:2] == ["mcp", "add"]:
            self.servers[host] = rest[rest.index("--") + 1 :]
        elif rest == ["plugin", "list", "--json"]:
            plugins = sorted(self.plugins[host])
            done.stdout = json.dumps(
                [{"id": p, "enabled": True} for p in plugins]
                if host == "claude"
                else {"installed": [{"pluginId": p, "enabled": False} for p in plugins]}
            )
        elif rest == ["plugin", "marketplace", "list", "--json"]:
            listed = [_marketplace(host, *item) for item in sorted(self.marketplaces[host].items())]
            done.stdout = json.dumps(listed if host == "claude" else {"marketplaces": listed})
        elif rest[:3] == ["plugin", "marketplace", "add"]:
            self.marketplaces[host]["memoket"] = rest[3]
        elif rest[:2] in (["plugin", "install"], ["plugin", "add"]):
            assert "memoket" in self.marketplaces[host]
            self.plugins[host].add(rest[2])
        else:
            pytest.fail(f"unexpected {command}")
        return done


def _which(*present):
    return lambda command: f"/usr/local/bin/{command}" if command in present else None


def _installs(hosts: FakeHosts) -> list[list[str]]:
    return [call for call in hosts.calls if call[1:3] in (["plugin", "install"], ["plugin", "add"])]


def test_claude_code_and_codex_get_the_server_the_skill_and_the_plugin(tmp_path):
    hosts = FakeHosts()
    ok, out = _connect(tmp_path, which=_which("claude", "codex"), runner=hosts)
    assert ok, out
    assert hosts.plugins == {"claude": {"kite@memoket"}, "codex": {"kite@memoket"}}
    assert ["/usr/local/bin/claude", "plugin", "marketplace", "add", MARKETPLACE] in hosts.calls
    assert hosts.servers["codex"][:3] == [str(KITE), "mcp", "--agent"]
    assert (tmp_path / ".claude/skills/kite-memory/SKILL.md").exists()
    assert (tmp_path / ".agents/skills/kite-memory/SKILL.md").exists()
    assert not (tmp_path / ".codex").exists()
    assert "Claude Code memory server, plugin kite@memoket" in _flat(out)
    assert "trust KITE's hook in" in out


def test_codex_runs_from_the_home_folder_and_claude_from_the_current_one(tmp_path):
    hosts = FakeHosts()
    assert _connect(tmp_path, ["claude", "codex"], which=_which("claude", "codex"), runner=hosts)[0]
    folders = {
        host: {folder for call, folder in zip(hosts.calls, hosts.folders) if call[0].endswith(host)}
        for host in ("claude", "codex")
    }
    assert folders == {"claude": {None}, "codex": {tmp_path}}


def test_a_relative_codex_command_is_taken_from_where_setup_started(tmp_path, monkeypatch):
    launch = tmp_path / "launch"
    codex = launch / "tools" / "codex"
    codex.parent.mkdir(parents=True)
    codex.write_text("")
    monkeypatch.chdir(launch)
    hosts = FakeHosts()
    environ = {"KITE_CODEX": os.path.join(".", "tools", "codex")}
    ok, out = _connect(tmp_path / "home", ["codex"], runner=hosts, environ=environ)
    assert ok, out
    commands = {Path(call[0]) for call in hosts.calls}
    assert len(commands) == 1 and all(c.is_absolute() and c.samefile(codex) for c in commands)


# An empty PATH entry stands for the current folder, where `which` finds a bare name.
@pytest.mark.parametrize("entry", [os.path.join("node_modules", ".bin"), ""])
def test_a_codex_found_through_a_relative_path_entry_is_taken_from_where_setup_started(
    tmp_path, monkeypatch, entry
):
    launch = tmp_path / "launch"
    codex = launch / entry / "codex"
    codex.parent.mkdir(parents=True, exist_ok=True)
    codex.write_text("")
    monkeypatch.chdir(launch)
    hosts = FakeHosts()

    def which(command):
        return os.path.join(entry, command) if command == "codex" else None

    ok, out = _connect(tmp_path / "home", ["codex"], which=which, runner=hosts)
    assert ok, out
    assert {call[0] for call in hosts.calls} == {os.path.join(os.getcwd(), entry, "codex")}
    assert set(hosts.folders) == {tmp_path / "home"}


@pytest.mark.parametrize(
    "source",
    [
        MARKETPLACE,
        "https://github.com/memoket/memoket-kite.git",
        "git@github.com:Memoket/Memoket-Kite.git",
        "https://github.com/memoket/memoket-kite#release",
    ],
)
@pytest.mark.parametrize("host", ["claude", "codex"])
def test_kites_own_memoket_marketplace_is_kept_and_used(tmp_path, host, source):
    hosts = FakeHosts(marketplaces={"memoket": source})
    ok, out = _connect(tmp_path, [host], which=_which(host), runner=hosts)
    assert ok, out
    assert not any(call[1:4] == ["plugin", "marketplace", "add"] for call in hosts.calls)
    assert hosts.plugins[host] == {"kite@memoket"}


@pytest.mark.parametrize("source", ["fictional-team/other-catalog", "/srv/catalogs/memoket"])
@pytest.mark.parametrize("host", ["claude", "codex"])
def test_a_memoket_marketplace_from_elsewhere_is_named_and_nothing_is_installed(
    tmp_path, host, source
):
    hosts = FakeHosts(marketplaces={"memoket": source})
    ok, out = _connect(tmp_path, [host], which=_which(host), runner=hosts)
    flat = _flat(out)
    assert not ok and not _installs(hosts) and hosts.plugins[host] == set()
    assert f"the memoket marketplace comes from {source}" in flat
    assert (
        f"run /usr/local/bin/{host} plugin marketplace remove memoket, then kite setup {host}"
        in flat
    )
    assert "done: memory server" in flat


@pytest.mark.parametrize("host", ["claude", "codex"])
def test_an_installed_plugin_is_left_as_it_is_even_when_disabled(tmp_path, host):
    hosts = FakeHosts(plugins=["kite@memoket"])
    ok, out = _connect(tmp_path, [host], which=_which(host), runner=hosts)
    assert ok, out
    assert not any(call[1:3] == ["plugin", "marketplace"] for call in hosts.calls)
    assert not _installs(hosts)


def test_a_claude_plugin_installed_for_another_project_only_still_gets_the_user_install(
    tmp_path,
):
    class ProjectOnly(FakeHosts):
        def __call__(self, command, cwd=None):
            if list(command[1:]) == ["plugin", "list", "--json"]:
                row = {"id": "kite@memoket", "scope": "project", "projectPath": "/work/other"}
                return subprocess.CompletedProcess(command, 0, json.dumps([row]), "")
            return super().__call__(command, cwd)

    hosts = ProjectOnly()
    ok, out = _connect(tmp_path, ["claude"], which=_which("claude"), runner=hosts)
    assert ok, out
    assert _installs(hosts)


def test_a_failed_plugin_install_keeps_the_server_and_says_what_failed(tmp_path):
    hosts = FakeHosts(fail="marketplace add")
    ok, out = _connect(tmp_path, ["codex"], which=_which("codex"), runner=hosts)
    flat = _flat(out)
    assert not ok and "codex" in hosts.servers
    assert (
        f"! Codex /usr/local/bin/codex plugin marketplace add {MARKETPLACE} failed: network is down"
        in flat
    )
    assert "done: memory server" in flat and "to retry, run: kite setup codex" in flat


class SlowPlugins(FakeHosts):
    def __call__(self, command, cwd=None):
        if list(command[1:3]) == ["plugin", "list"]:
            raise subprocess.TimeoutExpired(list(command), 120)
        return super().__call__(command, cwd)


def test_a_host_command_that_times_out_stops_only_that_host(tmp_path):
    ok, out = _connect(tmp_path, ["codex", "cursor"], which=_which("codex"), runner=SlowPlugins())
    flat = _flat(out)
    assert not ok and (tmp_path / ".cursor/mcp.json").exists()
    assert "! Codex /usr/local/bin/codex plugin list --json did not finish" in flat
    assert "done: memory server" in flat
    assert "to retry, run: kite setup codex" in flat and "Cursor ~/.cursor/mcp.json" in flat


def test_a_host_warning_is_shown_with_that_hosts_result(tmp_path, monkeypatch):
    def setup(host, *, out, **options):
        print(f"Registered kite_memory with {host}.", file=out)
        print("Warning: Codex will list two kite-memory skills; remove the older one", file=out)

    monkeypatch.setattr(agents, "setup", setup)
    hosts = FakeHosts(plugins=["kite@memoket"])
    ok, out = _connect(tmp_path, ["codex"], which=_which("codex"), runner=hosts)
    lines = out.splitlines()
    row = next(i for i, line in enumerate(lines) if line.startswith("  Codex"))
    assert ok and lines[row + 1].strip() == (
        "Warning: Codex will list two kite-memory skills; remove the older one"
    )
    assert "Registered" not in out


def test_a_host_without_its_command_is_named(tmp_path):
    (tmp_path / ".codex").mkdir()
    ok, out = _connect(tmp_path, platform="linux")
    assert not ok and "! Codex install the codex command, then run kite setup codex" in _flat(out)


def test_setup_without_names_connects_only_what_it_finds(tmp_path):
    (tmp_path / ".cursor").mkdir()
    (tmp_path / ".config/zed").mkdir(parents=True)
    ok, out = _connect(tmp_path, platform="linux")
    assert ok, out
    assert (tmp_path / ".cursor/mcp.json").exists() and (
        tmp_path / ".config/zed/settings.json"
    ).exists()
    assert not (tmp_path / ".gemini").exists() and not (tmp_path / ".kiro").exists()


def test_nothing_found_says_how_to_name_an_agent(tmp_path):
    ok, out = _connect(tmp_path, platform="linux")
    assert not ok and out.startswith("No supported agent was found.")


def test_an_editor_or_a_same_name_command_alone_finds_no_agent(tmp_path):
    (tmp_path / "Applications/Visual Studio Code.app").mkdir(parents=True)
    (tmp_path / ".local/bin").mkdir(parents=True)
    (tmp_path / ".local/bin/goose").write_text("")
    ok, out = _connect(tmp_path, which=_which("code", "goose"))
    assert not ok and out.startswith("No supported agent was found.")


@pytest.mark.parametrize(
    "platform,command,folder,name",
    [
        ("linux", None, ".grok", "cursor"),
        ("linux", "copilot", None, "copilot"),
        ("linux", None, ".vscode/extensions/github.copilot-chat-0.30.0", "copilot"),
        ("darwin", None, ".vscode-insiders/extensions/github.copilot-chat-0.31.0", "copilot"),
        ("win32", "kiro", None, "kiro"),
        ("linux", None, ".config/goose", "goose"),
        ("linux", "claude-desktop", None, "claude-desktop"),
    ],
)
def test_each_agent_is_found_by_its_own_traces(tmp_path, platform, command, folder, name):
    if folder:
        (tmp_path / folder).mkdir(parents=True)
    m = catalog.Machine(tmp_path, {}, platform, _which(command), tmp_path / "Applications")
    assert catalog.found_agents(m) == [name]


def test_a_redirected_cline_settings_file_finds_cline(tmp_path):
    settings = tmp_path / "custom/cline.json"
    settings.parent.mkdir()
    settings.write_text("{}")
    environ = {"CLINE_MCP_SETTINGS_PATH": str(settings)}
    assert catalog.found_agents(catalog.Machine(tmp_path, environ, "linux", _which())) == ["cline"]


@pytest.mark.skipif(os.name == "nt", reason="POSIX execute bits")
@pytest.mark.parametrize("folder", ["Applications", "system"])
def test_codex_bundled_in_either_applications_folder_is_found(tmp_path, folder):
    bundled = tmp_path / folder / catalog.CODEX_BUNDLE
    bundled.parent.mkdir(parents=True)
    bundled.write_text("")
    bundled.chmod(0o700)
    m = catalog.Machine(tmp_path, {}, "darwin", _which(), tmp_path / "system")
    assert catalog.host_command(m, "codex") == str(bundled)
    assert catalog.found_agents(m) == ["codex"]


def test_setup_only_registers_the_agent_server(tmp_path):
    ok, out = _connect(tmp_path, list(NAMES), print_only=True)
    assert ok, out
    assert "kite-mcp" not in out
    assert out.count("--agent") == len(NAMES)


def test_print_changes_nothing_and_reads_as_manual_steps(tmp_path):
    ok, out = _connect(tmp_path, ["claude", "cursor", "goose"], print_only=True)
    assert ok and not any(tmp_path.iterdir())
    lines = out.splitlines()
    assert lines[0].startswith(f"claude mcp add --scope user kite_memory -- {KITE} mcp --agent ")
    assert f"claude plugin marketplace add {MARKETPLACE}" in out
    assert "# Cursor: in ~/.cursor/mcp.json, under mcpServers" in lines
    assert "# Goose: in ~/.config/goose/config.yaml, under extensions" in lines
    assert "kite_memory:" in lines


def test_print_names_the_host_command_and_every_file_setup_writes(tmp_path):
    codex = tmp_path / "apps" / "codex"
    environ = {"KITE_CODEX": str(codex)}
    ok, out = _connect(tmp_path, ["codex", "copilot"], print_only=True, environ=environ)
    assert ok and not any(tmp_path.iterdir())
    lines = out.splitlines()
    assert lines[0] == f"{codex} mcp add kite_memory -- {KITE} mcp --agent codex"
    recorded = tmp_path / ".local/share/kite/kite.json"
    assert f'# then write {{"kite": {json.dumps(str(KITE))}}} to {recorded}' in lines
    assert (
        f"{codex} plugin marketplace add {MARKETPLACE}"
        f"  # unless the listed memoket marketplace comes from {MARKETPLACE}"
    ) in lines
    copilot = tmp_path / ".copilot/skills" / agents.SKILL
    assert f"# then copy the kite-memory skill to {copilot}" in lines
    assert f"# and to {tmp_path / '.agents/skills' / agents.SKILL}" in lines


def test_print_goes_on_past_an_agent_it_cannot_plan_and_then_fails(tmp_path):
    environ = {"CODEX_HOME": "profile", "CLINE_DIR": "cline"}
    names = ["claude", "codex", "cline", "cursor"]
    ok, out = _connect(tmp_path, names, print_only=True, environ=environ)
    lines = out.splitlines()
    assert not ok and not any(tmp_path.iterdir())
    assert lines[0].startswith("claude mcp add --scope user kite_memory -- ")
    assert "# Codex: CODEX_HOME is not an absolute path; set it to the full folder path" in lines
    assert "# Cline: CLINE_DIR is not an absolute path (cline); make it one or unset it" in lines
    assert "# Cursor: in ~/.cursor/mcp.json, under mcpServers" in lines
    assert not any(line.startswith("codex ") for line in lines)


@pytest.mark.parametrize(
    "name,label,file",
    [
        ("opencode", "OpenCode", ".config/opencode/opencode.json"),
        ("gemini", "Gemini CLI", ".gemini/settings.json"),
    ],
)
def test_print_names_a_settings_file_it_cannot_read_instead_of_a_plan_and_fails(
    tmp_path, name, label, file
):
    path = tmp_path / file
    path.parent.mkdir(parents=True)
    calendar = {"type": "local", "command": ["fictional-calendar"]}
    typo = json.dumps({"mcp": {"servers": {"calendar": calendar}}}, indent=2)[:-1]
    path.write_text(typo)
    ok, out = _connect(tmp_path, [name, "cursor"], print_only=True)
    lines = out.splitlines()
    assert not ok and path.read_text() == typo
    shown = f"~/{file}"
    refused = [line for line in lines if line.startswith(f"# {label}: ")]
    assert len(refused) == 1 and refused[0].startswith(f"# {label}: could not read {shown} (")
    assert refused[0].endswith(f"); fix it, then run kite setup {name}")
    assert not any(line.startswith(f"# {label}: in ") for line in lines)
    assert "# Cursor: in ~/.cursor/mcp.json, under mcpServers" in lines
    assert not _connect(tmp_path, [name])[0] and path.read_text() == typo


def test_print_names_a_skill_path_once_when_an_agents_folder_is_the_shared_one(tmp_path):
    environ = {"COPILOT_HOME": str(tmp_path / ".agents")}
    ok, out = _connect(tmp_path, ["copilot"], print_only=True, environ=environ)
    shared = tmp_path / ".agents/skills" / agents.SKILL
    assert ok and out.count(str(shared)) == 1
    assert f"# then copy the kite-memory skill to {shared}" in out.splitlines()


def test_the_cli_refuses_an_unknown_agent(capsys):
    assert main(["setup", "vim"]) == 2
    error = capsys.readouterr().err
    assert "unknown agent vim" in error
    assert error.endswith(
        "; for Muse for Mac, run kite setup muse; for Grok Bot, run kite setup grok-bot\n"
    )


def _connector(shown: str) -> tuple[str, str, list[str]]:
    """The name, command and arguments in the message for Grok Bot."""
    message = shown.split("\n\n")[1].splitlines()
    name, command = (line.partition(": ")[2] for line in message[1:3])
    return name, command, message[4:]


def test_grok_bot_gets_a_read_only_connector_to_paste(tmp_path, capsys, monkeypatch):
    project = tmp_path / "记忆 & harbor's demo"
    (project / ".git").mkdir(parents=True)
    (project / "src").mkdir()
    kite = tmp_path / "Program Files" / "kite.exe"
    location = {"KITE_HOME": str(tmp_path / "kite home"), "KITE_MEMORY": str(tmp_path / "m.db")}
    agents.print_grok_bot_connector(project / "src", executable=kite, environ=location)
    name, command, arguments = _connector(capsys.readouterr().out)
    assert (name, command) == ("kite-harbor-s-demo", str(kite))
    args = _parser().parse_args(arguments)
    assert (args.agent, args.project, args.read_only) == ("grok-bot", str(project.resolve()), True)
    assert (str(args.home), str(args.memory)) == (location["KITE_HOME"], location["KITE_MEMORY"])

    monkeypatch.chdir(project)
    assert main(["setup", "grok-bot"]) == 0
    assert "--read-only" in _connector(capsys.readouterr().out)[2]


def test_grok_bot_opens_the_project_that_setup_found(tmp_path, capsys):
    """A checkout keeps its Git folder inside another repository."""
    outer, checkout = tmp_path / "outer", tmp_path / "checkout"
    (outer / ".git").mkdir(parents=True)
    checkout.mkdir()
    subprocess.run(
        ["git", "init", "-q", "--separate-git-dir", outer / "checkout.git", checkout], check=True
    )
    agents.print_grok_bot_connector(checkout, executable=KITE, environ={})
    folder = _parser().parse_args(_connector(capsys.readouterr().out)[2]).project
    assert find_project(folder) == find_project(checkout)


def test_grok_bot_needs_a_project_and_is_set_up_on_its_own(tmp_path, capsys, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    monkeypatch.chdir(tmp_path)
    assert main(["setup", "grok-bot"]) == 1
    shown = capsys.readouterr()
    assert not shown.out and "in the folder of the project to share" in shown.err
    for extra in (["codex"], ["--share", "."], ["--off"]):
        with pytest.raises(SystemExit):
            main(["setup", "grok-bot", *extra])


@pytest.mark.skipif(sys.platform == "win32", reason="Windows does not allow these names")
@pytest.mark.parametrize("name", ["shop\n--project=other", "shop "])
def test_grok_bot_gets_no_folder_that_a_paste_would_change(name, tmp_path, capsys):
    (tmp_path / name).mkdir()
    with pytest.raises(agents.SetupError, match="cannot be pasted"):
        agents.print_grok_bot_connector(tmp_path / name, executable=KITE, environ={})
    assert not capsys.readouterr().out


def test_grok_bot_waits_for_the_mcp_extra(tmp_path, capsys, monkeypatch):
    monkeypatch.setattr(agents, "_mcp_missing", lambda: True)
    monkeypatch.chdir(tmp_path)
    assert main(["setup", "grok-bot"]) == 1
    shown = capsys.readouterr()
    assert not shown.out and "then kite setup grok-bot again" in shown.err


def test_every_agent_name_is_unique_and_listed():
    assert len(NAMES) == len(set(NAMES)) == 14


def test_windows_setup_quotes_only_the_powershell_preview(tmp_path, monkeypatch):
    monkeypatch.setattr(sys, "platform", "win32")
    kite = Path(r"C:\Émilie's %USERPROFILE% & ^\kite.exe")
    location = tmp_path / "记忆's %PATH% & ^"
    options = dict(
        executable=kite,
        platform="win32",
        environ={"KITE_HOME": str(location), "KITE_CODEX": str(location / "codex.exe")},
        home=tmp_path,
        which=lambda name: None,
    )
    out = io.StringIO()
    assert connect(["codex"], print_only=True, out=out, **options)
    first = out.getvalue().splitlines()[0]
    assert first.startswith("& '") and "记忆''s %PATH% & ^" in first
    assert r"'C:\Émilie''s %USERPROFILE% & ^\kite.exe' mcp" in first

    out = io.StringIO()
    with windows_environment(monkeypatch):
        assert connect(["cursor", "goose"], out=out, **options), out.getvalue()
    cursor = json.loads((tmp_path / ".cursor/mcp.json").read_text("utf-8"))
    entry = cursor["mcpServers"]["kite_memory"]
    assert entry["command"] == str(kite)
    assert entry["args"] == [
        "mcp",
        "--agent",
        "cursor",
        "--home",
        str(location),
        "--project",
        "${workspaceFolder}",
    ]
    yaml = (tmp_path / "AppData/Roaming/Block/goose/config/config.yaml").read_text("utf-8")
    assert json.loads(yaml.split("cmd: ", 1)[1].splitlines()[0]) == str(kite)
    assert json.loads(yaml.split("args: ", 1)[1].splitlines()[0])[-1] == str(location)
