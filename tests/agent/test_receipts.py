"""Receipt rotation and concurrent readers."""

from __future__ import annotations

import os

import pytest

from memoket_kite import StorageError
from memoket_kite.agent.storage import receipt_log
from memoket_kite.agent.storage.receipts import Receipt, usage

from .helpers import join_children, read_receipts, remember_id


def test_receipt_logs_rotate_and_keep_three_archives(tmp_path):
    path = tmp_path / "receipts.jsonl"
    for number in range(40):
        receipt_log.append_record(path, {"n": number, "pad": "x" * 80}, rotate_at=1000)
    logs = [*receipt_log.archives(path), path]
    assert all(log.exists() for log in logs)
    assert not path.with_name("receipts.4.jsonl").exists()
    records, incomplete = receipt_log.read(path)
    numbers = [record["n"] for record in records]
    assert numbers == sorted(numbers) and numbers[-1] == 39 and not incomplete
    assert sum(log.stat().st_size for log in logs) <= 4 * 1000


def test_a_rotation_keeps_complete_lines_only(tmp_path):
    path = tmp_path / "receipts.jsonl"
    receipt_log.append_record(path, {"n": 0, "pad": "x" * 600}, rotate_at=1000)
    with open(path, "ab") as log:
        log.write(b'{"n": "half')
    receipt_log.append_record(path, {"n": 1, "pad": "x" * 600}, rotate_at=1000)
    records, incomplete = receipt_log.read(path)
    assert [record["n"] for record in records] == [0, 1] and not incomplete


def _append_many(path, first, count):
    for number in range(first, first + count):
        receipt_log.append_record(path, {"n": number}, rotate_at=64)


def test_writers_in_several_processes_keep_every_receipt_the_logs_can_hold(tmp_path):
    import multiprocessing

    path = tmp_path / "receipts.jsonl"
    workers = [
        multiprocessing.get_context("spawn").Process(target=_append_many, args=(path, 100 * k, 40))
        for k in range(4)
    ]
    for worker in workers:
        worker.start()
    join_children(workers, timeout=60)
    records, incomplete = receipt_log.read(path)
    numbers = [record["n"] for record in records]
    assert not incomplete and len(numbers) == len(set(numbers))
    for k in range(4):
        mine = [n for n in numbers if 100 * k <= n < 100 * k + 40]
        assert mine == sorted(mine)
    assert numbers[-1] % 100 == 39


def test_a_rotation_interrupted_midway_is_finished_by_the_next_writer(tmp_path, monkeypatch):
    path = tmp_path / "receipts.jsonl"
    for number in range(6):
        receipt_log.append_record(path, {"n": number}, rotate_at=24)
    real = receipt_log._promote
    calls = []

    def crash_once(log):
        calls.append(log)
        if len(calls) == 2:  # the first call only checks for leftovers
            raise OSError("disk went away")
        real(log)

    monkeypatch.setattr(receipt_log, "_promote", crash_once)
    with pytest.raises(StorageError):
        receipt_log.append_record(path, {"n": 6}, rotate_at=24)
    assert [r["n"] for r in receipt_log.read(path)[0]] == [0, 1, 2, 3, 4, 5]
    monkeypatch.setattr(receipt_log, "_promote", real)
    receipt_log.append_record(path, {"n": 7}, rotate_at=24)
    control = tmp_path / "control.jsonl"
    for number in [0, 1, 2, 3, 4, 5, 7]:
        receipt_log.append_record(control, {"n": number}, rotate_at=24)
    assert receipt_log.read(path)[0] == receipt_log.read(control)[0]


@pytest.mark.parametrize("rotations, scans, expected", [(1, 2, [1, 2, 3, 4]), (3, 4, [3, 4, 5, 6])])
def test_reader_retries_rotation_before_using_the_lock(
    tmp_path, monkeypatch, rotations, scans, expected
):
    path = tmp_path / "receipts.jsonl"
    for number in range(4):
        receipt_log.append_record(path, {"n": number}, rotate_at=8)
    read_all = receipt_log._read_all
    attempts = 0

    def rotate(log):
        nonlocal attempts
        attempts += 1
        result = read_all(log)
        if attempts <= rotations:
            receipt_log.append_record(path, {"n": 3 + attempts}, rotate_at=8)
        return result

    monkeypatch.setattr(receipt_log, "_read_all", rotate)
    records, incomplete = receipt_log.read(path)
    assert attempts == scans
    assert not incomplete
    assert [record["n"] for record in records] == expected
    for slot, number in zip(receipt_log.archives(path), expected[:-1], strict=True):
        assert slot.read_bytes() == b'{"n":%d}\n' % number


def test_a_receipt_records_moved_ids_only_when_something_moved():
    receipt = Receipt("recall", "codex", None)
    at = "2026-01-01T00:00:00Z"
    assert "moved" not in receipt.as_record(at)
    receipt.moved.append("m20260101F1")
    assert receipt.as_record(at)["moved"] == ["m20260101F1"]


def test_a_rotation_that_cannot_rename_the_live_log_keeps_every_archive(tmp_path, monkeypatch):
    path = tmp_path / "receipts.jsonl"
    for number in range(12):
        receipt_log.append_record(path, {"n": number}, rotate_at=24)
    before = {log.name: log.read_bytes() for log in receipt_log.archives(path)}
    real_replace = os.replace

    def refuse_live(source, target):
        if str(source) == str(path):
            error = PermissionError("in use")
            error.winerror = 32
            raise error
        real_replace(source, target)

    monkeypatch.setattr(receipt_log.os, "replace", refuse_live)
    for number in range(12, 15):
        receipt_log.append_record(path, {"n": number}, rotate_at=24)
    assert {log.name: log.read_bytes() for log in receipt_log.archives(path)} == before
    assert [r["n"] for r in receipt_log.read(path)[0]][-3:] == [12, 13, 14]


def test_unused_explanation_includes_note_queries(open_as):
    from memoket_kite.agent.commands import WHY

    reader = open_as()
    key = remember_id(reader, "Coffee grinder.")
    assert reader.query({})["notes"][0]["id"] == key
    assert key in usage(read_receipts(reader))[0]
    assert "query" in WHY["unused"]


def test_receipts_label_aggregate_queries_without_inventing_counts(open_as, kite):
    reader = open_as()
    remember_id(reader, "Team agenda.", topics=["agenda"])
    assert reader.query({"select": "topics"})["values"] == [{"value": "agenda", "count": 1}]
    assert "aggregate query" in kite("receipts", "--last", "1")[1]
    assert not reader.query({"where": {"topics": ["other"]}})["notes"]
    assert "nothing" in kite("receipts", "--last", "1")[1]
