"""Access decisions for revisions, dated notes and contributor records."""

import json
from datetime import datetime, timezone

import pytest

from memoket_kite.agent import PERSON, NoteInput
from memoket_kite.agent.access import grants
from memoket_kite.agent.access.reader import SessionScopes

from .helpers import answer_with, read_receipts, remember_id
from .helpers import anyio_backend as anyio_backend

VISIT = "My dentist appointment is on Friday."
FOLLOW_UP = "My dentist appointment moved to Tuesday."
CALENDAR = "file:appointments.md"


@pytest.fixture
def owner(open_as):
    person = open_as(caller=PERSON)
    person.interactive = True
    return person


def assert_held(row):
    assert row["held"] == "ask" and row["action"] == "summary"
    assert {"text", "topics", "source", "sources"}.isdisjoint(row)


def test_history_rechecks_grants_per_revision_and_project(open_as, owner, other):
    writer, reader = open_as("cursor"), open_as()
    old = remember_id(writer, VISIT, source=CALENDAR, topics=["booking"])
    assert_held(reader.history(old)["notes"][0])
    grant = owner.add_grant("codex", ["health"])
    head = remember_id(reader, "My salary review moved to Monday.", supersedes=[old])
    previous, current = reader.history(head)["notes"]
    assert previous["rule"] == "kite.read.granted" and previous["text"] == VISIT
    assert current["rule"] == "kite.read.own"
    receipt = read_receipts(reader)[-1]
    assert receipt["op"] == "history"
    assert [row.get("grant") for row in receipt["notes"]] == [grant.id, None]
    assert VISIT not in json.dumps(receipt) and CALENDAR not in json.dumps(receipt)
    assert_held(open_as("zed").history(head)["notes"][0])
    away = open_as(project=other)
    assert not away.history(old)["notes"]
    crossed = away.history(old, all_projects=True)["notes"][0]
    assert_held(crossed)
    assert not crossed["requestable"]
    owner.revoke_grants(grant.id)
    assert_held(reader.history(head)["notes"][0])
    assert reader.history(old)["notes"][1]["id"] == head
    assert owner.history(old)["notes"][0]["rule"] == "kite.read.person"
    assert_held(open_as(caller=PERSON).history(old)["notes"][0])


def test_session_approval_cannot_change_another_writers_notes(open_as, home):
    writer, reader = open_as("cursor"), open_as()
    old = remember_id(writer, VISIT)
    current = remember_id(writer, FOLLOW_UP, source=CALENDAR, supersedes=[old])
    once = SessionScopes()
    request = reader.access_request([current], once=once)
    assert reader.answer_access(request, "once", once=once)["granted"]
    rows = reader.history(old, once=once)["notes"]
    assert [row["text"] for row in rows] == [VISIT, FOLLOW_UP]
    assert all(row["rule"] == "kite.read.once" for row in rows)
    assert not grants.load(home)
    for field in ("supersedes", "replaces"):
        revision = NoteInput("Reschedule the meeting.", **{field: [current]})
        refused = reader.remember([revision], once=once)
        assert not refused["stored"] and refused["not_found"] == [current]
    for chain in (False, True):
        result = reader.forget([current], chain=chain)
        assert not result["forgot"] and result["not_found"] == [current]
    retry = reader.remember([NoteInput(FOLLOW_UP, source=CALENDAR)], once=once)
    assert retry["stored"] == [{"index": 0, "id": current, "existing": True}]
    assert "merged" not in read_receipts(reader)[-1]
    reader.remember([NoteInput(FOLLOW_UP, source="file:reminders.md")], once=once)
    assert "merged" not in read_receipts(reader)[-1]
    previous, latest = writer.history(old)["notes"]
    assert previous["superseded_by"] == latest["id"] == current
    assert latest["by"] == "cursor" and "sources" not in latest
    for row in reader.history(old)["notes"]:
        assert_held(row)


def test_sensitive_contribution_holds_merged_note(open_as, owner):
    first, second, reader = open_as("cursor"), open_as("zed"), open_as()
    text = "Check the schedule."
    key = remember_id(first, text, source="file:calendar")
    assert remember_id(second, text, source=VISIT) == key
    for agent in (first, reader):
        assert_held(agent.history(key)["notes"][0])
        assert_held(agent.overview()["notes"][0])
        assert not agent.recall("dentist")["notes"]
    grant = owner.add_grant("codex", ["health"])
    (row,) = reader.history(key)["notes"]
    assert row["rule"] == "kite.read.granted"
    assert [item["source"] for item in row["sources"]] == ["file:calendar", VISIT]
    assert read_receipts(reader)[-1]["notes"][0]["grant"] == grant.id
    owner.revoke_grants(grant.id)
    assert_held(reader.history(key)["notes"][0])


def test_merged_note_requires_one_permission_for_all_held_sources(open_as, owner, write_policy):
    text = "Check the schedule."
    key = remember_id(open_as("cursor"), text, topics=["marigold"])
    assert remember_id(open_as("zed"), text, source="the orchid call") == key
    assert remember_id(open_as("atlas"), text, source="the azalea call") == key
    classes = {
        "public": {"tier": "task", "words": ["marigold"]},
        "garden": {"tier": "ask", "words": ["orchid"]},
        "meeting": {"tier": "ask", "words": ["azalea"]},
    }
    allow = {"id": "public", "if": {"class": "public"}, "then": "share"}
    write_policy({"classes": classes, "rules": {"read": [allow]}})
    reader = open_as()
    assert_held(reader.history(key)["notes"][0])
    assert reader.access_request([key]).classes == ("garden", "meeting")
    owner.add_grant("codex", ["garden"])
    owner.add_grant("codex", ["meeting"])
    assert_held(reader.history(key)["notes"][0])
    grant = owner.add_grant("codex", ["garden", "meeting"])
    assert len(reader.history(key)["notes"][0]["sources"]) == 3
    assert read_receipts(reader)[-1]["notes"][0]["grant"] == grant.id
    classes["meeting"]["tier"] = "never"
    write_policy({"classes": classes, "rules": {"read": [allow]}})
    assert not reader.history(key)["notes"]
    assert not reader.access_request([key]).eligible
    assert not reader.recall("orchid")["notes"]


def test_access_to_history_does_not_revive_expired_notes(open_as, owner, write_policy):
    writer, reader = open_as("cursor"), open_as()
    old = remember_id(writer, "Read the ferry timetable.")
    head = remember_id(writer, VISIT, supersedes=[old], valid_until="2026-12-05")
    assert_held(reader.overview()["notes"][0])
    once = SessionScopes()
    assert reader.answer_access(reader.access_request([head]), "once", once=once)["granted"]
    reader._clock = lambda: datetime(2026, 12, 6, tzinfo=timezone.utc)
    assert_held(reader.history(old)["notes"][1])
    assert reader.history(old, once=once)["notes"][1]["rule"] == "kite.read.once"
    assert not reader.recall("dentist ferry", once=once)["notes"]
    assert reader.overview(once=once)["totals"]["expired"] == 1
    grant = owner.add_grant("codex", ["health"])
    assert reader.history(head)["notes"][1]["text"] == VISIT
    found = reader.recall("dentist ferry")
    assert found["expired"] == 1 and not found["notes"]
    reader._clock = lambda: datetime.fromisoformat(grant.expires.replace("Z", "+00:00"))
    assert_held(reader.history(head)["notes"][1])
    write_policy({"classes": {"health": {"tier": "never"}}})
    assert reader.overview(once=once)["totals"].get("expired", 0) == 0
    assert not reader.history(head, once=once)["notes"]
    assert head not in json.dumps(reader.history(old, once=once))


@pytest.mark.anyio
async def test_mcp_history_approval_ends_on_disconnect(open_as):
    sdk = pytest.importorskip("mcp")
    from memoket_kite.agent.mcp import create_server

    note_id = remember_id(open_as("cursor"), VISIT)
    server = create_server(open_as(), read_only=True)
    questions = []
    async with sdk.Client(
        server, mode="legacy", elicitation_callback=answer_with(questions, "once")
    ) as client:
        release = await client.call_tool(
            "request_access", {"ids": [note_id], "reason": "Check the schedule."}
        )
        assert json.loads(release.content[0].text)["granted"]
        change = await client.call_tool("history", {"note_id": note_id})
        assert json.loads(change.content[0].text)["notes"][0]["rule"] == "kite.read.once"
    assert len(questions) == 1
    async with sdk.Client(server, mode="legacy") as client:
        change = await client.call_tool("history", {"note_id": note_id})
        assert_held(json.loads(change.content[0].text)["notes"][0])


def test_session_retry_accepts_each_source_without_losing_the_end_date(open_as, owner):
    reader = open_as()
    text = "Check the schedule."
    key = remember_id(open_as("cursor"), text, source=CALENDAR, valid_until="2026-12-05")
    assert remember_id(open_as("zed"), text, source=VISIT) == key
    once = SessionScopes()
    assert reader.answer_access(reader.access_request([key]), "once", once=once)["granted"]
    row = reader.history(key, once=once)["notes"][0]
    for source in row["sources"]:
        retry = reader.remember([NoteInput(text, source=source["source"])], once=once)
        assert retry["stored"] == [{"index": 0, "id": key, "existing": True}]
        assert "merged" not in read_receipts(reader)[-1]
    assert owner.history(key)["notes"][0]["sources"] == row["sources"]
    reader._clock = lambda: datetime(2026, 12, 6, tzinfo=timezone.utc)
    overview = reader.overview(once=once)
    assert overview["totals"]["expired"] == 1 and not overview["notes"]


@pytest.mark.parametrize("operation", ["supersede", "merge", "retry"])
def test_revision_writes_recognize_verified_project_aliases(
    open_as, demo, owner, monkeypatch, operation
):
    from memoket_kite.agent.hosts import project

    writer = open_as("cursor")
    old = remember_id(writer, "Check the schedule.")
    current = remember_id(writer, VISIT, supersedes=[old])
    owner.add_grant("codex", ["health"])
    canonical = demo.root.with_name("Demo")
    monkeypatch.setattr(project, "disk_spelling", lambda path: canonical)
    alias = project.Project(demo.root)
    assert len(alias.ids) == 2
    reader = open_as(project=alias)
    assert reader.history(current)["notes"][1]["rule"] == "kite.read.granted"
    if operation == "supersede":
        head = remember_id(reader, FOLLOW_UP, supersedes=[current])
        rows = reader.history(old)["notes"]
        assert [row["id"] for row in rows] == [old, current, head]
        assert len(reader.projects()) == 1
    else:
        author = reader if operation == "merge" else open_as("cursor", alias)
        assert remember_id(author, VISIT) == current
        head = reader.history(old)["notes"][1]
        assert ("sources" in head) == (operation == "merge")
    assert len(reader.overview()["notes"]) == 1


def test_consent_expires_when_a_contributor_gets_a_new_hold(open_as, write_policy, owner):
    text = "Check the schedule."
    key = remember_id(open_as("cursor"), text, source=CALENDAR)
    assert remember_id(open_as("zed"), text, source="orchid") == key
    reader = open_as()
    fallback = {"id": "ask-rest", "if": {"agent": "codex"}, "then": "ask"}
    write_policy({"rules": {"read": [fallback]}})
    once = SessionScopes()
    request = reader.access_request([key])
    assert reader.answer_access(request, "once", once=once)["granted"]
    assert reader.history(key, once=once)["notes"][0]["rule"] == "kite.read.once"
    garden = {"id": "ask-garden", "if": {"class": "garden"}, "then": "ask"}
    policy = {
        "classes": {"garden": {"tier": "ask", "words": ["orchid"]}},
        "rules": {"read": [garden, fallback]},
    }
    write_policy(policy)
    owner.add_grant("codex", ["garden"])
    assert_held(reader.history(key, once=once)["notes"][0])
    assert not reader.answer_access(request, "once")["granted"]
    current = reader.access_request([key])
    assert current.classes == ("garden",) and current.classless
    assert not reader.answer_access(current, "always")["granted"]
    assert reader.answer_access(current, "once", once=once)["granted"]
    garden["id"] = "new-garden-rule"
    write_policy(policy)
    assert_held(reader.history(key, once=once)["notes"][0])


@pytest.mark.parametrize("retry_first", [True, False])
def test_session_retry_uses_exact_source_across_equal_notes(open_as, retry_first):
    sources = ["file:first.md", "file:second.md"]
    if retry_first:
        sources.reverse()
    ids = {
        source: remember_id(open_as(agent), VISIT, source=source)
        for agent, source in zip(("cursor", "zed"), sources, strict=True)
    }
    reader = open_as()
    source = "file:second.md"
    once = SessionScopes()
    request = reader.access_request([ids[source]])
    assert reader.answer_access(request, "once", once=once)["granted"]
    retry = reader.remember([NoteInput(VISIT, source=source)], once=once)
    assert retry["stored"] == [{"index": 0, "id": ids[source], "existing": True}]
    assert "merged" not in read_receipts(reader)[-1]
    notes = reader.overview(once=once)["notes"]
    assert len(notes) == 2 and {n["id"] for n in notes} == set(ids.values())
    assert all("sources" not in note for note in notes)
