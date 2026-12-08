"""Offline MCP contracts, including real XML persistence and temporal retrieval."""

import builtins
import json
import os
import subprocess
import sys
from pathlib import Path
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
from memoket_kite.mcp.server import create_server, main

pytest.importorskip("mcp")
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
def configured(monkeypatch, memory_path, fact):
    memory = Mock(spec=Memory, governed=False)
    memory.remember.return_value = [fact]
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
    server = create_server(memory_path)
    load.assert_called_once_with(memory_path.resolve())
    return server, memory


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
    memory.remember.assert_not_called()


async def test_remember_forwards_public_arguments_and_serializes(configured, fact):
    server, memory = configured
    arguments = {
        "messages": [{"role": "user", "content": "I moved from Tokyo to Berlin."}],
        "session_id": "move-2",
        "date": "2026-10-20",
        "title": "A move",
    }
    async with Client(server, raise_exceptions=True) as client:
        result = await client.call_tool("kite_remember", arguments)
    assert not result.is_error
    memory.remember.assert_called_once_with(
        arguments["messages"], session_id="move-2", date="2026-10-20", title="A move"
    )
    data = result.structured_content
    assert data["status"] == "remembered"
    assert data["session_id"] == "move-2"
    assert data["facts"][0]["content"] == fact.content
    assert data["facts"][0]["sources"] == [dict(fact.sources[0])]
    assert data["facts"][0]["topics"] == ["places"]
    assert "metadata" not in data["facts"][0]
    assert json.loads(result.content[0].text) == data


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
        assert result.structured_content["facts"] == []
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
    memory.remember.assert_not_called()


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
        ("kite_remember", "remember", {"messages": [{"role": "user", "content": "hello"}]}),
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


@pytest.mark.parametrize("read_only", [False, True])
def test_cli_runs_only_stdio(memory_path, monkeypatch, read_only):
    server = Mock()
    factory = Mock(return_value=server)
    monkeypatch.setattr("memoket_kite.mcp.server.create_server", factory)
    main(["--memory", str(memory_path), *(["--read-only"] if read_only else [])])
    factory.assert_called_once_with(memory_path, read_only=read_only)
    server.run.assert_called_once_with(transport="stdio")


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
    memory_path, monkeypatch, read_only
):
    # This subprocess never performs an LLM operation; the actual pipe transport
    # and CLI must initialize successfully with no provider configuration.
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    params = StdioServerParameters(
        command=sys.executable,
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
