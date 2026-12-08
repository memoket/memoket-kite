"""KITE's model-backed writers refuse the shared memory; only `kite` and `kite mcp` enforce it."""

from __future__ import annotations

from pathlib import Path

import pytest

from memoket_kite import ConfigurationError, Memory, StorageError
from memoket_kite.agent import NoteInput
from memoket_kite.core.vocab import Vocab
from memoket_kite.mcp.server import create_server, main
from memoket_kite.storage import append_session, is_governed

SEED = Path(__file__).resolve().parents[2] / "examples" / "data" / "mcp_memory.xml"


@pytest.fixture
def governed(open_as, memory_file) -> Path:
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    return memory_file


def test_the_shared_memory_is_marked_governed_and_a_plain_codebook_is_not(governed, tmp_path):
    broken = tmp_path / "broken.xml"
    broken.write_text("<codebook", "utf-8")
    assert is_governed(governed)
    assert not is_governed(SEED)
    assert not is_governed(broken)


@pytest.mark.parametrize(("read_only", "swapped"), [(False, False), (True, False), (True, True)])
def test_kite_mcp_refuses_a_governed_file_even_if_swapped_after_startup_check(
    governed, read_only, swapped, monkeypatch
):
    if swapped:
        monkeypatch.setattr("memoket_kite.mcp.server.is_governed", lambda path: False)
    with pytest.raises(ConfigurationError, match="governed by a KITE policy.*kite mcp --agent"):
        create_server(governed, read_only=read_only)


def test_kite_mcp_check_reports_a_governed_file_as_unusable(governed, capsys):
    with pytest.raises(SystemExit):
        main(["--memory", str(governed), "--check"])
    assert "Memory status: unusable" in capsys.readouterr().out


def test_append_session_refuses_a_governed_file_and_leaves_it_unchanged(governed):
    before = governed.read_bytes()
    session = {"id": "s1", "date": "2026-12-05", "speakers": ["user"], "utterances": []}
    with pytest.raises(StorageError, match="governed by a KITE policy"):
        append_session(governed, session, [], Vocab())
    assert governed.read_bytes() == before


def test_memory_remember_refuses_a_governed_memory_before_any_provider_or_extraction(
    governed, monkeypatch
):
    calls = []
    monkeypatch.setattr("memoket_kite.memory.ensure_configured", lambda model: calls.append(model))
    monkeypatch.setattr(
        "memoket_kite.memory.extract_facts", lambda *args, **kwargs: calls.append("extract") or []
    )
    before = governed.read_bytes()
    memory = Memory.load(governed, model="test:model")
    assert memory.governed
    with pytest.raises(StorageError, match="governed by a KITE policy"):
        memory.remember([("alice", "Hello.")], session_id="s1", date="2026-12-05")
    assert calls == []
    assert governed.read_bytes() == before
