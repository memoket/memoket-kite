"""Supersession, expiry and merged contributions."""

from __future__ import annotations

import json

import pytest

from memoket_kite.agent import PERSON, NoteError, NoteInput
from memoket_kite.agent.operations.recall import PAYLOAD_LIMIT, as_json
from memoket_kite.agent.storage import receipt_log
from memoket_kite.agent.storage.maintenance.health import check_memory

from .helpers import (
    assert_absent_from_files,
    note_ids,
    read_receipts,
    remember_id,
)


def test_remember_reports_each_merge_retry_and_revision_separately(memory_as):
    writer = memory_as()
    shared = "Use the west gate."
    key = remember_id(memory_as("cursor"), shared)
    old = [remember_id(writer, text) for text in ("Pack maps.", "Pack a compass.")]
    result = writer.remember(
        [
            NoteInput(shared),
            NoteInput(shared),
            NoteInput("Pack a GPS device.", supersedes=old),
            NoteInput("My dentist saw CedarCanary."),
        ]
    )
    merged, retry, revision, new = result["stored"]
    assert merged == {"index": 0, "id": key, "existing": True, "merged": True}
    assert retry == {"index": 1, "id": key, "existing": True}
    assert revision["superseded"] == 2 and result["superseded"] == old
    assert set(new) == {"index", "id"}
    assert "CedarCanary" not in json.dumps(result)


def test_history_and_receipts_include_superseded_decisions(memory_as):
    codex, claude, person = memory_as(), memory_as("claude-code"), memory_as(caller=PERSON)
    old = remember_id(codex, "Ship the beacon on Sunday.")
    middle = remember_id(claude, "Ship the beacon on Friday.", supersedes=[old])
    latest = remember_id(person, "Ship the beacon on Monday.", supersedes=[middle])
    assert note_ids(codex.overview()) == [latest]
    assert note_ids(claude.recall("beacon")) == [latest]
    assert codex.recall("Sunday")["notes"] == []
    for anchor in (old, middle, latest):
        first, second, last = codex.history(anchor)["notes"]
        assert first["id"] == old and first["superseded_by"] == middle
        assert first["superseded_by_agent"] == "claude-code"
        assert first["superseded_at"] == second["at"]
        assert second["superseded_by_agent"] == "user"
        assert second["superseded_by"] == last["id"] == latest
        assert "superseded_by" not in last
    records = read_receipts(codex)
    assert records[1]["superseded"] == [old] and records[2]["superseded"] == [middle]
    assert records[-1]["op"] == "history"
    assert note_ids(records[-1]) == [old, middle, latest]
    assert "Sunday" not in codex.receipts_path.read_text()
    stale = codex.remember([NoteInput("Ship Tuesday.", supersedes=[old])])
    assert stale["not_found"] == [old] and stale["stored"] == []
    assert note_ids(codex.overview()) == [latest]


def test_history_omits_hidden_links_and_rejects_hidden_start(memory_as, other, write_policy):
    writer, reader = memory_as(), memory_as("cursor")
    old = remember_id(writer, "Entry point in the handbook.")
    held = remember_id(
        writer, "My dentist moved to Friday.", source="file:agenda", supersedes=[old]
    )
    hidden = remember_id(writer, "The bluebird remains grounded.", supersedes=[held])
    write_policy({"classes": {"codename": {"tier": "never", "words": ["bluebird"]}}})
    found = reader.history(old)
    assert note_ids(found) == [old, held] and hidden not in json.dumps(found)
    assert all(word not in json.dumps(found) for word in ("bluebird", "dentist", "agenda"))
    assert found["notes"][1]["action"] == "summary"
    assert "superseded_at" not in found["notes"][1]
    assert reader.history(hidden)["notes"] == []
    assert reader.overview()["notes"] == []
    assert reader.recall("handbook")["notes"] == []
    assert memory_as(project=other).history(old)["notes"] == []
    assert note_ids(memory_as(project=other).history(old, all_projects=True)) == [old, held]
    write_policy(
        {
            "rules": {
                "read": [
                    {"id": "no-crossing", "if": {"place": "other-project"}, "then": "withhold"}
                ]
            }
        }
    )
    assert memory_as(project=other).history(old, all_projects=True)["notes"] == []
    assert reader.history("missing")["notes"] == []
    with pytest.raises(NoteError):
        reader.history("bad id")


def test_unavailable_predecessors_give_identical_refusals(memory_as):
    writer, reader = memory_as(), memory_as("cursor")
    key = remember_id(writer, "My dentist moved.")
    draft = NoteInput("New location.", supersedes=[key])
    held = reader.remember([draft])
    assert not held["stored"] and held["not_found"] == [key]
    (row,) = held["refused"]
    assert (row["index"], row["field"], row["code"]) == (0, "supersedes", "not_found")
    assert "Resend" in row["notice"]
    receipt = read_receipts(reader)[-1]
    assert receipt["refused"] == 1 and receipt["rules"] == {"kite.write.supersedes": 1}
    remember_id(writer, "My dentist moved again.", supersedes=[key])
    assert reader.remember([draft]) == held
    assert writer.forget([key])["forgot"] == [key]
    assert reader.remember([draft]) == held


def test_supersede_rejects_other_projects(memory_as, other):
    here = memory_as()
    there = memory_as("cursor", project=other)
    own = remember_id(here, "Keep this one.")
    outside = remember_id(there, "Select another checkout.")
    result = here.remember([NoteInput("Replace two.", supersedes=[own, outside])])
    assert result["not_found"] == [outside] and result["stored"] == []
    assert note_ids(here.history(own)) == [own]


def test_supersede_everywhere_preserves_each_project(
    memory_as, demo, other, monkeypatch, exported_xml
):
    from memoket_kite.agent.hosts import project

    there = memory_as("cursor", project=other)
    everywhere = dict(kind="preference", scope="everywhere")
    old = remember_id(there, "Reply in English.", **everywhere)
    monkeypatch.setattr(project, "disk_spelling", lambda path: demo.root)
    here = memory_as(project=project.Project(demo.root.with_name("Demo")))
    wrong_scope = here.remember([NoteInput("Reply in French.", supersedes=[old])])
    assert wrong_scope["stored"] == [] and wrong_scope["not_found"] == [old]
    new = remember_id(here, "Reply in French.", supersedes=[old], **everywhere)
    assert note_ids(here.history(old)) == note_ids(there.history(new)) == [old, new]
    assert [row["id"] for row in here.projects()] == [demo.id, other.id]
    assert b'format="2"' in exported_xml().read_bytes()
    assert there.forget([old], chain=True)["forgot"] == [old, new]
    assert here.projects() == []


@pytest.mark.parametrize("from_head", [False, True])
def test_chain_forget_crosses_readable_shared_notes(memory_as, from_head):
    writer, second, third = memory_as(), memory_as("cursor"), memory_as("zed")
    first = remember_id(writer, "Use the north gate.")
    branch = remember_id(writer, "Meet at the entrance.")
    assert remember_id(second, "Meet at the entrance.") == branch
    middle = remember_id(second, "Use the east gate.", supersedes=[first, branch])
    assert remember_id(third, "Use the east gate.") == middle
    head = remember_id(writer, "Use the west gate.", supersedes=[middle])

    assert writer.forget([middle], chain=True)["not_found"] == [middle]
    assert note_ids(writer.history(first)) == [first, branch, middle, head]
    result = writer.forget([head if from_head else first], chain=True)
    assert result["forgot"] == [first, head]
    assert result["withdrawn"] == [branch] and not result["not_found"]
    remaining, shared = writer.history(middle)["notes"]
    assert remaining["id"] == branch and remaining["by"] == "cursor"
    assert [source["by"] for source in shared["sources"]] == ["cursor", "zed"]


def test_chain_forget_stops_at_hidden_notes(memory_as, write_policy):
    writer, second = memory_as(), memory_as("cursor")
    first = remember_id(writer, "Take the highway.")
    middle = remember_id(second, "Take the bluebird route.", supersedes=[first])
    head = remember_id(writer, "Take the ferry.", supersedes=[middle])
    write_policy({"classes": {"codename": {"tier": "never", "words": ["bluebird"]}}})
    assert writer.forget([middle], chain=True)["not_found"] == [middle]
    assert writer.forget([first], chain=True)["forgot"] == [first]
    assert note_ids(writer.overview()) == [head]


@pytest.mark.parametrize("reverse", [False, True])
def test_conflicting_replace_and_supersede_are_refused(memory_as, reverse):
    memory = memory_as()
    old = remember_id(memory, "Meet on Monday.")
    changes = [
        NoteInput("Meet on Tuesday.", supersedes=[old]),
        NoteInput("Meet on Friday.", replaces=[old]),
    ]
    fields = ["supersedes", "replaces"]
    if reverse:
        changes.reverse()
        fields.reverse()
    result = memory.remember([*changes, NoteInput("Bring a laptop.")])
    assert result["refused"] == [
        {"index": i, "field": field, "code": "invalid", "rule": "kite.write.invalid"}
        for i, field in enumerate(fields)
    ]
    (stored,) = result["stored"]
    assert stored["index"] == 2
    assert result["forgot"] == result["not_found"] == [] and "superseded" not in result
    assert note_ids(memory.history(old)) == [old]
    assert note_ids(memory.overview()) == [stored["id"], old]


def test_forget_erases_revision_or_joined_chain(memory_as, memory_file, observer):
    memory = memory_as(caller=PERSON)
    first = remember_id(memory, "Use zircon for launch.")
    other = remember_id(memory, "Choose cobalt for delivery.")
    middle = remember_id(
        memory,
        "Send orchid this time.",
        source="anemone",
        topics=["lily"],
        supersedes=[first, other],
    )
    last = remember_id(memory, "Try the primrose.", supersedes=[middle])
    with observer(memory_file):
        assert memory.forget([middle])["forgot"] == [middle]
        assert_absent_from_files(memory_file.parent, "orchid", "anemone", "lily")
        assert note_ids(memory.history(first)) == [first, other, last]
        assert memory.history(first)["notes"][0]["superseded_by"] == last
        assert memory.forget([other], chain=True)["forgot"] == [first, other, last]
        assert_absent_from_files(memory_file.parent, "zircon", "cobalt", "primrose")
    assert memory.overview()["notes"] == [] and memory.history(first)["notes"] == []
    assert (
        memory_as().remember([NoteInput("Try the primrose.")])["refused"][0]["code"] == "forgotten"
    )


def test_expiry_and_forget_do_not_revive_predecessors(memory_as, clock):
    memory = memory_as()
    old = remember_id(memory, "The beacon ships Sunday.")
    latest = remember_id(
        memory, "The beacon ships Friday.", supersedes=[old], valid_until="2026-01-05"
    )
    assert note_ids(memory.overview()) == [latest]
    clock.advance(1)
    assert memory.overview()["totals"]["expired"] == 1
    assert memory.recall("beacon")["notes"] == []
    assert memory.forget([latest])["forgot"] == [latest]
    assert memory.overview()["notes"] == [] and note_ids(memory.history(old)) == [old]


@pytest.mark.parametrize("day", ["", "2026-02-29", "20260105", "2026-01-05T00:00:00Z", 1])
def test_invalid_end_date_is_refused(memory_as, day):
    result = memory_as().remember([NoteInput("New plan", valid_until=day)])
    assert result["stored"] == [] and result["refused"][0]["field"] == "valid_until"


def test_inclusive_expiry_and_person_only_extension(memory_as, memory_file, clock):
    memory, person = memory_as(), memory_as(caller=PERSON)
    note = remember_id(memory, "Check the certificate.", valid_until="2026-01-05")
    assert memory.overview()["notes"][0]["valid_until"] == "2026-01-05"
    clock.advance(1)
    assert memory.overview()["totals"]["expired"] == 1
    result = memory.recall("certificate")
    assert result["expired"] == 1 and result["notes"] == []
    assert memory.review()["notes"] == []
    assert check_memory(memory_file, clock=clock)["expired"] == [note]
    assert note_ids(memory.history(note)) == [note]
    with pytest.raises(NoteError):
        memory.extend(note, "2026-02-01")
    with pytest.raises(NoteError):
        person.extend(note, "2026-01-01")
    assert person.extend(note, "2026-02-01")["extended"] == [note]
    assert receipt_log.read(memory.receipts_path)[0][-1]["extended"] == [note]
    with pytest.raises(NoteError):
        person.extend(note, "2026-01-30")
    assert note_ids(memory.recall("certificate")) == [note]
    assert check_memory(memory_file, clock=clock)["expired"] == []
    clock.advance(40)
    assert person.forget([note])["forgot"] == [note]
    assert check_memory(memory_file, clock=clock)["expired"] == []


def test_expiry_count_excludes_withheld_notes(memory_as, write_policy):
    memory = memory_as()
    remember_id(memory, "The bluebird call.", valid_until="2026-01-04")
    write_policy({"classes": {"codename": {"tier": "never", "words": ["bluebird"]}}})
    assert memory.overview()["totals"].get("expired", 0) == 0
    assert memory.recall("bluebird").get("expired", 0) == 0


def test_recall_and_history_count_toward_usage(monkeypatch, memory_as, memory_file, clock):
    monkeypatch.setenv("KITE_UNUSED_DAYS", "7")
    memory = memory_as()
    first = remember_id(memory, "Beacon uses port 7070.")
    second = remember_id(memory, "Deploy from main.")
    idle = remember_id(memory, "Read the handbook.")
    clock.advance(3)
    memory.history(first)
    memory.recall("deploy")
    memory.overview()
    clock.advance(5)
    before = memory_file.read_bytes()
    found = memory.overview()
    assert note_ids(found["review"]) == [idle] and idle in note_ids(found)
    assert check_memory(memory_file, clock=clock)["unused"] == [idle]
    assert note_ids(memory.recall("handbook")) == [idle]
    assert check_memory(memory_file, clock=clock)["unused"] == []
    clock.advance(3)
    assert check_memory(memory_file, clock=clock)["unused"] == [first, second]
    assert memory_file.read_bytes() == before


def test_repeated_merge_keeps_one_source_per_writer(memory_as, write_policy):
    first, second = memory_as(), memory_as("cursor")
    note = remember_id(first, "Ship the lighthouse.", source="file:release.md")
    for _ in range(2):
        assert remember_id(second, "SHIP  THE LIGHTHOUSE!", source="the bluebird call") == note
    assert note_ids(first.recall("bluebird")) == [note]
    assert note_ids(first.recall("cursor")) == [note]
    assert len(first.overview()["notes"][0]["sources"]) == 2
    records, _ = receipt_log.read(first.receipts_path)
    assert [record["merged"] for record in records if "merged" in record] == [[note]]
    assert "bluebird" not in first.receipts_path.read_text()
    write_policy({"classes": {"codename": {"tier": "ask", "words": ["bluebird"]}}})
    (held,) = first.history(note)["notes"]
    assert held["action"] == "summary" and "sources" not in held
    assert first.recall("bluebird")["notes"] == []
    write_policy({"classes": {"codename": {"tier": "never", "words": ["bluebird"]}}})
    assert first.overview()["notes"] == [] and first.history(note)["notes"] == []


@pytest.mark.parametrize("who", ["codex", "cursor"])
def test_contributor_can_withdraw_only_its_own_source(memory_as, memory_file, observer, who):
    raw = "Use the field guide."
    agents = {"codex": "hibiscus", "cursor": "violets"}
    for name, flower in agents.items():
        remember_id(memory_as(name), raw, topics=[flower], source=f"the {flower} recording")
    (note,) = note_ids(memory_as().overview())
    assert memory_as("outsider").forget([note])["not_found"] == [note]
    with observer(memory_file):
        source = agents.pop(who)
        writer = memory_as(who)
        assert note_ids(writer.recall(source)) == [note]
        result = writer.forget([note], reason="private")
        assert result["withdrawn"] == [note] and result["forgot"] == []
        assert writer.forget([note])["not_found"] == [note]
        assert_absent_from_files(memory_file.parent, source)
        assert writer.recall(source)["notes"] == []
        remaining, flower = agents.popitem()
        (row,) = writer.recall("guide")["notes"]
        assert row["by"] == remaining and row["topics"] == [flower]
        assert row["source"] == f"the {flower} recording"
        rejected = writer.remember([NoteInput(raw, source=f"the {source} recording")])
        assert rejected["refused"][0]["code"] == "forgotten"
        assert memory_as(remaining).forget([note])["forgot"] == [note]
        assert_absent_from_files(memory_file.parent, raw, flower)


def test_person_erases_all_contributions_and_quotes(memory_as, memory_file, observer):
    raw = "Read the pilot handbook."
    quotes = ["Daffodil conference call", "Rosemary report"]
    for name, quote in zip(("codex", "cursor"), quotes):
        note = remember_id(memory_as(name), raw, source=quote)
    with observer(memory_file):
        assert memory_as(caller=PERSON).forget([note])["forgot"] == [note]
        assert_absent_from_files(memory_file.parent, *quotes, raw)
    for quote in quotes:
        assert memory_as().remember([NoteInput(quote)])["refused"][0]["code"] == "forgotten"


def test_history_orders_a_matching_note_after_its_predecessor(memory_as):
    codex, other = memory_as(), memory_as("cursor")
    newest = remember_id(codex, "Use the weekly release.")
    old = remember_id(other, "Select nightly builds.")
    assert remember_id(other, "Use the weekly release.", supersedes=[old]) == newest
    assert note_ids(codex.history(newest)) == [old, newest]
    assert note_ids(other.overview()) == [newest]
    stale = other.remember([NoteInput("A third option.", supersedes=[old])])
    assert stale["not_found"] == [old] and not stale["stored"]


def test_oversized_merged_note_keeps_text_and_newest_sources(memory_as, kite):
    text = "Lighthouse " + "灯" * 1900
    key = remember_id(memory_as("first"), text, source="船" * 1900)
    assert remember_id(memory_as("atlas"), text, source="brief") == key
    assert remember_id(memory_as("cursor"), text, source="海" * 1900) == key
    newest = "港" * 1900
    assert remember_id(memory_as("zed"), text, source=newest) == key
    reader = memory_as()

    def check(result):
        (row,) = result["notes"]
        assert row["text"] == text and row["truncated"] is True
        assert [item["source"] for item in row["sources"]] == ["brief", newest]
        assert len(as_json(result).encode()) <= PAYLOAD_LIMIT
        assert "omitted" not in result and note_ids(read_receipts(reader)[-1]) == [key]

    check(reader.recall("lighthouse"))
    check(reader.query({}))
    check(reader.history(key))
    check(reader.overview())
    code, out, _ = kite("history", key)
    assert code == 0 and "atlas" in out and "brief" in out
    assert "zed" in out and newest in out and "sources omitted" in out
    assert remember_id(memory_as("zed"), text, sensitive=["health"]) == key
    check(reader.answer_access(reader.access_request([key]), "once"))


def test_long_history_prioritizes_requested_note_and_limits_links(memory_as):
    memory = memory_as()
    ids = []
    for number in range(6):
        ids.append(remember_id(memory, f"Deployment {number} " + "灯" * 1800, supersedes=ids[-1:]))
    for anchor in ids:
        found = memory.history(anchor)
        shown = note_ids(found)
        assert anchor in shown and len(shown) + found["omitted"] == len(ids)
        assert len(as_json(found).encode()) <= PAYLOAD_LIMIT
        assert note_ids(receipt_log.read(memory.receipts_path)[0][-1]) == shown
        assert all(
            row["superseded_by"] in shown for row in found["notes"] if "superseded_by" in row
        )


def test_unbound_agents_cannot_change_others_preferences(memory_as):
    first = memory_as(project=None)
    second = memory_as("cursor", project=None)
    fields = {"kind": "preference", "scope": "everywhere"}
    text = "Use metric units."
    original = remember_id(first, text, **fields)
    assert remember_id(first, text, **fields) == original
    assert remember_id(second, text, **fields) != original
    rejected = second.remember([NoteInput("Use other units.", supersedes=[original], **fields)])
    assert rejected["stored"] == [] and rejected["not_found"] == [original]


def test_unbound_writer_cannot_supersede_a_bound_preference(memory_as):
    fields = {"kind": "preference", "scope": "everywhere"}
    old = remember_id(memory_as(), "Use metric units.", **fields)
    draft = NoteInput("Use other units.", supersedes=[old], **fields)
    writer = memory_as(project=None)
    rejected = writer.remember([draft])
    assert rejected["stored"] == [] and rejected["not_found"] == [old]
    (row,) = writer.remember([NoteInput(draft.text, **fields)])["stored"]
    assert "may_supersede" not in row


def test_withdrawal_preserves_screening_of_each_spelling(memory_as, observer, memory_file):
    first, second, reader = memory_as(), memory_as("cursor"), memory_as("zed")
    wording = "Dr Chen moved the meeting."
    original = "dr Chen moved the meeting."
    key = remember_id(first, original, source="file:calendar")
    assert remember_id(second, wording, source="file:orchid") == key
    for result in (reader.history(key), reader.overview(), reader.recall("health")):
        (row,) = result["notes"]
        assert row["action"] == "summary" and row["classes"] == ["health"]
        assert "text" not in row and "sources" not in row
    assert reader.recall("orchid")["notes"] == []
    with observer(memory_file):
        assert first.forget([key])["withdrawn"] == [key]
        assert_absent_from_files(memory_file.parent, original, "file:calendar")
    assert reader.history(key)["notes"][0]["action"] == "summary"
    assert reader.recall("orchid")["notes"] == []
    assert reader._file.snapshot().notes[0].text == wording


def test_read_policy_checks_combined_and_individual_classes(memory_as, write_policy):
    text = "Check the calendar."
    key = remember_id(memory_as(), text, topics=["marigold"])
    assert remember_id(memory_as("cursor"), text, source="file:orchid") == key
    assert remember_id(memory_as("claude-code"), text, source="the azalea call") == key
    reader = memory_as("zed")
    classes = {
        "release": {"tier": "task", "words": ["marigold"]},
        "private": {"tier": "ask", "words": ["orchid"]},
        "briefing": {"tier": "task", "words": ["azalea"]},
    }
    rules = [
        {"id": "combined", "if": {"class": "release", "tier": "ask"}, "then": "withhold"},
        {"id": "allow", "if": {"class": "private"}, "then": "share"},
    ]
    write_policy({"classes": classes, "rules": {"read": rules}})
    assert reader.history(key)["notes"] == reader.overview()["notes"] == []
    assert reader.recall("azalea")["notes"] == []
    rules = [{"id": "allow", "if": {"class": "release"}, "then": "share"}]
    write_policy({"classes": classes, "rules": {"read": rules}})
    (held,) = reader.history(key)["notes"]
    assert held["action"] == "summary" and held["classes"] == sorted(classes)
    assert "sources" not in held and reader.recall("orchid")["notes"] == []


@pytest.mark.parametrize(
    "old,new",
    [
        ("Offset -5.", "Offset +5."),
        ("Allow if ready.", "Allow if !ready."),
        ("Require age >= 16", "Require age < 16"),
        ("Use C++.", "Use C#."),
        ("Set timeout to 1.5 s.", "Set timeout to 1 5 s."),
        ("Scale 10².", "Scale 102."),
        ("Limit 5 MB.", "Limit 5 Mb."),
        ("Use mW.", "Use MW."),
        ("Limit rate in MB.", "Limit rate in mb."),
        ("Use kB.", "Use kb."),
        ("Use M.", "Use m."),
        ("LIMIT RATE IN MB.", "LIMIT RATE IN mb."),
        ("USE KWH.", "use kwh."),
        ("MBPS are required.", "Mbps are required."),
        ("Polish is required.", "polish is required."),
        ("Rose called today.", "rose called today."),
        ("March starts here.", "march starts here."),
        ("RUST needs attention.", "Rust needs attention."),
        ("Will approve it.", "will approve it."),
        ("May ship today.", "may ship today."),
        ("WHO reported it.", "who reported it."),
        ("Call Ann-Marie.", "Call Ann Marie."),
        ("Call Rose.", "Call rose."),
        ("Ship to May.", "Ship to may."),
        ("Visit Reading.", "Visit reading."),
        ("Deploy to US.", "Deploy to us."),
        ("Set fooBar.", "Set foobar."),
        ("Ask Maẞ.", "Ask Mass."),
        ("Ship 12/03.", "Ship 12-03."),
        ("Deploy today?", "Deploy today."),
        ("Use !enabled", "Use enabled"),
        ("Use 5!", "Use 5"),
        ("Set key to +", "Set key to -"),
        ("Wait 1/2 day.", "Wait 1-2 day."),
        ("Schedule 2026-01-02.", "Schedule 2026-02-01."),
        ("Call Anne.", "Call Anna."),
        ("Enable retries.", "Do not enable retries."),
        ("Use port 324.", "Use port 423."),
    ],
)
def test_distinct_statements_stay_separate(memory_as, old, new):
    first = memory_as()
    key = remember_id(first, old)
    change = memory_as("cursor").remember([NoteInput(new, supersedes=[key])])
    assert change.get("superseded") == [key]
    assert [row["text"] for row in first.history(key)["notes"]] == [old, new]
    assert remember_id(first, old) != change["stored"][0]["id"]


@pytest.mark.parametrize("past_first", [True, False])
def test_expired_drafts_do_not_affect_matching(memory_as, past_first):
    memory = memory_as()
    text = "Start the handoff."
    past = NoteInput(text, valid_until="2026-01-01", source="file:old")
    active = NoteInput(text, valid_until="2026-12-31", source="file:new")
    stored = memory.remember([past, active] if past_first else [active, past])["stored"]
    old, new = stored if past_first else reversed(stored)
    assert old["id"] != new["id"] and "similar" not in new
    found = memory.recall("handoff")
    assert found["expired"] == 1 and note_ids(found) == [new["id"]]
    assert memory.history(old["id"])["notes"][0]["source"] == "file:old"


def test_promotion_preserves_remaining_spellings(memory_as, memory_file, write_policy):
    first, second, third = memory_as(), memory_as("cursor"), memory_as("zed")
    original = "Sail north."
    variant = "SAIL NORTH!"
    key = remember_id(first, original)
    assert remember_id(second, variant) == remember_id(third, original) == key
    assert first.forget([key])["withdrawn"] == [key]
    assert second.history(key)["notes"][0]["text"] == variant
    write_policy({"classes": {"direction": {"tier": "never", "words": ["north."]}}})
    assert second.history(key)["notes"] == []
    assert third.forget([key])["withdrawn"] == [key]
    assert_absent_from_files(memory_file.parent, original)
    assert second.history(key)["notes"][0]["text"] == variant
