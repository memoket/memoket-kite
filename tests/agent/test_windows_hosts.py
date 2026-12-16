"""Windows host setup, command quoting and pipes."""

from __future__ import annotations

import io
import json
import os
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from memoket_kite import _platform as platform
from memoket_kite import _process, _terminal
from memoket_kite.agent.hosts import agents, catalog, configfile
from memoket_kite.agent.hosts import setup as host_setup
from memoket_kite.agent.hosts.shell import command_line
from tests.fake_windows import (
    FAKES,
    MOUNT_POINT,
    access_denied,
    sharing_violation,
    simulated,
)


@pytest.mark.parametrize(
    "words,line",
    [
        (["kite", "memory", "repair"], "kite memory repair"),
        (["kite", "--memory", "C:\\Users\\a b\\x.sqlite3"], "kite --memory 'C:\\Users\\a b\\x.sqlite3'"),
        (["kite", "it's"], "kite 'it''s'"),
        (["kite", "a\u2019b"], "kite 'a\u2019\u2019b'"),
        (["kite", "a&b", "a;b", "a|b"], "kite 'a&b' 'a;b' 'a|b'"),
        (["kite", "%APPDATA%", "$HOME", "`x"], "kite '%APPDATA%' '$HOME' '`x'"),
        (["kite", "C:\\dir\\"], "kite C:\\dir\\"),
        (["kite", "José"], "kite 'José'"),
        (["kite", '"quoted"'], "kite '\"quoted\"'"),
        (["C:\\Program Files\\kite\\kite.exe", "mcp"], "& 'C:\\Program Files\\kite\\kite.exe' mcp"),
        (["C:\\kite\\kite.exe", "mcp"], "C:\\kite\\kite.exe mcp"),
    ],
)  # fmt: skip
def test_printed_commands_are_quoted_for_powershell(words, line):
    assert command_line(words, windows=True) == line


def test_posix_commands_use_shell_quoting():
    words = ["/opt/a b/kite", "it's", "a&b"]
    assert command_line(words, windows=False) == "'/opt/a b/kite' 'it'\"'\"'s' 'a&b'"


def test_setup_prints_powershell_commands_on_windows(monkeypatch):
    monkeypatch.setattr(sys, "platform", "win32")
    line = host_setup.host_command_line(["C:\\Program Files\\codex.exe", "mcp", "remove", "a&b"])
    assert line == "& 'C:\\Program Files\\codex.exe' mcp remove 'a&b'"


@FAKES
def test_program_search_prefers_exe_and_skips_relative_folders(tmp_path, monkeypatch):
    first, second, here = tmp_path / "first", tmp_path / "second", tmp_path / "here"
    for folder in (first, second, here):
        folder.mkdir()
    (first / "codex.cmd").write_text("@echo off\n", "utf-8")
    (first / "codex.exe").write_bytes(b"MZ")
    (second / "claude.exe").write_bytes(b"MZ")
    (here / "claude.cmd").write_text("@echo off\n", "utf-8")
    monkeypatch.chdir(here)
    monkeypatch.setattr(sys, "platform", "win32")
    environ = {"PATH": os.pathsep.join(["", ".", "here", str(first), str(second)])}
    assert _process.which("codex", environ) == str(first / "codex.exe")
    assert _process.which("claude", environ) == str(second / "claude.exe")
    assert _process.which("codex.cmd", environ) == str(first / "codex.cmd")
    assert _process.which("gemini", environ) is None


def test_kite_executable_comes_from_the_installation_scripts_folder(tmp_path, monkeypatch):
    import sysconfig

    scripts = tmp_path / "Scripts"
    scripts.mkdir()
    (scripts / "kite.exe").write_bytes(b"MZ")
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(sys, "executable", str(tmp_path / "python.exe"))
    monkeypatch.setattr(sysconfig, "get_path", lambda name, scheme=None: str(scripts))
    assert host_setup.kite_executable() == scripts / "kite.exe"
    (scripts / "kite.exe").unlink()
    monkeypatch.setattr(_process, "which", lambda name, environ=None: str(tmp_path / "kite.cmd"))
    with pytest.raises(host_setup.SetupError, match="kite.cmd is not a program agents can start"):
        host_setup.kite_executable()


def test_windows_hosts_keep_batch_arguments_and_executable_argv(monkeypatch):
    ran = []
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(
        subprocess, "run", lambda command, **options: ran.append((command, options))
    )
    arguments = [
        r"C:\Émilie's %USERPROFILE% & ^\codex.cmd",
        "mcp",
        "add",
        "kite_memory",
        "--",
        r"C:\O'Brien\A&B\100%\kite.exe",
        "--home",
        r"C:\记忆\^%PATH%!x!",
    ]
    host_setup.run_command(arguments)
    ((command, options),) = ran
    assert command.endswith(
        '/d /v:off /s /c "' + " ".join(f'"%_KITE_ARG_{i}%"' for i in range(len(arguments))) + '"'
    )
    assert [options["env"][f"_KITE_ARG_{i}"] for i in range(len(arguments))] == arguments
    assert options["encoding"] == "utf-8" and options["errors"] == "replace"
    for invalid in (
        [r'C:\Tools\bad"name.cmd'],
        [*arguments, "--memory", r'C:\bad"name'],
        [*arguments[:5], r'C:\bad"name.exe'],
        [*arguments, "a\nb"],
        [*arguments, "a\0b"],
    ):
        with pytest.raises(host_setup.SetupError, match="double quote|newline"):
            host_setup.run_command(invalid)
    assert len(ran) == 1
    host_setup.run_command([arguments[0], 'say "hi"', r"a\"b & ^%PATH%", "tail\\", ""])
    command, options = ran[-1]
    assert "say" not in command and command.endswith('"%_KITE_ARG_3%" """')
    assert options["env"]["_KITE_ARG_1"] == 'say ""hi""'
    assert options["env"]["_KITE_ARG_2"] == r'a\\""b & ^%PATH%'
    assert options["env"]["_KITE_ARG_3"] == "tail\\\\"
    native = [r"C:\Users\A&B\claude.exe", 'say "hi"', *arguments[1:]]
    host_setup.run_command(native)
    assert ran[-1][0] == native and ran[-1][1]["env"] is None
    monkeypatch.setattr(_process, "which", lambda name: None)
    with pytest.raises(FileNotFoundError):
        host_setup.run_command(["claude", "mcp", "list"])


def test_setup_warns_when_codex_lacks_node(tmp_path, monkeypatch):
    result = agents.Result("Codex", "codex")
    m = catalog.Machine(tmp_path, {}, "win32", lambda name: None)
    monkeypatch.setattr(catalog, "host_command", lambda machine, host: "C:\\codex.exe")
    monkeypatch.setattr(agents, "setup", lambda *args, **kwargs: None)
    monkeypatch.setattr(agents, "install_plugin", lambda *args: None)
    agents._connect_host(result, m, Path("C:\\kite.exe"), False, lambda *a, **k: None)
    assert any("node, which is not on PATH" in note for note in result.notes)


@FAKES
def test_read_only_settings_stop_staging(tmp_path, monkeypatch):
    path = tmp_path / "mcp.json"
    path.write_text("{}\n", "utf-8")
    with simulated(monkeypatch) as fake:
        fake.read_only.add(str(path))
        with pytest.raises(PermissionError, match="read-only.*attrib -r"):
            configfile.write_atomically(path, '{"a": 1}\n', expected="{}\n")
        assert [p.name for p in tmp_path.iterdir()] == ["mcp.json"]
        fake.read_only.clear()
        held = [sharing_violation(), sharing_violation()]
        replace = os.replace

        def busy(source, target):
            if held:
                raise held.pop()
            replace(source, target)

        monkeypatch.setattr(os, "replace", busy)
        monkeypatch.setattr(platform.time, "sleep", lambda pause: None)
        configfile.write_atomically(path, '{"a": 1}\n', expected="{}\n")
        assert path.read_text("utf-8") == '{"a": 1}\n' and len(list(tmp_path.iterdir())) == 1


@FAKES
def test_setup_replaces_only_unedited_read_only_skills(tmp_path, monkeypatch):
    skill = tmp_path / "skills" / "kite-memory" / "SKILL.md"
    skill.parent.mkdir(parents=True)
    old = "old KITE skill\n"
    skill.write_text(old, "utf-8")
    monkeypatch.setattr(host_setup, "SHIPPED_SKILLS", frozenset({host_setup._digest(old)}))
    with simulated(monkeypatch) as fake:
        fake.read_only.add(str(skill))
        host_setup.install_skill(skill, force=False)
        assert skill.read_text("utf-8").replace("\r\n", "\n") == host_setup.skill_text()
        skill.write_text("my own edits\n", "utf-8")
        fake.read_only.add(str(skill))
        with pytest.raises(host_setup.SetupError, match="read-only"):
            host_setup.install_skill(skill, force=True)
        assert skill.read_text("utf-8") == "my own edits\n"


@FAKES
def test_setup_removes_read_only_legacy_skills(tmp_path, monkeypatch):
    legacy = tmp_path / ".codex" / "skills" / "kite-memory" / "SKILL.md"
    legacy.parent.mkdir(parents=True)
    legacy.write_text(host_setup.skill_text(), "utf-8")
    monkeypatch.setattr(
        host_setup, "SHIPPED_SKILLS", frozenset({host_setup._digest(host_setup.skill_text())})
    )
    skill = tmp_path / ".agents" / "skills" / "kite-memory" / "SKILL.md"
    out = io.StringIO()
    unlink, refused = os.unlink, []

    def read_only_unlink(path, *args, **kwargs):
        if str(path) in fake.read_only:
            refused.append(path)
            raise access_denied(path)
        unlink(path, *args, **kwargs)

    with simulated(monkeypatch) as fake:
        fake.read_only.add(str(legacy))
        monkeypatch.setattr(os, "unlink", read_only_unlink)
        host_setup._retire(legacy, skill, tmp_path, {}, out)
    assert not legacy.exists() and refused and out.getvalue() == ""


def test_setup_recognizes_junctions_without_isjunction(tmp_path, monkeypatch):
    folder = tmp_path / "skills"
    folder.mkdir()
    real_lstat = os.lstat

    def lstat(path, *args, **kwargs):
        status = real_lstat(path, *args, **kwargs)
        if Path(path) == folder:
            return SimpleNamespace(
                st_mode=status.st_mode, st_reparse_tag=MOUNT_POINT, st_file_attributes=0x410
            )
        return status

    monkeypatch.setattr(os, "lstat", lstat)
    monkeypatch.delattr(os.path, "isjunction", raising=False)
    assert host_setup._linked(folder)
    assert host_setup._reached_through_link(folder / "kite-memory" / "SKILL.md", tmp_path)


def test_windows_pipes_use_utf8_and_consoles_keep_their_encoding(monkeypatch):
    piped = io.TextIOWrapper(io.BytesIO(), encoding="cp1252")
    console = io.TextIOWrapper(io.BytesIO(), encoding="cp1252")
    console.isatty = lambda: True  # type: ignore[method-assign]
    monkeypatch.setattr(sys, "stdout", piped)
    monkeypatch.setattr(sys, "stderr", console)
    monkeypatch.setattr(
        sys, "stdin", io.TextIOWrapper(io.BytesIO("ノート".encode()), encoding="cp1252")
    )
    monkeypatch.setattr(sys, "platform", "linux")
    _terminal.utf8_streams()
    assert piped.encoding == "cp1252"
    monkeypatch.setattr(sys, "platform", "win32")
    _terminal.utf8_streams()
    assert (piped.encoding, piped.errors) == ("utf-8", "replace")
    assert console.encoding == "cp1252"
    assert sys.stdin.read() == "ノート"


def test_unicode_notes_round_trip_through_pipes(tmp_path):
    env = {
        key: value
        for key, value in os.environ.items()
        if key not in ("PYTHONIOENCODING", "PYTHONUTF8", "OPENAI_API_KEY", "ANTHROPIC_API_KEY")
    }
    env |= {"KITE_HOME": str(tmp_path / "kite-home"), "PYTHONPATH": os.pathsep.join(sys.path)}
    text = "灯台は夕暮れに点く 🗼 Beacon"
    kite = [sys.executable, "-m", "memoket_kite.cli"]
    stored = subprocess.run(
        [*kite, "remember", "-", "--project", str(tmp_path)],
        input=text.encode("utf-8"),
        capture_output=True,
        env=env,
        cwd=tmp_path,
        timeout=120,
    )
    assert stored.returncode == 0, stored.stderr.decode("utf-8", "replace")
    found = subprocess.run(
        [*kite, "recall", "Beacon", "--json", "--project", str(tmp_path)],
        capture_output=True,
        env=env,
        cwd=tmp_path,
        timeout=120,
    )
    assert found.returncode == 0, found.stderr.decode("utf-8", "replace")
    (note,) = json.loads(found.stdout.decode("utf-8"))["notes"]
    assert note["text"] == text
