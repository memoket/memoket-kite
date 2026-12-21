"""Hints expose only ids of notes the writer may supersede."""

import pytest

from memoket_kite.agent import NoteInput
from memoket_kite.agent.access.reader import SessionScopes

from .helpers import SERVICES, note_ids, read_receipts, remember_id, service_notes, write_book


@pytest.mark.parametrize(
    "old,update",
    [
        ("The dev server port is 7070.", "Port 7070 is now 8080."),
        ("Listen on 7070.", "7070 changed to 8080."),
        ("Standup is on Monday.", "Standup moved to Friday."),
        ("Keep the amber gateway.", "Gateway switched to green."),
        ("站会在周一。", "站会改到周五。"),
        ("原来周一站会。", "站会现在周五。"),
    ],
)
def test_short_update_hints_and_retry_link_without_duplicate(open_as, old, update):
    writer = open_as()
    target = remember_id(open_as("cursor"), old)
    (new,) = writer.remember([NoteInput(update)])["stored"]
    assert new["may_supersede"] == [target] and "similar" not in new
    receipt = read_receipts(writer)[-1]
    assert receipt["notes"][0] == {
        "id": target,
        "action": "share",
        "rule": "kite.read.default",
    }
    retry = writer.remember([NoteInput(update, supersedes=[target])])
    assert retry["stored"] == [{"index": 0, "id": new["id"], "existing": True, "superseded": 1}]
    assert retry["superseded"] == [target]
    assert note_ids(writer.history(target)) == [target, new["id"]]


def test_parallel_service_notes_get_no_supersession_hints(open_as):
    writer = open_as()
    for index, service in enumerate(SERVICES):
        notes = [NoteInput(**draft) for draft in service_notes(service, index)]
        rows = writer.remember(notes)["stored"]
        assert len(rows) == 3 and all("may_supersede" not in row for row in rows)


def test_hints_skip_common_anchors_and_rank_up_to_three_notes_by_score_then_recency(open_as):
    writer = open_as()
    for color in ("amber", "blue", "green", "red"):
        remember_id(writer, f"The {color} beacon.")
    (row,) = writer.remember([NoteInput("Beacon moved to staging.")])["stored"]
    assert "may_supersede" not in row
    strongest = remember_id(writer, "West gate closes.")
    older = remember_id(writer, "North entrance.")
    newer = remember_id(writer, "East entrance.")
    remember_id(writer, "South door.")
    remember_id(writer, "South exit.")
    (row,) = writer.remember([NoteInput("West gate north east south changed.")])["stored"]
    assert row["may_supersede"] == [strongest, newer, older]


@pytest.mark.parametrize(
    "old,update,expected",
    [
        ("Release on Thursday.", "Release moved " + "back " * 10, True),
        ("Release on Thursday.", "Release moved " + "back " * 11, False),
        ("发布安排在周一。", "发布改到" + "周" * 36, True),
        ("发布安排在周一。", "发布改到" + "周" * 37, False),
    ],
)
def test_hints_respect_short_update_limits(open_as, old, update, expected):
    writer = open_as()
    target = remember_id(writer, old)
    (row,) = writer.remember([NoteInput(update)])["stored"]
    assert row.get("may_supersede", []) == ([target] if expected else [])


def test_similar_matches_and_explicit_supersedes_suppress_hints(open_as):
    writer = open_as()
    old = "The beacon service listens on port 7070 behind the gateway"
    target = remember_id(writer, old)
    (row,) = writer.remember([NoteInput(old + " now.")])["stored"]
    assert row["similar"] == [target] and "may_supersede" not in row
    standup = remember_id(writer, "Standup on Wednesday.")
    update = NoteInput("Standup moved to Monday.", supersedes=[standup])
    (row,) = writer.remember([update])["stored"]
    assert "may_supersede" not in row


def test_hints_exclude_held_and_once_only_notes_but_record_saved_grants(open_as):
    writer = open_as()
    held = remember_id(open_as("cursor"), "My dentist is downtown.")
    once = SessionScopes()
    (row,) = writer.remember([NoteInput("Dentist moved to uptown.")])["stored"]
    assert "may_supersede" not in row
    writer.forget([row["id"]])
    writer.answer_access(writer.access_request([held]), "once", once=once)
    (row,) = writer.remember([NoteInput("Dentist changed to Friday.")], once=once)["stored"]
    assert "may_supersede" not in row
    writer.forget([row["id"]])
    writer.answer_access(writer.access_request([held]), "always")
    (row,) = writer.remember([NoteInput("Dentist now closes early.")])["stored"]
    assert row["may_supersede"] == [held]
    disclosure = read_receipts(writer)[-1]["notes"][0]
    assert disclosure["id"] == held and disclosure["action"] == "share"
    assert disclosure["rule"] == "kite.read.granted" and disclosure["grant"]


def test_hints_stay_in_project_and_scope_and_exclude_attached_notes(
    open_as, owner, other, tmp_path
):
    book = write_book(tmp_path / "meeting.xml", '<fact id="f1">Gateway uses amber.</fact>')
    owner.attach(book, None, lambda preview: None)
    writer = open_as()
    everywhere = {"scope": "everywhere", "kind": "preference"}
    remember_id(open_as(project=other), "Gateway uses blue.", **everywhere)
    remember_id(writer, "Gateway uses green.", valid_until="2025-01-01")
    silver = remember_id(writer, "Gateway uses silver.", **everywhere)
    (row,) = writer.remember([NoteInput("Gateway changed to red.")])["stored"]
    assert "may_supersede" not in row
    (row,) = writer.remember([NoteInput("Gateway changed to gold.", **everywhere)])["stored"]
    assert row["may_supersede"] == [silver]


def test_unbound_writer_gets_no_hint_for_another_writers_everywhere_preference(open_as):
    everywhere = {"scope": "everywhere", "kind": "preference"}
    remember_id(open_as("cursor", project=None), "Prefer brief reviews.", **everywhere)
    update = NoteInput("Prefer detailed reviews now.", **everywhere)
    (row,) = open_as(project=None).remember([update])["stored"]
    assert "may_supersede" not in row


def test_terminal_update_does_not_suggest_resending(kite, open_as):
    writer = open_as()
    remember_id(writer, "Standup is on Monday.")
    code, output, error = kite("remember", "Standup moved to Friday.")
    assert code == 0, error
    assert "may supersede" not in output
    assert len(writer.recall("Friday")["notes"]) == 1


def test_person_update_returns_and_records_only_the_stored_note(open_as, owner):
    remember_id(open_as(), "Standup is on Monday.")
    (row,) = owner.remember([NoteInput("Standup moved to Friday.")])["stored"]
    assert "may_supersede" not in row
    (entry,) = read_receipts(owner)[-1]["notes"]
    assert entry["id"] == row["id"] and entry["action"] == "store"


def test_expired_update_does_not_suggest_resending(open_as):
    writer = open_as()
    old = remember_id(writer, "Standup is on Monday.")
    draft = NoteInput("Standup moved to Friday.", valid_until="2020-01-01")
    (row,) = writer.remember([draft])["stored"]
    assert "may_supersede" not in row
    assert note_ids(read_receipts(writer)[-1]) == [row["id"]]
    assert note_ids(writer.recall("Standup")) == [old]
