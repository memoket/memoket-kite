"""Read-only notes from attached memory in the project read view."""

import json
import os
import re

import pytest

from memoket_kite import StorageError
from memoket_kite.agent import PERSON, NoteError
from memoket_kite.agent.attached import MAX_ATTACHED_BYTES, attached_name
from memoket_kite.agent.storage import receipts

from .helpers import assert_read_only, fail_receipt, read_receipts, remember_id, write_book


@pytest.fixture
def book(tmp_path):
    return write_book(
        tmp_path / "Team Call.xml",
        '<line id="a">My son was in a car accident.</line>'
        '<line id="b">Discuss the schedule.</line>'
        '<fact id="1" src="b" topics="schedule" who="bo" kind="preference" '
        'entities="london" t="2026-03">Prefer morning meetings.</fact>'
        '<fact id="2" src="a b" topics="travel">Friday is unavailable.</fact>'
        '<fact id="3">password=hunter2</fact>',
    )


def attach(owner, path, name=None):
    previews = []
    owner.attach(path, name, previews.append)
    return previews[0]


def test_attach_requires_an_interactive_terminal(terminal, book, open_as, monkeypatch):
    for stdin, stdout in [(True, False), (False, True)]:
        for operation in (("attach", str(book)), ("detach", "team-call")):
            code, _, error = terminal("memory", *operation, stdin=stdin, stdout=stdout)
            assert code == 1 and "interactive terminal" in error
    with pytest.raises(NoteError, match="interactive"):
        attach(open_as(), book)
    monkeypatch.setattr("sys.stdin.readline", lambda: "Yes\n")
    code, preview, error = terminal("memory", "attach", str(book))
    assert code == 0, error
    assert "team-call: 3 notes, 1 shared, 1 held, 1 withheld" in preview
    assert preview.index("family 1") < preview.index("[y/N]") < preview.index("attached team-call")
    code, table, _ = terminal("memory", "attached", stdout=False)
    assert code == 0 and str(book) in table and "team-call" in table
    assert "team-call: 3 notes (ok)" in terminal("overview")[1]
    assert terminal("memory", "detach", "team-call")[0] == 0


@pytest.mark.parametrize("answer", ["no\n", "\n", "", "maybe\n"])
def test_attach_requires_explicit_confirmation(terminal, book, owner, monkeypatch, answer):
    monkeypatch.setattr("sys.stdin.readline", lambda: answer)
    code, preview, error = terminal("memory", "attach", str(book))
    assert code == 1 and "cancelled" in error
    assert preview.index("family 1") < preview.index("[y/N]")
    assert not (owner.home / "attached.json").exists()
    assert not attached_name(book, home=owner.home)
    assert not read_receipts(owner)


@pytest.mark.parametrize(
    "bad",
    [
        '<codebook governed="policy"/>',
        '<codebook format="999"/>',
        "<!DOCTYPE codebook><codebook/>",
        '<!ENTITY a "hello"><codebook/>',
        "<broken",
    ],
)
def test_attach_refuses_unsafe_or_invalid_files(owner, book, bad):
    book.write_text(bad, encoding="utf-8")
    with pytest.raises(NoteError, match="unreadable"):
        attach(owner, book)
    assert not (owner.home / "attached.json").exists()


def test_duplicate_invalid_and_oversized_attachments_leave_registry_unchanged(
    owner, book, tmp_path, monkeypatch
):
    attach(owner, book)
    index = owner.home / "attached.json"
    original = index.read_bytes()
    second = tmp_path / "second.xml"
    second.write_bytes(book.read_bytes())
    for path, name in [
        (book, "second"),
        (second, "team-call"),
        (second, "user"),
        (second, "notes"),
        (second, "a.b"),
    ]:
        with pytest.raises(NoteError):
            attach(owner, path, name)
    monkeypatch.setattr("memoket_kite.agent.attached.MAX_ATTACHED_NOTES", 5)
    with pytest.raises(NoteError, match="too-large"):
        attach(owner, second)
    with second.open("wb") as stream:
        stream.truncate(MAX_ATTACHED_BYTES + 1)
    with pytest.raises(NoteError, match="too-large"):
        attach(owner, second)
    assert index.read_bytes() == original


def test_attached_notes_follow_project_policy(owner, book, open_as, other):
    preview = attach(owner, book)
    assert preview["held"] == {"family": 1}
    reader = open_as()
    result = reader.overview()
    assert result["totals"]["topics"] == {"schedule": 1}
    assert result["totals"]["shared"] == result["totals"]["summarized"] == 1
    assert read_receipts(reader)[-1]["withheld"] == 1
    card, shared = result["notes"]
    assert card["held"] == "ask" and card["requestable"] and card["by"] == "team-call"
    assert not {"text", "source", "scope", "topics"} & card.keys()
    assert shared["kind"] == "preference" and shared["by"] == "team-call"
    assert shared["source"] == "team-call on 2026-02-01; subject bo; about 2026-03; entities london"
    assert shared["at"] == "2026-02-01T00:00:00Z"
    assert re.fullmatch(r"team-call\.~[0-9a-f]{16}", shared["id"])
    note = reader._attached.note(shared["id"])
    assert (note.origin, note.trust, note.speaker) == ("user", "external", "other")
    assert owner.history(card["id"])["notes"][0]["rule"] == "kite.read.person"
    outside = open_as(project=other)
    assert outside.overview()["attached"]["attached"] == []
    assert outside.history(card["id"]) == outside.history("unknown")
    assert not outside.history(card["id"], all_projects=True)["notes"][0]["requestable"]
    assert not outside.access_request([card["id"]]).eligible
    assert not open_as(project=None).recall("team-call", all_projects=True)["notes"]
    assert "Friday" not in reader.receipts_path.read_text("utf-8")


@pytest.mark.parametrize(
    ("attributes", "line", "entity", "label"),
    [
        ('who="dentist"', "", "", "health"),
        ('topics="medical_record"', "", "", "health"),
        ('entities="x"', "", '<entity code="x" name="My dentist"/>', "health"),
        ('entities="x"', "", '<entity code="x"><alias>my son</alias></entity>', "family"),
        ('src="a"', "x" * 2100 + " My son came home.", "", "family"),
        ('src="a"', "I am resigning.", "", "personal"),
        ('t="burnout"', "", "", "personal"),
    ],
)
def test_sensitive_source_fields_hold_the_whole_note(
    owner, book, open_as, attributes, line, entity, label
):
    write_book(
        book, f'<line id="a">{line}</line><fact id="1" {attributes}>Meet on Monday</fact>', entity
    )
    attach(owner, book)
    (row,) = open_as().overview()["notes"]
    assert row["classes"] == [label] and "text" not in row


def test_grant_saved_before_attach_covers_new_notes(owner, book, open_as):
    grant = owner.add_grant("codex", ["family"])
    owner.add_grant("other", ["money"])
    assert attach(owner, book)["grants"] == [grant]
    assert open_as().recall("Friday")["notes"][0]["rule"] == "kite.read.granted"


def test_attached_notes_are_read_only(owner, book, open_as):
    attach(owner, book)
    reader = open_as()
    key = reader.recall("morning")["notes"][0]["id"]
    assert len(reader.history(key)["notes"]) == 1
    for target in [key, "private.~0123456789abcdef"]:
        assert_read_only(reader, target)
        with pytest.raises(NoteError, match="in reach"):
            owner.extend(target, "2030-01-01")


@pytest.mark.parametrize("key", ["meetings.0123456789abcdef", "missing.F1", "a.b.c"])
def test_unknown_dotted_references_are_read_only(open_as, key, monkeypatch):
    reader = open_as()
    assert reader.history(key) == reader.history("unknown")
    monkeypatch.setattr(reader._file, "edit", lambda **kwargs: pytest.fail("looked up a note"))
    assert_read_only(reader, key)


def test_mixed_forget_explains_each_outcome(owner, book, open_as):
    attach(owner, book)
    writer = open_as()
    read_only = writer.recall("morning")["notes"][0]["id"]
    text = "Plan the winter meetup."
    merged = remember_id(writer, text)
    assert remember_id(open_as("cursor"), text) == merged
    draft = remember_id(writer, "Cancel this draft.")
    result = writer.forget([read_only, merged, draft])
    assert result["read_only"] == [read_only]
    assert result["withdrawn"] == [merged]
    assert result["forgot"] == [draft]
    assert all(word in result["guidance"] for word in ("read-only", "withdrawn", "Copies"))
    assert writer.history(merged)["notes"] and not writer.history(draft)["notes"]


def test_review_excludes_attached_notes_and_full_overview_prefers_stored_notes(
    owner, book, open_as
):
    attach(owner, book)
    reader = open_as()
    remember_id(reader, "Prefer short replies.", kind="preference")
    for number in range(8):
        remember_id(reader, f"Family {number}", topics=["family"])
    assert reader.recall("family", limit=1)["held_matches"] == 1
    rows = reader.overview()["notes"]
    assert [row["by"] for row in rows] == ["codex"] * 9 + ["team-call"]
    assert rows[-1]["kind"] == "preference"
    assert all(row["by"] == "codex" for row in reader.review()["notes"])


@pytest.mark.parametrize("external", [False, True])
def test_detach_evicts_cached_note_fields(owner, book, open_as, external):
    attach(owner, book)
    key = owner.recall("morning")["notes"][0]["id"]
    assert any(note.id == key for note in owner._cache.recognized)
    assert any(bag[0] == key for bag in owner._cache._bags)
    if external:
        other_owner = open_as(caller=PERSON)
        other_owner.interactive = True
        other_owner.detach("team-call")
        assert owner.list_attached() == []
    else:
        owner.detach("team-call")
    assert not owner.review()["notes"]
    assert not any(note.id == key for note in owner._cache.recognized)
    assert not any(bag[0] == key for bag in owner._cache._bags)
    assert not owner.recall("morning")["notes"]


def test_source_change_invalidates_consent_and_caches(owner, book, open_as, tmp_path):
    attach(owner, book)
    reader = open_as()
    key = reader.recall("family")["notes"][0]["id"]
    request = reader.access_request([key])
    replacement = write_book(tmp_path / "update.xml", '<fact id="2">My son came home.</fact>')
    replacement.replace(book)
    assert reader.answer_access(request, "always") == {"granted": False, "not_requestable": [key]}
    assert not reader.recall("morning")["notes"]
    assert not any(n.text.startswith("Prefer") for n in reader._cache.recognized)
    assert reader.history(key)["notes"][0]["held"] == "ask"
    owner.detach("team-call")
    assert not reader.history(key)["notes"]
    assert not reader._cache.recognized
    assert not (book.parent / (book.name + ".kite") / "attached").exists()
    actions = [row for row in read_receipts(reader) if "attached" in row]
    assert [row["op"] for row in actions] == ["attach", "detach"]
    for row in actions:
        assert row["attached"] == "team-call" and row["agent"] == "user"
        assert not receipts.well_formed(row | {"op": "recall"})


def test_bad_source_is_isolated_and_damaged_registry_hides_all_attached_notes(
    owner, book, open_as, tmp_path
):
    attach(owner, book)
    second = write_book(tmp_path / "second.xml", '<fact id="3">Still here</fact>')
    attach(owner, second)
    reader = open_as()

    def status():
        view = reader.overview()
        assert view["notes"][0]["text"] == "Still here" and len(view["notes"]) == 1
        assert str(book) not in json.dumps(view)
        return view["attached"]["attached"][0]["status"]

    book.unlink()
    assert status() == "missing"
    book.write_text("bad", encoding="utf-8")
    assert status() == "unreadable"
    with book.open("wb") as stream:
        stream.truncate(MAX_ATTACHED_BYTES + 1)
    assert status() == "too-large"
    if hasattr(os, "mkfifo"):
        book.unlink()
        os.mkfifo(book)
        assert status() == "unreadable"
    path = owner.home / "attached.json"
    data = json.loads(path.read_text("utf-8"))
    data["attached"][0]["unexpected"] = "field"
    path.write_text(json.dumps(data), encoding="utf-8")
    assert reader.overview()["attached"] == {"status": "unreadable"}
    assert not reader.recall("Still")["notes"]
    with pytest.raises(StorageError):
        attached_name(second, home=reader.home)


def test_attachment_receipt_failure_rolls_back_marker_and_registry(owner, book, monkeypatch):
    with monkeypatch.context() as patch:
        patch.setattr(owner, "_record", fail_receipt)
        with pytest.raises(StorageError):
            attach(owner, book)
    assert not attached_name(book, home=owner.home)
    attach(owner, book)
    monkeypatch.setattr(owner, "_record", fail_receipt)
    with pytest.raises(StorageError):
        owner.detach("team-call")
    assert attached_name(book, home=owner.home) == "team-call"
    assert attached_name(book, home=book.parent / "other") == "team-call"
    assert owner.list_attached()[0]["name"] == "team-call"


def test_preview_includes_grants_that_apply_only_to_crossing_reads(
    owner, book, write_policy, open_as
):
    grant = owner.add_grant("codex", ["family"])
    rule = {"id": "local", "if": {"crossing": False}, "then": "withhold"}
    write_policy({"rules": {"read": [rule]}})
    assert attach(owner, book)["grants"] == [grant]
    assert open_as().recall("Friday", all_projects=True)["notes"][0]["rule"] == "kite.read.granted"


def test_attached_note_limit_is_consistent_across_projects(
    owner, book, tmp_path, open_as, other, monkeypatch
):
    monkeypatch.setattr("memoket_kite.agent.attached.MAX_ATTACHED_NOTES", 4)
    attach(owner, book)
    other_owner = open_as(project=other, caller=PERSON)
    other_owner.interactive = True
    attach(other_owner, write_book(tmp_path / "second.xml", '<fact id="1">Another project</fact>'))
    reader = open_as(project=other)
    assert len(reader.overview()["notes"]) == 1
    write_book(book, "".join(f'<fact id="{i}">More text</fact>' for i in range(4)))
    result = reader.overview()
    assert not result["notes"]
    assert result["attached"]["attached"] == [{"name": "second", "notes": 0, "status": "too-large"}]


def test_note_subject_and_cited_speaker_are_distinct(owner, book, open_as):
    write_book(
        book,
        '<line id="a" who="alice">Bob will lead the demo.</line>'
        '<fact id="1" who="bob" src="a">Bob will lead the demo.</fact>'
        '<line id="b" who="dentist">The meeting starts at noon.</line>'
        '<fact id="2" who="bob" src="b">The meeting starts at noon.</fact>',
    )
    attach(owner, book)
    card, shared = open_as().overview()["notes"]
    assert shared["source"] == "team-call on 2026-02-01; subject bob"
    assert card["classes"] == ["health"] and "source" not in card


def test_attached_metadata_keeps_only_query_fields(owner, book, open_as):
    attach(owner, book)
    reader = open_as()
    (note,) = reader.recall("morning")["notes"]
    assert vars(reader._attached.metadata(note["id"])) == {
        "session": "team-call",
        "session_date": "2026-02-01",
        "event_time": "2026-03",
        "who": "bo",
        "entity_codes": ("london",),
    }


def test_attached_topics_count_once_per_note(owner, book, open_as):
    write_book(
        book,
        '<fact id="1" topics="schedule calendar schedule">Meet at noon.</fact>'
        '<fact id="2" topics="a b c d e f g h a">Meet at dawn.</fact>',
    )
    assert attach(owner, book)["withheld"] == 1
    overview = open_as().overview()
    assert list(overview["totals"]["topics"].items()) == [("schedule", 1), ("calendar", 1)]
    assert overview["notes"][0]["topics"] == ["schedule", "calendar", "schedule"]


@pytest.mark.parametrize("change", ["grant", "policy"])
def test_attach_rechecks_access_after_confirmation(
    owner, terminal, monkeypatch, book, write_policy, change
):
    def confirm():
        if change == "grant":
            owner.add_grant("codex", ["family"])
        else:
            rule = {"id": "allow-family", "if": {"class": "family"}, "then": "share"}
            write_policy({"rules": {"read": [rule]}})
        return "yes\n"

    monkeypatch.setattr("sys.stdin.readline", confirm)
    code, preview, error = terminal("memory", "attach", str(book))
    assert "family 1" in preview
    assert code == 1 and "preview" in error
    assert not attached_name(book, home=owner.home)
    assert all(event["op"] != "attach" for event in read_receipts(owner))
