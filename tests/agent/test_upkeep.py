"""Review, duplicate detection and memory checks."""

from __future__ import annotations

import gc
import json
import sqlite3
import sys
import weakref
from contextlib import closing
from pathlib import Path

import pytest

from memoket_kite import StorageError
from memoket_kite.agent import PERSON, NoteError, NoteInput
from memoket_kite.agent.operations.recall import PAYLOAD_LIMIT, REVIEW_SHOWN, as_json
from memoket_kite.agent.storage import receipt_log
from memoket_kite.agent.storage.maintenance.health import check_memory
from memoket_kite.agent.storage.notes.codebook import FORMAT

from .helpers import (
    hold_health_notes,
    note_ids,
    read_receipts,
    remember_id,
)


def _one(result: dict) -> dict:
    (entry,) = result["stored"]
    return entry


def test_an_agent_repeating_a_note_it_can_read_gets_the_existing_id(memory_as):
    first = _one(memory_as("claude-code").remember([NoteInput("Releases ship on Thursdays.")]))
    again = _one(memory_as("codex").remember([NoteInput("Releases ship  on thursdays.")]))
    assert again == {"index": 0, "id": first["id"], "existing": True, "merged": True}


def test_repeat_with_another_source_merges(memory_as):
    first = _one(memory_as("claude-code").remember([NoteInput("Releases ship on Thursdays.")]))
    again = _one(
        memory_as("codex").remember([NoteInput("Releases ship on Thursdays.", source="file:x.md")])
    )
    assert again == {"index": 0, "id": first["id"], "existing": True, "merged": True}
    (row,) = memory_as().recall("thursdays")["notes"]
    assert row["sources"] == [
        {"by": "claude-code", "at": "2026-01-05T09:00:01Z"},
        {"by": "codex", "at": "2026-01-05T09:00:02Z", "source": "file:x.md"},
    ]


def test_a_held_note_by_another_writer_is_never_matched_or_named(memory_as):
    held = "My dentist moved the checkup to Friday afternoon at the clinic."
    first = _one(memory_as("claude-code").remember([NoteInput(held)]))
    again = _one(memory_as("codex").remember([NoteInput(held)]))
    assert again["id"] != first["id"]
    assert "existing" not in again and "similar" not in again


def test_a_near_repeat_is_stored_and_lists_the_newest_similar_notes(memory_as):
    memory = memory_as()
    text = "The beacon service listens on port 7070 behind the gateway in staging"
    older = _one(memory.remember([NoteInput(text + ".")]))["id"]
    newer = _one(memory.remember([NoteInput(text + " today.", source="file:a.md")]))
    assert newer["similar"] == [older]
    unrelated = _one(memory.remember([NoteInput("Docs live in the handbook folder.")]))
    assert "similar" not in unrelated


def test_a_note_replacing_its_near_repeat_does_not_list_it(memory_as):
    memory = memory_as()
    text = "The beacon service listens on port 7070 behind the gateway in staging"
    older = _one(memory.remember([NoteInput(text + ".")]))["id"]
    newer = _one(memory.remember([NoteInput(text + " now.", replaces=[older])]))
    assert "similar" not in newer


def test_overview_appends_twenty_preferences_after_eight_newest_notes(open_as):
    writer = open_as("cursor")
    everywhere = {"kind": "preference", "scope": "everywhere"}
    held = remember_id(writer, "Prefer late starts.", sensitive=["health"], **everywhere)
    shared = remember_id(writer, "Prefer short replies.", **everywhere)
    writer.remember([NoteInput(f"Style {i}", kind="preference") for i in range(20)])
    writer.remember([NoteInput(f"Style guide {i}") for i in range(7)])
    recent = remember_id(writer, "Prefer examples.", **everywhere)
    reader = open_as()
    rows = reader.overview()["notes"]
    assert len(rows) == 28 and rows[0]["id"] == recent
    assert [row["id"] for row in rows[8:10]] == [shared, held]
    assert rows[9]["held"] == "ask" and "text" not in rows[9]
    assert [row["text"] for row in rows[10:]] == [f"Style {i}" for i in range(19, 1, -1)]
    assert len(reader.recall("style")["notes"]) == 20


def test_overview_keeps_current_preferences_that_apply_here(open_as, other):
    here, there = open_as(), open_as(project=other)
    old = remember_id(here, "Use tabs.", kind="preference")
    current = remember_id(here, "Use spaces.", kind="preference", supersedes=[old])
    remember_id(here, "Use two spaces.", kind="preference", valid_until="2020-01-01")
    remember_id(there, "Prefer short reviews.", kind="preference")
    everywhere = remember_id(there, "Prefer early reviews.", kind="preference", scope="everywhere")
    here.remember([NoteInput(f"Build {i}") for i in range(8)])
    assert note_ids(here.overview())[8:] == [everywhere, current]


def test_only_overview_limits_similarities_per_pool(memory_as, monkeypatch):
    monkeypatch.setattr("memoket_kite.agent.operations.recall.OVERVIEW_POOL", 2)
    memory = memory_as()
    text = "Keep the beacon gateway on the west side of the staging cluster"
    older = remember_id(memory, text)
    remember_id(memory, text + " today.")
    remember_id(memory, "Publish release notes.")
    fields = {"kind": "preference", "scope": "everywhere"}
    pref = remember_id(memory, text, **fields)
    remember_id(memory, text + " tomorrow.", **fields)
    assert note_ids(memory.overview()["review"]) == [pref]
    assert note_ids(memory.review()) == [older, pref]


def test_overview_lists_old_todos_for_review_and_counts_them(memory_as, clock):
    memory = memory_as()
    todo = _one(memory.remember([NoteInput("Rotate the staging certificate.", kind="todo")]))["id"]
    fresh = memory.overview()
    assert "review" not in fresh
    clock.advance(31)
    seen = memory.overview()
    assert seen["review"]["count"] == 1
    (row,) = seen["review"]["notes"]
    assert row["id"] == todo and row["why"] == "old-todo"


def test_review_names_the_older_of_two_near_repeats(memory_as):
    text = "The beacon service listens on port 7070 behind the gateway in staging"
    older = _one(memory_as("codex").remember([NoteInput(text + ".")]))["id"]
    newer = _one(memory_as("claude-code").remember([NoteInput(text + " today.")]))["id"]
    (row,) = memory_as().review()["notes"]
    assert (row["id"], row["why"], row["like"]) == (older, "similar", newer)


def test_review_never_pairs_a_held_note(memory_as):
    held = "My dentist moved the checkup to Friday afternoon at the clinic"
    memory_as("codex").remember([NoteInput(held + ".")])
    memory_as("codex").remember([NoteInput(held + " again.")])
    assert memory_as("claude-code").review()["notes"] == []


def test_notes_nobody_recalled_for_ninety_days_come_up_for_review(memory_as, clock):
    memory = memory_as()
    used = _one(memory.remember([NoteInput("Beacon uses port 7070.")]))["id"]
    idle = _one(memory.remember([NoteInput("Docs live in the handbook folder.")]))["id"]
    memory.recall("anything")  # the first receipt starts the usage history
    clock.advance(60)
    memory.recall("beacon port")
    clock.advance(40)
    rows = memory.review()["notes"]
    assert [(row["id"], row["why"]) for row in rows] == [(idle, "unused")]
    assert used not in [row["id"] for row in rows]


def test_unused_review_requires_ninety_days_of_receipts(memory_as, clock, monkeypatch):
    monkeypatch.setenv("KITE_UNUSED_DAYS", "90")
    memory = memory_as()
    key = remember_id(memory, "Docs live in the handbook folder.")
    clock.advance(100)
    memory.receipts_path.unlink()
    found = memory.review()
    assert found["notes"] == [] and found["usage_since"] is None
    (first,) = read_receipts(memory)
    clock.advance(89)
    next_review = memory.review()
    assert next_review["notes"] == [] and next_review["usage_since"] == first["at"]
    clock.advance(2)
    assert note_ids(memory.review()) == [key]


@pytest.mark.parametrize("damage", ["live", "middle", "tail", "archive", "notes", "time"])
def test_unused_requires_continuous_receipts(memory_as, clock, monkeypatch, damage):
    memory = memory_as()
    note = remember_id(memory, "The amber lamp is offline.")
    clock.advance(99)
    path = memory.receipts_path
    archive = receipt_log.archives(path)[-1]
    if damage in ("live", "middle", "archive"):
        monkeypatch.setattr(receipt_log, "ROTATE_BYTES", 1)
    assert note_ids(memory.recall("amber")) == [note]
    if damage in ("middle", "archive"):
        memory.overview()
    if damage in ("live", "middle"):
        (path if damage == "live" else archive).unlink()
    elif damage in ("tail", "archive"):
        target = path if damage == "tail" else archive
        target.write_bytes(target.read_bytes()[:-4])
    else:
        first, last = path.read_bytes().splitlines()
        record = json.loads(last)
        if damage == "notes":
            record["notes"] = "broken"
        else:
            record["at"] = "2025-31-99T99:99:99Z"
        path.write_bytes(first + b"\n" + json.dumps(record).encode() + b"\n")

    clock.advance(1)
    checked = check_memory(memory.path, clock=clock)
    assert checked["unused"] == []
    if damage in ("tail", "archive"):
        assert checked["incomplete_receipt"]
    assert memory.review()["notes"] == []
    assert "review" not in memory_as().overview()
    assert check_memory(memory.path, clock=clock)["unused"] == []
    clock.advance(91)
    assert check_memory(memory.path, clock=clock)["unused"] == [note]


def test_overview_shows_at_most_five_review_rows_but_counts_all(memory_as, clock):
    memory = memory_as()
    for number in range(REVIEW_SHOWN + 2):
        memory.remember([NoteInput(f"Follow up on ticket {number} with ops.", kind="todo")])
    clock.advance(40)
    memory.remember(
        [NoteInput(f"Style {i}", kind="preference", source="灯" * 300) for i in range(20)]
    )
    recent = memory.remember([NoteInput(f"Build {i}") for i in range(8)])["stored"]
    result = memory.overview()
    review = result["review"]
    assert review["count"] == REVIEW_SHOWN + 2 and len(review["notes"]) == REVIEW_SHOWN
    assert note_ids(result)[:8] == [row["id"] for row in reversed(recent)]
    assert 8 < len(result["notes"]) == 28 - result["omitted"]
    assert len(as_json(result).encode()) <= PAYLOAD_LIMIT


def test_overview_rows_do_not_count_as_use(memory_as, clock):
    memory = memory_as()
    memory.recall("anything")
    note = _one(memory.remember([NoteInput("Docs live in the handbook folder.")]))["id"]
    for _ in range(3):
        clock.advance(40)
        memory.overview()
    assert [row["id"] for row in memory.review()["notes"]] == [note]


def test_moving_a_projects_notes_rebinds_them_and_leaves_a_receipt(memory_as, other, memory_file):
    old = memory_as(project=other)
    note = _one(old.remember([NoteInput("Beacon uses port 7070.")]))["id"]
    here = memory_as(caller=PERSON)
    assert here.recall("beacon")["notes"] == []
    moved = here.move_project(other.id)
    assert moved["moved"] == [note]
    (found,) = here.recall("beacon")["notes"]
    assert (found["id"], found["project"]) == (note, "demo")
    last = json.loads(here.receipts_path.read_text("utf-8").splitlines()[-2])
    assert last["op"] == "move" and last["moved"] == [note]


def test_moving_refuses_the_bound_project_and_unknown_ids(memory_as, demo):
    here = memory_as(caller=PERSON)
    with pytest.raises(NoteError):
        here.move_project(demo.id)
    with pytest.raises(NoteError):
        here.move_project("000000000000")


def test_projects_lists_each_project_with_its_newest_note(memory_as, other):
    memory_as().remember([NoteInput("Beacon uses port 7070.")])
    memory_as(project=other).remember([NoteInput("Atlas uses port 8080.")])
    projects = memory_as().projects()
    assert [(row["name"], row["notes"], row["bound"]) for row in projects] == [
        ("other", 1, False),
        ("demo", 1, True),
    ]


def test_schema_versions_control_upgrades(memory_as, memory_file, exported_xml):
    memory = memory_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    text = exported_xml().read_text("utf-8")
    assert f'format="{FORMAT}"' in text
    legacy = memory_file.with_suffix(".xml")
    memory_file.unlink()
    legacy.write_text(text.replace(f'format="{FORMAT}"', ""), "utf-8")
    memory.remember([NoteInput("Atlas uses port 8080.")])
    assert f'format="{FORMAT}"' in exported_xml().read_text("utf-8")
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        assert db.execute("UPDATE meta SET value='99' WHERE key='format'").rowcount == 1
    with pytest.raises(StorageError, match="newer version of KITE"):
        memory_as("claude-code").recall("beacon")


def test_check_reports_sizes_and_finds_nothing_wrong_in_a_fresh_memory(memory_as, memory_file):
    memory = memory_as()
    note = _one(memory.remember([NoteInput("Beacon uses port 7070.")]))["id"]
    memory.forget([note], reason="wrong")
    report = check_memory(memory_file)
    assert report["problems"] == []
    assert (report["notes"], report["tombstones"]) == (0, 1)
    assert report["receipt_bytes"] > 0


def test_check_reports_a_missing_salt_and_a_newer_file(memory_as, memory_file):
    memory = memory_as()
    note = _one(memory.remember([NoteInput("Beacon uses port 7070.")]))["id"]
    memory.forget([note], reason="wrong")
    salt = memory_file.with_name("agents.xml.kite") / "salt"
    salt.unlink()
    (problem,) = check_memory(memory_file)["problems"]
    assert "salt file" in problem and not salt.exists()
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        assert db.execute("UPDATE meta SET value='7' WHERE key='format'").rowcount == 1
    assert "newer version" in check_memory(memory_file)["problems"][0]


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX permissions")
def test_check_reports_a_memory_others_can_read(memory_as, memory_file):
    memory_as().remember([NoteInput("Beacon uses port 7070.")])
    memory_file.chmod(0o644)
    (problem,) = check_memory(memory_file)["problems"]
    assert "can be read by other users" in problem
    assert memory_file.stat().st_mode & 0o777 == 0o644
    for auxiliary in memory_file.parent.glob(f"{memory_file.name}-*"):
        assert auxiliary.stat().st_mode & 0o077 == 0


@pytest.mark.usefixtures("private_parent")
def test_check_of_a_missing_memory_reports_no_notes(tmp_path):
    report = check_memory(tmp_path / "none.xml", tmp_path)
    assert report["exists"] is False and report["problems"] == []


def test_another_writers_note_with_a_differently_spelled_source_is_kept(memory_as):
    text = "Build docs before release."
    first = _one(memory_as("claude-code").remember([NoteInput(text, source="file:docs/a-b.md")]))
    again = _one(memory_as("codex").remember([NoteInput(text, source="file:docs/a/b.md")]))
    assert again == {"index": 0, "id": first["id"], "existing": True, "merged": True}
    (row,) = memory_as().recall("release")["notes"]
    assert [source["source"] for source in row["sources"]] == [
        "file:docs/a-b.md",
        "file:docs/a/b.md",
    ]


def test_review_across_projects_never_pairs_notes_of_two_projects(memory_as, other):
    rule = "Run the unit tests with pytest before every commit in this repository"
    memory_as(project=other).remember([NoteInput(rule + ".")])
    memory_as().remember([NoteInput(rule + " here.")])
    assert memory_as().review(all_projects=True)["notes"] == []


def test_a_long_running_memory_forgets_cached_details_of_forgotten_notes(memory_as):
    memory = memory_as()
    note = _one(memory.remember([NoteInput("Beacon uses port 7070.")]))["id"]
    memory.recall("beacon")
    memory.overview()
    memory.forget([note], reason="wrong")
    memory.recall("beacon")
    caches = (memory._cache.recognized, memory._cache._fingerprints, memory._cache._keys)
    assert all(not any(key.id == note for key in cache) for cache in caches)
    assert not any(key[0] == note for key in memory._cache._bags)


def test_a_hand_edited_note_is_judged_on_its_new_text(memory_as, memory_file):
    memory = memory_as()
    _one(memory_as("claude-code").remember([NoteInput("Beacon uses port 7070.")]))
    assert memory.recall("beacon")["notes"][0]["action"] == "share"
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        db.execute("UPDATE notes SET text='My salary is 99000.'")
    (row,) = memory.recall("salary")["notes"]
    assert row["action"] == "summary" and row["held"] == "ask" and "text" not in row


def test_similar_notes_named_in_a_write_are_recorded_in_its_receipt(memory_as):
    text = "The beacon service listens on port 7070 behind the gateway in staging"
    older = _one(memory_as("claude-code").remember([NoteInput(text + ".")]))["id"]
    memory = memory_as("codex")
    memory.remember([NoteInput(text + " today.")])
    last = json.loads(memory.receipts_path.read_text("utf-8").splitlines()[-1])
    assert {"id": older, "action": "share", "rule": "kite.read.default"} in last["notes"]


def test_a_damaged_receipt_line_never_breaks_overview_and_check_names_it(memory_as, memory_file):
    memory = memory_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    with open(memory.receipts_path, "ab") as log:
        log.write(b"{}\nnot json\n")
    assert "notes" in memory.overview()
    assert any("not a receipt" in problem for problem in check_memory(memory_file)["problems"])


def test_a_receipt_without_a_time_is_ignored_by_review_and_reported(memory_as, memory_file):
    memory = memory_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    with open(memory.receipts_path, "ab") as log:
        log.write(b"{}\n")
    assert memory.review()["notes"] == []
    assert any("are damaged" in problem for problem in check_memory(memory_file)["problems"])


def test_a_family_of_many_close_variants_is_still_paired(memory_as):
    memory = memory_as()
    base = "Release candidates are tagged from the main branch after the staging checks pass"
    for number in range(55):
        memory.remember([NoteInput(f"{base} variant {number}.")])
    rows = memory_as("claude-code").review()["notes"]
    assert len([row for row in rows if row["why"] == "similar"]) == 54


def test_a_running_reader_finds_moved_notes_under_their_new_project(memory_as, other, demo):
    reader = memory_as(caller=PERSON)
    memory_as(project=other).remember([NoteInput("Beacon uses port 7070.")])
    assert reader.recall("other beacon", all_projects=True)["notes"][0]["project"] == "other"
    reader.move_project(other.id)
    (row,) = reader.recall("demo beacon")["notes"]
    assert row["project"] == "demo"


def test_two_close_notes_in_one_write_point_at_each_other(memory_as):
    text = "The beacon service listens on port 7070 behind the gateway in staging"
    first, second = memory_as().remember([NoteInput(text + "."), NoteInput(text + " now.")])[
        "stored"
    ]
    assert second["similar"] == [first["id"]] and "similar" not in first


def test_an_agent_cannot_forget_a_note_it_may_not_read(memory_as):
    held = "My dentist moved the checkup to Friday afternoon at the clinic."
    note = _one(memory_as("claude-code").remember([NoteInput(held)]))["id"]
    result = memory_as("codex").forget([note], reason="wrong")
    assert result["forgot"] == [] and result["not_found"] == [note]
    assert memory_as(caller=PERSON).forget([note], reason="wrong")["forgot"] == [note]


def test_an_agent_can_forget_its_own_held_note(memory_as, write_policy):
    hold_health_notes(write_policy)
    held = "My dentist moved the checkup to Friday afternoon at the clinic."
    memory = memory_as("codex")
    note = _one(memory.remember([NoteInput(held)]))["id"]
    assert memory.overview()["notes"][0]["action"] == "summary"
    assert memory.forget([note], reason="private")["forgot"] == [note]


def test_retrying_a_live_note_after_its_near_twin_was_forgotten_returns_it(memory_as):
    text = "The beacon service listens on port 7070 behind the gateway in staging"
    memory = memory_as()
    older = _one(memory.remember([NoteInput(text + ".")]))["id"]
    newer = _one(memory.remember([NoteInput(text + " now.")]))["id"]
    memory.forget([older], reason="outdated")
    again = _one(memory.remember([NoteInput(text + " now.")]))
    assert again == {"index": 0, "id": newer, "existing": True}


def test_review_receipts_count_withheld_notes_like_other_reads(memory_as, write_policy):
    memory_as().remember([NoteInput("Codename bluebird ships Friday.")])
    write_policy({"classes": {"codename": {"tier": "never", "words": ["bluebird"]}}})
    memory = memory_as("claude-code")
    memory.review()
    last = json.loads(memory.receipts_path.read_text("utf-8").splitlines()[-1])
    assert last["op"] == "review" and last["withheld"] == 1


def test_a_relative_kite_memory_is_refused(monkeypatch, tmp_path):
    from memoket_kite import ConfigurationError
    from memoket_kite.agent.storage.files import memory_location

    monkeypatch.setenv("KITE_MEMORY", "mem/agents.xml")
    with pytest.raises(ConfigurationError, match="relative"):
        memory_location()
    assert memory_location("mem/agents.xml") == Path("mem/agents.xml")


def test_check_reports_a_damaged_salt_without_tombstones(memory_as, memory_file):
    memory_as().remember([NoteInput("Beacon uses port 7070.")])
    salt = memory_file.with_name("agents.xml.kite") / "salt"
    salt.write_bytes(b"short")
    assert any("damaged" in problem for problem in check_memory(memory_file)["problems"])


def test_check_reads_the_sidecar_even_before_the_first_note(memory_as, memory_file):
    memory_as().overview()
    sidecar = memory_file.with_name("agents.xml.kite")
    (sidecar / "staging-l3ft0ver.xml").write_text("x")
    report = check_memory(memory_file)
    assert report["exists"] is False and report["staging"] == 1


def test_check_finds_a_file_every_write_would_refuse(memory_as, memory_file):
    memory_as().remember([NoteInput("Beacon uses port 7070.")])
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        db.execute("UPDATE notes SET session_date='2026-13-05'")
    assert any("fails validation" in problem for problem in check_memory(memory_file)["problems"])


@pytest.mark.parametrize("value", ["draft", "²", "1" * 9])
def test_an_unreadable_format_version_is_reported_not_raised(memory_as, memory_file, value):
    memory_as().remember([NoteInput("Beacon uses port 7070.")])
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        assert db.execute("UPDATE meta SET value=? WHERE key='format'", (value,)).rowcount == 1
    with pytest.raises(StorageError, match="format version"):
        memory_as().recall("beacon")
    assert "format version" in check_memory(memory_file)["problems"][0]


def test_check_of_a_memory_restored_without_its_folder_prints_cleanly(memory_as, memory_file):
    import shutil

    memory_as().remember([NoteInput("Beacon uses port 7070.")])
    shutil.rmtree(memory_file.with_name("agents.xml.kite"))
    report = check_memory(memory_file)
    assert (report["receipt_bytes"], report["incomplete_receipt"], report["problems"]) == (
        0,
        False,
        [],
    )


def test_check_reports_a_file_where_its_folder_belongs(memory_as, memory_file):
    import shutil

    memory_as().remember([NoteInput("Beacon uses port 7070.")])
    sidecar = memory_file.with_name("agents.xml.kite")
    shutil.rmtree(sidecar)
    sidecar.write_text("x")
    assert any("should be a folder" in p for p in check_memory(memory_file)["problems"])


@pytest.mark.usefixtures("private_parent")
@pytest.mark.parametrize("encoding", ["shift_jis", "no-such-encoding"])
def test_an_undecodable_memory_file_is_a_storage_problem(memory_file, encoding):
    memory_file.parent.mkdir(parents=True)
    legacy = memory_file.with_suffix(".xml")
    legacy.write_bytes(f'<?xml version="1.0" encoding="{encoding}"?><codebook/>'.encode())
    (problem,) = check_memory(legacy)["problems"]
    assert f"declares the encoding '{encoding}', and KITE reads only UTF-8" in problem


def test_a_dated_receipt_with_wrong_types_is_skipped_and_reported(memory_as, memory_file):
    memory = memory_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    with open(memory.receipts_path, "ab") as log:
        log.write(b'{"at":"2026-01-06T00:00:00Z","op":"recall","notes":null}\n')
    assert "notes" in memory.overview()
    assert any("are damaged" in p for p in check_memory(memory_file)["problems"])


def test_a_known_pair_survives_later_notes_that_reuse_its_phrases(memory_as):
    memory = memory_as()
    base = "Rotate the staging certificates every quarter before the audit window opens"
    memory.remember([NoteInput(base + ".")])
    memory.remember([NoteInput(base + " again.")])
    for number in range(70):
        memory.remember([NoteInput(f"Rotate the staging certificates for service {number} only.")])
        memory.remember([NoteInput(f"Before the audit window opens, list owner {number} first.")])
    rows = [row for row in memory.review()["notes"] if row["why"] == "similar"]
    assert any(row["text"] == base + "." for row in rows)


def test_a_bulk_forget_leaves_nothing_cached_about_the_forgotten_notes(memory_as):
    memory = memory_as()
    ids = [
        _one(memory.remember([NoteInput(f"Beacon {n} uses port {7000 + n}.")]))["id"]
        for n in range(10)
    ]
    memory.recall("beacon port")
    memory.forget(ids, reason="outdated")
    caches = (memory._cache.recognized, memory._cache._fingerprints, memory._cache._keys)
    assert not any(note.id in ids for cache in caches for note in cache)
    assert not any(key[0] in ids for key in memory._cache._bags)


def test_editing_a_note_by_hand_drops_its_earlier_search_words(memory_as, memory_file):
    memory = memory_as()
    note = _one(memory.remember([NoteInput("Beacon uses port 7070.")]))["id"]
    for port in range(7071, 7076):
        memory.recall("beacon")
        with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
            db.execute("UPDATE notes SET text=?", (f"Beacon uses port {port}.",))
        assert memory.recall("beacon")["notes"][0]["text"] == f"Beacon uses port {port}."
    memory.recall("beacon")
    assert len([key for key in memory._cache._bags if key[0] == note]) == 1


def test_a_held_note_in_the_same_write_is_not_named_as_similar(memory_as, write_policy):
    hold_health_notes(write_policy)
    held = "My dentist moved the checkup to Friday afternoon at the clinic downtown"
    first, second = memory_as().remember([NoteInput(held + "."), NoteInput(held + " now.")])[
        "stored"
    ]
    assert "similar" not in second


def test_everywhere_preferences_from_two_projects_are_not_paired_for_review(memory_as, other):
    pref = "Prefer short commit messages written in the imperative mood for every change"
    everywhere = {"kind": "preference", "scope": "everywhere"}
    memory_as(project=other).remember([NoteInput(pref + ".", **everywhere)])
    memory_as().remember([NoteInput(pref + " always.", **everywhere)])
    assert memory_as().review(all_projects=True)["notes"] == []


def test_a_retry_that_names_an_older_note_still_replaces_it(memory_as):
    memory = memory_as()
    older = _one(memory.remember([NoteInput("Releases ship on Fridays.")]))["id"]
    newer = _one(memory.remember([NoteInput("Releases ship on Thursdays.")]))["id"]
    result = memory.remember([NoteInput("Releases ship on Thursdays.", replaces=[older])])
    assert result["stored"] == [{"index": 0, "id": newer, "existing": True}]
    assert result["forgot"] == [older]


def test_after_a_forget_no_copy_of_the_forgotten_text_stays_in_memory(memory_as):
    memory = memory_as()
    note = _one(memory.remember([NoteInput("Beacon uses port 7070.")]))["id"]
    memory.recall("beacon")
    cached = weakref.ref(memory._cache.live[note])
    memory.forget([note], reason="outdated")
    assert note not in memory._cache.live and memory._cache._seen is None
    gc.collect()
    assert cached() is None
    assert memory.recall("beacon")["notes"] == []


def test_a_receipt_whose_note_action_is_not_text_is_skipped(memory_as, memory_file):
    memory = memory_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    with open(memory.receipts_path, "ab") as log:
        log.write(b'{"at":"2026-01-06T00:00:00Z","op":"recall","notes":[{"action":["x"]}]}\n')
    assert any("are damaged" in p for p in check_memory(memory_file)["problems"])
