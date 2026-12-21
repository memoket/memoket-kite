"""`kite mcp` through the MCP SDK: tool names, schemas, identity, and governed results."""

from __future__ import annotations

import asyncio
import json
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from threading import Event

import pytest

from memoket_kite.agent import PERSON, NoteInput
from memoket_kite.agent.mcp import SERVER_NAME, create_server
from memoket_kite.agent.memory import POLICY_BROKEN
from memoket_kite.agent.notes import FORGET_REASONS, NOTE_KINDS, NOTE_SPEAKERS
from memoket_kite.agent.operations.recall import PAYLOAD_LIMIT
from memoket_kite.cli import main
from memoket_kite.governance.conformance import generated_key

from .helpers import (
    HOLD_QUOTES,
    answer_with,
    assert_absent_from_files,
    read_receipts,
    secret_refusal,
    write_book,
)

pytest.importorskip("mcp")
from mcp import Client  # noqa: E402
from mcp.client.stdio import StdioServerParameters  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
pytestmark = pytest.mark.anyio


@pytest.fixture
async def client(open_as):
    async with Client(create_server(open_as()), raise_exceptions=True) as connection:
        yield connection


def _json(result) -> dict:
    """A tool's answer: compact JSON text and nothing else."""
    assert result.structured_content is None
    (content,) = result.content
    return json.loads(content.text)


def _plugin_example():
    source = (ROOT / "plugins/kite/hooks/fixtures/agent.ts").read_text("utf-8")
    return json.loads(source[source.index("{") :])


async def test_plugin_review_and_access_fields_match_the_server(memory_as, clock):
    example = _plugin_example()
    shared, held = example["overview"]["review"]["notes"]
    memory_as(shared["by"]).remember([NoteInput(shared["text"], kind="todo")])
    memory_as(held["by"]).remember([NoteInput("My dentist visit is Friday.", kind="todo")])
    clock.advance(days=40)
    questions = []
    server = create_server(memory_as("claude-code"))
    card = example["schema"]["properties"]["answer"]["x-kite-access"]
    (access,) = memory_as("cursor").remember([NoteInput("My dentist visit is Monday.")])["stored"]
    key = access["id"]
    async with Client(
        server, mode="legacy", elicitation_callback=answer_with(questions, "no")
    ) as reader:
        await reader.call_tool("request_access", {"ids": [key], "reason": card["reason"]})
    answer = questions[0].requested_schema["properties"]["answer"]
    assert answer["x-kite-access"] == {
        "reason": card["reason"],
        "notes": {key: card["notes"][held["id"]]},
    }
    overview = memory_as("cursor").overview()
    assert overview["review"]["count"] == example["overview"]["review"]["count"]
    for sample, row in zip((shared, held), overview["review"]["notes"], strict=True):
        assert sample.items() <= (row | {"id": sample["id"]}).items()
    assert "text" not in overview["review"]["notes"][1]


async def test_read_only_servers_offer_access_requests_but_no_writes(open_as, client):
    tools = {tool.name: tool for tool in (await client.list_tools()).tools}
    reads = {"overview", "recall", "query", "history", "request_access"}
    assert set(tools) == reads | {"remember", "remember_conversation", "forget"}
    assert set(tools) == set(_plugin_example()["tools"])
    assert tools["recall"].annotations.read_only_hint is True
    assert tools["history"].annotations.read_only_hint is True
    conversation = tools["remember_conversation"]
    assert conversation.annotations.read_only_hint is False
    assert conversation.annotations.open_world_hint is True
    assert conversation.input_schema["required"] == ["messages"]
    assert set(conversation.input_schema["properties"]) == {"messages", "title", "memory"}
    assert tools["forget"].annotations.destructive_hint is True
    read_only = create_server(open_as(), read_only=True)
    assert read_only.name == SERVER_NAME == "kite_memory"
    async with Client(read_only) as reader:
        assert {tool.name for tool in (await reader.list_tools()).tools} == reads
        rejected = await reader.call_tool("remember", {"notes": [{"text": "Beacon uses 7070."}]})
        assert rejected.is_error and "Unknown tool: remember" in rejected.content[0].text


async def test_tool_schemas_advertise_limits_and_leave_identity_to_the_host(client):
    tools = {tool.name: tool for tool in (await client.list_tools()).tools}
    note = tools["remember"].input_schema["$defs"]["Note"]["properties"]
    args = {k for tool in tools.values() for k in tool.input_schema.get("properties", {})}
    assert (set(note) | args).isdisjoint({"project", "agent", "by", "origin", "user_asked"})
    where = tools["query"].input_schema["$defs"]["Where"]["properties"]
    assert tuple(note["kind"]["enum"]) == NOTE_KINDS
    assert tuple(where["kind"]["items"]["enum"]) == NOTE_KINDS
    assert (tuple(note["speaker"]["enum"]), note["speaker"]["default"]) == (NOTE_SPEAKERS, "self")
    assert note["text"]["maxLength"] == 2000 and note["topics"]["maxItems"] == 8
    assert note["supersedes"]["maxItems"] == 100 and "valid_until" in note
    assert tools["forget"].input_schema["properties"]["chain"]["default"] is False
    assert tools["remember"].input_schema["properties"]["notes"]["maxItems"] == 20
    assert tuple(tools["forget"].input_schema["properties"]["reason"]["enum"]) == FORGET_REASONS
    assert tools["recall"].input_schema["properties"]["limit"]["maximum"] == 50
    assert "only when the person asks" in tools["recall"].description


async def test_read_only_history_applies_policy_before_chain_forget(client, open_as, write_policy):
    async def save(**note):
        result = _json(await client.call_tool("remember", {"notes": [note]}))
        return result["stored"][0]["id"]

    old = await save(text="The lighthouse tour begins on Friday.")
    new = await save(
        text="The lighthouse tour begins on Sunday.", supersedes=[old], valid_until="2099-12-31"
    )
    (current,) = _json(await client.call_tool("recall", {"query": "lighthouse"}))["notes"]
    assert (current["id"], current["valid_until"]) == (new, "2099-12-31")
    async with Client(create_server(open_as("cursor"), read_only=True)) as reader:
        result = _json(await reader.call_tool("history", {"note_id": old}))
        assert [row["id"] for row in result["notes"]] == [old, new]
        assert result["notes"][0]["superseded_by"] == new
        write_policy({"classes": {"friday": {"tier": "never", "words": ["Friday"]}}})
        result = _json(await reader.call_tool("history", {"note_id": new}))
        assert [row["id"] for row in result["notes"]] == [new]
        assert old not in json.dumps(result)
    result = _json(await client.call_tool("forget", {"ids": [new], "chain": True}))
    assert set(result["forgot"]) == {old, new}


async def test_write_titles_use_only_the_first_line_of_each_accepted_contribution(client, open_as):
    first = "Review the release notes"
    long = "Send invitations " * 10
    notes = [
        {"text": first + ".\r\nBodyCanary", "source": "SourceCanary"},
        {"text": first + "!\nBodyCanary"},
        {"text": long},
        {"text": "RefusedCanary", "replaces": ["team.~1234567890abcdef"]},
    ]
    saved = _json(await client.call_tool("remember", {"notes": notes}))
    assert [row["title"] for row in saved["stored"]] == [first + ".", first + "!", long[:79] + "…"]
    assert saved["refused"][0]["code"] == "read_only"
    assert "Canary" not in json.dumps(saved)
    retry = _json(await client.call_tool("remember", {"notes": [notes[0]]}))
    assert retry["stored"][0]["existing"] and retry["stored"][0]["title"] == first + "."
    assert first not in json.dumps(read_receipts(open_as()))


async def test_mcp_forget_preserves_other_contributors(client, open_as):
    text = "Inspect the lighthouse every morning."
    saved = await client.call_tool("remember", {"notes": [{"text": text, "source": "file:a"}]})
    note_id = _json(saved)["stored"][0]["id"]
    async with Client(create_server(open_as("cursor"))) as other:
        merged = await other.call_tool("remember", {"notes": [{"text": text, "source": "file:b"}]})
        assert _json(merged)["stored"][0]["id"] == note_id
        (row,) = _json(await client.call_tool("overview", {}))["notes"]
        assert {x["by"]: x["source"] for x in row["sources"]} == {
            "codex": "file:a",
            "cursor": "file:b",
        }
        result = _json(await client.call_tool("forget", {"ids": [note_id]}))
        assert result["withdrawn"] == [note_id] and not result["forgot"]
        (row,) = _json(await other.call_tool("recall", {"query": "lighthouse"}))["notes"]
        assert row["by"] == "cursor" and "file:a" not in json.dumps(row)


@pytest.mark.parametrize("read_only", [False, True])
async def test_mcp_session_approval_is_read_only(open_as, read_only):
    writer = open_as("cursor")
    old = NoteInput("My dentist appointment is on Friday.", source="calendar")
    first = writer.remember([old])["stored"][0]["id"]
    current = NoteInput(
        "My dentist appointment is on Monday.", source="calendar", supersedes=[first]
    )
    last = writer.remember([current])["stored"][0]["id"]
    server = create_server(open_as(), read_only=read_only)
    questions = []
    args = {"note_id": last}
    async with Client(server, elicitation_callback=answer_with(questions, "once")) as reader:
        held = _json(await reader.call_tool("history", args))["notes"]
        assert [row["id"] for row in held] == [first, last]
        assert all(
            row["held"] == "ask" and "text" not in row and "source" not in row for row in held
        )
        request = {"ids": [last], "reason": "Plan around the appointment."}
        assert _json(await reader.call_tool("request_access", request))["granted"]
        shown = _json(await reader.call_tool("history", args))["notes"]
        assert [row["text"] for row in shown] == [old.text, current.text]
        assert all(row["rule"] == "kite.read.once" for row in shown)
        if not read_only:
            update = {"text": "The appointment moved to Tuesday.", "supersedes": [last]}
            denied = _json(await reader.call_tool("remember", {"notes": [update]}))
            assert not denied["stored"] and denied["not_found"] == [last]
            copy = {"text": current.text, "source": "chat"}
            separate = _json(await reader.call_tool("remember", {"notes": [copy]}))
            assert separate["stored"][0]["id"] != last
            deletion = _json(await reader.call_tool("forget", {"ids": [last], "chain": True}))
            assert not deletion["forgot"] and deletion["not_found"] == [last]
            assert _json(await reader.call_tool("history", args))["notes"] == shown
    assert len(questions) == 1
    async with Client(server) as reader:
        assert _json(await reader.call_tool("history", args))["notes"] == held


async def test_saved_grant_covers_expired_history_after_reconnect(open_as):
    writer = open_as("cursor")
    old = NoteInput("My dentist appointment was on Friday.", valid_until="2026-12-01")
    active = NoteInput("My dentist appointment is on Monday.")
    expired, current = [item["id"] for item in writer.remember([old, active])["stored"]]
    questions = []
    async with Client(
        create_server(open_as()), elicitation_callback=answer_with(questions, "always")
    ) as reader:
        result = _json(await reader.call_tool("recall", {"query": "health"}))
        assert result["expired"] == 1 and [row["id"] for row in result["notes"]] == [current]
        request = {"ids": [current], "reason": "Check the calendar."}
        assert _json(await reader.call_tool("request_access", request))["granted"]
    async with Client(create_server(open_as(), read_only=True)) as reader:
        result = _json(await reader.call_tool("history", {"note_id": expired}))
        (row,) = result["notes"]
        assert row["rule"] == "kite.read.granted" and row["text"] == old.text
        assert row["valid_until"] == old.valid_until


async def test_held_source_restricts_merged_history(open_as):
    text = "Reserve the meeting room on Monday."
    writer = open_as("cursor")
    note_id = writer.remember([NoteInput(text, source="file:agenda.md")])["stored"][0]["id"]
    private = "My dentist appointment is on Monday."
    joined = open_as("codex").remember([NoteInput(text, source=private)])
    assert joined["stored"][0]["id"] == note_id
    async with Client(create_server(open_as("claude-code"), read_only=True)) as reader:
        result = _json(await reader.call_tool("history", {"note_id": note_id}))
        (card,) = result["notes"]
        assert card["held"] == "ask" and card["requestable"]
        assert {"source", "sources", "text", "topics"}.isdisjoint(card)
        assert private not in json.dumps(result)


async def test_other_agents_can_recall_the_writer_and_forget_the_note(client, open_as):
    notes = [{"text": "Ship the beacon release on Thursdays.", "kind": "decision"}]
    stored = await client.call_tool("remember", {"notes": notes})
    (entry,) = _json(stored)["stored"]
    async with Client(create_server(open_as("claude-code"))) as reader:
        found = await reader.call_tool("recall", {"query": "beacon"})
        (note,) = _json(found)["notes"]
        assert (note["id"], note["by"], note["action"]) == (entry["id"], "codex", "share")
        assert found.content[0].text == json.dumps(
            _json(found), ensure_ascii=False, separators=(",", ":")
        )
        forgot = await reader.call_tool("forget", {"ids": [entry["id"]], "reason": "wrong"})
        assert _json(forgot)["forgot"] == [entry["id"]]
    again = await client.call_tool("remember", {"notes": notes})
    assert _json(again)["refused"][0]["code"] == "forgotten"


async def test_a_recall_answer_stays_within_the_byte_cap(client):
    notes = [{"text": f"lighthouse {n} " + "灯" * 1980, "source": "灯 " * 990} for n in range(2)]
    await client.call_tool("remember", {"notes": notes})
    found = await client.call_tool("recall", {"query": "lighthouse"})
    assert len(found.content[0].text.encode("utf-8")) <= PAYLOAD_LIMIT
    assert len(_json(found)["notes"]) == 1


@pytest.mark.parametrize("invalid", [{"kind": "rumor"}, {"by": "user"}, {"speaker": "user"}])
async def test_schema_violations_reject_the_whole_call(client, memory_file, invalid):
    notes = [{"text": "Beacon uses port 7070."}, {"text": "Beacon uses 7071.", **invalid}]
    result = await client.call_tool("remember", {"notes": notes})
    assert result.is_error and not memory_file.exists()


async def test_a_quote_rule_can_hold_notes_even_from_the_writer(
    client, open_as, exported_xml, write_policy
):
    quote = "Mira said the lantern demo slips to Friday."
    notes = [{"text": quote, "speaker": "other"}, {"text": "The lantern demo runs from main."}]
    quoted, own = (
        entry["id"]
        for entry in _json(await client.call_tool("remember", {"notes": notes}))["stored"]
    )
    facts = {fact.get("id"): fact for fact in ET.parse(exported_xml()).getroot().iter("fact")}
    assert [facts[note].get("speaker") for note in (quoted, own)] == ["other", "agent"]
    assert facts[quoted].get("origin") == "agent" and facts[quoted].get("by") == "codex"

    async with Client(create_server(open_as("claude-code"))) as other_agent:
        for reader, rule in ((client, "kite.read.own"), (other_agent, "kite.read.default")):
            seen = _json(await reader.call_tool("overview", {}))
            rows = {row["id"]: row for row in seen["notes"]}
            assert rows[quoted]["text"] == quote and rows[quoted]["speaker"] == "other"
            assert rows[quoted]["rule"] == rows[own]["rule"] == rule
        write_policy({"rules": {"read": [HOLD_QUOTES]}})
        for reader in (client, other_agent):
            seen = await reader.call_tool("overview", {})
            assert "Mira" not in seen.content[0].text
            rows = {row["id"]: row for row in _json(seen)["notes"]}
            assert rows[quoted] | {"at": ""} == {
                "id": quoted,
                "kind": "fact",
                "classes": [],
                "project": "demo",
                "speaker": "other",
                "by": "codex",
                "at": "",
                "action": "summary",
                "rule": "me.hold-quotes",
            }
            assert rows[own]["action"] == "share" and "speaker" not in rows[own]

    (held,) = [row for row in open_as(caller=PERSON).overview()["notes"] if row["id"] == quoted]
    assert (held["action"], held["rule"]) == ("summary", "me.hold-quotes")
    quotes = {"id": "me.quotes", "if": {"agent": "cli", "speaker": "other"}, "then": "share"}
    write_policy({"rules": {"read": [quotes, HOLD_QUOTES]}})
    (shown,) = [row for row in open_as(caller=PERSON).overview()["notes"] if row["id"] == quoted]
    assert (shown["text"], shown["speaker"], shown["rule"]) == (quote, "other", "me.quotes")
    still = _json(await client.call_tool("overview", {}))["notes"]
    assert [row["action"] for row in still if row["id"] == quoted] == ["summary"]


@pytest.mark.parametrize("code", ["secret", "invalid"])
async def test_a_refusal_never_echoes_the_text_and_keeps_valid_peers(client, code):
    text = generated_key("anthropic", "mcp-echo#0") if code == "secret" else "lighthouse " * 200
    notes = [{"text": text}, {"text": "Beacon uses port 7070."}]
    result = await client.call_tool("remember", {"notes": notes})
    assert not result.is_error and text not in result.content[0].text
    answer = _json(result)
    refused = (
        secret_refusal()
        if code == "secret"
        else {"index": 0, "field": "text", "code": code, "rule": f"kite.write.{code}"}
    )
    assert answer["refused"] == [refused]
    assert [entry["index"] for entry in answer["stored"]] == [1]


async def test_a_running_server_applies_policy_changes_and_reports_errors(client, write_policy):
    await client.call_tool("remember", {"notes": [{"text": "Beacon uses port 7070."}]})
    write_policy(
        {"rules": {"read": [{"id": "codex-none", "if": {"agent": "codex"}, "then": "withhold"}]}}
    )
    assert _json(await client.call_tool("recall", {"query": "beacon"}))["notes"] == []
    write_policy("[]")
    recalled = await client.call_tool("recall", {"query": "beacon"})
    assert recalled.is_error and POLICY_BROKEN in recalled.content[0].text
    assert _json(await client.call_tool("overview", {}))["policy"]["errors"] >= 1


async def test_server_queue_counts_against_read_deadline(open_as, monkeypatch):
    reader = open_as()
    reader.query_seconds = 0.1
    started, release = Event(), Event()
    request = reader.access_request

    def paused(*args, **kwargs):
        started.set()
        assert release.wait(5)
        return request(*args, **kwargs)

    monkeypatch.setattr(reader, "access_request", paused)
    monkeypatch.setattr("memoket_kite.agent.mcp.LOCK_SECONDS", 0.1)
    access = {"ids": ["unknown"], "reason": "Check the build."}
    async with Client(create_server(reader)) as connection:
        first = asyncio.create_task(connection.call_tool("request_access", access))
        try:
            assert await asyncio.to_thread(started.wait, 2)
            notes = [{"text": "Beacon uses port 7070."}]
            write = asyncio.create_task(connection.call_tool("remember", {"notes": notes}))
            args = {"plan": {"select": "count", "all_projects": True}}
            result = await asyncio.wait_for(connection.call_tool("query", args), timeout=1)
            assert not first.done()
            assert result.is_error and "KITE stopped this query" in result.content[0].text
            (event,) = read_receipts(reader)
            assert event["op"] == "query" and event["crossing"] and event["stopped"] == 1
            assert not event["notes"] and not event["rules"]
            refused = await asyncio.wait_for(connection.call_tool("request_access", access), 1)
            assert not first.done()
            assert refused.is_error and "busy" in refused.content[0].text
            assert read_receipts(reader)[-1]["refused"] == 1
            assert not write.done()
        finally:
            release.set()
        assert not (await first).is_error
        assert _json(await write)["stored"]
        assert not (await connection.call_tool("query", args)).is_error


async def test_every_tool_refuses_a_damaged_file_and_names_the_repair(
    client, memory_file, owner, tmp_path, extraction_provider
):
    owner.attach(write_book(tmp_path / "team.xml", ""), "team", lambda _: None)
    stored = _json(await client.call_tool("remember", {"notes": [{"text": "Beacon uses 7070."}]}))
    memory_file.write_bytes(b"damaged database")
    calls = {
        "overview": {},
        "recall": {"query": "beacon"},
        "query": {"plan": {}},
        "history": {"note_id": stored["stored"][0]["id"]},
        "remember": {"notes": [{"text": "Beacon caches for a minute."}]},
        "remember_conversation": {"messages": [{"role": "user", "content": "Check Beacon."}]},
        "forget": {"ids": [stored["stored"][0]["id"]]},
        "request_access": {"ids": [stored["stored"][0]["id"]], "reason": "Check the port."},
    }
    assert set(calls) == {tool.name for tool in (await client.list_tools()).tools}
    for name, arguments in calls.items():
        result = await client.call_tool(name, arguments)
        assert result.is_error, name
        assert f"kite memory repair --memory {memory_file}" in result.content[0].text


def test_kite_mcp_refuses_the_reserved_name_user(home, capsys):
    assert main(["mcp", "--agent", "user"]) == 1
    assert "not 'user'" in capsys.readouterr().err


@pytest.fixture
def served(monkeypatch):
    """The memory each in-process `kite mcp` would serve, without starting a transport."""
    opened = []

    class Server:
        def run(self, transport):
            pass

    def capture(memory, read_only):
        opened.append(memory)
        return Server()

    monkeypatch.setattr("memoket_kite.cli.create_server", capture)
    return opened


def test_kite_mcp_can_serve_without_a_project(home, demo, monkeypatch, served):
    monkeypatch.chdir(demo.root)
    assert main(["mcp", "--agent", "claude-desktop", "--no-project"]) == 0
    assert served[0].project is None


@pytest.mark.parametrize("binding", [["--project", "."], ["--project-env", "CLAUDE_PROJECT_DIR"]])
def test_kite_mcp_refuses_no_project_beside_a_project_binding(home, capsys, served, binding):
    with pytest.raises(SystemExit) as stopped:
        main(["mcp", "--agent", "codex", "--no-project", *binding])
    assert stopped.value.code == 2 and "not allowed with argument" in capsys.readouterr().err
    assert served == []


def test_kite_mcp_still_takes_a_project_beside_its_launch_variable(home, demo, served):
    assert main(["mcp", "--agent", "codex", "--project", str(demo.root), "--project-env", "X"]) == 0
    assert served[0].project is not None


@pytest.mark.parametrize("placeholder", ["", "${workspaceFolder}"])
def test_kite_mcp_started_in_the_home_folder_with_a_placeholder_binds_nothing(
    home, tmp_path, monkeypatch, served, placeholder
):
    user = tmp_path / "user"
    user.mkdir()
    monkeypatch.setenv("HOME", str(user))
    monkeypatch.setenv("USERPROFILE", str(user))
    monkeypatch.chdir(user)
    assert main(["mcp", "--agent", "cursor", "--project", placeholder]) == 0
    assert served[0].project is None


@pytest.mark.parametrize("binding", ["cwd", "project", "project-env"])
async def test_kite_mcp_binds_its_launch_project_over_stdio(home, demo, other, binding):
    args = ["-m", "memoket_kite.cli", "mcp", "--agent", "codex"]
    env = {
        "KITE_HOME": str(home),
        "KITE_MEMORY": str(home / "memory" / "agents.xml"),
        "PYTHONPATH": str(ROOT / "src"),
    }
    if binding == "project":
        args += ["--project", str(demo.root), "--read-only"]
    if binding == "project-env":
        args += ["--project-env", "KITE_TEST_PROJECT"]
        env["KITE_TEST_PROJECT"] = str(demo.root)
    params = StdioServerParameters(
        command=sys.executable,
        args=args,
        env=env,
        cwd=demo.root if binding == "cwd" else other.root,
    )
    async with Client(params, mode="legacy") as client:
        if binding == "project":
            assert {tool.name for tool in (await client.list_tools()).tools} == {
                "recall",
                "query",
                "overview",
                "history",
                "request_access",
            }
            seen = await client.call_tool("overview", {})
            assert _json(seen)["project"] == {"name": demo.name, "id": demo.id}
            return
        await client.call_tool("remember", {"notes": [{"text": "Beacon uses port 7070."}]})
        found = await client.call_tool("recall", {"query": "beacon"})
    (note,) = _json(found)["notes"]
    assert (note["by"], note["project"]) == ("codex", "demo")


@pytest.mark.parametrize("mode", ["auto", "legacy"])
async def test_malformed_note_values_stay_out_of_errors_logs_and_storage(
    open_as, mode, caplog, capsys, home
):
    marker = "juniper-B472"
    value = f"Password: {marker}"
    async with Client(create_server(open_as()), mode=mode) as client:
        for note in ({"source": value}, {"text": [value]}, {"text": "Build.", value: True}):
            result = await client.call_tool("remember", {"notes": [note]})
            assert result.is_error and marker not in result.model_dump_json()
            assert "notes.0" in result.content[0].text
    assert marker not in caplog.text and marker not in str(capsys.readouterr())
    assert_absent_from_files(home, marker)


async def test_query_description_distinguishes_subjects_and_valid_filters(client):
    tools = {tool.name: tool for tool in (await client.list_tools()).tools}
    description = tools["query"].description
    assert "subject" in description
    assert "Unknown codes within the field limits match nothing" in description
    assert all(kind in description for kind in NOTE_KINDS)
