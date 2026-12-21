"""Offline CLI diagnostics also run without the optional MCP SDK."""

import builtins
import os
from pathlib import Path
from unittest.mock import Mock

import pytest

from memoket_kite import Memory
from memoket_kite.mcp import server
from memoket_kite.providers.llm import _resolve_provider

SEED = Path(__file__).resolve().parents[2] / "examples" / "data" / "mcp_memory.xml"


def test_guide_connects_agents_only_to_the_project_server():
    guide = Path(__file__).resolve().parents[2] / "docs" / "mcp.md"
    agents, evaluation = guide.read_text(encoding="utf-8").split("## Engine evaluation")
    assert "kite setup claude" in agents and "kite mcp --agent NAME" in agents
    assert "remember_conversation" in agents and "kite-mcp" not in agents
    assert "kite-mcp --memory" in evaluation and "--check" in evaluation
    assert "mcp add" not in evaluation


@pytest.fixture
def memory_path(tmp_path):
    path = tmp_path / "memory.xml"
    path.write_bytes(SEED.read_bytes())
    return path


@pytest.fixture
def diagnostics_only(monkeypatch):
    guards = []
    for owner, name in [
        (Memory, name) for name in ("load", "remember", "recall", "answer_with_evidence")
    ] + [(server, "create_server")]:
        guard = Mock(side_effect=AssertionError(f"diagnostics called {name}"))
        monkeypatch.setattr(owner, name, guard)
        guards.append(guard)
    real_import = builtins.__import__

    def without_sdk(name, *args, **kwargs):
        if name.split(".")[0] in ("mcp", "pydantic"):
            raise AssertionError("diagnostics imported the optional SDK")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", without_sdk)
    monkeypatch.setattr(server, "find_spec", lambda name: object())
    monkeypatch.setenv("OPENAI_API_KEY", "test-value")
    monkeypatch.delenv("OPENAI_BASE_URL", raising=False)
    # conftest also blocks provider completion and outbound sockets.
    yield
    for guard in guards:
        guard.assert_not_called()


@pytest.mark.parametrize(
    "arguments,model,answer_model",
    [
        ([], "gpt-4.1-mini", "gpt-4.1-mini"),
        (["--model", "  planner  "], "planner", "planner"),
        (["--answer-model", "  reader  "], "gpt-4.1-mini", "reader"),
        (["--model", "planner", "--answer-model", "reader"], "planner", "reader"),
    ],
)
@pytest.mark.parametrize("read_only", [False, True])
def test_check_reports_path_and_models(
    memory_path, capsys, diagnostics_only, arguments, model, answer_model, read_only
):
    original = memory_path.read_bytes()
    server.main(
        [
            "--memory",
            str(memory_path),
            *arguments,
            *(["--read-only"] if read_only else []),
            "--check",
        ]
    )
    output = capsys.readouterr()
    assert "KITE MCP configuration" in output.out
    assert f"Memory: {memory_path}" in output.out
    assert f"\nMode: {'read-only' if read_only else 'read-write'}\n" in output.out
    status = "exists, readable" if read_only else "exists, readable, writable (parent writable)"
    assert f"\nMemory status: {status}\n" in output.out
    assert f"\nModel: {model}\n" in output.out
    assert f"\nAnswer model: {answer_model}\n" in output.out
    assert "OPENAI_BASE_URL: not set" in output.out
    assert "OPENAI_API_KEY: set" in output.out
    assert "MCP SDK: installed" in output.out
    assert "Configuration looks valid." in output.out
    assert output.err == ""
    assert memory_path.read_bytes() == original


@pytest.mark.parametrize("key_set", [False, True])
@pytest.mark.parametrize("base_url_set", [False, True])
@pytest.mark.parametrize("read_only", [False, True])
def test_check_reports_environment_presence_without_secrets(
    memory_path, monkeypatch, capsys, diagnostics_only, key_set, base_url_set, read_only
):
    key = "super-secret-key"
    base_url = "https://user:password@example.com/v1?api_key=secret-query-token"
    if key_set:
        monkeypatch.setenv("OPENAI_API_KEY", key)
    else:
        monkeypatch.delenv("OPENAI_API_KEY")
    if base_url_set:
        monkeypatch.setenv("OPENAI_BASE_URL", base_url)

    args = ["--memory", str(memory_path), *(["--read-only"] if read_only else []), "--check"]
    if key_set:
        server.main(args)
    else:
        with pytest.raises(SystemExit) as error:
            server.main(args)
        assert error.value.code == 2

    output = capsys.readouterr()
    assert f"OPENAI_API_KEY: {'set' if key_set else 'not set'}" in output.out
    assert f"OPENAI_BASE_URL: {'set' if base_url_set else 'not set'}" in output.out
    for secret in (key, base_url, "user:password", "password", "secret-query-token"):
        assert secret not in output.out + output.err
    if key_set:
        assert output.err == ""
    else:
        assert "OPENAI_API_KEY is required" in output.err
        assert "Configuration looks valid." not in output.out


@pytest.mark.parametrize("value", ["", " \t"])
def test_check_and_provider_ignore_an_empty_base_url(
    memory_path, monkeypatch, capsys, diagnostics_only, value
):
    monkeypatch.setenv("OPENAI_BASE_URL", value)
    server.main(["--memory", str(memory_path), "--check"])
    output = capsys.readouterr()
    assert "OPENAI_BASE_URL: empty (ignored)" in output.out
    assert _resolve_provider("model")[0] == "https://api.openai.com/v1"


@pytest.mark.parametrize("value", [" \t", "first\nsecond"])
def test_check_rejects_invalid_keys_without_echoing_them(
    memory_path, monkeypatch, capsys, diagnostics_only, value
):
    monkeypatch.setenv("OPENAI_API_KEY", value)
    with pytest.raises(SystemExit) as error:
        server.main(["--memory", str(memory_path), "--check"])
    assert error.value.code == 2
    output = capsys.readouterr()
    assert "OPENAI_API_KEY" in output.err
    assert all(part not in output.out + output.err for part in ("first", "second"))
    assert "Configuration looks valid." not in output.out


def test_check_missing_sdk_reports_install_hint(memory_path, monkeypatch, capsys, diagnostics_only):
    monkeypatch.setattr(server, "find_spec", lambda name: None)
    with pytest.raises(SystemExit) as error:
        server.main(["--memory", str(memory_path), "--check"])
    assert error.value.code == 2
    output = capsys.readouterr()
    assert "MCP SDK: not installed" in output.out
    assert 'pip install "memoket-kite[mcp]"' in output.err
    assert "Configuration looks valid." not in output.out


@pytest.mark.parametrize(
    "kind,detail",
    [
        ("missing", "could not configure memory"),
        ("directory", "existing XML file"),
        ("unreadable", "readable and writable"),
        ("unwritable", "readable and writable"),
        ("parent", "directory must be writable"),
    ],
)
def test_check_rejects_unusable_memory_paths(
    memory_path, monkeypatch, capsys, diagnostics_only, kind, detail
):
    if kind == "missing":
        # A writable parent does not make a missing file valid in the existing server.
        memory_path.unlink()
        assert os.access(memory_path.parent, os.W_OK | os.X_OK)
    elif kind == "directory":
        memory_path = memory_path.parent
    else:
        real_access = os.access
        refused = memory_path.parent if kind == "parent" else memory_path
        denied_mode = os.R_OK if kind == "unreadable" else os.W_OK
        monkeypatch.setattr(
            server.os,
            "access",
            lambda path, mode: (
                False if path == refused and mode & denied_mode else real_access(path, mode)
            ),
        )

    with pytest.raises(SystemExit) as error:
        server.main(["--memory", str(memory_path), "--check"])

    assert error.value.code == 2
    output = capsys.readouterr()
    assert "Memory status: unusable" in output.out
    assert detail in output.err
    assert "MCP SDK: installed" in output.out
    assert "Configuration looks valid." not in output.out
    if kind == "missing":
        assert not memory_path.exists()


@pytest.mark.parametrize("denied", ["file", "parent"])
def test_read_only_check_accepts_memory_without_write_access(
    memory_path, monkeypatch, capsys, diagnostics_only, denied
):
    real_access = os.access
    refused = memory_path if denied == "file" else memory_path.parent
    monkeypatch.setattr(
        server.os,
        "access",
        lambda path, mode: False if path == refused and mode & os.W_OK else real_access(path, mode),
    )
    server.main(["--memory", str(memory_path), "--read-only", "--check"])
    output = capsys.readouterr()
    assert "Mode: read-only" in output.out
    assert "\nMemory status: exists, readable\n" in output.out
    assert "Configuration looks valid." in output.out
    assert output.err == ""


def test_read_only_check_rejects_unreadable_memory(
    memory_path, monkeypatch, capsys, diagnostics_only
):
    monkeypatch.setattr(server.os, "access", lambda path, mode: False)
    with pytest.raises(SystemExit) as error:
        server.main(["--memory", str(memory_path), "--read-only", "--check"])
    assert error.value.code == 2
    output = capsys.readouterr()
    assert "Memory status: unusable" in output.out
    assert "memory file must be readable:" in output.err
    assert "Configuration looks valid." not in output.out


@pytest.mark.parametrize("option", ["--model", "--answer-model"])
@pytest.mark.parametrize("value", ["", " \t"])
@pytest.mark.parametrize("check", [[], ["--check"]])
def test_cli_rejects_empty_models(tmp_path, monkeypatch, capsys, option, value, check):
    factory = Mock()
    monkeypatch.setattr(server, "create_server", factory)
    with pytest.raises(SystemExit) as error:
        server.main(["--memory", str(tmp_path / "memory.xml"), option, value, *check])
    assert error.value.code == 2
    output = capsys.readouterr()
    assert output.out == ""
    assert f"argument {option}: model cannot be empty" in output.err
    factory.assert_not_called()


@pytest.mark.parametrize("filename", ["mcp.md", "agent-memory.md"])
def test_private_store_guides_cover_access_and_rollback(filename):
    path = Path(__file__).resolve().parents[2] / "docs" / filename
    guide = " ".join(path.read_text(encoding="utf-8").split())
    assert "kite memory private PATH" in guide and "<file>.kite/private.sqlite3" in guide
    assert "reduces what reaches the model provider" in guide
    assert "no private entries" in guide and "removes only that call's rows" in guide
    assert not set("\u2013\u2014").intersection(guide)
