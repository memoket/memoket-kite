"""`kite mcp` through the MCP SDK: tool names, schemas, identity, and governed results."""

from __future__ import annotations

import json
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

import pytest

from memoket_kite.agent import PERSON
from memoket_kite.agent.mcp import SERVER_NAME, create_server
from memoket_kite.agent.memory import POLICY_BROKEN
from memoket_kite.agent.notes import FORGET_REASONS, NOTE_KINDS, NOTE_SPEAKERS
from memoket_kite.agent.operations.recall import PAYLOAD_LIMIT
from memoket_kite.cli import main
from memoket_kite.governance.conformance import generated_key

from .helpers import HOLD_QUOTES, assert_absent_from_files, secret_refusal

pytest.importorskip("mcp")
from mcp import Client  # noqa: E402
from mcp.client.stdio import StdioServerParameters  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
pytestmark = pytest.mark.anyio


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
async def client(open_as):
    async with Client(create_server(open_as()), raise_exceptions=True) as connection:
        yield connection


def _json(result) -> dict:
    """A tool's answer: compact JSON text and nothing else."""
    assert result.structured_content is None
    (content,) = result.content
    return json.loads(content.text)


async def test_read_only_servers_offer_access_requests_but_no_writes(open_as, client):
    tools = {tool.name: tool for tool in (await client.list_tools()).tools}
    assert set(tools) == {"overview", "recall", "remember", "forget", "request_access"}
    assert tools["recall"].annotations.read_only_hint is True
    assert tools["forget"].annotations.destructive_hint is True
    read_only = create_server(open_as(), read_only=True)
    assert read_only.name == SERVER_NAME == "kite_memory"
    async with Client(read_only) as reader:
        assert {tool.name for tool in (await reader.list_tools()).tools} == {
            "overview",
            "recall",
            "request_access",
        }
        rejected = await reader.call_tool("remember", {"notes": [{"text": "Beacon uses 7070."}]})
        assert rejected.is_error and "Unknown tool: remember" in rejected.content[0].text


async def test_tool_schemas_advertise_limits_and_leave_identity_to_the_host(client):
    tools = {tool.name: tool for tool in (await client.list_tools()).tools}
    note = tools["remember"].input_schema["$defs"]["Note"]["properties"]
    args = {k for tool in tools.values() for k in tool.input_schema.get("properties", {})}
    assert (set(note) | args).isdisjoint({"project", "agent", "by", "origin", "user_asked"})
    assert tuple(note["kind"]["enum"]) == NOTE_KINDS
    assert (tuple(note["speaker"]["enum"]), note["speaker"]["default"]) == (NOTE_SPEAKERS, "self")
    assert note["text"]["maxLength"] == 2000 and note["topics"]["maxItems"] == 8
    assert tools["remember"].input_schema["properties"]["notes"]["maxItems"] == 20
    assert tuple(tools["forget"].input_schema["properties"]["reason"]["enum"]) == FORGET_REASONS
    assert tools["recall"].input_schema["properties"]["limit"]["maximum"] == 50
    assert "only when the person asks" in tools["recall"].description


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


async def test_every_tool_refuses_a_damaged_file_and_names_the_repair(client, memory_file):
    stored = _json(await client.call_tool("remember", {"notes": [{"text": "Beacon uses 7070."}]}))
    memory_file.write_bytes(b"damaged database")
    calls = {
        "overview": {},
        "recall": {"query": "beacon"},
        "remember": {"notes": [{"text": "Beacon caches for a minute."}]},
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
                "overview",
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
