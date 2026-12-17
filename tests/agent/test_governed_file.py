"""The conversation memory loaders and writers refuse the shared memory.

Only `kite` and `kite mcp` read or write it, because they apply its policy.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from memoket_kite import ConfigurationError, Memory, StorageError
from memoket_kite.agent import NoteInput
from memoket_kite.core.algebra import GovernedCodebookError, Store
from memoket_kite.core.vocab import Vocab
from memoket_kite.mcp.server import create_server, main
from memoket_kite.research import Codebook, CodebookLoadError
from memoket_kite.storage import GovernedMemoryError, append_session, is_governed

ROOT = Path(__file__).resolve().parents[2]
SEED = ROOT / "examples" / "data" / "mcp_memory.xml"
DEMO = ROOT / "examples" / "data" / "demo_codebook.xml"
HELD = "Beacon uses port 7070."
GOVERNED_WAY = "kite recall or the kite_memory MCP server"


@pytest.fixture
def governed(open_as, exported_xml) -> Path:
    open_as().remember([NoteInput(HELD)])
    return exported_xml()


def test_the_shared_memory_is_marked_governed_and_a_plain_codebook_is_not(governed, tmp_path):
    broken = tmp_path / "broken.xml"
    broken.write_text("<codebook", "utf-8")
    assert is_governed(governed)
    assert not is_governed(SEED)
    assert not is_governed(broken)


def test_memory_load_refuses_a_governed_file_and_names_the_governed_way_in(governed, monkeypatch):
    calls = []
    monkeypatch.setattr("memoket_kite.memory.ensure_configured", lambda model: calls.append(model))
    for source in (governed, [DEMO, governed]):
        with pytest.raises(GovernedMemoryError, match="governed by a KITE policy") as refused:
            Memory.load(source, model="test:model")
        assert isinstance(refused.value, StorageError)
        assert GOVERNED_WAY in str(refused.value)
        assert HELD not in str(refused.value)
    assert calls == []


def test_the_refusal_comes_from_the_load_itself_not_a_separate_marker_check(governed, monkeypatch):
    monkeypatch.setattr("memoket_kite.storage.is_governed", lambda path: False)
    with pytest.raises(GovernedMemoryError, match="governed by a KITE policy"):
        Memory.load(governed)


@pytest.mark.parametrize("strict", [False, True])
def test_the_research_codebook_refuses_a_governed_file(governed, strict):
    for source in (governed, [DEMO, governed]):
        with pytest.raises(CodebookLoadError, match="governed by a KITE policy") as refused:
            Codebook.load(source, strict=strict)
        assert GOVERNED_WAY in str(refused.value)


def test_the_store_opens_a_governed_file_only_for_a_caller_that_applies_the_policy(governed):
    with pytest.raises(GovernedCodebookError, match="governed by a KITE policy"):
        Store.load([str(governed)])
    store, _ = Store.load([str(governed)], allow_governed=True)
    assert [fact.text for fact in store.facts.values()] == [HELD]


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


def test_remember_refuses_a_governed_memory_before_any_provider_or_extraction(
    governed, monkeypatch
):
    calls = []
    monkeypatch.setattr("memoket_kite.memory.ensure_configured", lambda model: calls.append(model))
    monkeypatch.setattr(
        "memoket_kite.memory.extract_facts", lambda *args, **kwargs: calls.append("extract") or []
    )
    before = governed.read_bytes()
    store, vocab = Store.load([str(governed)], allow_governed=True)
    memory = Memory(
        (governed,),
        Codebook(store, vocab, (governed,)),
        model="test:model",
        answer_model="test:model",
        reference_date="",
        governed=True,
    )
    with pytest.raises(StorageError, match="governed by a KITE policy"):
        memory.remember([("alice", "Hello.")], session_id="s1", date="2026-12-05")
    assert calls == []
    assert governed.read_bytes() == before


def test_plain_codebooks_load_as_before(tmp_path):
    memory = Memory.load(DEMO)
    assert not memory.governed
    assert Codebook.load(DEMO).inspect().summary().facts == 2
    copy = tmp_path / "memory.xml"
    copy.write_bytes(SEED.read_bytes())
    assert not Memory.load(copy).governed
