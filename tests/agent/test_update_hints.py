"""Rank current, writable predecessors by the new draft's words and topics."""

from dataclasses import replace

from memoket_kite.agent import NoteInput
from memoket_kite.agent.access.reader import SessionScopes

from .helpers import note_ids, read_receipts, remember_id


def test_rank_by_relevance_then_recency_and_cap_at_three(open_as):
    writer = open_as()
    texts = ["North gate", "Amber lake", "Amber hill", "Amber gate", "Gateway"]
    ids = [remember_id(writer, texts[0], topics=["gateway"])]
    ids.extend(remember_id(writer, text) for text in texts[1:])
    draft = NoteInput("Route traffic through amber.", topics=["gateway"])
    (row,) = writer.remember([draft])["stored"]
    assert row["may_supersede"] == [{"id": ids[i], "text": texts[i]} for i in (0, 4, 3)]
    assert note_ids(read_receipts(writer)[-1]) == [ids[0], ids[4], ids[3], row["id"]]


def test_similar_and_predecessor_share_one_disclosure_and_retry_links(open_as):
    writer = open_as()
    old = "The beacon service listens on port 7070 behind the gateway. " + "灯" * 180
    target = remember_id(open_as("cursor"), old)
    update = old + " Use port 8080."
    (new,) = writer.remember([NoteInput(update)])["stored"]
    assert new["similar"] == [target]
    assert new["may_supersede"] == [{"id": target, "text": old[:159] + "…"}]
    share, store = read_receipts(writer)[-1]["notes"]
    assert share == {"id": target, "action": "share", "rule": "kite.read.default"}
    assert store["id"] == new["id"]
    retry = writer.remember([NoteInput(update, supersedes=[target])])
    assert retry["stored"] == [{"index": 0, "id": new["id"], "existing": True, "superseded": 1}]
    assert note_ids(writer.history(target)) == [target, new["id"]]


def test_held_and_session_approved_notes_need_a_saved_grant(open_as):
    writer = open_as()
    text = "My dentist is downtown."
    held = remember_id(open_as("cursor"), text)
    once = SessionScopes()
    for day, session in (("Friday", None), ("Monday", once)):
        if session:
            request = writer.access_request([held])
            assert writer.answer_access(request, "once", once=session)["granted"]
        (row,) = writer.remember([NoteInput(f"Dentist on {day}.")], once=session)["stored"]
        assert "may_supersede" not in row
        assert note_ids(read_receipts(writer)[-1]) == [row["id"]]
        writer.forget([row["id"]])
    writer.answer_access(writer.access_request([held]), "always")
    (row,) = writer.remember([NoteInput("Dentist closes early.")])["stored"]
    assert row["may_supersede"] == [{"id": held, "text": text}]
    share = read_receipts(writer)[-1]["notes"][0]
    assert share["id"] == held and share["rule"] == "kite.read.granted" and share["grant"]


def test_terminal_write_does_not_disclose_predecessors(kite, open_as):
    writer = open_as()
    remember_id(writer, "Gateway red.")
    code, out, _ = kite("remember", "Gateway green.")
    assert code == 0 and note_ids(read_receipts(writer)[-1]) == [out.split()[1]]


def test_only_current_agent_notes_that_apply_here(open_as, other, owner):
    writer, away = open_as(), open_as(project=other)
    everywhere = {"scope": "everywhere", "kind": "preference"}
    blue = remember_id(away, "Gateway blue.", **everywhere)
    remember_id(away, "Gateway red.")
    remember_id(writer, "Gateway green.")
    remember_id(owner, "Gateway orange.", **everywhere)
    remember_id(writer, "Gateway grey.", valid_until="2020-01-01", **everywhere)
    draft = NoteInput("Gateway gold.", **everywhere)
    (row,) = writer.remember([draft])["stored"]
    assert row["may_supersede"] == [{"id": blue, "text": "Gateway blue."}]
    writer.remember([replace(draft, supersedes=[blue])])
    found = note_ids(away.recall("gateway"))
    assert row["id"] in found and blue not in found


def test_skip_expired_linked_and_same_batch_notes(open_as):
    writer = open_as()
    first = remember_id(writer, "Standup Monday.")
    second = remember_id(writer, "Standup Tuesday.")
    remember_id(writer, "Lunch at noon.")
    result = writer.remember(
        [
            NoteInput("Standup after lunch Wednesday.", valid_until="2020-01-01"),
            NoteInput("Standup Thursday."),
            NoteInput("Standup after lunch Friday.", supersedes=[first]),
            NoteInput("Standup after lunch Saturday.", replaces=[second]),
            NoteInput("Standup Sunday."),
        ]
    )
    assert len(result["stored"]) == 5
    assert all("may_supersede" not in row for row in result["stored"])
