"""Offline MCP contracts, including real XML persistence and temporal retrieval."""

import asyncio
import builtins
import json
import os
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path
from threading import Event, current_thread
from unittest.mock import Mock

import pytest

from memoket_kite import (
    Answer,
    ConfigurationError,
    Fact,
    KiteError,
    Memory,
    ProviderError,
    QueryError,
    StorageError,
    __version__,
)
from memoket_kite._durable import sidecar_folder
from memoket_kite.agent import PERSON, open_memory
from memoket_kite.agent.storage.private import PrivateSentence, read_private
from memoket_kite.agent.storage.store import open_file
from memoket_kite.governance.conformance import KEY_FORMATS, generated_key
from memoket_kite.mcp.server import create_server, main

pytest.importorskip("mcp")
import anyio  # noqa: E402
from mcp import Client  # noqa: E402
from mcp.client.stdio import StdioServerParameters  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
SEED = ROOT / "examples" / "data" / "mcp_memory.xml"
QUESTION = "Where does the user live now?"
pytestmark = pytest.mark.anyio


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
def memory_path(tmp_path):
    path = tmp_path / "memory.xml"
    path.write_bytes(SEED.read_bytes())
    return path


@pytest.fixture
def fact():
    return Fact(
        id="move-2F1",
        content="The user moved from Tokyo to Berlin.",
        topics=("places",),
        event_time="2026-10-20",
        source_time="2026-10-20",
        sources=(
            {
                "id": "move-2L1",
                "date": "2026-10-20",
                "role": "user",
                "content": "I moved from Tokyo to Berlin.",
            },
        ),
    )


@pytest.fixture
def configured(monkeypatch, memory_path, fact, request):
    book = Memory.load(memory_path)._book
    memory = Mock(spec=Memory, governed=False, _book=book)
    memory._extract_session.return_value = (book._vocab, book._vocab, [])
    memory.recall.return_value = [fact]
    memory.answer_with_evidence.return_value = Answer(
        question=QUESTION,
        text="Berlin",
        evidence=(fact,),
        # Raw-line/instance IDs need not have a matching Fact in evidence.
        citations=("move-2L1", "instance-1"),
    )
    load = Mock(return_value=memory)
    monkeypatch.setattr(Memory, "load", load)
    server = create_server(memory_path, **getattr(request, "param", {}))
    load.assert_called_once_with(memory_path.resolve())
    return server, memory


def _attach(path):
    owner = open_memory(PERSON, project=path.parent, interactive=True)
    owner.attach(path, "meetings", Mock())


@pytest.fixture(params=["both", "registry", "marker", "damaged"])
def block_memory(request, kite_home, memory_path):
    registry = kite_home / "attached.json"

    def block():
        if request.param == "damaged":
            kite_home.mkdir(exist_ok=True)
            registry.write_text("{}", encoding="utf-8")
            return "serves nothing", "attached.json"
        _attach(memory_path)
        if request.param == "registry":
            (sidecar_folder(memory_path) / "attached").unlink()
        elif request.param == "marker":
            registry.unlink()
        return "kite mcp --agent NAME", "kite memory detach meetings"

    return block


@pytest.mark.parametrize("read_only", [False, True])
def test_kite_mcp_refuses_attached_at_start_and_check(memory_path, capsys, read_only, block_memory):
    refusal, detail = block_memory()
    with pytest.raises(ConfigurationError, match=refusal) as error:
        create_server(memory_path, read_only=read_only)
    assert detail in str(error.value)
    with pytest.raises(SystemExit) as stopped:
        main(["--memory", str(memory_path), "--check", *(["--read-only"] if read_only else [])])
    output = capsys.readouterr()
    assert stopped.value.code == 2
    assert "Memory status: unusable" in output.out
    assert refusal in output.err
    assert detail in output.err
    assert not Memory.load(memory_path).governed


def test_kite_mcp_checks_the_registry_for_hard_links(memory_path):
    _attach(memory_path)
    alias = memory_path.with_name("alias.xml")
    alias.hardlink_to(memory_path)
    with pytest.raises(ConfigurationError, match="attached to agent memory.*meetings.*kite mcp"):
        create_server(alias, read_only=True)


def test_marker_refuses_replaced_file_with_a_different_home(memory_path, monkeypatch):
    _attach(memory_path)
    replacement = memory_path.with_name("replacement.xml")
    replacement.write_bytes(SEED.read_bytes())
    replacement.replace(memory_path)
    monkeypatch.setenv("KITE_HOME", str(memory_path.parent / "other-home"))
    with pytest.raises(ConfigurationError, match="kite memory detach meetings.*marker"):
        create_server(memory_path)


async def test_kite_mcp_rechecks_attachments_on_every_call(memory_path, configured, block_memory):
    server, memory = configured
    refusal, _ = block_memory()
    async with Client(server, raise_exceptions=True) as client:
        for name, arguments in [
            ("kite_recall", {"query": QUESTION}),
            ("kite_answer", {"question": QUESTION}),
            ("kite_remember", {"messages": [{"role": "Bob", "content": "Hello"}]}),
        ]:
            result = await client.call_tool(name, arguments)
            assert result.is_error
            assert refusal in result.content[0].text
            assert memory_path.name not in result.content[0].text
            assert "meetings" not in result.content[0].text
    assert not memory.method_calls


def _assert_database_refused(source, database, capsys):
    with pytest.raises(ConfigurationError, match="kite mcp --agent NAME") as error:
        create_server(source)
    assert str(database) in str(error.value)
    with pytest.raises(SystemExit) as stopped:
        main(["--memory", str(source), "--check"])
    output = capsys.readouterr()
    assert stopped.value.code == 2
    assert "Memory status: unusable" in output.out
    assert "kite mcp --agent NAME" in output.err
    assert str(database) in output.err


@pytest.mark.parametrize(
    "location", ["signature", "default", "missing", "custom", "custom-missing"]
)
def test_agent_databases_name_the_governed_server(
    memory_path, kite_home, monkeypatch, location, capsys
):
    if location == "signature":
        memory_path.write_bytes(b"SQLite format 3\x00")
    elif location in ("default", "missing"):
        memory_path = kite_home / "memory" / "agents.sqlite3"
        if location == "default":
            memory_path.parent.mkdir(parents=True)
            memory_path.touch()
    else:
        monkeypatch.setenv("KITE_MEMORY", str(memory_path))
        if location == "custom-missing":
            memory_path.unlink()
    database = memory_path if location == "signature" else open_file().path
    _assert_database_refused(memory_path, database, capsys)


@pytest.mark.parametrize(
    ("alias", "existing"),
    [("xml", False), ("xml", True), ("upper", False), ("upper", True), ("hardlink", True)],
)
def test_agent_database_aliases_name_the_governed_server(
    kite_home, monkeypatch, alias, existing, capsys
):
    database = kite_home / "memory" / "agents.sqlite3"
    kite_home.mkdir()
    source = database
    if existing:
        database.parent.mkdir()
        database.touch()
    if alias == "xml":
        monkeypatch.setenv("KITE_MEMORY", str(database.with_suffix(".xml")))
    elif alias == "upper":
        if not kite_home.with_name("KITE-HOME").exists():
            pytest.skip("requires a case-insensitive filesystem")
        source = kite_home / "MEMORY" / "agents.SQLITE3"
        assert open_file(memory=source).path == source.with_suffix(".sqlite3")
    else:
        source = database.with_name("alias.xml")
        source.hardlink_to(database)
    assert open_file().path == database
    if existing:
        assert source.samefile(database)
    _assert_database_refused(source, database, capsys)


async def test_registered_tools_and_schemas(configured):
    server, _ = configured
    async with Client(server, raise_exceptions=True) as client:
        tools = {tool.name: tool for tool in (await client.list_tools()).tools}
    assert set(tools) == {"kite_remember", "kite_recall", "kite_answer"}
    assert tools["kite_remember"].input_schema["required"] == ["messages"]
    assert tools["kite_remember"].input_schema["properties"]["messages"]["minItems"] == 1
    for name, field in (("kite_recall", "query"), ("kite_answer", "question")):
        schema = tools[name].input_schema
        assert schema["required"] == [field]
        assert schema["properties"]["limit"]["default"] == 10
        assert schema["properties"]["limit"]["minimum"] == 1
        assert tools[name].annotations.read_only_hint is True
    assert tools["kite_remember"].annotations.read_only_hint is False


async def test_remember_is_annotated_as_append_only(configured):
    server, _ = configured
    async with Client(server, raise_exceptions=True) as client:
        tools = {tool.name: tool for tool in (await client.list_tools()).tools}
    assert tools["kite_remember"].annotations.destructive_hint is False


async def test_answer_describes_the_evidence_seen_by_the_reader(configured):
    server, _ = configured
    async with Client(server, raise_exceptions=True) as client:
        tools = {tool.name: tool for tool in (await client.list_tools()).tools}
    assert "lists the facts the reader saw" in tools["kite_answer"].description


async def test_read_only_tools_and_unknown_write_tool(configured, memory_path):
    writable, memory = configured
    async with Client(writable, raise_exceptions=True) as client:
        default_tools = {tool.name: tool for tool in (await client.list_tools()).tools}
    async with Client(create_server(memory_path, read_only=True), raise_exceptions=True) as client:
        tools = {tool.name: tool for tool in (await client.list_tools()).tools}
        rejected = await client.call_tool(
            "kite_remember", {"messages": [{"role": "user", "content": "Do not store this."}]}
        )
        unknown = await client.call_tool("unknown_tool", {})
    assert set(tools) == {"kite_recall", "kite_answer"}
    for name, tool in tools.items():
        assert tool == default_tools[name]
    assert rejected.is_error and unknown.is_error
    assert rejected.content[0].text == unknown.content[0].text.replace(
        "unknown_tool", "kite_remember"
    )
    assert "Unknown tool: kite_remember" in rejected.content[0].text
    memory._extract_session.assert_not_called()


async def test_remember_passes_public_text_unchanged_and_returns_counts(configured):
    server, memory = configured
    arguments = {
        "messages": [
            {
                "role": "user",
                "content": "  Ship 1.2.3-beta?!\t  優先で。\r\n  Indent; keep   spaces  ",
            }
        ],
        "session_id": "move-2",
        "date": "2026-10-20",
        "title": "A move",
    }
    async with Client(server, raise_exceptions=True) as client:
        result = await client.call_tool("kite_remember", arguments)
    assert not result.is_error
    memory._extract_session.assert_called_once()
    session = memory._extract_session.call_args.args[0]
    assert (session["id"], session["date"], session["title"]) == ("move-2", "2026-10-20", "[held]")
    assert session["utterances"] == [
        ("move-2L1", "user", "", arguments["messages"][0]["content"].strip())
    ]
    data = result.structured_content
    assert data["status"] == "remembered"
    assert data["session_id"] == "move-2"
    assert data["screened"] == {"values": 0, "private_sentences": 1}
    assert "facts" not in data
    assert json.loads(result.content[0].text) == data


async def test_remember_preserves_only_allowed_topic_branches(
    memory_path, extraction_provider, kite_home
):
    kite_home.mkdir()
    policy = {"classes": {"excluded": {"tier": "never", "words": ["violetsun"]}}}
    (kite_home / "policy.json").write_text(json.dumps(policy), encoding="utf-8")
    extraction_provider.return_value = {
        "proposals": [
            {"code": "schedule", "parent": "work"},
            {"code": "deadlines", "parent": "schedule"},
            {"code": "violetsun", "parent": "work"},
            {"code": "rejected", "parent": "violetsun"},
        ],
        "facts": [
            {"content": "Ship Friday.", "topics": ["deadlines"], "src": ["testL1"]},
            {"content": "Do not save.", "topics": ["rejected"], "src": ["testL1"]},
        ],
    }
    args = {"session_id": "test", "messages": [{"role": "Sam", "content": "Ship Friday."}]}
    async with Client(create_server(memory_path), raise_exceptions=True) as client:
        result = await client.call_tool("kite_remember", args)
    assert not result.is_error, result.content
    vocabulary = Memory.load(memory_path)._book._vocab
    assert not vocabulary.check()
    assert vocabulary.topics["deadlines"].parents == {"schedule"}
    assert vocabulary.topics["schedule"].parents == {"work"}
    for forbidden in ("violetsun", "rejected", "Do not save."):
        assert forbidden not in memory_path.read_text("utf-8")


async def test_remember_returns_the_generated_session_id_even_without_facts(
    memory_path, monkeypatch
):
    monkeypatch.setenv("OPENAI_API_KEY", "test-value")
    extract = Mock(return_value=[])
    monkeypatch.setattr("memoket_kite.memory.extract_facts", extract)
    messages = [{"role": "alice", "content": "Hello"}]
    async with Client(create_server(memory_path), raise_exceptions=True) as client:
        result = await client.call_tool("kite_remember", {"messages": messages})
        assert not result.is_error
        session_id = result.structured_content["session_id"]
        assert isinstance(session_id, str) and session_id
        assert result.structured_content["screened"] == {"values": 0, "private_sentences": 0}
        retry = await client.call_tool(
            "kite_remember", {"messages": messages, "session_id": session_id}
        )
    assert retry.is_error and f"session_id already exists: {session_id}" in retry.content[0].text
    extract.assert_called_once()


async def test_recall_preserves_public_fact_and_sources(configured, fact):
    server, memory = configured
    async with Client(server, raise_exceptions=True) as client:
        result = await client.call_tool("kite_recall", {"query": QUESTION, "limit": 3})
    memory.recall.assert_called_once_with(QUESTION, limit=3)
    assert not result.is_error
    assert result.structured_content == {
        "query": QUESTION,
        "facts": [
            {
                "id": fact.id,
                "content": fact.content,
                "kind": None,
                "subject": None,
                "topics": ["places"],
                "entities": [],
                "event_time": "2026-10-20",
                "source_time": "2026-10-20",
                "confidence": None,
                "sources": [dict(fact.sources[0])],
            }
        ],
    }


async def test_empty_recall_is_an_empty_list(configured):
    server, memory = configured
    memory.recall.return_value = []
    async with Client(server, raise_exceptions=True) as client:
        result = await client.call_tool("kite_recall", {"query": "Unknown detail?"})
    memory.recall.assert_called_once_with("Unknown detail?", limit=10)
    assert not result.is_error
    assert result.structured_content == {"query": "Unknown detail?", "facts": []}


async def test_answer_preserves_text_citations_and_evidence(configured, fact):
    server, memory = configured
    async with Client(server, raise_exceptions=True) as client:
        result = await client.call_tool("kite_answer", {"question": QUESTION, "limit": 2})
    memory.answer_with_evidence.assert_called_once_with(QUESTION, limit=2)
    assert not result.is_error
    data = result.structured_content
    assert data["answer"] == "Berlin"
    assert data["citations"] == ["move-2L1", "instance-1"]
    assert data["evidence"][0]["id"] == fact.id
    assert data["evidence"][0]["sources"] == [dict(fact.sources[0])]


async def test_missing_source_dates_stay_null_and_empty_answers_are_unchanged(configured):
    server, memory = configured
    memory.recall.return_value = [
        Fact(id="f1", content="Undated", sources=({"id": "l1", "date": None},))
    ]
    memory.answer_with_evidence.return_value = Answer(question=QUESTION, text="No information")
    async with Client(server, raise_exceptions=True) as client:
        recalled = await client.call_tool("kite_recall", {"query": QUESTION})
        answered = await client.call_tool("kite_answer", {"question": QUESTION})
    assert recalled.structured_content["facts"][0]["sources"] == [{"id": "l1", "date": None}]
    assert answered.structured_content == {
        "answer": "No information",
        "citations": [],
        "evidence": [],
    }
    memory.answer_with_evidence.assert_called_once_with(QUESTION, limit=10)


@pytest.mark.parametrize(
    "arguments",
    [
        {},
        {"messages": []},
        {"messages": "bad"},
        {"messages": ["bad"]},
        {"messages": [{"role": "user"}]},
        {"messages": [{"role": "user", "content": ""}]},
        {"messages": [{"role": " ", "content": "hello"}]},
        {"messages": [{"role": "user", "content": 123}]},
        {"messages": [{"role": False, "content": "hello"}]},
        {"messages": [{"role": "user", "content": "hello", "extra": "bad"}]},
        *[
            {"messages": [{"role": "user", "content": "hello"}], key: value}
            for key, value in (
                ("session_id", ""),
                ("session_id", "has spaces"),
                ("session_id", 12),
                ("date", "tomorrow"),
                ("date", 20261020),
                ("title", ["bad"]),
            )
        ],
    ],
)
async def test_invalid_remember_arguments_never_reach_memory(configured, arguments):
    server, memory = configured
    async with Client(server, raise_exceptions=True) as client:
        result = await client.call_tool("kite_remember", arguments)
    assert result.is_error
    assert result.content[0].text
    memory._extract_session.assert_not_called()


async def test_remember_screens_before_extraction_and_persistence(
    memory_path, extraction_provider, caplog
):
    secret = generated_key("github", "mcp-screen#0")
    card = "4539 1488 0343 6467"
    health = "My dentist knows CanaryFern."
    family = "My daughter visits CanaryLily!"
    arguments = {
        "session_id": "blue",
        "messages": [
            {"role": "Alice", "content": f"Rotate {secret}. {health} Ship today."},
            {"role": "Bob", "content": f"Use {card}; {family} All set."},
        ],
    }
    async with Client(create_server(memory_path), raise_exceptions=True) as client:
        result = await client.call_tool("kite_remember", arguments)
    assert not result.is_error, result.content
    assert result.structured_content == {
        "status": "remembered",
        "session_id": "blue",
        "screened": {"values": 2, "private_sentences": 2},
    }
    extraction_provider.assert_called_once()
    prompt = extraction_provider.call_args.args[0]
    xml = memory_path.read_text(encoding="utf-8")
    for line, text in [
        ("blueL1|speaker_1||", "Rotate [secret]. [held]. Ship today."),
        ("blueL2|speaker_2||", "Use [card number]; [held]! All set."),
    ]:
        assert line + text in prompt
        assert text in xml
    for canary in (secret, card, "CanaryFern", "CanaryLily"):
        assert canary not in prompt + xml + result.model_dump_json() + caplog.text
    assert read_private(memory_path) == [
        PrivateSentence("blue", "blueL1", ("health",), health, "[held]"),
        PrivateSentence("blue", "blueL2", ("family",), family, "[held]"),
    ]
    for path in sidecar_folder(memory_path).iterdir():
        if path.is_file():
            assert secret.encode() not in path.read_bytes()
            assert card.encode() not in path.read_bytes()


async def test_remember_screens_metadata_and_secrets_inside_held_text(
    memory_path, extraction_provider
):
    key = generated_key("github", "mixed")
    arguments = {
        "messages": [{"role": key, "content": f"My son's doctor sent {key}."}],
        "session_id": key,
        "title": f"Rotate {key}. My dentist knows PeachCanary.",
    }
    async with Client(create_server(memory_path), raise_exceptions=True) as client:
        result = await client.call_tool("kite_remember", arguments)
    assert not result.is_error, result.content
    session = result.structured_content["session_id"]
    assert session.startswith("session-")
    assert result.structured_content["screened"] == {"values": 4, "private_sentences": 2}
    prompt = extraction_provider.call_args.args[0]
    assert f"{session}L1|speaker_1||[held]." in prompt
    visible = prompt + memory_path.read_text(encoding="utf-8") + result.model_dump_json()
    assert key.lower() not in visible.lower() and "PeachCanary" not in visible
    assert read_private(memory_path) == [
        PrivateSentence(
            session,
            f"{session}L1",
            ("family", "health"),
            "My son's doctor sent [secret].",
            "[held]",
        ),
        PrivateSentence(
            session,
            "title",
            ("health",),
            "Rotate [secret]. My dentist knows PeachCanary.",
            "[held]",
        ),
    ]
    assert key.encode() not in (sidecar_folder(memory_path) / "private.sqlite3").read_bytes()


@pytest.mark.parametrize("failure", ["provider", "codebook", "reload", "duplicate", "date"])
async def test_failed_remember_discards_only_its_private_rows(
    memory_path, extraction_provider, monkeypatch, failure
):
    args = {"session_id": "saved", "messages": [{"role": "Alice", "content": "My son called."}]}
    async with Client(create_server(memory_path), raise_exceptions=True) as client:
        assert not (await client.call_tool("kite_remember", args)).is_error
        before = memory_path.read_bytes()
        kept = read_private(memory_path)
        assert len(kept) == 1
        if failure != "duplicate":
            args["session_id"] = "retry"
        args["title"] = "My dentist called."
        if failure == "provider":
            extraction_provider.side_effect = ProviderError("offline")
        elif failure == "codebook":
            monkeypatch.setattr(
                "memoket_kite.storage.replace_durably", Mock(side_effect=OSError("disk full"))
            )
        elif failure == "reload":
            monkeypatch.setattr(Memory, "_reload", Mock(side_effect=OSError("unavailable")))
        elif failure == "date":
            args["date"] = "2026-02-31"
        for _ in range(3):
            retry = await client.call_tool("kite_remember", args)
            assert retry.is_error
            assert memory_path.read_bytes() == before
            assert read_private(memory_path) == kept
    assert extraction_provider.call_count == (
        4 if failure in {"provider", "codebook", "reload"} else 1
    )


async def test_concurrent_remember_preserves_the_winning_batch(memory_path, extraction_provider):
    first = {"session_id": "race", "messages": [{"role": "Alice", "content": "My son called."}]}
    second = {**first, "messages": [{"role": "Bob", "content": "My dentist called."}]}
    async with (
        Client(create_server(memory_path), raise_exceptions=True) as a,
        Client(create_server(memory_path), raise_exceptions=True) as b,
    ):
        left, right = await asyncio.gather(
            a.call_tool("kite_remember", first), b.call_tool("kite_remember", second)
        )
    assert left.is_error != right.is_error
    winner = second if left.is_error else first
    assert [row.original for row in read_private(memory_path)] == [winner["messages"][0]["content"]]


@pytest.mark.parametrize("error", [ProviderError, StorageError])
async def test_remember_keeps_screened_details_out_of_errors(
    memory_path, extraction_provider, caplog, error
):
    extraction_provider.side_effect = error("failure: CanaryViolet")
    args = {
        "session_id": "retry",
        "messages": [{"role": "Alice", "content": "My doctor saw CanaryViolet. " * 100}],
    }
    async with Client(create_server(memory_path), raise_exceptions=True) as client:
        failed = await client.call_tool("kite_remember", args)
    assert failed.is_error
    assert "CanaryViolet" not in failed.model_dump_json() + caplog.text + str(
        extraction_provider.call_args
    )
    assert not read_private(memory_path)
    assert b"CanaryViolet" not in (sidecar_folder(memory_path) / "private.sqlite3").read_bytes()


async def test_remember_distinguishes_literal_markers_in_recalled_sources(
    memory_path, extraction_provider, monkeypatch, caplog
):
    from memoket_kite.pipeline import answer as reader
    from memoket_kite.pipeline import compile_plan as compiler

    literal = "Use [held], [secret] and [KITE: secret] in Berlin."
    key = generated_key("github", "collision")
    text = f"{literal} Rotate {key}. My doctor knows CanaryIris."
    args = {"session_id": "visit", "messages": [{"role": "Alice", "content": text}]}
    extraction_provider.return_value = {
        "facts": [{"content": "Alice lives in Berlin.", "topics": ["places"], "src": ["visitL1"]}]
    }
    plan = {"queries": [{"select": "facts", "where": {"topics": [{"code": "places"}]}}]}
    monkeypatch.setattr(compiler, "llm_json", Mock(return_value=plan))
    answer = Mock(return_value={"answer": "Berlin.", "evidence": ["visitL1"]})
    monkeypatch.setattr(reader, "llm_json", answer)
    async with Client(create_server(memory_path), raise_exceptions=True) as client:
        result = await client.call_tool("kite_remember", args)
        assert not result.is_error, result.content
        recalled = await client.call_tool("kite_recall", {"query": QUESTION})
        answered = await client.call_tool("kite_answer", {"question": QUESTION})
    assert result.structured_content["screened"] == {"values": 1, "private_sentences": 1}
    source = recalled.structured_content["facts"][0]["sources"][0]["content"]
    assert source == answered.structured_content["evidence"][0]["sources"][0]["content"]
    assert source in extraction_provider.call_args.args[0]
    visible = (
        str(extraction_provider.call_args)
        + caplog.text
        + str(answer.call_args)
        + memory_path.read_text(encoding="utf-8")
    )
    for response in (result, recalled, answered):
        visible += response.model_dump_json()
    assert key not in visible and "CanaryIris" not in visible
    (row,) = read_private(memory_path)
    assert row.placeholder == "[KITE 2: held]"
    assert source == f"{literal} Rotate [KITE 2: secret]. {row.placeholder}."


async def test_private_write_failure_stops_remember(memory_path, extraction_provider, caplog):
    before = memory_path.read_bytes()
    folder = sidecar_folder(memory_path)
    folder.mkdir(exist_ok=True)
    (folder / "private.sqlite3").mkdir()
    arguments = {"messages": [{"role": "Alice", "content": "My doctor called CanaryLilac."}]}
    async with Client(create_server(memory_path), raise_exceptions=True) as client:
        result = await client.call_tool("kite_remember", arguments)
    assert result.is_error
    assert result.content[0].text.endswith(
        "StorageError: Could not save private entries. KITE did not call the model provider."
    )
    assert "CanaryLilac" not in result.model_dump_json() + caplog.text
    extraction_provider.assert_not_called()
    assert memory_path.read_bytes() == before


async def _screened_prompt(memory_path, provider, messages, canaries, **options):
    arguments = {"session_id": "sample", "messages": messages, **options}
    async with Client(create_server(memory_path), raise_exceptions=True) as client:
        result = await client.call_tool("kite_remember", arguments)
    assert not result.is_error, result.content
    provider.assert_called_once()
    exposed = (
        str(provider.call_args) + memory_path.read_text(encoding="utf-8") + result.model_dump_json()
    ).casefold()
    for canary in canaries:
        assert canary.casefold() not in exposed
    return provider.call_args.args[0]


async def test_remember_masks_each_secret_and_value_kind(memory_path, extraction_provider):
    values = [
        ("token=" if kind == "generic" else "", generated_key(kind, "canary"), "secret")
        for kind in KEY_FORMATS
    ] + [
        ("", "https://hooks.slack.com/services/" + generated_key("generic", "webhook"), "secret"),
        ("2FA seed: ", "JBSWY3DPEHPK3PXP", "secret"),
        ("The password is ", "BlueCanary58", "password"),
        ("暗証番号 ", "4831", "PIN"),
        ("OTP: ", "482913", "PIN"),
        ("CVV ", "729", "card security code"),
        ("security answer: ", "RedCanary", "security answer"),
        ("private key: ", "bcd123ff" * 8, "private key"),
        (
            "",
            "legal winner thank year wave sausage worth useful legal winner thank yellow",
            "seed phrase",
        ),
        ("", "4539 1488 0343 6467", "card number"),
        ("", "4111111111111111", "card number"),
        ("", "GB82 WEST 1234 5698 7654 32", "IBAN"),
        ("", "021000021", "routing number"),
        ("", "11010519491231002X", "resident ID"),
    ]
    messages = [{"role": "Alice", "content": prefix + value} for prefix, value, _ in values]
    prompt = await _screened_prompt(
        memory_path, extraction_provider, messages, [v for _, v, _ in values]
    )
    for line, (prefix, _, kind) in enumerate(values, 1):
        assert f"sampleL{line}|speaker_1||{prefix}[{kind}]" in prompt
    assert not read_private(memory_path)


async def test_remember_holds_each_ask_class_and_screens_metadata(memory_path, extraction_provider):
    held = [
        ("health", "请联系我的医生SunCanary。"),
        ("family", "My daughter is DawnCanary."),
        ("legal", "My lawyer is RoseCanary."),
        ("identity", "My passport is CoalCanary."),
        ("money", "My invoice is MintCanary."),
        ("salary", "My salary is OakCanary."),
        ("personal", "I plan to resign at PineCanary"),
        ("health", "今夜は病院でSeaCanaryに会う。"),
        ("family, health", "My sister会见了医生FirCanary。"),
    ]
    messages = [{"role": "Alice", "content": text} for _, text in held]
    messages.append({"role": "My sister AshCanary", "content": "Ship today."})
    prompt = await _screened_prompt(
        memory_path, extraction_provider, messages, ["Canary"], title="My doctor ElmCanary"
    )
    for line, (classes, _) in enumerate(held, 1):
        assert read_private(memory_path)[line].classes == tuple(classes.split(", "))
        assert f"sampleL{line}|speaker_1||[held]" in prompt
    assert "|speaker_2||Ship today." in prompt
    assert [row.original for row in read_private(memory_path)] == [
        "Alice",
        *(text for _, text in held),
        "My sister AshCanary",
        "My doctor ElmCanary",
    ]


@pytest.mark.parametrize(
    "text,canary",
    [
        ("The password is\nBlueCanary58.", "BlueCanary58"),
        ("token=\nBlueCanary58", "BlueCanary58"),
        ("My doctor requested \n  LakeCanary.", "LakeCanary"),
        ("My doc\ntor requested LakeCanary.", "LakeCanary"),
        ("我的医\n生叫LakeCanary。", "LakeCanary"),
        ("My doctor requested\nLakeCanary.", "LakeCanary"),
        ("MossCanary\nreceived my prescription.", "MossCanary"),
        ("My blood\r\ntest showed RiverCanary.", "RiverCanary"),
        ("Call Dr. StoneCanary tomorrow.", "StoneCanary"),
        ("My doctor prescribed 1.5 mg of ReedCanary.", "ReedCanary"),
        ("UPI ID lakecanary@okhdfcbank", "lakecanary"),
        ("UPI ID sample.lakecanary@okhdfcbank", "lakecanary"),
        ("My Barclays account is 20-32-53 43771899", "43771899"),
        ("微信账号 wxid_BlueCanary8", "BlueCanary8"),
        ("カード下4桁 0576", "0576"),
        ("口座番号 7654321", "7654321"),
        ("パスポート番号 AB1234567", "AB1234567"),
        ("年収 388万円", "388万円"),
        ("My PAN is ACPPM1234Z", "ACPPM1234Z"),
        ("My Number 123456789018", "123456789018"),
    ],
)
async def test_remember_screens_wrapped_sentences_and_labeled_values(
    memory_path, extraction_provider, text, canary
):
    messages = [{"role": "Alice", "content": text}]
    await _screened_prompt(memory_path, extraction_provider, messages, [canary])


async def test_remember_holds_long_and_repeated_clauses(memory_path, extraction_provider):
    long = "All set, " * 4000 + "my dentist is BlueCanary, " + "ready, " * 500 + "go."
    repeated = "My sister visits RedCanary."
    messages = [{"role": "Alice", "content": f"{long} {repeated} {repeated} Ship today."}]
    prompt = await _screened_prompt(memory_path, extraction_provider, messages, ["Canary"])
    assert "[held]. [held]. [held]. Ship today." in prompt
    assert [row.original for row in read_private(memory_path)] == [long, repeated, repeated]


async def test_remember_drops_never_class_even_inside_held_text(
    kite_home, memory_path, extraction_provider
):
    kite_home.mkdir()
    policy = {"classes": {"excluded": {"tier": "never", "words": ["violetsun"]}}}
    (kite_home / "policy.json").write_text(json.dumps(policy), encoding="utf-8")
    messages = [{"role": "Alice", "content": "My doctor knows violetsun PaleCanary."}]
    prompt = await _screened_prompt(memory_path, extraction_provider, messages, ["PaleCanary"])
    assert "||[removed]." in prompt
    assert not read_private(memory_path)


@pytest.mark.parametrize("invalid", ["invalid", '{"classes":{"health":{"tier":"share"}}}'])
async def test_remember_reloads_personal_policy_before_each_write(
    kite_home, memory_path, extraction_provider, invalid
):
    kite_home.mkdir()
    path = kite_home / "policy.json"
    path.write_text(invalid, encoding="utf-8")
    text = "My doctor called CanaryReed."
    args = {"messages": [{"role": "Alice", "content": text}]}
    async with Client(create_server(memory_path), raise_exceptions=True) as client:
        first = await client.call_tool("kite_remember", args)
        assert first.is_error and "policy" in first.content[0].text
        extraction_provider.assert_not_called()
        path.write_text('{"classes":{"health":{"tier":"open"}}}', encoding="utf-8")
        shared = await client.call_tool("kite_remember", args)
    assert not shared.is_error
    assert text in extraction_provider.call_args.args[0]
    assert shared.structured_content["screened"] == {"values": 0, "private_sentences": 0}
    assert not read_private(memory_path)


async def test_invalid_remember_arguments_do_not_echo_input(configured, caplog):
    server, memory = configured
    async with Client(server, raise_exceptions=True) as client:
        result = await client.call_tool(
            "kite_remember", {"messages": [{"content": "My doctor knows CanaryRose."}]}
        )
    assert result.is_error
    assert "CanaryRose" not in result.model_dump_json() + caplog.text
    memory._extract_session.assert_not_called()


@pytest.mark.parametrize("tool,field", [("kite_recall", "query"), ("kite_answer", "question")])
@pytest.mark.parametrize("value", ["", " \n", None, 123])
async def test_invalid_questions(configured, tool, field, value):
    server, memory = configured
    async with Client(server, raise_exceptions=True) as client:
        result = await client.call_tool(tool, {field: value})
    assert result.is_error
    memory.recall.assert_not_called()
    memory.answer_with_evidence.assert_not_called()


@pytest.mark.parametrize("tool,field", [("kite_recall", "query"), ("kite_answer", "question")])
@pytest.mark.parametrize("limit", [0, -1, True, 1.5, "10", None])
async def test_invalid_limits(configured, tool, field, limit):
    server, memory = configured
    async with Client(server, raise_exceptions=True) as client:
        result = await client.call_tool(tool, {field: QUESTION, "limit": limit})
    assert result.is_error
    memory.recall.assert_not_called()
    memory.answer_with_evidence.assert_not_called()


@pytest.mark.parametrize(
    "error", [KiteError, ConfigurationError, StorageError, ProviderError, QueryError]
)
@pytest.mark.parametrize(
    "tool,method,arguments",
    [
        ("kite_remember", "_extract_session", {"messages": [{"role": "user", "content": "hello"}]}),
        ("kite_recall", "recall", {"query": QUESTION}),
        ("kite_answer", "answer_with_evidence", {"question": QUESTION}),
    ],
)
async def test_public_errors_become_mcp_tool_errors(configured, error, tool, method, arguments):
    server, memory = configured
    getattr(memory, method).side_effect = error("original failure detail")
    async with Client(server, raise_exceptions=True) as client:
        result = await client.call_tool(tool, arguments)
    assert result.is_error
    assert f"{error.__name__}: original failure detail" in result.content[0].text


@contextmanager
def _blocked_worker(operation):
    loop = asyncio.get_running_loop()
    started = loop.create_future()
    release = Event()

    def slow(*args, **kwargs):
        loop.call_soon_threadsafe(started.set_result, current_thread())
        assert release.wait(5)
        return operation.return_value

    operation.side_effect = slow
    try:
        yield started
    finally:
        operation.side_effect = None
        release.set()


@pytest.mark.parametrize("configured", [{"timeout": 0.2}], indirect=True)
@pytest.mark.parametrize(
    "tool, field, method",
    [("kite_recall", "query", "recall"), ("kite_answer", "question", "answer_with_evidence")],
)
async def test_timed_out_worker_rejects_reads_and_queues_writes_until_it_finishes(
    configured, tool, field, method
):
    server, memory = configured
    operation = getattr(memory, method)
    async with Client(server, raise_exceptions=True) as client:
        with _blocked_worker(operation) as started:
            stopped = await client.call_tool(tool, {field: QUESTION})
            assert stopped.is_error
            assert "KITE stopped waiting after 0.2 seconds" in stopped.content[0].text
            worker = started.result()
            assert worker.daemon and worker.is_alive()
            for name, argument in [("kite_recall", "query"), ("kite_answer", "question")]:
                busy = await client.call_tool(name, {argument: QUESTION})
                assert busy.is_error
                assert "an earlier query is still running" in busy.content[0].text
            assert len(memory.method_calls) == 1
            args = {"messages": [{"role": "Alice", "content": "Good morning"}]}
            write = asyncio.create_task(client.call_tool("kite_remember", args))
            done, _ = await asyncio.wait([write], timeout=0.3)
            assert not done
            memory._extract_session.assert_not_called()
        await asyncio.to_thread(worker.join, 2)
        assert not worker.is_alive()
        assert not (await write).is_error
        memory._extract_session.assert_called_once()
        assert "recall and answer" in stopped.content[0].text
        assert "writes wait" in stopped.content[0].text
        recovered = await client.call_tool(tool, {field: QUESTION})
        assert not recovered.is_error
        assert operation.call_count == 2


@pytest.mark.parametrize("configured", [{"timeout": 0.2}], indirect=True)
async def test_recall_starts_and_times_out_even_when_worker_pool_is_full(configured, monkeypatch):
    server, memory = configured
    pool = anyio.to_thread.current_default_thread_limiter()
    monkeypatch.setattr(pool, "total_tokens", 1)
    async with Client(server, raise_exceptions=True) as client:
        async with pool:
            with _blocked_worker(memory.recall) as started:
                read = asyncio.create_task(client.call_tool("kite_recall", {"query": QUESTION}))
                done, _ = await asyncio.wait([read], timeout=1)
                assert started.done()
        stopped = await read
        assert done and stopped.is_error and "stopped waiting" in stopped.content[0].text


@pytest.mark.parametrize("configured", [{"timeout": 0.2}], indirect=True)
@pytest.mark.parametrize("blocked", ["recall", "_extract_session"])
async def test_queued_writes_leave_reads_responsive(configured, blocked, monkeypatch):
    server, memory = configured
    pool = anyio.to_thread.current_default_thread_limiter()
    monkeypatch.setattr(pool, "total_tokens", 2)
    async with Client(server, raise_exceptions=True) as client:
        with _blocked_worker(getattr(memory, blocked)) as started:
            if blocked == "recall":
                stopped = await client.call_tool("kite_recall", {"query": QUESTION})
                assert stopped.is_error and "stopped waiting" in stopped.content[0].text
            args = {"messages": [{"role": "Sam", "content": "Lunch at noon"}]}
            writes = [
                asyncio.create_task(client.call_tool("kite_remember", args)) for _ in range(3)
            ]
            await anyio.wait_all_tasks_blocked()
            await asyncio.wait_for(started, timeout=2)
            retry = asyncio.create_task(client.call_tool("kite_answer", {"question": QUESTION}))
            done, _ = await asyncio.wait([retry], timeout=1)
            assert memory._extract_session.call_count == int(blocked == "_extract_session")
        assert all(not result.is_error for result in await asyncio.gather(*writes))
        result = await retry
        expected = "still running" if blocked == "recall" else "stopped waiting"
        assert done and result.is_error and expected in result.content[0].text
        assert memory._extract_session.call_count == len(writes)
        if blocked == "recall":
            memory.answer_with_evidence.assert_not_called()
            assert not (await client.call_tool("kite_recall", {"query": QUESTION})).is_error


@pytest.mark.parametrize("read_only", [False, True])
@pytest.mark.parametrize("kind", ["missing", "directory", "malformed", "unreadable"])
def test_invalid_memory_configuration(memory_path, monkeypatch, kind, read_only):
    if kind == "missing":
        memory_path.unlink()
    elif kind == "directory":
        memory_path = memory_path.parent
    elif kind == "malformed":
        memory_path.write_text("<broken", encoding="utf-8")
    else:
        real_access = os.access
        monkeypatch.setattr(
            "memoket_kite.mcp.server.os.access",
            lambda path, mode: path != memory_path and real_access(path, mode),
        )
    with pytest.raises(ConfigurationError, match="memory"):
        create_server(memory_path, read_only=read_only)


@pytest.mark.parametrize("denied", ["file", "parent"])
def test_read_only_requires_no_write_access_but_default_does(memory_path, monkeypatch, denied):
    real_access = os.access
    refused = memory_path if denied == "file" else memory_path.parent
    access = Mock(
        side_effect=lambda path, mode: (
            False if path == refused and mode & os.W_OK else real_access(path, mode)
        )
    )
    monkeypatch.setattr("memoket_kite.mcp.server.os.access", access)

    create_server(memory_path, read_only=True)
    access.assert_called_once_with(memory_path.resolve(), os.R_OK)
    with pytest.raises(ConfigurationError, match="writable"):
        create_server(memory_path)


def test_cli_configuration_errors_go_only_to_stderr(tmp_path, capsys):
    with pytest.raises(SystemExit) as info:
        main(["--memory", str(tmp_path / "missing.xml")])
    assert info.value.code == 2
    output = capsys.readouterr()
    assert output.out == ""
    assert "could not configure memory" in output.err


@pytest.mark.parametrize("timeout", ["0.2", "0", "-1", "3600.1", "nan", "inf", "never"])
def test_cli_rejects_invalid_wait_limits(memory_path, capsys, timeout):
    with pytest.raises(SystemExit) as stopped:
        main(["--memory", str(memory_path), "--timeout", timeout, "--check"])
    assert stopped.value.code == 2
    output = capsys.readouterr()
    assert not output.out and "--timeout" in output.err
    if timeout != "never":
        assert output.err.endswith("--timeout must be between 1 and 3600 seconds\n")


def test_server_accepts_positive_fractional_waits_below_the_cli_minimum(memory_path):
    create_server(memory_path, timeout=0.2)
    for timeout in (0, True, float("nan"), 3600.1):
        with pytest.raises(ConfigurationError) as error:
            create_server(memory_path, timeout=timeout)
        assert str(error.value) == "timeout must be positive and at most 3600 seconds"


@pytest.mark.parametrize("read_only", [False, True])
@pytest.mark.parametrize("timeout", [None, 1, 1.5, 3600])
def test_cli_runs_only_stdio(memory_path, monkeypatch, read_only, timeout, capsys):
    monkeypatch.setattr(sys.stdin, "isatty", lambda: False)
    server = Mock()
    factory = Mock(return_value=server)
    monkeypatch.setattr("memoket_kite.mcp.server.create_server", factory)
    args = ["--memory", str(memory_path), *(["--read-only"] if read_only else [])]
    if timeout is not None:
        args += ["--timeout", str(timeout)]
    main(args)
    factory.assert_called_once_with(memory_path, read_only=read_only, timeout=timeout or 60)
    server.run.assert_called_once_with(transport="stdio")
    output = capsys.readouterr()
    assert output.out == ""
    assert output.err.splitlines() == [
        "kite-mcp is for evaluation. Connect agents with kite mcp --agent NAME."
    ]


@pytest.mark.parametrize(
    "models",
    [
        {},
        {"model": "gpt-4.1-mini"},
        {"answer_model": "gpt-4.1"},
        {"model": "gpt-4.1-mini", "answer_model": "gpt-4.1"},
    ],
)
@pytest.mark.parametrize("read_only", [False, True])
def test_cli_forwards_only_supplied_models_to_memory_load(
    memory_path, monkeypatch, capsys, models, read_only
):
    load = Mock(return_value=Mock(spec=Memory, governed=False))
    run = Mock()
    monkeypatch.setattr(sys.stdin, "isatty", lambda: True)
    monkeypatch.setattr(Memory, "load", load)
    monkeypatch.setattr("mcp.server.MCPServer.run", run)
    arguments = ["--memory", str(memory_path)]
    if read_only:
        arguments.append("--read-only")
    for key, value in models.items():
        arguments.extend(["--" + key.replace("_", "-"), f"  {value}  "])

    main(arguments)

    load.assert_called_once_with(memory_path.resolve(), **models)
    run.assert_called_once_with(transport="stdio")
    output = capsys.readouterr()
    assert output.out == output.err == ""


@pytest.mark.parametrize("missing", [False, True])
def test_missing_or_incompatible_sdk_has_an_actionable_error(memory_path, monkeypatch, missing):
    real_import = builtins.__import__

    def without_sdk(name, *args, **kwargs):
        if name == "mcp.server":
            if missing:
                raise ModuleNotFoundError("No module named 'mcp'", name="mcp")
            raise ImportError("cannot import name 'MCPServer' from 'mcp.server'", name=name)
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", without_sdk)
    with pytest.raises(
        ConfigurationError, match=r'mcp>=2\.3,<3.*pip install "memoket-kite\[mcp\]"'
    ):
        create_server(memory_path)


def test_module_import_without_sdk_has_no_side_effects():
    script = """
import builtins, contextlib, io, os, socket
real_import = builtins.__import__
def without_sdk(name, *args, **kwargs):
    if name.split('.')[0] in ('mcp', 'pydantic'):
        raise AssertionError('optional SDK imported at module import')
    return real_import(name, *args, **kwargs)
builtins.__import__ = without_sdk
def no_network(*args, **kwargs):
    raise AssertionError('network at module import')
socket.socket.connect = no_network
before = dict(os.environ)
output = io.StringIO()
with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
    import memoket_kite.mcp.server
assert not output.getvalue(), output.getvalue()
assert dict(os.environ) == before
"""
    subprocess.run([sys.executable, "-c", script], check=True, capture_output=True, timeout=10)


@pytest.mark.parametrize("read_only", [False, True])
async def test_stdio_client_connects_and_lists_tools_without_provider(
    memory_path, monkeypatch, read_only, kite_home
):
    # This subprocess never performs an LLM operation; the actual pipe transport
    # and CLI must initialize successfully with no provider configuration.
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    params = StdioServerParameters(
        command=sys.executable,
        env={"KITE_HOME": str(kite_home), "PYTHONPATH": str(ROOT / "src")},
        args=[
            "-m",
            "memoket_kite.mcp.server",
            "--memory",
            str(memory_path),
            *(["--read-only"] if read_only else []),
        ],
    )
    async with Client(params, mode="legacy") as client:
        assert client.server_info.version == __version__
        tools = (await client.list_tools()).tools
    expected = {"kite_recall", "kite_answer"}
    if not read_only:
        expected.add("kite_remember")
    assert {tool.name for tool in tools} == expected


@pytest.mark.parametrize(
    "non_writable",
    [False, pytest.param(True, marks=pytest.mark.skipif(os.name != "posix", reason="POSIX modes"))],
)
async def test_read_only_recall_and_answer_leave_memory_bytes_unchanged(
    memory_path, monkeypatch, non_writable
):
    """Real load, retrieval, and answering; only provider responses are scripted."""
    from memoket_kite.pipeline import answer as reader
    from memoket_kite.pipeline import compile_plan as compiler

    memory_path.write_bytes((ROOT / "examples" / "data" / "demo_codebook.xml").read_bytes())
    before = memory_path.read_bytes()
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("OPENAI_BASE_URL", raising=False)
    monkeypatch.setattr("memoket_kite.memory.ensure_configured", lambda model: None)
    monkeypatch.setattr(
        compiler,
        "llm_json",
        lambda *args, **kwargs: {
            "queries": [{"select": "facts", "where": {"topics": [{"code": "marathon_training"}]}}],
            "intent": "factual",
        },
    )
    reader_calls = []

    def scripted_reader(prompt, **kwargs):
        evidence = prompt.split("EVIDENCE:\n", 1)[1]
        assert "s1L1" in evidence and "Shanghai Marathon" in evidence
        reader_calls.append(prompt)
        return {"answer": "The Shanghai Marathon.", "evidence": ["s1L1"]}

    monkeypatch.setattr(reader, "llm_json", scripted_reader)
    mode = memory_path.stat().st_mode
    try:
        if non_writable:
            # Do not assert os.access(W_OK): root may still report write access.
            memory_path.chmod(mode & ~0o222)
        async with Client(
            create_server(memory_path, read_only=True), raise_exceptions=True
        ) as client:
            question = "What race is Alice training for?"
            recalled = await client.call_tool("kite_recall", {"query": question, "limit": 1})
            assert not recalled.is_error, recalled.content
            assert recalled.structured_content["facts"][0]["id"] == "s1F1"
            assert memory_path.read_bytes() == before

            answered = await client.call_tool("kite_answer", {"question": question, "limit": 1})
            assert not answered.is_error, answered.content
            assert answered.structured_content["answer"] == "The Shanghai Marathon."
            assert answered.structured_content["citations"] == ["s1L1"]
            assert answered.structured_content["evidence"][0]["id"] == "s1F1"
        assert len(reader_calls) == 1
        after = memory_path.read_bytes()
        assert after == before
    finally:
        memory_path.chmod(mode)


async def test_temporal_update_persists_and_newer_evidence_wins(memory_path, monkeypatch):
    """Only model responses are scripted; KITE extracts, saves, sorts and packs.

    A one-fact limit makes a missing/reversed temporal sort observable: the
    reader asserts that it actually saw the selected source, before replying.
    """
    from memoket_kite.pipeline import answer as reader
    from memoket_kite.pipeline import compile_plan as compiler
    from memoket_kite.pipeline import extract as extraction

    monkeypatch.setattr("memoket_kite.memory.ensure_configured", lambda model: None)
    responses = iter(
        [
            ("move-1", "2026-07-26", "The user moved to Tokyo.", "Tokyo"),
            ("move-2", "2026-10-20", "The user moved from Tokyo to Berlin.", "Berlin"),
        ]
    )

    def scripted_extract(prompt, **kwargs):
        session, date, content, place = next(responses)
        assert f"{session}L1" in prompt
        return {
            "facts": [
                {
                    "content": content,
                    "kind": "event",
                    "who": "user",
                    "t": date,
                    "topics": ["places"],
                    "src": [f"{session}L1"],
                    "facets": {"event": ["move"], "place": [place]},
                }
            ],
            "proposals": [],
        }

    monkeypatch.setattr(extraction, "llm_json", scripted_extract)
    monkeypatch.setattr(
        compiler,
        "llm_json",
        lambda *args, **kwargs: {
            "queries": [
                {
                    "select": "facts",
                    "where": {"topics": [{"code": "places"}], "who": ["user"], "event": ["move"]},
                    "pipe": [{"op": "sort", "key": "t", "desc": True}, {"op": "head", "n": 1}],
                }
            ],
            "intent": "factual",
        },
    )
    reader_calls = []

    def scripted_reader(prompt, **kwargs):
        # Read the evidence section, not a fixed response detached from retrieval.
        evidence = prompt.split("EVIDENCE:\n", 1)[1]
        assert "most recent wins" in prompt
        if "move-2L1" in evidence:
            assert "2026-10-20" in evidence
            assert "move-1L1" not in evidence
            reader_calls.append("Berlin")
            return {"answer": "Berlin", "evidence": ["move-2L1"]}
        assert "move-1L1" in evidence and "2026-07-26" in evidence
        reader_calls.append("Tokyo")
        return {"answer": "Tokyo", "evidence": ["move-1L1"]}

    monkeypatch.setattr(reader, "llm_json", scripted_reader)
    server = create_server(memory_path)
    async with Client(server, raise_exceptions=True) as client:
        for session, date, message, city in (
            ("move-1", "2026-07-26", "I moved to Tokyo.", "Tokyo"),
            ("move-2", "2026-10-20", "I moved from Tokyo to Berlin.", "Berlin"),
        ):
            remembered = await client.call_tool(
                "kite_remember",
                {
                    "messages": [{"role": "user", "content": message}],
                    "session_id": session,
                    "date": date,
                },
            )
            assert not remembered.is_error, remembered.content
            recalled = await client.call_tool("kite_recall", {"query": QUESTION, "limit": 1})
            answered = await client.call_tool("kite_answer", {"question": QUESTION, "limit": 1})
            assert not recalled.is_error, recalled.content
            assert not answered.is_error, answered.content
            data = answered.structured_content
            assert data["answer"] == city
            assert data["citations"] == [f"{session}L1"]
            for facts in (recalled.structured_content["facts"], data["evidence"]):
                assert len(facts) == 1
                assert facts[0]["id"] == f"{session}F1"
                assert facts[0]["sources"] == [
                    {
                        "id": f"{session}L1",
                        "date": date,
                        "role": "user",
                        "content": message,
                    }
                ]
            print(json.dumps({"after": session, **data}, sort_keys=True))

        duplicate = await client.call_tool(
            "kite_remember",
            {
                "messages": [{"role": "user", "content": "Duplicate"}],
                "session_id": "move-2",
            },
        )
        assert duplicate.is_error and "already exists" in duplicate.content[0].text
        invalid_date = await client.call_tool(
            "kite_remember",
            {
                "messages": [{"role": "user", "content": "Bad date"}],
                "date": "2026-02-31",
            },
        )
        assert invalid_date.is_error and "valid ISO date" in invalid_date.content[0].text

    assert reader_calls == ["Tokyo", "Berlin"]
    xml = memory_path.read_text(encoding="utf-8")
    assert "move-1F1" in xml and "move-2F1" in xml
    # A fresh server sees the same persisted artifact, with no second ingestion.
    async with Client(create_server(memory_path), raise_exceptions=True) as client:
        result = await client.call_tool("kite_recall", {"query": QUESTION, "limit": 1})
    assert result.structured_content["facts"][0]["sources"][0]["id"] == "move-2L1"


async def test_remember_screens_session_ids_and_detached_vocabulary(
    memory_path, extraction_provider
):
    memory_path.write_text(
        '<codebook><vocab><topic code="willowcanary"/><topic code="item" parents="willowcanary"/>'
        '<entity code="birchcanary"><alias>orchid</alias></entity></vocab>'
        '<timeline><session id="visit" date="2026-01-01">'
        '<fact id="visitF1" topics="item" entities="orchid">My doctor called.</fact>'
        "</session></timeline></codebook>"
    )
    args = {
        "messages": [{"role": "user", "content": "My passport no. ZX5473912."}],
        "session_id": "flight_ZX5473912",
    }
    async with Client(create_server(memory_path), raise_exceptions=True) as client:
        result = await client.call_tool("kite_remember", args)
    assert not result.is_error, result.content
    prompt = extraction_provider.call_args.args[0].casefold()
    assert "willowcanary" not in prompt and "birchcanary" not in prompt
    assert (
        "zx5473912" not in prompt + (memory_path.read_text() + result.model_dump_json()).casefold()
    )


async def test_remember_stops_when_the_supplied_date_is_held(
    memory_path, extraction_provider, kite_home
):
    kite_home.mkdir()
    policy = {"classes": {"blocked": {"tier": "ask", "words": ["2026-03-17"]}}}
    (kite_home / "policy.json").write_text(json.dumps(policy))
    args = {"messages": [{"role": "user", "content": "Plan the launch."}], "date": "2026-03-17"}
    async with Client(create_server(memory_path), raise_exceptions=True) as client:
        result = await client.call_tool("kite_remember", args)
    assert result.is_error
    extraction_provider.assert_not_called()
    assert "2026-03-17" not in memory_path.read_text() + result.model_dump_json()


async def test_remember_replaces_ids_that_resolve_to_protected_names(
    memory_path, extraction_provider
):
    memory_path.write_text(
        '<codebook><vocab><entity code="teal_canary" name="My dentist"/></vocab>'
        "<timeline/></codebook>"
    )
    args = {
        "messages": [{"role": "user", "content": "Ship Friday."}],
        "session_id": "flight.TealCanary",
    }
    async with Client(create_server(memory_path), raise_exceptions=True) as client:
        result = await client.call_tool("kite_remember", args)
    assert not result.is_error, result.content
    assert (
        "canary"
        not in (extraction_provider.call_args.args[0] + result.model_dump_json()).casefold()
    )
    assert "flight.TealCanary" not in memory_path.read_text()
