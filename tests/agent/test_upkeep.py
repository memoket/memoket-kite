"""How the shared memory stays tidy over months: repeats, review, moved projects and logs."""

from __future__ import annotations

import json
import os
import sys
from datetime import datetime, timedelta, timezone

import pytest

from memoket_kite import StorageError
from memoket_kite.agent import PERSON, AgentMemory, Caller, NoteError, NoteInput, check_memory
from memoket_kite.agent.memory import REVIEW_SHOWN
from memoket_kite.agent.storage import receipts as receipts_module
from memoket_kite.agent.storage.receipts import Receipt
from memoket_kite.agent.storage.store import FORMAT

from .helpers import hold_health_notes


class Clock:
    def __init__(self) -> None:
        self.now = datetime(2026, 1, 5, 9, 0, tzinfo=timezone.utc)

    def __call__(self) -> datetime:
        self.now += timedelta(seconds=1)
        return self.now

    def advance(self, days: int) -> None:
        self.now += timedelta(days=days)


@pytest.fixture
def clock() -> Clock:
    return Clock()


@pytest.fixture
def memory_as(memory_file, home, demo, clock):
    def make(agent: str = "codex", project=demo, caller=None) -> AgentMemory:
        who = caller or Caller.agent(agent)
        return AgentMemory(memory_file, caller=who, project=project, home=home, clock=clock)

    return make


def _one(result: dict) -> dict:
    (entry,) = result["stored"]
    return entry


def test_an_agent_repeating_a_note_it_can_read_gets_the_existing_id(memory_as):
    first = _one(memory_as("claude-code").remember([NoteInput("Releases ship on Thursdays.")]))
    again = _one(memory_as("codex").remember([NoteInput("Releases ship  on thursdays.")]))
    assert again == {"index": 0, "id": first["id"], "existing": True}


def test_a_repeat_with_another_source_is_kept_and_points_at_the_earlier_note(memory_as):
    first = _one(memory_as("claude-code").remember([NoteInput("Releases ship on Thursdays.")]))
    again = _one(
        memory_as("codex").remember([NoteInput("Releases ship on Thursdays.", source="file:x.md")])
    )
    assert "existing" not in again and again["similar"] == [first["id"]]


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


def test_unused_notes_are_not_guessed_without_ninety_days_of_receipts(
    memory_as, clock, memory_file
):
    memory = memory_as()
    memory.remember([NoteInput("Docs live in the handbook folder.")])
    clock.advance(100)
    receipts = memory_file.with_name("agents.xml.kite") / "receipts.jsonl"
    receipts.unlink()
    found = memory.review()
    assert found["notes"] == [] and found["usage_since"] is not None


def test_overview_shows_at_most_five_review_rows_but_counts_all(memory_as, clock):
    memory = memory_as()
    for number in range(REVIEW_SHOWN + 2):
        memory.remember([NoteInput(f"Follow up on ticket {number} with ops.", kind="todo")])
    clock.advance(40)
    review = memory.overview()["review"]
    assert review["count"] == REVIEW_SHOWN + 2 and len(review["notes"]) == REVIEW_SHOWN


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


def test_a_file_from_a_newer_kite_is_refused_and_an_old_one_is_upgraded(memory_as, memory_file):
    memory = memory_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    text = memory_file.read_text("utf-8")
    assert f'format="{FORMAT}"' in text
    memory_file.write_text(text.replace(f'format="{FORMAT}"', ""), "utf-8")
    memory.remember([NoteInput("Atlas uses port 8080.")])
    assert f'format="{FORMAT}"' in memory_file.read_text("utf-8")
    newer = memory_file.read_text("utf-8").replace(f'format="{FORMAT}"', 'format="99"')
    memory_file.write_text(newer, "utf-8")
    with pytest.raises(StorageError, match="newer version of KITE"):
        memory_as("claude-code").recall("beacon")


def test_receipt_logs_rotate_and_keep_three_archives(tmp_path):
    path = tmp_path / "receipts.jsonl"
    for number in range(40):
        receipts_module.append_record(path, {"n": number, "pad": "x" * 80}, rotate_at=1000)
    logs = [*receipts_module.archives(path), path]
    assert all(log.exists() for log in logs)
    assert not path.with_name("receipts.4.jsonl").exists()
    records, incomplete = receipts_module.read(path)
    numbers = [record["n"] for record in records]
    assert numbers == sorted(numbers) and numbers[-1] == 39 and not incomplete
    assert sum(log.stat().st_size for log in logs) <= 4 * 1000


def test_a_rotation_keeps_complete_lines_only(tmp_path):
    path = tmp_path / "receipts.jsonl"
    receipts_module.append_record(path, {"n": 0, "pad": "x" * 600}, rotate_at=1000)
    with open(path, "ab") as log:
        log.write(b'{"n": "half')
    receipts_module.append_record(path, {"n": 1, "pad": "x" * 600}, rotate_at=1000)
    records, incomplete = receipts_module.read(path)
    assert [record["n"] for record in records] == [0, 1] and not incomplete


def _append_many(path, first, count):
    for number in range(first, first + count):
        receipts_module.append_record(path, {"n": number}, rotate_at=64)


def test_writers_in_several_processes_keep_every_receipt_the_logs_can_hold(tmp_path):
    import multiprocessing

    path = tmp_path / "receipts.jsonl"
    workers = [
        multiprocessing.get_context("spawn").Process(target=_append_many, args=(path, 100 * k, 40))
        for k in range(4)
    ]
    for worker in workers:
        worker.start()
    for worker in workers:
        worker.join(60)
        assert worker.exitcode == 0
    records, incomplete = receipts_module.read(path)
    numbers = [record["n"] for record in records]
    assert not incomplete and len(numbers) == len(set(numbers))
    for k in range(4):
        mine = [n for n in numbers if 100 * k <= n < 100 * k + 40]
        assert mine == sorted(mine)
    assert numbers[-1] % 100 == 39


def test_a_rotation_interrupted_midway_is_finished_by_the_next_writer(tmp_path, monkeypatch):
    path = tmp_path / "receipts.jsonl"
    for number in range(6):
        receipts_module.append_record(path, {"n": number}, rotate_at=24)
    real = receipts_module._promote
    calls = []

    def crash_once(log):
        calls.append(log)
        if len(calls) == 2:  # the first call only checks for leftovers
            raise OSError("disk went away")
        real(log)

    monkeypatch.setattr(receipts_module, "_promote", crash_once)
    with pytest.raises(StorageError):
        receipts_module.append_record(path, {"n": 6}, rotate_at=24)
    assert [r["n"] for r in receipts_module.read(path)[0]] == [0, 1, 2, 3, 4, 5]
    monkeypatch.setattr(receipts_module, "_promote", real)
    receipts_module.append_record(path, {"n": 7}, rotate_at=24)
    control = tmp_path / "control.jsonl"
    for number in [0, 1, 2, 3, 4, 5, 7]:
        receipts_module.append_record(control, {"n": number}, rotate_at=24)
    assert receipts_module.read(path)[0] == receipts_module.read(control)[0]


def test_a_read_during_constant_rotation_still_returns_one_consistent_set(tmp_path, monkeypatch):
    path = tmp_path / "receipts.jsonl"
    for number in range(4):
        receipts_module.append_record(path, {"n": number}, rotate_at=24)
    real_read = receipts_module._read_one
    calls = []
    following = iter(range(4, 100))

    def rotate_on_every_attempt(log):
        calls.append(log)
        if len(calls) <= 15 and len(calls) % 5 == 2:  # the three lock-free attempts
            receipts_module.append_record(path, {"n": next(following)}, rotate_at=24)
        return real_read(log)

    monkeypatch.setattr(receipts_module, "_read_one", rotate_on_every_attempt)
    numbers = [record["n"] for record in receipts_module.read(path)[0]]
    assert numbers == list(range(numbers[0], numbers[0] + len(numbers)))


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
    memory_file.write_text(memory_file.read_text("utf-8").replace('format="1"', 'format="7"'))
    assert "newer version" in check_memory(memory_file)["problems"][0]


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX permissions")
def test_check_reports_a_memory_others_can_read(memory_as, memory_file):
    memory_as().remember([NoteInput("Beacon uses port 7070.")])
    memory_file.chmod(0o644)
    (problem,) = check_memory(memory_file)["problems"]
    assert "can be read by other users" in problem


def test_check_of_a_missing_memory_reports_no_notes(tmp_path):
    report = check_memory(tmp_path / "none.xml", tmp_path)
    assert report["exists"] is False and report["problems"] == []


def test_a_receipt_records_moved_ids_only_when_something_moved():
    plain = Receipt("recall", "codex", None).as_record("2026-01-01T00:00:00Z")
    assert "moved" not in plain


def test_a_rotation_that_cannot_rename_the_live_log_keeps_every_archive(tmp_path, monkeypatch):
    path = tmp_path / "receipts.jsonl"
    for number in range(12):
        receipts_module.append_record(path, {"n": number}, rotate_at=24)
    before = {log.name: log.read_bytes() for log in receipts_module.archives(path)}
    real_replace = os.replace

    def refuse_live(source, target):
        if str(source) == str(path):
            raise PermissionError("in use")
        real_replace(source, target)

    monkeypatch.setattr(receipts_module.os, "replace", refuse_live)
    for number in range(12, 15):
        receipts_module.append_record(path, {"n": number}, rotate_at=24)
    assert {log.name: log.read_bytes() for log in receipts_module.archives(path)} == before
    assert [r["n"] for r in receipts_module.read(path)[0]][-3:] == [12, 13, 14]


def test_a_read_that_meets_a_rotation_reads_again(tmp_path, monkeypatch):
    path = tmp_path / "receipts.jsonl"
    for number in range(4):
        receipts_module.append_record(path, {"n": number}, rotate_at=24)
    real_read = receipts_module._read_one
    calls = []

    def rotate_once(log):
        calls.append(log)
        if len(calls) == 2:
            receipts_module.append_record(path, {"n": 4}, rotate_at=24)
        return real_read(log)

    monkeypatch.setattr(receipts_module, "_read_one", rotate_once)
    numbers = [record["n"] for record in receipts_module.read(path)[0]]
    assert numbers == sorted(numbers) and numbers[-1] == 4 and len(numbers) == len(set(numbers))


def test_another_writers_note_with_a_differently_spelled_source_is_kept(memory_as):
    text = "Build docs before release."
    first = _one(memory_as("claude-code").remember([NoteInput(text, source="file:docs/a-b.md")]))
    again = _one(memory_as("codex").remember([NoteInput(text, source="file:docs/a/b.md")]))
    assert "existing" not in again and again["similar"] == [first["id"]]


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
    caches = (memory._recognized, memory._prints, memory._keys)
    assert all(not any(key.id == note for key in cache) for cache in caches)
    assert not any(key[0] == note for key in memory._bags)


def test_a_hand_edited_note_is_judged_on_its_new_text(memory_as, memory_file):
    memory = memory_as()
    _one(memory_as("claude-code").remember([NoteInput("Beacon uses port 7070.")]))
    assert memory.recall("beacon")["notes"][0]["action"] == "share"
    text = memory_file.read_text("utf-8").replace("Beacon uses port 7070.", "My salary is 99000.")
    memory_file.write_text(text, "utf-8")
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
    from memoket_kite.agent.storage.store import memory_location

    monkeypatch.setenv("KITE_MEMORY", "mem/agents.xml")
    with pytest.raises(ConfigurationError, match="relative"):
        memory_location()
    assert str(memory_location("mem/agents.xml")) == "mem/agents.xml"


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
    text = memory_file.read_text("utf-8")
    memory_file.write_text(text.replace('date="2026-01-05"', 'date="2026-13-05"'), "utf-8")
    assert any("fails validation" in problem for problem in check_memory(memory_file)["problems"])


@pytest.mark.parametrize("value", ["draft", "²", "1" * 9])
def test_an_unreadable_format_version_is_reported_not_raised(memory_as, memory_file, value):
    memory_as().remember([NoteInput("Beacon uses port 7070.")])
    text = memory_file.read_text("utf-8").replace(f'format="{FORMAT}"', f'format="{value}"')
    memory_file.write_text(text, "utf-8")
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


@pytest.mark.parametrize("encoding", ["shift_jis", "no-such-encoding"])
def test_an_undecodable_memory_file_is_a_storage_problem(memory_file, encoding):
    memory_file.parent.mkdir(parents=True)
    memory_file.write_bytes(f'<?xml version="1.0" encoding="{encoding}"?><codebook/>'.encode())
    (problem,) = check_memory(memory_file)["problems"]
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
    caches = (memory._recognized, memory._prints, memory._keys)
    assert not any(note.id in ids for cache in caches for note in cache)
    assert not any(key[0] in ids for key in memory._bags)


def test_editing_a_note_by_hand_drops_its_earlier_search_words(memory_as, memory_file):
    memory = memory_as()
    note = _one(memory.remember([NoteInput("Beacon uses port 7070.")]))["id"]
    for port in range(7071, 7076):
        memory.recall("beacon")
        text = memory_file.read_text("utf-8")
        memory_file.write_text(text.replace(f"port {port - 1}", f"port {port}"), "utf-8")
    memory.recall("beacon")
    assert len([key for key in memory._bags if key[0] == note]) == 1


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
    memory.forget([note], reason="outdated")
    assert note not in memory._live and memory._seen is None
    assert not any(n.id == note for n in memory._file._snapshot.notes)


def test_a_receipt_whose_note_action_is_not_text_is_skipped(memory_as, memory_file):
    memory = memory_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    with open(memory.receipts_path, "ab") as log:
        log.write(b'{"at":"2026-01-06T00:00:00Z","op":"recall","notes":[{"action":["x"]}]}\n')
    assert any("are damaged" in p for p in check_memory(memory_file)["problems"])
