"""`kite-mcp --check` reports what startup would reject, and its refusals say how to proceed."""

from __future__ import annotations

import os
import subprocess
import sys
from importlib import metadata
from pathlib import Path

import pytest

from memoket_kite import ConfigurationError
from memoket_kite.agent.hosts.shell import command_line
from memoket_kite.mcp import server
from memoket_kite.storage import is_governed

SEED = Path(__file__).resolve().parents[2] / "examples" / "data" / "mcp_memory.xml"


@pytest.fixture
def memory_path(tmp_path, monkeypatch) -> Path:
    path = tmp_path / "memory.xml"
    path.write_bytes(SEED.read_bytes())
    monkeypatch.setenv("OPENAI_API_KEY", "test-value")
    monkeypatch.delenv("OPENAI_BASE_URL", raising=False)
    monkeypatch.setattr(server, "find_spec", lambda name: object())
    return path


def check(memory_path: Path, capsys) -> tuple[int, str, str]:
    try:
        server.main(["--memory", str(memory_path), "--check"])
        code = 0
    except SystemExit as stopped:
        code = int(stopped.code or 0)
    out, err = capsys.readouterr()
    return code, out, err


def installed(version: str | None):
    def version_of(name: str) -> str:
        if version is None:
            raise metadata.PackageNotFoundError(name)
        return version

    return version_of


@pytest.mark.parametrize(
    "version,line",
    [
        ("2.3.0", "MCP SDK: installed"),
        ("2.11.4", "MCP SDK: installed"),
        ("1.27.0", "MCP SDK: incompatible (found 1.27.0)"),
        ("2.2.9", "MCP SDK: incompatible (found 2.2.9)"),
        ("3.0.0", "MCP SDK: incompatible (found 3.0.0)"),
        (None, "MCP SDK: incompatible (version unknown)"),
    ],
)
def test_check_reports_an_mcp_sdk_outside_the_supported_range(
    memory_path, monkeypatch, capsys, version, line
):
    monkeypatch.setattr(server.metadata, "version", installed(version))
    code, out, err = check(memory_path, capsys)
    assert f"\n{line}\n" in out
    if line == "MCP SDK: installed":
        assert (code, err) == (0, "")
    else:
        assert code == 2 and 'pip install "memoket-kite[mcp]"' in err
        assert "Configuration looks valid." not in out


def test_check_refuses_a_truncated_memory_file(memory_path, capsys):
    whole = SEED.read_bytes()
    memory_path.write_bytes(whole[: len(whole) // 2])
    code, out, err = check(memory_path, capsys)
    assert code == 2 and "Memory status: unusable" in out
    assert "not well-formed XML" in err and "Configuration looks valid." not in out


@pytest.mark.parametrize("encoding", ["shift_jis", "bogus"])
def test_a_memory_in_an_encoding_the_parser_cannot_read_is_refused_cleanly(
    memory_path, capsys, encoding
):
    memory_path.write_text(f'<?xml version="1.0" encoding="{encoding}"?>\n<codebook/>\n', "ascii")
    assert not is_governed(memory_path)
    code, out, err = check(memory_path, capsys)
    assert code == 2 and "Memory status: unusable" in out and "could not configure memory" in err
    with pytest.raises(ConfigurationError, match="could not configure memory"):
        server._load_memory(memory_path)


def test_the_governed_refusal_names_the_file_to_serve(tmp_path, monkeypatch):
    path = tmp_path / "team notes" / "agents.xml"
    path.parent.mkdir()
    path.write_text('<codebook governed="kite-policy/0.1"/>\n', "utf-8")
    with pytest.raises(ConfigurationError) as refused:
        server._validate_memory_path(path)
    serve = ["kite", "mcp", "--agent", "NAME", "--memory", str(path.resolve())]
    expected = command_line(serve)
    assert str(refused.value).endswith(expected)


def test_check_says_the_sdk_was_judged_by_version_while_startup_refuses_one_that_cannot_import(
    memory_path, tmp_path
):
    # A package named mcp, ahead of the real one, whose metadata claims a supported version.
    shadow = tmp_path / "shadow"
    (shadow / "mcp").mkdir(parents=True)
    (shadow / "mcp" / "__init__.py").write_text("", "utf-8")
    (shadow / "mcp" / "server.py").write_text("class EarlierServer:\n    pass\n", "utf-8")
    (shadow / "mcp-2.3.0.dist-info").mkdir()
    (shadow / "mcp-2.3.0.dist-info" / "METADATA").write_text(
        "Metadata-Version: 2.1\nName: mcp\nVersion: 2.3.0\n", "utf-8"
    )
    src = Path(__file__).resolve().parents[2] / "src"
    environment = {**os.environ, "PYTHONPATH": os.pathsep.join([str(shadow), str(src)])}

    def kite_mcp(*arguments: str) -> subprocess.CompletedProcess[str]:
        command = [sys.executable, "-m", "memoket_kite.mcp.server", "--memory", str(memory_path)]
        return subprocess.run(
            [*command, *arguments],
            cwd=tmp_path,
            env=environment,
            capture_output=True,
            text=True,
            timeout=60,
        )

    checked, started = kite_mcp("--check"), kite_mcp()
    assert checked.returncode == 0 and "\nMCP SDK: installed\n" in checked.stdout
    assert checked.stdout.splitlines()[-1] == (
        "Configuration looks valid. The MCP SDK was checked by version only, without importing it."
    )
    assert started.returncode == 2 and 'pip install "memoket-kite[mcp]"' in started.stderr
