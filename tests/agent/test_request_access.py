"""MCP approval, refusal and session lifetime for held notes."""

import asyncio
import json
from datetime import datetime, timezone

import pytest

from memoket_kite import StorageError
from memoket_kite.agent import PERSON, NoteInput, mcp
from memoket_kite.agent.access import grants, keychain
from memoket_kite.agent.hosts.shell import command_line
from memoket_kite.agent.mcp import create_server
from memoket_kite.agent.notes import MAX_IDS
from memoket_kite.agent.storage import receipt_log, receipts

from .helpers import answer_with, fail_grant_save, read_receipts, remember_id, write_book

sdk = pytest.importorskip("mcp")
Client, types = sdk.Client, sdk.types

pytestmark = pytest.mark.anyio
VISIT = "My dentist appointment is on Friday."
PAY = "My salary review is on Monday."
REASON = "Plan the team visit."


def _ids(writer, *texts):
    result = writer.remember([NoteInput(text, source="private calendar") for text in texts])
    assert not result["refused"]
    return [row["id"] for row in result["stored"]]


def _records(reader):
    rows = read_receipts(reader)
    serialized = json.dumps(rows)
    assert all(value not in serialized for value in (VISIT, PAY, REASON, "private calendar"))
    return [row for row in rows if row["op"] in ("request_access", "grant")]


def _client(reader, questions, answer, *, read_only=False, mode="legacy"):
    server = create_server(reader, read_only=read_only)
    return Client(server, mode=mode, elicitation_callback=answer_with(questions, answer))


async def _manual_reply(_context, _params):
    pytest.fail("expected a manual response")


async def _call(client, tool, **args):
    result = await client.call_tool(tool, args)
    assert not result.is_error, result.content
    return json.loads(result.content[0].text)


async def _request(client, ids, reason=REASON):
    return await _call(client, "request_access", ids=ids, reason=reason)


def _options(question):
    schema = question.requested_schema
    assert list(schema["properties"]) == schema["required"] == ["answer"]
    return {item["const"]: item["title"] for item in schema["properties"]["answer"]["oneOf"]}


@pytest.mark.parametrize("choice", ["once", "always"])
async def test_approval_releases_one_batch_and_records_its_scope(open_as, home, demo, choice):
    ids = _ids(open_as(caller=PERSON), VISIT, PAY)
    reader = open_as()
    questions = []

    async def approve(_context, params):
        assert not grants.load(home) and not _records(reader)
        assert all(row["held"] == "ask" for row in open_as().overview()["notes"])
        questions.append(params)
        return types.ElicitResult(action="accept", content={"answer": choice})

    async with Client(create_server(reader), mode="legacy", elicitation_callback=approve) as client:
        result = await _request(client, [*ids, ids[0]], "\nPlan\x00 the team\u202e visit.\x7f")
    (question,) = questions
    assert all(
        value not in question.model_dump_json() for value in (VISIT, PAY, "private calendar")
    )
    assert all(
        word in question.message for word in ("codex", "2 notes", "health", "salary", "demo")
    )
    assert "agent's words" in question.message and REASON in question.message
    assert question.message.isprintable()
    scope = "all held notes requiring approval only for health, salary"
    assert "by user in demo" in question.message and scope in question.message
    assert _options(question) == {
        "once": f"Allow for this session ({scope})",
        "always": f"Allow codex to read {scope} in demo for six months",
        "no": "Don't allow",
    }
    assert result["granted"]
    assert [row["text"] for row in result["notes"]] == [VISIT, PAY]
    assert all(row["source"] == "private calendar" for row in result["notes"])
    rule = "kite.read.once" if choice == "once" else "kite.read.granted"
    assert all(row["rule"] == rule for row in result["notes"])
    (record,) = _records(reader)
    assert record["op"] == "grant" and record["project"] == demo.id and record["agent"] == "codex"
    assert record["classes"] == ["health", "salary"]
    assert [row["id"] for row in record["notes"]] == ids
    assert all(row["rule"] == rule and row["action"] == "share" for row in record["notes"])
    later = open_as().overview()["notes"]
    if choice == "once":
        assert record["how"] == "once" and not grants.load(home)
        assert all(row["held"] == "ask" for row in later)
    else:
        (grant,) = grants.load(home)
        assert record["how"] == grant.how == "ask" and record["grant"] == grant.id
        assert all(row["grant"] == grant.id for row in record["notes"])
        assert all(row["rule"] == rule for row in later)
        assert all(row["held"] == "ask" for row in open_as("cursor").overview()["notes"])


@pytest.mark.parametrize("response", ["no", "decline", "cancel"])
async def test_refusal_covers_overlapping_classes_until_the_server_restarts(open_as, response):
    health, both, pay = _ids(open_as("cursor"), VISIT, VISIT + " " + PAY, PAY)
    reader = open_as()
    questions = []
    async with _client(reader, questions, response) as client:
        assert await _request(client, [health]) == {"granted": False}
        assert await _request(client, [both]) == {
            "granted": False,
            "how": "declined earlier in this session",
        }
        assert len(questions) == 1
        assert await _request(client, [pay]) == {"granted": False}
        assert len(questions) == 2
    async with _client(reader, questions, response) as fresh:
        assert await _request(fresh, [health]) == {"granted": False}
    assert len(questions) == 3
    records = _records(reader)
    assert len(records) == 4
    assert all(
        r["op"] == "request_access" and r["refused"] == 1 and not r["notes"] for r in records
    )


@pytest.mark.parametrize("answer", ["once", "always"])
async def test_read_only_never_offers_or_accepts_always(open_as, home, answer):
    ids = _ids(open_as("cursor"), VISIT)
    reader = open_as()
    questions = []
    async with _client(reader, questions, answer, read_only=True) as client:
        result = await _request(client, ids)
    (question,) = questions
    assert _options(question) == {
        "once": "Allow for this session (all held notes requiring approval only for health)",
        "no": "Don't allow",
    }
    assert not grants.load(home)
    (record,) = _records(reader)
    if answer == "once":
        assert result["granted"] and result["notes"][0]["text"] == VISIT
        assert record["how"] == "once"
    else:
        assert result == {"granted": False}
        assert record["op"] == "request_access" and record["refused"] == 1


async def test_only_current_ask_cards_in_this_project_can_be_requested(
    open_as, other, write_policy
):
    reader = open_as()
    health, shared, summary, hidden = _ids(
        open_as("cursor"), VISIT, "Stage on port 7070.", PAY, "My passport expires in April."
    )
    (own,) = _ids(reader, "My MRI is on Wednesday.")
    (away,) = _ids(open_as("cursor", other), "My dentist is Dana.")
    write_policy(
        {
            "rules": {
                "read": [
                    {"id": "summary", "if": {"class": "salary"}, "then": "summary"},
                    {"id": "hide", "if": {"class": "identity"}, "then": "withhold"},
                ]
            }
        }
    )
    excluded = ["unknown", shared, summary, hidden, own, away]
    questions = []
    async with _client(reader, questions, "once") as client:
        assert await _request(client, excluded) == {"granted": False, "not_requestable": excluded}
        assert not questions
        result = await _request(client, [health, *excluded])
    assert result["granted"] and result["not_requestable"] == excluded
    assert [row["id"] for row in result["notes"]] == [health]
    (question,) = questions
    assert "1 note (health)" in question.message
    first, second = _records(reader)
    assert first["refused"] == second["refused"] == len(excluded)
    assert not first["notes"] and [row["id"] for row in second["notes"]] == [health]


@pytest.mark.parametrize("choice", ["once", "always"])
async def test_access_excludes_old_revisions_even_with_class_approval(open_as, choice):
    writer, reader = open_as("cursor"), open_as()
    old = remember_id(writer, VISIT)
    current = remember_id(writer, "My dentist visit moved to Tuesday.", supersedes=[old])
    expired = remember_id(writer, "My MRI was on Tuesday.", valid_until="2026-12-04")
    excluded = [old, expired]
    for key in excluded:
        assert reader.history(key)["notes"][0]["requestable"] is False
    questions = []
    async with _client(reader, questions, choice) as client:
        denied = {"granted": False, "not_requestable": excluded}
        assert await _request(client, excluded) == denied
        assert not questions
        result = await _request(client, [*excluded, current])
        assert result["not_requestable"] == excluded
        assert [row["id"] for row in result["notes"]] == [current]
        assert await _request(client, excluded) == denied
    assert len(questions) == 1
    assert [row["id"] for record in _records(reader) for row in record["notes"]] == [current]


async def test_access_rechecks_expiry_after_approval(open_as, home):
    key = remember_id(open_as("cursor"), VISIT, valid_until="2026-12-05")
    reader = open_as()

    async def approve_tomorrow(_context, _params):
        reader._clock = lambda: datetime(2026, 12, 6, tzinfo=timezone.utc)
        return types.ElicitResult(action="accept", content={"answer": "always"})

    async with Client(
        create_server(reader), mode="legacy", elicitation_callback=approve_tomorrow
    ) as client:
        assert await _request(client, [key]) == {"granted": False, "not_requestable": [key]}
    assert not grants.load(home)
    assert _records(reader)[-1]["refused"] == 1


async def test_no_elicitation_returns_a_terminal_command_for_all_classes(open_as, demo):
    ids = _ids(open_as("cursor"), VISIT, PAY)
    reader = open_as()
    async with Client(create_server(reader), mode="legacy") as client:
        result = await _request(client, ids)
    command = command_line(
        [
            "kite",
            "grants",
            "add",
            "--agent",
            "codex",
            "--class",
            "health",
            "--class",
            "salary",
            "--project",
            str(demo.root),
        ]
    )
    assert result == {
        "granted": False,
        "how": "This client cannot ask the person. The requested held notes are by cursor. "
        "The request covers all held notes requiring approval only for health, salary. "
        "The person can allow it from a terminal: " + command,
    }
    (record,) = _records(reader)
    assert record["op"] == "request_access" and record["refused"] == 2 and not record["notes"]


@pytest.mark.parametrize("mode", ["auto", "legacy"])
async def test_invalid_requests_are_counted_without_a_question(open_as, mode):
    ids = _ids(open_as("cursor"), VISIT)
    reader = open_as()
    questions = []
    invalid = [
        {"ids": [], "reason": REASON},
        {"ids": ids * (MAX_IDS + 1), "reason": REASON},
        {"ids": ids, "reason": "x" * 301},
        {"ids": ids, "reason": "\t\n"},
        {"ids": ids},
        {"ids": ids, "reason": None},
        {"ids": [1], "reason": REASON},
    ]
    async with _client(reader, questions, "once", mode=mode) as client:
        tools = {tool.name: tool for tool in (await client.list_tools()).tools}
        for name in ("request_access", "remember", "forget"):
            assert "Allow for this session" in tools[name].description
        args = tools["request_access"].input_schema["properties"]
        assert set(args) == {"ids", "reason"}
        assert args["ids"]["maxItems"] == MAX_IDS and args["reason"]["maxLength"] == 300
        for arguments in invalid:
            result = await client.call_tool("request_access", arguments)
            assert result.is_error and VISIT not in result.content[0].text
        assert not questions
        records = _records(reader)
        assert len(records) == len(invalid)
        assert all(r["op"] == "request_access" and r["refused"] for r in records)
        assert (await _request(client, ids * MAX_IDS, "x" * 300))["granted"]


async def test_a_failed_grant_receipt_blocks_release_and_undoes_permission(
    open_as, home, monkeypatch
):
    ids = _ids(open_as("cursor"), VISIT)
    reader = open_as()
    original = receipt_log.append

    def fail_grant(path, receipt, at):
        if receipt.op == "grant":
            raise StorageError("could not record the grant")
        original(path, receipt, at)

    monkeypatch.setattr(receipt_log, "append", fail_grant)
    async with _client(reader, [], "always") as client:
        result = await client.call_tool("request_access", {"ids": ids, "reason": REASON})
    assert result.is_error and VISIT not in result.content[0].text
    assert not grants.load(home) and reader.overview()["notes"][0]["held"] == "ask"
    (failure,) = _records(reader)
    assert failure["op"] == "request_access" and failure["refused"] and not failure["notes"]


@pytest.mark.parametrize("mode", ["auto", "legacy"])
async def test_an_answer_cannot_release_a_note_removed_while_waiting(open_as, home, mode):
    owner = open_as(caller=PERSON)
    ids = _ids(owner, VISIT)
    reader = open_as()

    async def remove_while_waiting(_context, _params):
        assert owner.forget(ids)["forgot"] == ids
        return types.ElicitResult(action="accept", content={"answer": "always"})

    async with Client(
        create_server(reader), mode=mode, elicitation_callback=remove_while_waiting
    ) as client:
        result = await _request(client, ids)
    assert result == {"granted": False, "not_requestable": ids}
    assert not grants.load(home)
    assert _records(reader)[-1]["refused"] == 1


async def test_only_once_is_available_for_an_ask_without_a_deciding_class(
    open_as, home, write_policy
):
    ids = _ids(open_as("cursor"), "Build with the stable compiler.")
    write_policy({"rules": {"read": [{"id": "ask-all", "then": "ask"}]}})
    reader = open_as()
    questions = []
    async with _client(reader, questions, "once") as client:
        approved = await _request(client, ids)
    assert set(_options(questions[0])) == {"once", "no"}
    assert approved["granted"] and approved["notes"][0]["rule"] == "kite.read.once"
    assert not grants.load(home)
    (record,) = _records(reader)
    assert record["how"] == "once" and record["classes"] == []
    assert not receipts.well_formed(record | {"how": "ask"})


async def test_a_new_policy_can_close_access_while_waiting(open_as, write_policy, home):
    ids = _ids(open_as("cursor"), VISIT)
    reader = open_as()

    async def close(_context, _params):
        write_policy({"rules": {"read": [{"id": "closed", "then": "withhold"}]}})
        return types.ElicitResult(action="accept", content={"answer": "always"})

    async with Client(create_server(reader), mode="legacy", elicitation_callback=close) as client:
        assert await _request(client, ids) == {"granted": False, "not_requestable": ids}
    assert not grants.load(home) and not _records(reader)[-1]["notes"]


@pytest.mark.parametrize("mode", ["auto", "legacy"])
async def test_queued_requests_honor_refusal_without_blocking_reads(open_as, mode):
    import threading

    ids = _ids(open_as("cursor"), VISIT)
    reader = open_as()
    waiting = asyncio.Event()
    answered = asyncio.Event()
    questions = []
    loop_thread = threading.get_ident()
    overview = reader.overview

    def worker_overview(**kwargs):
        assert threading.get_ident() != loop_thread
        return overview(**kwargs)

    reader.overview = worker_overview

    async def decline(_context, params):
        questions.append(params)
        waiting.set()
        await answered.wait()
        return types.ElicitResult(action="decline")

    async with Client(create_server(reader), mode=mode, elicitation_callback=decline) as client:
        first = asyncio.create_task(_request(client, ids))
        await asyncio.wait_for(waiting.wait(), 5)
        second = asyncio.create_task(_request(client, ids))
        try:
            overview_result = await asyncio.wait_for(client.call_tool("overview", {}), 5)
            assert not overview_result.is_error and VISIT not in overview_result.content[0].text
        finally:
            answered.set()
        assert await first == {"granted": False}
        assert "declined earlier" in (await second)["how"]
    assert len(questions) == 1 and len(_records(reader)) == 2


async def test_a_question_accepts_only_one_reply(open_as):
    ids = _ids(open_as("cursor"), VISIT)
    reader = open_as()

    async with Client(create_server(reader), elicitation_callback=_manual_reply) as client:
        await client.list_tools()
        args = {"ids": ids, "reason": REASON}
        question = await client.session.call_tool("request_access", args, allow_input_required=True)
        assert isinstance(question, types.InputRequiredResult)
        assert VISIT not in question.model_dump_json()
        reply = {
            "request_state": question.request_state,
            "input_responses": {
                "permission": types.ElicitResult(action="accept", content={"answer": "once"})
            },
        }
        allowed = await client.call_tool("request_access", args, **reply)
        assert not allowed.is_error and VISIT in allowed.content[0].text
        again = await client.call_tool("request_access", args, **reply)
        assert again.is_error and VISIT not in again.content[0].text
    assert [r["op"] for r in _records(reader)] == ["grant", "request_access"]


async def test_a_direct_call_without_a_client_cannot_prompt(open_as):
    ids = _ids(open_as("cursor"), VISIT)
    server = create_server(open_as())
    reply = await server.call_tool("request_access", {"ids": ids, "reason": REASON})
    assert "kite grants add" in reply.content[0].text and VISIT not in reply.content[0].text


async def test_one_approval_budgets_large_notes_and_receipts_only_disclosures(open_as):
    texts = [f"My dentist booked visit {n}. " + "灯" * 1900 for n in range(4)]
    ids = _ids(open_as("cursor"), *texts)
    reader = open_as()
    questions = []
    async with _client(reader, questions, "once") as client:
        result = await _request(client, ids)
    assert len(questions) == 1
    assert len(json.dumps(result, ensure_ascii=False, separators=(",", ":")).encode()) <= 16384
    assert result["omitted"] == 2
    assert [n["text"] for n in result["notes"]] == texts[:2]
    assert [n["id"] for n in _records(reader)[0]["notes"]] == ids[:2]


@pytest.mark.parametrize("mode", ["auto", "legacy"])
@pytest.mark.parametrize("answer", ["once", "always"])
async def test_concurrent_and_later_requests_reuse_one_approval_per_class(
    open_as, other, mode, answer
):
    owner = open_as(caller=PERSON)
    one, two, salary = _ids(owner, VISIT, "My MRI is on Wednesday.", PAY)
    (away,) = _ids(open_as(caller=PERSON, project=other), "My dentist is Dana.")
    reader = open_as()
    waiting = asyncio.Event()
    proceed = asyncio.Event()
    questions = []

    async def approve(_context, question):
        questions.append(question)
        waiting.set()
        await proceed.wait()
        return types.ElicitResult(action="accept", content={"answer": answer})

    rule = "kite.read.once" if answer == "once" else "kite.read.granted"
    async with Client(create_server(reader), mode=mode, elicitation_callback=approve) as client:
        first = asyncio.create_task(_request(client, [one]))
        await asyncio.wait_for(waiting.wait(), 5)
        second = asyncio.create_task(_request(client, [two], "Check the schedule."))
        try:
            preview = await asyncio.wait_for(_call(client, "overview"), 5)
            assert preview["held"]["count"] == 3
        finally:
            proceed.set()
        results = await asyncio.wait_for(asyncio.gather(first, second), 5)
        results.append(await _request(client, [two, one]))
        assert len(questions) == 1
        for result, ids in zip(results, ([one], [two], [two, one])):
            assert result["granted"]
            assert [row["id"] for row in result["notes"]] == ids
            assert all(row["rule"] == rule for row in result["notes"])
        (later,) = _ids(owner, "My MRI is on Tuesday.")
        for tool, args in (
            ("overview", {}),
            ("recall", {"query": "MRI health salary", "all_projects": True}),
        ):
            result = await _call(client, tool, **args)
            rows = {row["id"]: row for row in result["notes"]}
            assert rows[later]["rule"] == rule
            assert rows[salary]["held"] == "ask"
            if tool == "recall":
                assert rows[away]["held"] == "ask"
        assert (await _request(client, [away]))["not_requestable"] == [away]
    assert len(questions) == 1
    records = _records(reader)
    assert [r["op"] for r in records] == [
        "grant",
        "request_access",
        "request_access",
        "request_access",
    ]
    assert [len(r["notes"]) for r in records] == [1, 1, 2, 0]
    async with _client(reader, questions, "no", mode=mode) as fresh:
        assert (await _request(fresh, [one]))["granted"] == (answer == "always")
    assert len(questions) == (2 if answer == "once" else 1)


@pytest.mark.parametrize("mode", ["auto", "legacy"])
@pytest.mark.parametrize("answer", ["no", "decline", "cancel"])
@pytest.mark.parametrize("remove_all", [True, False])
async def test_refusal_covers_original_classes_after_removal(open_as, mode, answer, remove_all):
    owner = open_as(caller=PERSON)
    ids = _ids(owner, VISIT, PAY)
    questions = []

    reply = answer_with(questions, answer)

    async def remove(context, question):
        response = await reply(context, question)
        owner.forget(ids if remove_all else ids[1:])
        return response

    reader = open_as()
    async with Client(create_server(reader), mode=mode, elicitation_callback=remove) as client:
        assert not (await _request(client, ids))["granted"]
        again = _ids(owner, "My salary is $120000.")
        again += _ids(owner, "My MRI is on Tuesday.") if remove_all else ids[:1]
        for note_id in again:
            assert "declined earlier" in (await _request(client, [note_id]))["how"]
    assert len(questions) == 1 and len(_records(reader)) == 3


@pytest.mark.parametrize("mode", ["auto", "legacy"])
async def test_grant_requires_a_receipt_even_after_an_uncertain_commit(
    open_as, home, mode, monkeypatch
):
    ids = _ids(open_as("cursor"), VISIT)
    reader = open_as()
    fail_grant_save(monkeypatch, after_commit=True)
    original = receipt_log.append
    hits = []

    def check_pending(path, receipt, at):
        if receipt.op == "grant":
            hits.append("receipt")
            assert not grants.list_grants(home, reader._clock())
            assert grants.load(home)[0].id == receipt.grant
        original(path, receipt, at)

    monkeypatch.setattr(receipt_log, "append", check_pending)
    async with _client(reader, [], "always", mode=mode) as client:
        result = await client.call_tool("request_access", {"ids": ids, "reason": REASON})
        assert result.is_error and VISIT not in result.model_dump_json()
        assert not hits and not grants.load(home)
        assert open_as().overview()["notes"][0]["held"] == "ask"
        assert (await _request(client, ids))["granted"]
    assert hits == ["receipt"]
    failure, success = _records(reader)
    assert failure["refused"] == 1 and success["grant"] == grants.load(home)[0].id


@pytest.mark.parametrize("op", ["remember", "request_access"])
@pytest.mark.parametrize("end", ["disconnect", "expiry", "eviction"])
async def test_abandoned_questions_record_a_refusal_without_blocking_the_class(
    open_as, op, end, monkeypatch
):
    monkeypatch.setattr(keychain, "backend", lambda *a: pytest.fail("unexpected keychain access"))
    monkeypatch.setattr(mcp, "QUESTION_TIMEOUT", 0.05 if end == "expiry" else 60)
    monkeypatch.setattr(mcp, "MAX_PENDING", 1)
    ids = _ids(open_as("cursor"), VISIT)
    reader = open_as()
    args = (
        {"ids": ids, "reason": REASON}
        if op == "request_access"
        else {"notes": [{"text": "Password: juniper-B472"}]}
    )
    server = create_server(reader)

    def count():
        rows = read_receipts(reader)
        assert "juniper-B472" not in str(rows) and REASON not in str(rows)
        return sum(
            r["agent"] == "codex" and r["op"] == op and r["refused"] == 1 and not r["notes"]
            for r in rows
        )

    async with Client(server, elicitation_callback=_manual_reply) as client:
        await client.list_tools()
        question = await client.session.call_tool(op, args, allow_input_required=True)
        assert isinstance(question, types.InputRequiredResult)
        if end == "eviction":
            another = await client.session.call_tool(
                "remember", {"notes": [{"text": "PIN: 4371"}]}, allow_input_required=True
            )
            assert isinstance(another, types.InputRequiredResult)
            assert count() == 1
        if end == "expiry":
            for _ in range(100):
                if count():
                    break
                await asyncio.sleep(0.01)
            assert count() == 1
    assert count() == 1 + int(end == "eviction" and op == "remember")
    questions = []

    decline = answer_with(questions, "decline")

    async with Client(server, elicitation_callback=decline) as client:
        assert not (await _request(client, ids))["granted"]
    assert len(questions) == 1


@pytest.mark.parametrize("mode", ["auto", "legacy"])
async def test_session_approval_requires_all_deciding_classes_and_expires_on_disconnect(
    open_as, mode
):
    visit, pay, both = _ids(open_as("cursor"), VISIT, PAY, VISIT + " " + PAY)
    reader = open_as()
    questions = []

    allow = answer_with(questions, "once")
    server = create_server(reader)
    async with Client(server, mode=mode, elicitation_callback=allow) as client:
        assert (await _request(client, [visit]))["granted"]
        mixed = await _request(client, [visit, pay, "unknown"])
        assert mixed["not_requestable"] == ["unknown"]
        assert [row["id"] for row in mixed["notes"]] == [visit, pay]
        assert "1 note (salary)" in questions[-1].message
        preview = await _call(client, "overview")
        assert preview["held"]["count"] == 1
        assert next(r for r in preview["notes"] if r["id"] == both)["held"] == "ask"
        assert (await _request(client, [both]))["granted"]
        assert "1 note (health, salary)" in questions[-1].message
        assert len(questions) == 3
    async with Client(server, mode=mode, elicitation_callback=allow) as client:
        assert (await _request(client, [visit]))["granted"]
        assert len(questions) == 4


@pytest.mark.parametrize("mode", ["auto", "legacy"])
async def test_classless_session_consent_covers_only_the_specific_notes(
    open_as, write_policy, mode
):
    one, two = _ids(open_as("cursor"), "Use a stable compiler.", "Run tests on Linux.")
    write_policy({"rules": {"read": [{"id": "ask-all", "then": "ask"}]}})
    questions = []
    async with _client(open_as(), questions, "once", mode=mode) as client:
        assert (await _request(client, [one]))["granted"]
        rows = (await _call(client, "overview"))["notes"]
        assert {row["id"] for row in rows if row.get("held")} == {two}
        retry = {"text": "Use a stable compiler.", "source": "private calendar"}
        result = await _call(client, "remember", notes=[retry])
        assert result["stored"] == [
            {"index": 0, "id": one, "existing": True, "title": retry["text"]}
        ]
        assert (await _request(client, [one]))["granted"]
        assert len(questions) == 1


async def test_expired_question_cannot_grant_access_or_block_a_waiter(open_as, home, monkeypatch):
    ids = _ids(open_as("cursor"), VISIT)
    reader = open_as()
    args = {"ids": ids, "reason": REASON}
    questions = []

    decline = answer_with(questions, "decline")

    async with Client(create_server(reader), elicitation_callback=decline) as client:
        await client.list_tools()
        with monkeypatch.context() as short:
            short.setattr(mcp, "QUESTION_TIMEOUT", 0.05)
            question = await client.session.call_tool(
                "request_access", args, allow_input_required=True
            )
        assert isinstance(question, types.InputRequiredResult)
        assert await asyncio.wait_for(_request(client, ids), 3) == {"granted": False}
        assert len(questions) == 1
        late = await client.call_tool(
            "request_access",
            args,
            request_state=question.request_state,
            input_responses={
                "permission": types.ElicitResult(action="accept", content={"answer": "always"})
            },
        )
        assert late.is_error and VISIT not in late.model_dump_json()
        assert not grants.load(home)
    records = _records(reader)
    assert len(records) == 3
    assert all(row["refused"] and not row["notes"] for row in records)


@pytest.mark.parametrize("mode", ["auto", "legacy"])
async def test_session_approval_shares_other_notes_in_the_class_until_reconnect(
    open_as, home, mode
):
    other_visit = "My MRI is on Wednesday."
    first, second = _ids(open_as("cursor"), VISIT, other_visit)
    server = create_server(open_as())
    questions = []

    approve = answer_with(questions, "once")
    async with Client(server, mode=mode, elicitation_callback=approve) as client:
        answer = await _request(client, [first])
        assert [row["id"] for row in answer["notes"]] == [first]
        rows = (await _call(client, "recall", query="health"))["notes"]
        assert {row["id"]: row["text"] for row in rows} == {first: VISIT, second: other_visit}
        assert all(row["rule"] == "kite.read.once" for row in rows)
    async with Client(server, mode=mode, elicitation_callback=approve) as client:
        rows = (await _call(client, "recall", query="health"))["notes"]
        assert {row["id"] for row in rows} == {first, second}
        assert all(row["held"] == "ask" and "text" not in row for row in rows)
    assert len(questions) == 1 and not grants.load(home)


@pytest.mark.parametrize("mode", ["auto", "legacy"])
@pytest.mark.parametrize("answer", ["once", "always"])
@pytest.mark.parametrize("operation", ["retry", "replace", "forget"])
async def test_both_approvals_allow_retries_but_only_saved_grants_allow_removal(
    open_as, write_policy, mode, answer, operation
):
    write_policy(
        {
            "extends": "kite-default@0.1",
            "classes": {"design": {"tier": "ask", "words": ["ultramarine"]}},
        }
    )
    note = {"text": "Use ultramarine for the toolbar.", "source": "design.md"}
    original = open_as("cursor").remember([NoteInput(**note)])["stored"][0]["id"]
    reader = open_as()
    questions = []
    async with _client(reader, questions, answer, mode=mode) as client:
        assert (await _request(client, [original]))["granted"]
        (row,) = (await _call(client, "recall", query="toolbar"))["notes"]
        assert row["text"] == note["text"] and row["source"] == note["source"]
        if operation == "retry":
            result = await _call(client, "remember", notes=[note])
            expected = {"index": 0, "id": original, "existing": True, "title": note["text"]}
            if answer == "always":
                expected["merged"] = True
            assert result["stored"] == [expected]
            assert not result["refused"] and not result["forgot"]
            assert len((await _call(client, "overview"))["notes"]) == 1
        else:
            replacing = operation == "replace"
            if replacing:
                replacement = {"text": "Use teal for the toolbar.", "replaces": [original]}
                result = await _call(client, "remember", notes=[replacement])
            else:
                result = await _call(client, "forget", ids=[original])
            live = (await _call(client, "overview"))["notes"]
            if answer == "once":
                assert not result["forgot"] and result["not_found"] == [original]
                assert live == [row]
                if replacing:
                    assert result["stored"] == []
                    (failure,) = result["refused"]
                    assert failure["index"] == 0 and failure["field"] == "replaces"
                    assert failure["rule"] == "kite.write.replaces"
            else:
                assert result["forgot"] == [original] and not result["not_found"]
                assert [n["text"] for n in live] == ([replacement["text"]] if replacing else [])
    assert len(questions) == 1


@pytest.mark.parametrize("mode", ["auto", "legacy"])
@pytest.mark.parametrize("offer", [False, True])
async def test_session_approval_covers_duplicates_and_similar_notes_in_keep_batches(
    open_as, mode, offer, backend
):
    reader = open_as()
    (original,) = _ids(open_as("cursor"), VISIT)
    answers = iter(["once", "keep"])

    async def approve(_context, _params):
        return types.ElicitResult(action="accept", content={"answer": next(answers)})

    async with Client(create_server(reader), mode=mode, elicitation_callback=approve) as client:
        assert (await _request(client, [original]))["granted"]
        notes = [{"text": VISIT, "source": "private calendar"}, {"text": VISIT, "source": "chat"}]
        if offer:
            notes.append({"text": "PIN: 4831"})
        result = await _call(client, "remember", notes=notes)
        assert not result["refused"] and len(result["stored"]) == len(notes)
        assert result["stored"][0] == {"index": 0, "id": original, "existing": True, "title": VISIT}
        assert result["stored"][1]["similar"] == [original]
        assert len(backend.values) == int(offer)
    records = read_receipts(reader)
    assert {"id": original, "action": "share", "rule": "kite.read.once"} in records[-1]["notes"]


@pytest.mark.parametrize("mode", ["auto", "legacy"])
async def test_a_classless_refusal_only_matches_the_same_note(open_as, write_policy, mode):
    first, second = _ids(open_as("cursor"), "Use teal for the toolbar.", "Ship on Friday.")
    write_policy({"rules": {"read": [{"id": "ask-all", "if": {"agent": "codex"}, "then": "ask"}]}})
    questions = []
    async with _client(open_as(), questions, "no", mode=mode) as client:
        assert await _request(client, [first]) == {"granted": False}
        assert "declined earlier" in (await _request(client, [first]))["how"]
        assert len(questions) == 1
        assert await _request(client, [second]) == {"granted": False}
    assert len(questions) == 2
    for q in questions:
        assert "(unclassified notes)" in q.message and "only the requested held notes" in q.message
        assert _options(q) == {"once": "Allow for this session", "no": "Don't allow"}


@pytest.mark.parametrize("mode", ["auto", "legacy"])
async def test_declining_a_mixed_batch_preserves_earlier_approval(open_as, other, mode):
    writer = open_as("cursor")
    preference = NoteInput("My dentist is Dana.", kind="preference", scope="everywhere")
    global_id = writer.remember([preference])["stored"][0]["id"]
    (away,) = _ids(open_as("cursor", other), VISIT)
    questions = []

    async def person(_context, params):
        questions.append(params)
        answer = "once" if len(questions) == 1 else "no"
        return types.ElicitResult(action="accept", content={"answer": answer})

    async with Client(create_server(open_as()), mode=mode, elicitation_callback=person) as client:
        preview = await _call(client, "overview")
        assert preview["held"]["count"] == 1 and "request_access" not in preview["held"]["how"]
        assert preview["notes"][0]["requestable"] is False
        local, pay = _ids(writer, VISIT, PAY)
        search = await _call(client, "recall", query="health", all_projects=True)
        assert search["held"]["count"] == 3 and "requestable" in search["held"]["how"]
        assert {row["id"]: row["requestable"] for row in search["notes"]} == {
            local: True,
            away: False,
            global_id: False,
        }
        excluded = [away, global_id]
        assert await _request(client, excluded) == {"granted": False, "not_requestable": excluded}
        assert not questions
        approved = await _request(client, [local])
        assert approved["granted"]
        assert await _request(client, [local, pay]) == {"granted": False}
        assert await _request(client, [local]) == approved
        assert len(questions) == 2 and "1 note (salary)" in questions[1].message


@pytest.fixture
def mixed_hold(open_as, write_policy):
    text = "Check the schedule."
    first = open_as("cursor")
    key = remember_id(first, text, source="file:calendar")
    assert remember_id(open_as("zed"), text, source=VISIT) == key
    solo = remember_id(first, VISIT)
    write_policy(
        {
            "rules": {
                "read": [
                    {"id": "ask-health", "if": {"class": "health"}, "then": "ask"},
                    {"id": "ask-rest", "if": {"agent": "codex"}, "then": "ask"},
                ]
            }
        }
    )
    return key, solo


@pytest.mark.parametrize("mode", ["auto", "legacy"])
async def test_mixed_hold_includes_all_classes_but_only_approves_the_revision(
    open_as, mixed_hold, mode
):
    key, solo = mixed_hold
    questions = []
    async with _client(open_as(), questions, "once", mode=mode) as client:
        result = await _request(client, [key])
        assert result["granted"]
        (question,) = questions
        assert all(
            word in question.message
            for word in (
                "codex",
                "1 note",
                "health",
                "demo",
                "only the requested held notes",
            )
        )
        assert not any(text in question.message for text in (VISIT, "file:calendar"))
        assert set(_options(question)) == {"once", "no"}
        assert len((await _call(client, "history", note_id=key))["notes"][0]["sources"]) == 2
        assert (await _call(client, "history", note_id=solo))["notes"][0]["held"] == "ask"


@pytest.mark.parametrize("attached", [False, True])
async def test_mixed_session_choice_names_both_scopes(
    open_as, owner, mixed_hold, tmp_path, attached
):
    if attached:
        book = write_book(tmp_path / "team.xml", '<fact id="a">Team calendar.</fact>')
        owner.attach(book, None, lambda _: None)
    questions = []
    async with _client(open_as(), questions, "once") as client:
        assert (await _request(client, list(mixed_hold)))["granted"]
    (question,) = questions
    choice = _options(question)["once"]
    assert "health" in choice and "only the requested" in choice
    assert "held notes" in choice
    assert "always" not in _options(question)


@pytest.mark.parametrize("first", [0, 1])
async def test_refusal_covers_a_class_held_by_one_contributor(open_as, mixed_hold, first):
    questions = []
    async with _client(open_as(), questions, "no") as client:
        assert not (await _request(client, [mixed_hold[first]]))["granted"]
        denied = await _request(client, [mixed_hold[1 - first]])
        assert "declined earlier" in denied["how"]
        assert len(questions) == 1


async def test_ambiguous_reply_cannot_release_any_requested_note(open_as, home):
    ids = _ids(open_as("cursor"), VISIT, PAY)
    reader = open_as()
    async with Client(create_server(reader), elicitation_callback=_manual_reply) as client:
        await client.list_tools()
        args = {"ids": ids, "reason": REASON}
        question = await client.session.call_tool("request_access", args, allow_input_required=True)
        result = await client.call_tool(
            "request_access",
            args,
            request_state=question.request_state,
            input_responses={
                "permission": types.ElicitResult(action="accept", content={"answer": "always"}),
                "salary": types.ElicitResult(action="decline"),
            },
        )
        assert VISIT not in result.model_dump_json() and PAY not in result.model_dump_json()
        assert all(row["held"] == "ask" for row in (await _call(client, "overview"))["notes"])
    assert not grants.load(home)


@pytest.mark.parametrize("choice", ["once", "always", "no"])
@pytest.mark.parametrize("stored_only", [True, False])
async def test_class_question_covers_attached_notes(open_as, owner, tmp_path, choice, stored_only):
    path = write_book(
        tmp_path / "pathcanary.xml", '<fact id="1">My dentist booked factcanary.</fact>'
    )
    owner.attach(path, "meetings", lambda _: None)
    note = remember_id(owner, VISIT)
    reader = open_as()
    read_only = reader.recall("meetings")["notes"][0]["id"]
    ids = [note] if stored_only else [note, read_only]
    questions = []
    writers = "user" if stored_only else "user, meetings"
    fallback = await create_server(reader).call_tool(
        "request_access", {"ids": ids, "reason": REASON}
    )
    how = json.loads(fallback.content[0].text)["how"]
    assert f"held notes are by {writers}." in how and "health" in how
    async with _client(reader, questions, choice) as client:
        result = await _request(client, ids)
        assert result["granted"] == (choice != "no")
        (row,) = (await _call(client, "history", note_id=read_only))["notes"]
        if choice == "no":
            assert row["held"] == "ask"
            assert not (await _request(client, [read_only]))["granted"]
        else:
            assert row["rule"] == ("kite.read.once" if choice == "once" else "kite.read.granted")
        (question,) = questions
        assert "held notes" in question.message and f"by {writers} in demo" in question.message
        for option in ("once", "always"):
            assert (
                "held notes" in _options(question)[option]
                and "health" in _options(question)[option]
            )
        assert "factcanary" not in question.model_dump_json()
    (row,) = open_as().history(read_only)["notes"]
    assert (row["action"] == "share") == (choice == "always")


@pytest.mark.parametrize("mode", ["legacy", "auto"])
async def test_question_card_names_only_the_holds_still_needing_consent(open_as, mode):
    visit, scan, pay = _ids(open_as("cursor"), VISIT, "My MRI is on Wednesday.", PAY)
    questions = []
    async with _client(open_as("claude-code"), questions, "once", mode=mode) as client:
        await _request(client, [visit])
        await _request(client, [scan, pay])
    assert len(questions) == 2
    assert questions[1].requested_schema["properties"]["answer"]["x-kite-access"] == {
        "reason": REASON,
        "notes": {pay: ["salary"]},
    }
    assert PAY not in questions[1].model_dump_json()
