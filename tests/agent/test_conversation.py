"""Conversation writes through the project-bound agent server and real XML storage."""

import json
import re
import xml.etree.ElementTree as ET
from unittest.mock import Mock

import pytest

from memoket_kite import Memory, StorageError
from memoket_kite.agent.mcp import create_server
from memoket_kite.agent.memory import POLICY_BROKEN
from memoket_kite.agent.storage.private import read_private
from memoket_kite.governance.conformance import generated_key

from .helpers import read_receipts, write_book

mcp = pytest.importorskip("mcp")
pytestmark = pytest.mark.anyio
TOOL = "remember_conversation"
DIALOGUE = {"messages": [{"role": "Alice", "content": "Set the beacon to amber."}]}


@pytest.fixture
def minutes(owner, tmp_path):
    path = write_book(tmp_path / "minutes.xml", "", '<topic code="work" status="canonical"/>')
    owner.attach(path, "minutes", lambda _: None)
    return path


@pytest.fixture
async def writer(open_as):
    async with mcp.Client(create_server(open_as("cursor")), raise_exceptions=True) as client:
        yield client


async def test_conversation_screens_every_field_before_extraction(
    writer, owner, minutes, extraction_provider, caplog
):
    key = generated_key("github", "conversation-value")
    stamp = generated_key("anthropic", "conversation-time")
    messages = [
        {
            "role": "My daughter is BirchCanary.",
            "time": stamp,
            "content": f"My doctor knows CedarCanary and {key}. Ship today.",
        }
    ]
    result = await writer.call_tool(
        TOOL, {"messages": messages, "title": "My dentist saw AlderCanary."}
    )
    assert not result.is_error, result.content
    data = json.loads(result.content[0].text)
    assert data["facts"] == 0
    assert data["screened"] == {"values": 2, "private_sentences": 3}
    extraction_provider.assert_called_once()
    prompt = extraction_provider.call_args.args[0]
    xml = minutes.read_text("utf-8")
    assert f"{data['session_id']}L1|speaker_1|[secret]|[held]. Ship today." in prompt
    assert "[held]. Ship today." in xml
    assert "[held:" not in prompt + xml
    event = read_receipts(owner)[-1]
    assert (event["op"], event["agent"], event["attached"]) == (TOOL, "cursor", "minutes")
    visible = (
        prompt + xml + result.model_dump_json() + owner.receipts_path.read_text() + caplog.text
    )
    for value in (key, stamp, "BirchCanary", "CedarCanary", "AlderCanary"):
        assert value.casefold() not in visible.casefold()
    rows = read_private(minutes)
    assert {row.placeholder for row in rows} == {"[held]"}
    assert sorted(row.classes for row in rows) == [("family",), ("health",), ("health",)]
    assert "My doctor knows CedarCanary and [secret]." in [row.original for row in rows]


async def test_a_labelled_password_with_trailing_words_is_masked(
    writer, owner, minutes, extraction_provider
):
    text = "My password is Hunter2!x9 and my card is missing."
    result = await writer.call_tool(TOOL, {"messages": [{"role": "Alice", "content": text}]})
    assert not result.is_error, result.content
    prompt = extraction_provider.call_args.args[0]
    assert "[password]" in prompt
    visible = (
        prompt + minutes.read_text() + result.model_dump_json() + owner.receipts_path.read_text()
    )
    for fragment in ("Hunter2", "x9"):
        assert fragment not in visible
        assert all(fragment not in row.original for row in read_private(minutes))


@pytest.mark.parametrize(
    "text",
    [
        "My dentist knows my password is Hunter2!x9 and IndigoCanary.",
        "IndigoCanary said my password is Hunter2!x9 to my dentist.",
    ],
)
async def test_password_punctuation_does_not_split_a_held_sentence(
    writer, owner, minutes, extraction_provider, text
):
    messages = [{"role": "Alice", "content": text + " Ship today."}]
    result = await writer.call_tool(TOOL, {"messages": messages})
    assert not result.is_error, result.content
    prompt = extraction_provider.call_args.args[0]
    assert "[held]. Ship today." in prompt
    visible = (
        prompt + minutes.read_text() + result.model_dump_json() + owner.receipts_path.read_text()
    )
    assert "IndigoCanary" not in visible and "Hunter2" not in visible
    (row,) = read_private(minutes)
    assert row.original == text.replace("Hunter2!x9", "[password]")


async def test_conversation_and_notes_recognize_project_context(
    writer, minutes, extraction_provider, open_as
):
    text = "We shipped the medical records importer."
    note = await writer.call_tool("remember", {"notes": [{"text": text}]})
    assert json.loads(note.content[0].text)["stored"]
    async with mcp.Client(create_server(open_as("codex"))) as reader:
        found = await reader.call_tool("overview", {})
    assert json.loads(found.content[0].text)["notes"][0]["text"] == text
    result = await writer.call_tool(TOOL, {"messages": [{"role": "Alex", "content": text}]})
    assert not result.is_error, result.content
    assert text in extraction_provider.call_args.args[0] and text in minutes.read_text("utf-8")
    assert not read_private(minutes)


async def test_extracted_facts_are_governed_before_append_and_again_on_read(
    writer, minutes, extraction_provider, write_policy, owner
):
    write_policy({"classes": {"restricted": {"tier": "never", "words": ["VioletCanary"]}}})
    secret = generated_key("github", "extracted-secret")
    held = "My dentist saw IrisCanary."
    public = "Beacon ships Friday."

    def extract(prompt, **kwargs):
        line = re.search(r"^(\S+)\|speaker_1\|09:30\|", prompt, re.MULTILINE)[1]
        return {
            "proposals": [
                {"code": "schedule", "parent": "work"},
                {"code": "hiddenbranch", "parent": "work"},
            ],
            "facts": [
                {"content": public, "src": [line], "topics": ["schedule"], "entities": ["Beacon"]},
                {"content": held, "src": [line]},
                {"content": f"Rotate {secret}.", "src": [line]},
                {
                    "content": "Meet VioletCanary.",
                    "src": [line],
                    "topics": ["hiddenbranch"],
                    "entities": ["OrphanCanary"],
                },
            ],
        }

    extraction_provider.side_effect = extract
    args = {"messages": [{"role": "Alice", "time": "09:30", "content": "Review the schedule."}]}
    result = await writer.call_tool(TOOL, args)
    assert not result.is_error, result.content
    assert json.loads(result.content[0].text)["facts"] == 2
    root = ET.parse(minutes)
    assert root.find(".//line").get("t") == "09:30"
    assert [fact.text for fact in root.iter("fact")] == [public, held]
    assert root.find(".//topic[@code='schedule']") is not None
    assert root.find(".//entity[@code='beacon']") is not None
    read = await writer.call_tool("overview", {})
    notes = json.loads(read.content[0].text)["notes"]
    assert [row.get("text") for row in notes if row["action"] == "share"] == [public]
    (card,) = [row for row in notes if row["action"] == "summary"]
    assert card["classes"] == ["health"] and card["held"] == "ask"
    visible = result.model_dump_json() + read.model_dump_json() + owner.receipts_path.read_text()
    assert "IrisCanary" not in visible
    persisted = (visible + minutes.read_text("utf-8")).casefold()
    for value in (secret, "VioletCanary", "OrphanCanary", "hiddenbranch"):
        assert value.casefold() not in persisted


async def test_conversation_respects_the_bound_writers_rules(
    writer, minutes, extraction_provider, write_policy, owner
):
    rule = {"id": "no-orchid", "if": {"agent": "cursor", "class": "flower"}, "then": "refuse"}
    classes = {"flower": {"tier": "ask", "words": ["orchid"]}}
    write_policy({"classes": classes, "rules": {"write": [rule]}})

    def extract(prompt, **kwargs):
        line = re.search(r"^(\S+)\|speaker_1\|", prompt, re.MULTILINE)[1]
        return {"facts": [{"content": "Ship the orchid.", "src": [line]}]}

    extraction_provider.side_effect = extract
    result = await writer.call_tool(TOOL, DIALOGUE | {"title": "Buy an orchid."})
    assert not result.is_error, result.content
    assert "orchid" not in extraction_provider.call_args.args[0] + minutes.read_text()
    assert [row.original for row in read_private(minutes)] == ["Alice"]
    assert read_receipts(owner)[-1]["refused"] == 1


async def test_missing_provider_precedes_memory_access(open_as, monkeypatch, memory_file):
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    agent = open_as()
    forbidden = Mock(side_effect=AssertionError("read memory without a provider"))
    async with mcp.Client(create_server(agent), raise_exceptions=True) as client:
        with monkeypatch.context() as patch:
            patch.setattr(agent._cache, "snapshot", forbidden)
            patch.setattr(agent, "_policy", forbidden)
            patch.setattr("memoket_kite.agent.attached._registry_snapshot", forbidden)
            patch.setattr(Memory, "load", forbidden)
            refused = await client.call_tool(TOOL, DIALOGUE)
        assert refused.is_error and "OPENAI_API_KEY" in refused.content[0].text
        forbidden.assert_not_called()
        assert not memory_file.exists() and not agent.receipts_path.exists()
        result = await client.call_tool("remember", {"notes": [{"text": "The beacon is amber."}]})
        assert json.loads(result.content[0].text)["stored"]


async def test_conversation_refuses_broken_policy(
    writer, minutes, extraction_provider, write_policy
):
    before = minutes.read_bytes()
    write_policy("[]")
    result = await writer.call_tool(TOOL, DIALOGUE)
    assert result.is_error and POLICY_BROKEN in result.content[0].text
    extraction_provider.assert_not_called()
    assert minutes.read_bytes() == before and not read_private(minutes)


async def test_conversation_requires_one_local_target(
    writer, owner, tmp_path, extraction_provider, open_as, other
):
    assert (await writer.call_tool(TOOL, DIALOGUE)).is_error
    first, second = [write_book(tmp_path / f"{name}.xml", "") for name in ("one", "two")]
    owner.attach(first, "one", lambda _: None)
    before = first.read_bytes()
    assert (await writer.call_tool(TOOL, DIALOGUE | {"memory": "missing"})).is_error
    async with mcp.Client(create_server(open_as(project=other))) as outside:
        assert (await outside.call_tool(TOOL, DIALOGUE | {"memory": "one"})).is_error
    owner.attach(second, "two", lambda _: None)
    assert (await writer.call_tool(TOOL, DIALOGUE)).is_error
    extraction_provider.assert_not_called()
    success = await writer.call_tool(TOOL, DIALOGUE | {"memory": "two"})
    assert not success.is_error, success.content
    extraction_provider.assert_called_once()
    assert first.read_bytes() == before and "beacon" in second.read_text("utf-8")


async def test_reload_failure_removes_only_the_failed_session_and_its_private_rows(
    writer, minutes, extraction_provider, monkeypatch
):
    saved = {"messages": [{"role": "Bob", "content": "My sister called."}]}
    assert not (await writer.call_tool(TOOL, saved)).is_error
    before = minutes.read_bytes()
    kept = read_private(minutes)
    assert len(kept) == 1
    reload = Mock(side_effect=StorageError("reload failed: ReedCanary"))
    monkeypatch.setattr(Memory, "_reload", reload)
    failed = {"messages": [{"role": "Alice", "content": "My dentist saw ReedCanary."}]}
    result = await writer.call_tool(TOOL, failed)
    assert result.is_error and "ReedCanary" not in result.model_dump_json()
    reload.assert_called_once()
    assert extraction_provider.call_count == 2
    assert minutes.read_bytes() == before
    assert read_private(minutes) == kept


@pytest.mark.parametrize("value", ["BlueCanary", generated_key("github", "retry")])
async def test_private_forget_stops_a_conversation_retry(
    writer, minutes, extraction_provider, owner, value
):
    text = f"My dentist called {value}."
    arguments = {"messages": [{"role": "Alice", "content": text}]}
    first = await writer.call_tool(TOOL, arguments)
    key = json.loads(first.content[0].text)["session_id"]
    assert owner.forget_private(minutes, [key], reason="private") == 1
    retry = await writer.call_tool(TOOL, arguments)
    assert not retry.is_error, retry.content
    assert "[removed]" in extraction_provider.call_args.args[0]
    assert not read_private(minutes)
    assert value not in minutes.read_text() + owner.receipts_path.read_text()


async def test_provider_never_sees_held_symbols_from_a_previous_session(
    writer, minutes, extraction_provider
):
    def proposal(prompt, **kwargs):
        line = re.search(r"^(\S+)\|speaker_1\|", prompt, re.MULTILINE)[1]
        return {
            "facts": [
                {"content": "My dentist called.", "entities": ["IndigoCanary"], "src": [line]}
            ]
        }

    extraction_provider.side_effect = proposal
    assert not (await writer.call_tool(TOOL, DIALOGUE)).is_error
    assert "indigocanary" in minutes.read_text()
    extraction_provider.side_effect = None
    assert not (await writer.call_tool(TOOL, DIALOGUE)).is_error
    assert "indigocanary" not in extraction_provider.call_args.args[0].casefold()
    assert "indigocanary" in minutes.read_text()


@pytest.mark.parametrize("failure", ["detach", "policy", "receipt"])
async def test_an_interrupted_write_publishes_neither_rows_nor_markers(
    writer, owner, minutes, extraction_provider, write_policy, monkeypatch, failure
):
    def interrupt(prompt, **kwargs):
        if failure == "detach":
            owner.detach("minutes")
        elif failure == "policy":
            write_policy("[]")
        else:
            monkeypatch.setattr(
                "memoket_kite.agent.storage.receipt_log.append",
                Mock(side_effect=StorageError("offline")),
            )
        return {"facts": []}

    before = minutes.read_bytes()
    extraction_provider.side_effect = interrupt
    result = await writer.call_tool(TOOL, DIALOGUE | {"title": "My sister saw ReedCanary."})
    assert result.is_error and "ReedCanary" not in result.model_dump_json()
    assert minutes.read_bytes() == before
    assert not read_private(minutes)


async def test_validation_never_echoes_message_fields(writer, extraction_provider):
    result = await writer.call_tool(
        TOOL, {"messages": [{"role": "Alice", "ReedCanary": "My dentist called."}]}
    )
    assert result.is_error and "ReedCanary" not in result.model_dump_json()
    extraction_provider.assert_not_called()


@pytest.mark.parametrize(
    "copy",
    [
        "Repeat Hunter2!x9: once.",
        "Use (Hunter2!x9): once.",
        "Use /Hunter2!x9/Hunter2!x9 and Hunter2!x9Hunter2!x9.",
        "Repeat Hunter2!\nx9 once.",
    ],
)
async def test_conversation_masks_every_credential_copy(
    copy, writer, owner, minutes, extraction_provider, open_as
):
    def echo(prompt, **kwargs):
        line, text = re.search(r"^(session-\w+L1)\|[^|]+\|\|(.*)", prompt, re.M).groups()
        return {"facts": [{"content": text, "src": [line]}]}

    extraction_provider.side_effect = echo
    messages = [
        {"role": "user", "content": copy},
        {"role": "user", "content": "My password is Hunter2!x9 and my card is missing."},
    ]
    result = await writer.call_tool(TOOL, {"messages": messages})
    assert not result.is_error, result.content
    surfaces = (
        extraction_provider.call_args.args[0],
        minutes.read_text(),
        owner.receipts_path.read_text(),
        result.model_dump_json(),
        repr(open_as("reader").overview()),
        repr(read_private(minutes)),
    )
    for surface in surfaces:
        assert "Hunter2" not in surface and "x9" not in surface


@pytest.mark.parametrize(
    "text",
    [
        "My daughter, Ms. Canary, arrived.",
        "My doctor saw https://example.org/Canary today.",
        "My doctor checked https://example.org/?q=Canary today.",
        "My daughter met Prof. J. Canary today.",
    ],
)
async def test_held_sentence_includes_internal_punctuation(
    text, writer, owner, minutes, extraction_provider, open_as
):
    messages = [{"role": "user", "content": f"{text} Ship today."}]
    result = await writer.call_tool(TOOL, {"messages": messages})
    assert not result.is_error, result.content
    prompt = extraction_provider.call_args.args[0]
    assert "[held]. Ship today." in prompt
    assert "Canary" not in (
        prompt
        + minutes.read_text()
        + owner.receipts_path.read_text()
        + result.model_dump_json()
        + repr(open_as("reader").overview())
    )
    assert [row.original for row in read_private(minutes)] == [text]


@pytest.mark.parametrize("explicit", [True, False])
async def test_private_conversation_title_and_speaker(
    explicit, writer, owner, minutes, extraction_provider, open_as, write_policy
):
    title, role = "TitleCanary", "SpeakerCanary"
    if explicit:
        write_policy({"classes": {"restricted": {"tier": "ask", "words": [title, role]}}})

    def subject(prompt, **kwargs):
        line, speaker = re.search(r"^(session-\w+L1)\|([^|]+)\|", prompt, re.M).groups()
        return {"facts": [{"who": speaker, "content": "Ship Friday.", "src": [line]}]}

    extraction_provider.side_effect = subject
    held = "My doctor knows RoseCanary."
    messages = [{"role": role, "content": f"{held} Ship Friday."}]
    result = await writer.call_tool(TOOL, {"messages": messages, "title": title})
    assert not result.is_error, result.content
    surfaces = (
        extraction_provider.call_args.args[0]
        + minutes.read_text()
        + owner.receipts_path.read_text()
        + result.model_dump_json()
        + repr(open_as("reader").overview())
    )
    assert "canary" not in surfaces.casefold()
    assert {row.original for row in read_private(minutes)} == {title, role, held}


async def test_speaker_aliases_work_without_a_title(writer, minutes, extraction_provider):
    messages = [
        {"role": name, "content": "Ship today."} for name in ["Aria", "Mateo", "Aria", "assistant"]
    ]
    result = await writer.call_tool(TOOL, {"messages": messages})
    assert not result.is_error, result.content
    prompt = extraction_provider.call_args.args[0]
    visible = (prompt + minutes.read_text()).casefold()
    assert "aria" not in visible and "mateo" not in visible
    speakers = re.findall(r"^session-\w+L\d+\|([^|]+)\|", prompt, re.M)
    assert speakers[0] == speakers[2] != speakers[1]
    assert speakers[-1] == "assistant"


async def test_credential_fragments_across_messages_stay_local(
    writer, minutes, extraction_provider
):
    messages = [
        {"role": "user", "content": text}
        for text in (
            "Use Hunter2!",
            "x9 once.",
            "My password is Hunter2!x9 and my card is missing.",
        )
    ]
    result = await writer.call_tool(TOOL, {"messages": messages})
    assert not result.is_error, result.content
    surfaces = (
        extraction_provider.call_args.args[0] + minutes.read_text() + repr(read_private(minutes))
    )
    assert "Hunter2" not in surfaces and "x9" not in surfaces


@pytest.mark.parametrize(
    "fragments",
    [
        ["My password is Hun\n  ter2!x9 today."],
        ["My password is Hun", "ter2!x9 today."],
        ["My password is Hunter2!", "x9 today."],
        ["My password is Hunter2!x9.", "Try Hun ter2!x9."],
    ],
)
async def test_wrapped_credentials_are_detected_before_splitting(
    writer, minutes, extraction_provider, fragments
):
    messages = [{"role": "user", "content": text} for text in fragments]
    result = await writer.call_tool(TOOL, {"messages": messages})
    assert not result.is_error, result.content
    surfaces = (
        extraction_provider.call_args.args[0] + minutes.read_text() + repr(read_private(minutes))
    )
    assert "Hun" not in surfaces and "ter2" not in surfaces and "x9" not in surfaces
