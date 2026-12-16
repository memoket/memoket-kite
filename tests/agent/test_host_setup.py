"""Host registration, skill installation and recovery through the host CLI."""

from __future__ import annotations

import base64
import io
import json
import os
import shlex
import subprocess
import sys
from pathlib import Path

import pytest

import memoket_kite
from memoket_kite import _platform, _process
from memoket_kite.agent.hosts import agents, catalog, configfile
from memoket_kite.agent.hosts import setup as host_setup
from memoket_kite.agent.hosts.setup import SetupError, setup
from memoket_kite.errors import ConfigurationError
from tests.fake_windows import sharing_violation, windows_environment

pytestmark = pytest.mark.usefixtures("verify_windows_teardown")

KITE = Path("/opt/tools/kite-env/bin/kite")


class FakeHost:
    def __init__(self, scopes=(), fails: str | None = None, missing: str | None = None):
        self.entries = {scope: ("/bin/old-kite", "mcp") for scope in scopes}
        self.fails = fails
        self.missing = missing
        self.status: str | None = None
        self.calls: list[tuple[str, ...]] = []

    def __call__(self, arguments):
        self.calls.append(tuple(arguments))
        host, _, action, *_ = arguments
        scope = arguments[arguments.index("--scope") + 1] if "--scope" in arguments else "user"
        output = ""
        if action == self.fails:
            return subprocess.CompletedProcess(arguments, 1, "", "host said no")
        if action == "get":
            if not self.entries:
                missing = f"No MCP server named '{self.missing or 'kite_memory'}' found."
                return subprocess.CompletedProcess(arguments, 1, "", missing)
            active = next(s for s in ("local", "project", "user") if s in self.entries)
            command, *args = self.entries[active]
            if host == "codex":
                output = json.dumps(
                    {
                        "name": "kite_memory",
                        "enabled": True,
                        "transport": {"type": "stdio", "command": command, "args": args},
                    }
                )
            else:
                status = f"  Status: {self.status}\n" if self.status else ""
                output = (
                    f"kite_memory:\n  Scope: {active.title()} config (description)\n{status}"
                    f"  Type: stdio\n  Command: {command}\n  Args: {' '.join(args)}\n"
                )
        elif action == "remove":
            if scope not in self.entries:
                return subprocess.CompletedProcess(arguments, 1, "", f"no server at {scope} scope")
            del self.entries[scope]
        elif action == "add":
            if scope in self.entries:
                return subprocess.CompletedProcess(arguments, 1, "", "already registered")
            self.entries[scope] = tuple(arguments[arguments.index("--") + 1 :])
        return subprocess.CompletedProcess(arguments, 0, output, "")


def _setup(host: str, tmp_path: Path, runner=None, environ=None, **options) -> str:
    out = io.StringIO()
    setup(
        host,
        executable=KITE,
        environ=environ or {},
        home=tmp_path / "home",
        runner=runner or FakeHost(),
        out=out,
        **options,
    )
    return out.getvalue()


@pytest.mark.parametrize(
    "host,config_var,registration",
    [
        ("claude", "CLAUDE_CONFIG_DIR", "claude mcp add --scope user kite_memory"),
        ("codex", "CODEX_HOME", "codex mcp add kite_memory"),
    ],
)
def test_print_uses_host_and_memory_locations_without_installing(
    tmp_path, host, config_var, registration
):
    runner = FakeHost()
    config = tmp_path / "config"
    environ = {
        config_var: str(config),
        "KITE_HOME": str(tmp_path / "kite-home"),
        "KITE_MEMORY": str(tmp_path / "memory.xml"),
    }
    command, copy = _setup(host, tmp_path, runner, environ, print_only=True).splitlines()
    assert command.startswith(f"{registration} -- {KITE} mcp --agent ")
    assert command.endswith(
        host_setup.host_command_line(
            ["--home", environ["KITE_HOME"], "--memory", environ["KITE_MEMORY"]]
        )
    )
    folder = config if host == "claude" else tmp_path / "home/.agents"
    assert copy == f"# then copy the kite-memory skill to {folder / 'skills/kite-memory/SKILL.md'}"
    assert not runner.calls and not config.exists() and not Path(environ["KITE_HOME"]).exists()


@pytest.mark.parametrize("host", ["claude", "codex"])
@pytest.mark.parametrize("kite_home", [None, "kite"])
def test_setup_records_the_kite_command_where_the_plugins_look_for_it(tmp_path, host, kite_home):
    environ = {"KITE_HOME": str(tmp_path / kite_home)} if kite_home else {}
    out = _setup(host, tmp_path, environ=environ)
    folder = tmp_path / kite_home if kite_home else tmp_path / "home/.local/share/kite"
    recorded = json.loads((folder / "kite.json").read_text("utf-8"))
    assert recorded == {"kite": str(KITE), "version": memoket_kite.__version__}
    assert out.splitlines()[-1] == f"Recorded the kite command in {folder / 'kite.json'}"
    assert sorted(path.name for path in folder.iterdir()) == ["kite.json"]


def test_a_failed_registration_records_no_kite_command(tmp_path):
    with pytest.raises(SetupError, match="host said no"):
        _setup("codex", tmp_path, FakeHost(fails="add"))
    assert not (tmp_path / "home/.local/share/kite").exists()


def test_setup_registers_with_the_host_command_and_installs_the_skill(tmp_path):
    runner = FakeHost()
    _setup("codex", tmp_path, runner)
    assert runner.calls == [
        ("codex", "mcp", "get", "kite_memory", "--json"),
        ("codex", "mcp", "add", "kite_memory", "--", str(KITE), "mcp", "--agent", "codex"),
        ("codex", "mcp", "get", "kite_memory", "--json"),
    ]
    skill = tmp_path / "home/.agents/skills/kite-memory/SKILL.md"
    assert skill.read_text("utf-8").startswith("---\nname: kite-memory\n")
    assert not (tmp_path / "home/.codex").exists()


def test_an_existing_server_is_kept_unless_forced(tmp_path):
    runner = FakeHost(scopes=("user",))
    with pytest.raises(SetupError, match="already has an MCP server named kite_memory"):
        _setup("claude", tmp_path, runner)
    assert [call[2] for call in runner.calls] == ["get"]

    _setup("claude", tmp_path, runner, force=True)
    assert [call[2:4] for call in runner.calls[1:]] == [
        ("get", "kite_memory"),
        ("remove", "--scope"),
        ("add", "--scope"),
        ("get", "kite_memory"),
    ]


@pytest.mark.parametrize("host", ["claude", "codex"])
def test_setup_again_with_the_same_registration_refreshes_the_skill_and_kite_json(tmp_path, host):
    runner = FakeHost()
    _setup(host, tmp_path, runner)
    skill = (
        tmp_path / f"home/.{'claude' if host == 'claude' else 'agents'}/skills/kite-memory/SKILL.md"
    )
    recorded = tmp_path / "home/.local/share/kite/kite.json"
    skill.unlink()
    recorded.unlink()
    del runner.calls[:]
    out = _setup(host, tmp_path, runner)
    assert out.splitlines() == [
        f"kite_memory is already set up with {host}.",
        f"Refreshed the skill at {skill}",
        f"Recorded the kite command in {recorded}",
    ]
    assert [call[2] for call in runner.calls] == ["get"]
    assert skill.read_text("utf-8").startswith("---\nname: kite-memory\n")
    assert json.loads(recorded.read_text("utf-8"))["kite"] == str(KITE)
    assert sorted(path.name for path in skill.parent.iterdir()) == ["SKILL.md"]


def test_a_matching_registration_still_keeps_a_changed_skill_unless_forced(tmp_path):
    runner = FakeHost()
    _setup("codex", tmp_path, runner)
    skill = tmp_path / "home/.agents/skills/kite-memory/SKILL.md"
    skill.write_text("my own notes", "utf-8")
    with pytest.raises(SetupError, match="differs from KITE's skill"):
        _setup("codex", tmp_path, runner)
    assert skill.read_text("utf-8") == "my own notes"
    del runner.calls[:]
    assert "already set up" in _setup("codex", tmp_path, runner, force=True)
    assert [call[2] for call in runner.calls] == ["get"]
    assert skill.read_text("utf-8").startswith("---\nname: kite-memory\n")


def test_a_host_that_cannot_say_whether_the_server_exists_is_left_unchanged(tmp_path):
    def broken(arguments):
        calls.append(arguments[2])
        return subprocess.CompletedProcess(arguments, 2, stdout="", stderr="config.toml is invalid")

    calls: list[str] = []
    message = r"could not tell .*\(exit 2: config.toml is invalid\); nothing was changed"
    with pytest.raises(SetupError, match=message):
        _setup("codex", tmp_path, broken)
    assert calls == ["get"]
    assert not (tmp_path / "home/.agents/skills/kite-memory/SKILL.md").exists()


@pytest.mark.parametrize("previous", [b"my own notes", bytes([255])])
def test_a_changed_skill_file_is_kept_unless_forced(tmp_path, previous):
    skill = tmp_path / "home/.claude/skills/kite-memory/SKILL.md"
    skill.parent.mkdir(parents=True)
    skill.write_bytes(previous)
    with pytest.raises(SetupError, match="differs from KITE's skill"):
        _setup("claude", tmp_path)
    _setup("claude", tmp_path, force=True)
    assert skill.read_text("utf-8").startswith("---\nname: kite-memory\n")


def test_a_failed_registration_installs_no_skill(tmp_path):
    with pytest.raises(SetupError, match="host said no") as failed:
        _setup("claude", tmp_path, FakeHost(fails="add"))
    assert "to finish" not in str(failed.value)
    skill = tmp_path / "home/.claude/skills/kite-memory/SKILL.md"
    assert list(skill.parent.iterdir()) == []


@pytest.mark.parametrize(
    "name", ["kite_memory_old", "other-memory", "KITE_MEMORY", "Kite_Memory", "kite_memory.old"]
)
def test_a_missing_reply_about_another_server_changes_nothing(tmp_path, name):
    runner = FakeHost(missing=name)
    with pytest.raises(SetupError, match="could not tell .*nothing was changed"):
        _setup("codex", tmp_path, runner)
    assert [call[2] for call in runner.calls] == ["get"]


@pytest.mark.skipif(
    sys.platform == "win32" or os.geteuid() == 0, reason="POSIX modes that bind the user"
)
def test_a_skill_folder_that_cannot_be_written_stops_setup_before_registering(tmp_path):
    skill = tmp_path / "home/.claude/skills/kite-memory/SKILL.md"
    skill.parent.mkdir(parents=True)
    skill.parent.chmod(0o500)
    runner = FakeHost()
    try:
        with pytest.raises(SetupError, match="cannot write the skill .*nothing was registered"):
            _setup("claude", tmp_path, runner)
    finally:
        skill.parent.chmod(0o700)
    assert [call[2] for call in runner.calls] == ["get"]


def test_a_replacement_that_fails_to_register_gives_the_whole_setup_again(tmp_path):
    skill = tmp_path / "home/.claude/skills/kite-memory/SKILL.md"
    skill.parent.mkdir(parents=True)
    skill.write_text("an outdated skill", "utf-8")
    with pytest.raises(SetupError) as failed:
        _setup("claude", tmp_path, FakeHost(scopes=("user",), fails="add"), force=True)
    assert str(failed.value).endswith(
        "the old kite_memory was removed, so to finish, run: kite setup claude --force"
    )
    assert skill.read_text("utf-8") == "an outdated skill"
    # What the message says to run sets up the server and the skill both.
    runner = FakeHost()
    _setup("claude", tmp_path, runner, force=True)
    assert [call[2] for call in runner.calls] == ["get", "add", "get"]
    assert skill.read_text("utf-8").startswith("---\nname: kite-memory\n")


def test_a_replacement_whose_removal_fails_gives_the_whole_setup_again(tmp_path):
    with pytest.raises(SetupError) as failed:
        _setup("codex", tmp_path, FakeHost(scopes=("user",), fails="remove"), force=True)
    assert str(failed.value).endswith("to try again, run: kite setup codex --force")


def _refuse_install(staged, target, before, *, ours):
    raise PermissionError("read-only")


def test_a_skill_that_cannot_be_installed_after_registering_gives_the_whole_setup_again(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(host_setup, "publish_copy", _refuse_install)
    with pytest.raises(SetupError) as failed:
        _setup("codex", tmp_path, FakeHost())
    assert "registered kite_memory with codex, but could not install the skill" in str(failed.value)
    assert str(failed.value).endswith("to finish, run: kite setup codex --force")
    skill = tmp_path / "home/.agents/skills/kite-memory/SKILL.md"
    assert list(skill.parent.iterdir()) == []


def test_a_relative_kite_home_is_refused(tmp_path):
    runner = FakeHost()
    with pytest.raises(ConfigurationError, match="KITE_HOME is the relative path 'kite-home'"):
        _setup("codex", tmp_path, runner, environ={"KITE_HOME": "kite-home"}, print_only=True)
    assert runner.calls == []


def test_a_missing_host_command_is_named(tmp_path):
    def absent(arguments):
        raise FileNotFoundError(arguments[0])

    with pytest.raises(SetupError, match="codex is not installed or not on PATH"):
        _setup("codex", tmp_path, absent)


@pytest.mark.parametrize("scope", ["local", "project"])
def test_a_shadowing_scope_names_the_command_that_clears_it(tmp_path, scope):
    runner = FakeHost(scopes=(scope,))
    with pytest.raises(SetupError) as failed:
        _setup("claude", tmp_path, runner)
    removal = f"claude mcp remove --scope {scope} kite_memory"
    assert f"{scope} scope" in str(failed.value) and removal in str(failed.value)
    assert [call[2] for call in runner.calls] == ["get"]
    assert runner(shlex.split(removal)).returncode == 0
    assert "Registered kite_memory" in _setup("claude", tmp_path, runner)


@pytest.mark.parametrize("scopes", [("local",), ("project",), ("local", "project", "user")])
def test_force_removes_each_shadowing_scope_and_verifies_the_user_entry(tmp_path, scopes):
    runner = FakeHost(scopes=scopes)
    assert "Registered kite_memory" in _setup("claude", tmp_path, runner, force=True)
    assert [call[4] for call in runner.calls if call[2] == "remove"] == list(scopes)
    assert runner.entries == {
        "user": (str(KITE), "mcp", "--agent", "claude-code", "--project-env", "CLAUDE_PROJECT_DIR")
    }
    assert runner.calls[-1] == ("claude", "mcp", "get", "kite_memory")


@pytest.mark.parametrize("host", ["claude", "codex"])
@pytest.mark.parametrize("mismatch", ["command", "args", "absent"])
def test_setup_refuses_a_different_server_after_the_host_accepted_the_registration(
    tmp_path, host, mismatch
):
    runner = FakeHost()

    def changed(arguments):
        result = runner(arguments)
        if arguments[2] == "add":
            command, *args = runner.entries.pop("user")
            if mismatch == "command":
                runner.entries["user"] = ("/bin/another-kite", *args)
            elif mismatch == "args":
                runner.entries["user"] = (command, *args, "--unexpected")
        return result

    with pytest.raises(SetupError, match=f"to finish, run: kite setup {host} --force"):
        _setup(host, tmp_path, changed)
    assert not (tmp_path / f"home/.{host}/skills/kite-memory/SKILL.md").exists()


def test_setup_flags_a_new_shadow_even_if_its_command_and_args_match(tmp_path):
    runner = FakeHost()

    def changed(arguments):
        result = runner(arguments)
        if arguments[2] == "add":
            runner.entries["local"] = runner.entries["user"]
        return result

    with pytest.raises(SetupError, match="claude mcp remove --scope local kite_memory"):
        _setup("claude", tmp_path, changed)


def test_codex_checks_each_argument_even_when_the_display_text_matches(tmp_path):
    runner = FakeHost()

    def changed(arguments):
        result = runner(arguments)
        if arguments[2] == "add":
            command, *args = runner.entries["user"]
            runner.entries["user"] = (command, " ".join(args))
        return result

    with pytest.raises(SetupError, match="to finish, run: kite setup codex --force"):
        _setup("codex", tmp_path, changed)


def test_identical_skill_text_with_crlf_can_be_installed_without_force(tmp_path):
    _setup("claude", tmp_path)
    skill = tmp_path / "home/.claude/skills/kite-memory/SKILL.md"
    original = skill.read_text(encoding="utf-8")
    skill.write_bytes(original.replace("\n", "\r\n").encode("utf-8"))
    _setup("claude", tmp_path)
    assert skill.read_text(encoding="utf-8") == original


@pytest.mark.parametrize("host", ["claude", "codex"])
def test_staging_cleanup_preserves_the_error_and_recovery_command(tmp_path, monkeypatch, host):
    cleanup = []

    def refuse_cleanup(path):
        cleanup.append(path)
        raise PermissionError("cleanup failed")

    monkeypatch.setattr(host_setup, "publish_copy", _refuse_install)
    monkeypatch.setattr(host_setup, "remove_own_file", refuse_cleanup)
    with pytest.raises(
        SetupError, match=f"could not install the skill.*read-only.*kite setup {host} --force"
    ):
        _setup(host, tmp_path)
    assert len(cleanup) == 1 and cleanup[0].suffix == ".staged"


@pytest.mark.parametrize("host", ["claude", "codex"])
def test_a_successful_lookup_naming_another_server_changes_nothing(tmp_path, host):
    runner = FakeHost(scopes=("user",))

    def wrong_name(arguments):
        result = runner(arguments)
        result.stdout = result.stdout.replace("kite_memory", "another_server")
        return result

    with pytest.raises(SetupError, match="could not read .*nothing was changed"):
        _setup(host, tmp_path, wrong_name, force=True)
    assert [call[2] for call in runner.calls] == ["get"]


@pytest.mark.parametrize("again", [False, True])
def test_codex_moves_an_unedited_skill_to_the_shared_folder_and_keeps_an_edited_one(
    tmp_path, again
):
    runner = FakeHost()
    if again:
        _setup("codex", tmp_path, runner)
    legacy = tmp_path / "home/.codex/skills/kite-memory/SKILL.md"
    legacy.parent.mkdir(parents=True)
    legacy.write_text(host_setup.skill_text().replace("\n", "\r\n"), "utf-8", newline="")
    assert "Warning" not in _setup("codex", tmp_path, runner)
    assert not legacy.parent.exists()
    shared = tmp_path / "home/.agents/skills/kite-memory/SKILL.md"
    assert shared.exists()
    legacy.parent.mkdir()
    legacy.write_text("my own notes", "utf-8")
    warning = (
        "Warning: Codex will list two kite-memory skills; "
        f"merge your edits from {legacy} into {shared} and remove {legacy}"
    )
    assert _setup("codex", tmp_path, runner).splitlines()[-1] == warning
    assert _setup("codex", tmp_path, runner, force=True).splitlines()[-1] == warning
    assert legacy.read_text("utf-8") == "my own notes"


def test_codex_keeps_the_skill_it_installed_when_its_home_is_the_shared_folder(tmp_path):
    runner = FakeHost()
    environ = {"CODEX_HOME": str(tmp_path / "home/.agents")}
    shared = tmp_path / "home/.agents/skills/kite-memory/SKILL.md"
    for _ in range(2):
        assert "Warning" not in _setup("codex", tmp_path, runner, environ)
        assert shared.read_text("utf-8") == host_setup.skill_text()


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need extra rights on Windows")
def test_codex_keeps_the_shared_skill_when_the_old_skills_folder_links_to_it(tmp_path):
    shared = tmp_path / "home/.agents/skills"
    shared.mkdir(parents=True)
    (tmp_path / "home/.codex").mkdir()
    (tmp_path / "home/.codex/skills").symlink_to(shared, target_is_directory=True)
    assert "Warning" not in _setup("codex", tmp_path)
    assert (shared / "kite-memory/SKILL.md").read_text("utf-8") == host_setup.skill_text()


def _left_behind_a_link(legacy: Path) -> str:
    return (
        f"Warning: Codex will list two kite-memory skills; KITE left {legacy} because it is "
        "reached through a link; if you do not need it, delete it at its source"
    )


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need extra rights on Windows")
def test_codex_never_deletes_an_old_skill_through_a_link_and_points_to_its_source(tmp_path):
    source = tmp_path / "dotfiles/kite-memory/SKILL.md"
    source.parent.mkdir(parents=True)
    source.write_text(host_setup.skill_text(), "utf-8")
    legacy = tmp_path / "home/.codex/skills/kite-memory"
    legacy.parent.mkdir(parents=True)
    legacy.symlink_to(source.parent, target_is_directory=True)
    out = _setup("codex", tmp_path)
    assert source.read_text("utf-8") == host_setup.skill_text() and legacy.is_symlink()
    assert out.splitlines()[-1] == _left_behind_a_link(legacy / "SKILL.md")


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need extra rights on Windows")
def test_codex_never_deletes_an_old_skill_through_a_link_above_its_home(tmp_path):
    profiles = tmp_path / "home/fictional-profiles"
    source = profiles / "codex/skills/kite-memory/SKILL.md"
    source.parent.mkdir(parents=True)
    source.write_text(host_setup.skill_text(), "utf-8")
    (tmp_path / "home/current").symlink_to(profiles, target_is_directory=True)
    environ = {"CODEX_HOME": str(tmp_path / "home/current/codex")}
    out = _setup("codex", tmp_path, environ=environ)
    assert source.read_text("utf-8") == host_setup.skill_text()
    legacy = tmp_path / "home/current/codex/skills/kite-memory/SKILL.md"
    assert out.splitlines()[-1] == _left_behind_a_link(legacy)


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need extra rights on Windows")
def test_a_link_at_the_home_folder_itself_does_not_stop_codex_retiring_an_old_skill(tmp_path):
    (tmp_path / "real-home").mkdir()
    (tmp_path / "home").symlink_to(tmp_path / "real-home", target_is_directory=True)
    legacy = tmp_path / "home/.codex/skills/kite-memory/SKILL.md"
    legacy.parent.mkdir(parents=True)
    legacy.write_text(host_setup.skill_text(), "utf-8")
    assert "Warning" not in _setup("codex", tmp_path)
    assert not legacy.exists()
    shared = tmp_path / "home/.agents/skills/kite-memory/SKILL.md"
    assert shared.read_text("utf-8") == host_setup.skill_text()


def test_codex_keeps_the_shared_skill_when_its_home_spells_the_shared_folder_differently(
    tmp_path, monkeypatch
):
    shared = tmp_path / "home/.agents/skills/kite-memory/SKILL.md"
    alias = tmp_path / "home/.AGENTS/skills/kite-memory/SKILL.md"
    shared.parent.mkdir(parents=True)
    if not alias.parent.exists():
        # A case-sensitive volume keeps the spellings apart, so stand in for one that does not.
        alias.parent.mkdir(parents=True)
        alias.write_text(host_setup.skill_text(), "utf-8")
        samefile = os.path.samefile
        monkeypatch.setattr(
            os.path,
            "samefile",
            lambda a, b: {Path(a), Path(b)} == {alias.parent, shared.parent} or samefile(a, b),
        )
    environ = {"CODEX_HOME": str(tmp_path / "home/.AGENTS")}
    runner = FakeHost()
    for _ in range(2):
        assert "Warning" not in _setup("codex", tmp_path, runner, environ)
        assert shared.read_text("utf-8") == alias.read_text("utf-8") == host_setup.skill_text()


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks and POSIX modes")
@pytest.mark.parametrize("again", [False, True])
def test_setup_leaves_an_identical_skill_and_kite_json_in_place(tmp_path, again):
    runner = FakeHost()
    _setup("claude", tmp_path, runner)
    skill = tmp_path / "home/.claude/skills/kite-memory/SKILL.md"
    source = tmp_path / "dotfiles/SKILL.md"
    source.parent.mkdir()
    source.write_bytes(host_setup.skill_text().replace("\n", "\r\n").encode())
    source.chmod(0o600)
    skill.unlink()
    skill.symlink_to(source)
    recorded = tmp_path / "home/.local/share/kite/kite.json"
    before = recorded.stat()
    _setup("claude", tmp_path, runner if again else FakeHost())
    assert skill.is_symlink() and source.stat().st_mode & 0o777 == 0o600
    assert source.read_bytes() == host_setup.skill_text().replace("\n", "\r\n").encode()
    assert recorded.stat().st_ino == before.st_ino
    assert sorted(path.name for path in skill.parent.iterdir()) == ["SKILL.md"]


def test_installing_an_identical_skill_leaves_the_file_untouched(tmp_path):
    skill = tmp_path / "SKILL.md"
    skill.write_bytes(host_setup.skill_text().replace("\n", "\r\n").encode())
    before = skill.stat()
    host_setup.install_skill(skill, force=False)
    host_setup.install_skill(skill, force=True)
    assert skill.stat().st_ino == before.st_ino and b"\r\n" in skill.read_bytes()
    assert [path.name for path in tmp_path.iterdir()] == ["SKILL.md"]


def test_claude_reporting_that_the_server_fails_stops_setup_and_names_the_command(tmp_path):
    runner = FakeHost()
    _setup("claude", tmp_path, runner)
    runner.status = "Failed to connect"
    del runner.calls[:]
    by_hand = f"run {KITE} mcp --agent claude-code --project-env CLAUDE_PROJECT_DIR by hand"
    with pytest.raises(SetupError, match="Failed to connect") as failed:
        _setup("claude", tmp_path, runner)
    assert by_hand in str(failed.value)
    assert str(failed.value).endswith("then run kite setup claude --force")
    assert [call[2] for call in runner.calls] == ["get"]
    # Forcing registers the server again, and still fails while the host cannot start it.
    with pytest.raises(SetupError, match="to finish, run: kite setup claude --force") as failed:
        _setup("claude", tmp_path, runner, force=True)
    assert by_hand in str(failed.value)
    assert [call[2] for call in runner.calls[1:]] == ["get", "remove", "add", "get"]
    runner.status = "Connected"
    assert "already set up" in _setup("claude", tmp_path, runner)


def test_run_command_starts_the_host_in_the_given_folder(tmp_path):
    where = [sys.executable, "-c", "import os; print(os.getcwd())"]
    result = host_setup.run_command(where, cwd=tmp_path)
    assert Path(result.stdout.strip()).resolve() == tmp_path.resolve()


@pytest.mark.parametrize(
    "host,variable", [("claude", "CLAUDE_CONFIG_DIR"), ("codex", "CODEX_HOME")]
)
def test_a_relative_host_folder_is_refused_before_anything_changes(tmp_path, host, variable):
    runner = FakeHost()
    with pytest.raises(SetupError, match=f"{variable} is not an absolute path"):
        _setup(host, tmp_path, runner, {variable: "relative-folder"})
    assert not runner.calls and not Path("relative-folder").exists()


@pytest.mark.skipif(os.name == "nt", reason="POSIX hard links")
def test_an_unedited_codex_copy_hard_linked_to_the_shared_skill_is_still_retired(tmp_path):
    runner = FakeHost()
    _setup("codex", tmp_path, runner)
    shared = tmp_path / "home/.agents/skills/kite-memory/SKILL.md"
    legacy = tmp_path / "home/.codex/skills/kite-memory/SKILL.md"
    legacy.parent.mkdir(parents=True)
    os.link(shared, legacy)
    out = _setup("codex", tmp_path, runner)
    assert not legacy.exists() and shared.read_text("utf-8") == host_setup.skill_text()
    assert "Warning" not in out


@pytest.mark.skipif(os.name == "nt", reason="POSIX symlinks")
def test_an_edited_codex_copy_reached_through_a_link_is_edited_at_its_source(tmp_path):
    runner = FakeHost()
    source = tmp_path / "dotfiles/kite-memory"
    source.mkdir(parents=True)
    (source / "SKILL.md").write_text("my own notes", "utf-8")
    skills = tmp_path / "home/.codex/skills"
    skills.mkdir(parents=True)
    (skills / "kite-memory").symlink_to(source)
    out = _setup("codex", tmp_path, runner)
    assert (source / "SKILL.md").read_text("utf-8") == "my own notes"
    assert "and remove" in out and "at its source, since it is reached through a link" in out


@pytest.mark.parametrize("host", ["claude", "codex"])
@pytest.mark.parametrize("previous", [None, "an outdated skill"])
def test_a_skill_saved_while_the_host_registers_the_server_is_kept(tmp_path, host, previous):
    folder = ".claude" if host == "claude" else ".agents"
    skill = tmp_path / "home" / folder / "skills/kite-memory/SKILL.md"
    if previous is not None:
        skill.parent.mkdir(parents=True)
        skill.write_text(previous, "utf-8")
    runner = FakeHost()

    def saving(arguments):
        if arguments[2] == "add":
            skill.write_text("my own notes", "utf-8")
        return runner(arguments)

    with pytest.raises(SetupError) as failed:
        _setup(host, tmp_path, saving, force=previous is not None)
    assert str(failed.value) == (
        f"registered kite_memory with {host}, but {skill} changed while setup ran; "
        f"run kite setup {host} again"
    )
    assert skill.read_text("utf-8") == "my own notes"
    assert sorted(path.name for path in skill.parent.iterdir()) == ["SKILL.md"]
    assert not (tmp_path / "home/.local/share/kite").exists()
    # What the message says to run keeps the save and says why.
    with pytest.raises(SetupError, match="differs from KITE's skill"):
        _setup(host, tmp_path, runner)
    assert skill.read_text("utf-8") == "my own notes"


@pytest.mark.parametrize("again", [False, True])
def test_a_kite_json_saved_while_a_host_command_runs_is_kept(tmp_path, again):
    runner = FakeHost()
    if again:
        _setup("codex", tmp_path, runner)
    recorded = tmp_path / "home/.local/share/kite/kite.json"
    saved = json.dumps({"kite": "/opt/other-kite/bin/kite"}) + "\n"

    def saving(arguments):
        if arguments[2] == ("get" if again else "add"):
            recorded.parent.mkdir(parents=True, exist_ok=True)
            recorded.write_text(saved, "utf-8")
        return runner(arguments)

    with pytest.raises(SetupError) as failed:
        _setup("codex", tmp_path, saving)
    assert str(failed.value).endswith(
        f"{recorded} changed while setup ran; run kite setup codex again"
    )
    assert recorded.read_text("utf-8") == saved
    assert sorted(path.name for path in recorded.parent.iterdir()) == ["kite.json"]


@pytest.mark.parametrize(
    "layout",
    [
        "codex home",
        "shared profile",
        pytest.param(
            "linked skills",
            marks=pytest.mark.skipif(
                sys.platform == "win32", reason="symlinks need extra rights on Windows"
            ),
        ),
    ],
)
def test_codex_never_retires_the_skill_claude_code_reads(tmp_path, layout):
    home = tmp_path / "home"
    environ: dict[str, str] = {}
    if layout == "codex home":
        environ["CODEX_HOME"] = str(home / ".claude")
    elif layout == "shared profile":
        profile = tmp_path / "agent-profile"
        environ.update(CODEX_HOME=str(profile), CLAUDE_CONFIG_DIR=str(profile))
    else:
        (home / ".codex/skills").mkdir(parents=True)
        (home / ".claude").mkdir()
        (home / ".claude/skills").symlink_to(home / ".codex/skills", target_is_directory=True)
    _setup("claude", tmp_path, environ=environ)
    claude = Path(environ.get("CLAUDE_CONFIG_DIR", home / ".claude"))
    claude /= "skills/kite-memory/SKILL.md"
    runner = FakeHost()
    for _ in range(2):
        assert "Warning" not in _setup("codex", tmp_path, runner, environ)
        assert claude.read_text("utf-8") == host_setup.skill_text()
    shared = home / ".agents/skills/kite-memory/SKILL.md"
    assert shared.read_text("utf-8") == host_setup.skill_text()


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need extra rights on Windows")
@pytest.mark.parametrize("target", [".agents", ".claude"])
def test_an_old_codex_skill_linking_to_a_skill_an_agent_reads_stays_with_a_warning(
    tmp_path, target
):
    _setup("claude", tmp_path)
    runner = FakeHost()
    _setup("codex", tmp_path, runner)
    source = tmp_path / "home" / target / "skills/kite-memory/SKILL.md"
    legacy = tmp_path / "home/.codex/skills/kite-memory/SKILL.md"
    legacy.parent.mkdir(parents=True)
    legacy.symlink_to(source)
    warning = (
        f"Warning: Codex will list two kite-memory skills; the link at {legacy} can be removed"
    )
    assert _setup("codex", tmp_path, runner).splitlines()[-1] == warning
    assert _setup("codex", tmp_path, runner, force=True).splitlines()[-1] == warning
    assert legacy.is_symlink() and source.read_text("utf-8") == host_setup.skill_text()


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need extra rights on Windows")
@pytest.mark.parametrize("linking", [".agents", ".claude"])
def test_an_old_codex_skill_another_skill_links_to_stays(tmp_path, linking):
    legacy = tmp_path / "home/.codex/skills/kite-memory/SKILL.md"
    legacy.parent.mkdir(parents=True)
    legacy.write_text(host_setup.skill_text(), "utf-8")
    link = tmp_path / "home" / linking / "skills/kite-memory/SKILL.md"
    link.parent.mkdir(parents=True)
    link.symlink_to(legacy)
    assert "Warning" not in _setup("codex", tmp_path)
    assert link.read_text("utf-8") == legacy.read_text("utf-8") == host_setup.skill_text()


def test_kites_own_skill_saved_by_another_setup_meanwhile_is_no_edit(tmp_path):
    skill = tmp_path / "home/.claude/skills/kite-memory/SKILL.md"
    runner = FakeHost()

    def saving(arguments):
        if arguments[2] == "add":
            skill.parent.mkdir(parents=True, exist_ok=True)
            skill.write_text(host_setup.skill_text(), "utf-8")
        return runner(arguments)

    assert "Registered kite_memory with claude." in _setup("claude", tmp_path, saving)
    assert skill.read_text("utf-8") == host_setup.skill_text()


@pytest.mark.parametrize("filename", ["mcp.json", "SKILL.md", "kite.json", "kite-memory.zip"])
@pytest.mark.parametrize("existing", [False, True])
def test_windows_setup_keeps_a_save_during_a_sharing_delay(
    tmp_path, monkeypatch, filename, existing
):
    target = tmp_path / filename
    if existing:
        target.write_bytes(b"old")
    calls = []

    def blocked(source, dest):
        assert Path(dest) == target
        calls.append(dest)
        if len(calls) > 1:
            pytest.fail("setup retried over a concurrent save")
        raise sharing_violation(target)

    def save(_):
        before = target.stat() if existing else None
        target.write_bytes(b"saved while in use")
        if before:
            assert os.path.samestat(before, target.stat())

    with windows_environment(monkeypatch):
        with monkeypatch.context() as fault:
            fault.setattr(os, "replace" if existing else "rename", blocked)
            fault.setattr(_platform.time, "sleep", save)
            if filename == "mcp.json":
                with pytest.raises(configfile.ChangedMeanwhile):
                    configfile.write_atomically(target, "new", expected="old" if existing else "")
            else:
                with pytest.raises(SetupError, match="changed while setup ran"):
                    if filename == "SKILL.md":
                        host_setup.install_skill(target, force=True)
                    elif filename == "kite.json":
                        host_setup._record_command(target, str(KITE), "old" if existing else None)
                    else:
                        agents._write_skill_zip(target)
    assert calls == [target]
    assert target.read_bytes() == b"saved while in use"
    assert list(tmp_path.iterdir()) == [target]


def test_windows_setup_previews_the_same_batch_arguments_as_registration(tmp_path, monkeypatch):
    monkeypatch.setattr(sys, "platform", "win32")
    launcher = str(tmp_path / "Émilie's & ^" / "codex.cmd")
    machine = catalog.Machine(tmp_path, {}, "win32", lambda name: launcher)
    kite = Path(r"C:\A&B\%USERPROFILE%\kite.exe")
    registration, _, _, marketplace, install = agents._host_plan("codex", machine, kite)
    for line in (registration, marketplace, install):
        assert "System.Diagnostics.ProcessStartInfo" in line
        assert "$s.Arguments = '/d /v:off /s /c " in line
        assert "Émilie''s & ^" in line
        assert "EnvironmentVariables['_KITE_ARG_0']" in line
    assert f"EnvironmentVariables['_KITE_ARG_5'] = '{kite}'" in registration
    assert "EnvironmentVariables['_KITE_ARG_1'] = 'plugin'" in marketplace
    assert "EnvironmentVariables['_KITE_ARG_3'] = 'kite@memoket'" in install


@pytest.mark.skipif(sys.platform != "win32", reason="requires Windows command interpreters")
@pytest.mark.parametrize("shell", ["powershell.exe", "pwsh.exe"])
def test_windows_command_interpreters_keep_setup_paths_verbatim(tmp_path, monkeypatch, shell):
    if not _process.which(shell) and not os.environ.get("GITHUB_ACTIONS"):
        pytest.skip(f"{shell} is not installed")
    launcher = tmp_path / "Émilie's & %PATH% ^" / "codex.cmd"
    launcher.parent.mkdir()
    launcher.write_text('@echo off\n"%KITE_TEST_PYTHON%" "%~dp0echo.py" %*\n', encoding="ascii")
    launcher.with_name("echo.py").write_text(
        "import json, sys\nprint(json.dumps(sys.argv[1:]))\n", encoding="ascii"
    )
    monkeypatch.setenv("KITE_TEST_PYTHON", sys.executable)
    args = [
        "mcp",
        "add",
        "kite_memory",
        "--",
        r"C:\A&B\%USERPROFILE%\kite.exe",
        "mcp",
        "--agent",
        "codex",
        "--home",
        r"C:\Émilie's 记忆\^%PATH%!folder!",
    ]
    machine = catalog.Machine(tmp_path, {"KITE_HOME": args[-1]}, "win32", lambda _: str(launcher))
    preview = agents._host_plan("codex", machine, Path(args[4]))[0]

    def check_printed(line, expected):
        encoded = base64.b64encode(line.encode("utf-16le")).decode("ascii")
        result = host_setup.run_command(
            [shell, "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], cwd=tmp_path
        )
        assert result.returncode == 0, result.stderr
        assert json.loads(result.stdout) == expected

    check_printed(preview, args)
    args.extend(['say "hi"', r"a\"&b ^%PATH%!", "trailing slash\\", ""])
    result = host_setup.run_command([str(launcher), *args], cwd=tmp_path)
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == args

    native = [sys.executable, str(launcher.with_name("echo.py"))]
    check_printed(host_setup.host_command_line([*native, *args]), args)
    check_printed(host_setup.host_command_line([str(launcher), *args]), args)
    check_printed(host_setup.host_command_line([*native, *args[:-4]]), args[:-4])
