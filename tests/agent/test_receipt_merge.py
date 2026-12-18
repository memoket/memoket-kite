"""Receipt logs: only receipts are kept, and a merge cut short loses none of them."""

from __future__ import annotations

import errno
import hashlib
import json
import os
import sys

import pytest

from memoket_kite import StorageError
from memoket_kite import _durable as durable
from memoket_kite import _platform as platform
from memoket_kite.agent.storage import receipt_log, receipts

from .helpers import receipt_lines, receipt_record

LINKS = pytest.mark.skipif(sys.platform == "win32", reason="symlinks need extra rights on Windows")


def test_equal_times_keep_local_receipts_first_and_damaged_rows_are_counted(kite, open_as):
    path = open_as().receipts_path
    durable.private_directory(path.parent)
    local = receipt_record(1, withheld=3)
    incoming = [receipt_record(1, withheld=count) for count in (2, 1)]
    receipt_log.append_record(path, local)
    receipt_log.merge(path, [receipt_lines(*incoming)])
    receipt_log.append_record(path, {"op": "recall"})
    receipt_log.append_record(path, {"at": local["at"]})
    assert kite("receipts", "--json") == (
        0,
        receipt_lines(local, *incoming).decode(),
        "kite: skipped 2 damaged receipts; kite memory check lists them\n",
    )


def test_merging_the_same_receipts_twice_changes_nothing(tmp_path, monkeypatch):
    path = tmp_path / "receipts.jsonl"
    for minute in (1, 3):
        receipt_log.append_record(path, receipt_record(minute))
    there = tmp_path / "there" / "receipts.jsonl"
    there.parent.mkdir()
    for minute in (2, 3):
        receipt_log.append_record(there, receipt_record(minute))
    logs = [data for _, data in receipt_log.log_bytes(there)]
    merged = receipt_log.merge(path, logs)
    assert (merged.kept, merged.skipped, merged.since) == (3, 0, "2026-12-05T08:02:00Z")
    assert receipt_log.merge(path, logs).kept == 3
    assert [r["withheld"] for r in receipt_log.read(path)[0]] == [1, 2, 3]
    monkeypatch.setattr(receipt_log, "ROTATE_BYTES", 400)
    many = receipt_lines(*(receipt_record(n + 10) for n in range(30)))
    merged = receipt_log.merge(path, [many + b"not a receipt\n" + b'{"at":"2026'])
    assert merged.skipped == 2  # a line that is no receipt, and an incomplete last line
    counts = [r["withheld"] for r in receipt_log.read(path)[0]]
    assert merged.kept == len(counts) < 33 and counts[-1] == 39
    assert counts == sorted(counts) and not path.with_name("receipts.4.jsonl").exists()
    assert not path.with_name("receipts.merging").exists()


def test_a_merge_cut_short_loses_no_receipt(tmp_path, monkeypatch):
    path = tmp_path / "receipts.jsonl"
    monkeypatch.setattr(receipt_log, "ROTATE_BYTES", 300)
    for minute in range(6):
        receipt_log.append_record(path, receipt_record(minute))
    local = receipt_log.read(path)[0]
    incoming = receipt_lines(*(receipt_record(minute) for minute in range(30, 36)))
    placed = []
    real_place = receipt_log.place

    def full(staged, target, **options):
        placed.append(target)
        if len(placed) == 2:
            raise OSError(28, "No space left on device")
        return real_place(staged, target, **options)

    with monkeypatch.context() as fault:
        fault.setattr(receipt_log, "place", full)
        with pytest.raises(StorageError, match="No space left"):
            receipt_log.merge(path, [incoming])
    assert receipt_log.read(path)[0] == local  # the merged set was not whole
    receipt_log.append_record(path, receipt_record(50))
    assert not path.with_name("receipts.merging").exists()
    real_place, moves = receipt_log.place, []

    def killed(staged, target, **options):
        real_place(staged, target, **options)
        if target.parent == path.parent:
            moves.append(target)
            if len(moves) == 1:
                raise KeyboardInterrupt

    with monkeypatch.context() as fault:
        fault.setattr(receipt_log, "place", killed)
        with pytest.raises(KeyboardInterrupt):
            receipt_log.merge(path, [incoming])
    halfway = [r["at"] for r in receipt_log.read(path)[0]]
    assert halfway == sorted(set(halfway)) and halfway[-1] == "2026-12-05T08:50:00Z"
    assert "2026-12-05T08:35:00Z" in halfway  # the merged set reads whole while it moves
    receipt_log.append_record(path, receipt_record(59))  # the next writer finishes the move
    after = [r["at"] for r in receipt_log.read(path)[0]]
    assert after[-1] == "2026-12-05T08:59:00Z" and set(halfway[-3:]) <= set(after)
    assert not path.with_name("receipts.merging").exists()


@pytest.mark.parametrize(
    "change",
    [
        {"text": "a held note"},
        {"notes": [{"id": "m1F1", "action": "share", "rule": "r", "text": "a held note"}]},
        {"forgot": ["a held sentence"]},
        {"agent": "codex says hello"},
        {"rules": {"kite.read.never": True}},
        {"at": "yesterday"},
        {"op": "export"},
        {"since": "2026-12-05T08:00:00Z"},
    ],
)
def test_a_record_with_anything_but_receipt_fields_is_no_receipt(change):
    assert receipts.well_formed(receipt_record(1))
    assert not receipts.well_formed(receipt_record(1) | change)


def test_an_import_receipt_says_how_far_back_its_history_reaches():
    record = receipt_record(1, op="import", since="2026-11-20T08:00:00Z")
    assert receipts.well_formed(record)
    assert not receipts.well_formed(receipt_record(1, op="import"))


@pytest.mark.parametrize("key", ["at", "since"])
@pytest.mark.parametrize("stamp", ["2026-02-29T00:00:00Z", "2024-02-29T24:00:00Z"])
def test_receipt_times_require_valid_utc_dates(key, stamp):
    record = receipt_record(1, op="import", since="2024-02-29T00:00:00Z")
    assert receipts.well_formed(record)
    assert not receipts.well_formed(record | {key: stamp})


def test_receipt_gap_preserves_reads_and_limits_coverage():
    before = receipt_record(1, notes=[{"id": "a"}])
    damaged = receipt_record(2, notes=None)
    after = receipt_record(3, op="history", notes=[{"id": "b"}])
    used, since = receipts.usage([before, damaged, after])
    assert used == {"a": before["at"], "b": after["at"]}
    assert since == after["at"]
    assert receipts.logs_coverage([receipt_lines(before, damaged)]) is None


def test_missing_disclosure_id_breaks_coverage():
    before = receipt_record(1, notes=[{"id": "a"}])
    damaged = receipt_record(2, notes=[{"action": "share"}])
    assert receipts.usage([before, damaged]) == ({"a": before["at"]}, None)


def test_known_reads_survive_invalid_json_and_partial_archives(tmp_path):
    path = tmp_path / "receipts.jsonl"
    archive = receipt_log.archives(path)[-1]
    before = receipt_record(1, notes=[{"id": "a"}])
    after = receipt_record(4, op="history", notes=[{"id": "b"}])
    archive.write_bytes(receipt_lines(before) + b'{"at":')
    path.write_bytes(receipt_lines(receipt_record(2)) + b"broken\n" + receipt_lines(after))
    records, partial = receipt_log.read(path)
    assert partial and records.problems
    used, since = receipts.usage(records)
    assert used == {"a": before["at"], "b": after["at"]}
    assert since == after["at"]


def test_a_merge_skips_lines_too_short_to_be_receipts_and_counts_each(tmp_path, monkeypatch):
    path = tmp_path / "receipts.jsonl"
    shortest = json.dumps({"at": "2026-12-05T08:01:00Z", "op": "move"}, separators=(",", ":"))
    assert len(shortest) + 1 == receipts.SHORTEST
    parsed = []
    real = receipt_log.parse_record
    monkeypatch.setattr(receipt_log, "parse_record", lambda line: parsed.append(line) or real(line))
    merged = receipt_log.merge(path, [b"\n" * 1000 + b"{}\n" + shortest.encode() + b"\n"])
    assert (merged.kept, merged.skipped) == (1, 1001)
    assert parsed == [shortest.encode() + b"\n"]


def test_a_merged_log_whose_move_fails_stays_until_a_writer_moves_it(tmp_path, monkeypatch):
    path = tmp_path / "receipts.jsonl"
    monkeypatch.setattr(receipt_log, "ROTATE_BYTES", 300)
    for minute in range(4):
        receipt_log.append_record(path, receipt_record(minute))
    local = [record["at"] for record in receipt_log.read(path)[0]]
    incoming = receipt_lines(
        *(receipt_record(minute) for minute in range(30, 33))
    )  # newer: they move it on
    moves, real = [], platform.replace

    def full(source, target):
        if target.parent == path.parent:
            moves.append(target.name)
            if len(moves) == 2:  # the live log is in place, the log it pushed back is not
                raise OSError(errno.ENOSPC, "No space left on device")
        return real(source, target)

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(platform, "replace", full)
        with pytest.raises(StorageError, match="No space left"):
            receipt_log.merge(path, [incoming])
    assert moves == ["receipts.jsonl", "receipts.1.jsonl"]
    assert (tmp_path / "receipts.merging" / "receipts.1.jsonl").exists()
    receipt_log.append_record(path, receipt_record(59))  # the next writer finishes the move
    after = [record["at"] for record in receipt_log.read(path)[0]]
    assert set(local) <= set(after) and after == sorted(after)
    assert not (tmp_path / "receipts.merging").exists()


def test_a_merge_whose_log_was_lost_keeps_its_mark(tmp_path, monkeypatch):
    path = tmp_path / "receipts.jsonl"
    monkeypatch.setattr(receipt_log, "ROTATE_BYTES", 300)
    for minute in range(4):
        receipt_log.append_record(path, receipt_record(minute))
    moves, real = [], platform.replace

    def killed(source, target):
        real(source, target)
        if target.parent == path.parent:
            moves.append(target)
            raise KeyboardInterrupt

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(platform, "replace", killed)
        with pytest.raises(KeyboardInterrupt):
            receipt_log.merge(path, [receipt_lines(*(receipt_record(m) for m in range(30, 33)))])
    (tmp_path / "receipts.merging" / "receipts.1.jsonl").unlink()  # lost, as by hand
    with pytest.raises(StorageError, match="is not the log merged in"):
        receipt_log.append_record(path, receipt_record(59))
    assert (tmp_path / "receipts.merging" / "generation.json").exists()


@pytest.mark.parametrize("kind", [pytest.param("symbolic", marks=LINKS), "hard"])
def test_linked_receipt_logs_block_reads_writes_and_exports(tmp_path, kind):
    path = tmp_path / "receipts.jsonl"
    other = tmp_path / "notes.txt"
    other.write_text("someone else's file\n")
    if kind == "symbolic":
        path.symlink_to(other)
    else:
        os.link(other, path)
    with pytest.raises(StorageError, match="not a receipt log KITE made"):
        receipt_log.read(path)
    with pytest.raises(StorageError, match="not a receipt log KITE made"):
        receipt_log.append_record(path, receipt_record(1))
    with pytest.raises(StorageError, match="not a receipt log KITE made"):
        receipt_log.log_bytes(path)
    with pytest.raises(StorageError, match="not a receipt log KITE made"):
        receipt_log.merge(path, [receipt_lines(receipt_record(2))])
    assert other.read_text() == "someone else's file\n"


@LINKS
def test_a_merged_log_that_is_a_link_is_never_moved_into_place(tmp_path):
    path = tmp_path / "receipts.jsonl"
    receipt_log.append_record(path, receipt_record(1))
    before = path.read_bytes()
    other = tmp_path / "notes.txt"
    other.write_text("someone else's file\n")
    folder = tmp_path / "receipts.merging"
    folder.mkdir(mode=0o700)
    (folder / "receipts.jsonl").symlink_to(other)
    data = other.read_bytes()
    entry = {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
    (folder / "generation.json").write_text(json.dumps({"logs": [entry]}))
    with pytest.raises(StorageError, match="not a receipt log KITE made"):
        receipt_log.read(path)
    with pytest.raises(StorageError, match="not a receipt log KITE made"):
        receipt_log.append_record(path, receipt_record(2))
    assert path.read_bytes() == before and other.read_text() == "someone else's file\n"


def test_cleanup_of_a_merge_folder_removes_only_what_a_merge_makes(tmp_path):
    path = tmp_path / "receipts.jsonl"
    receipt_log.append_record(path, receipt_record(1))
    folder = tmp_path / "receipts.merging"
    durable.private_directory(folder)
    names = ["notes.jsonl", "readme.txt", "receipts.jsonl", "receipts.3.jsonl"]
    for name in [*names, "staging-abcdefgh.xml", "generation.json.bak"]:
        (folder / name).write_text("x\n")
    receipt_log.append_record(path, receipt_record(2))  # no mark: the merge was not whole
    assert sorted(p.name for p in folder.iterdir()) == [
        "generation.json.bak",
        "notes.jsonl",
        "readme.txt",
    ]
    assert [record["withheld"] for record in receipt_log.read(path)[0]] == [1, 2]


@pytest.mark.parametrize(
    "kind", [pytest.param("symbolic", marks=LINKS), pytest.param("dangling", marks=LINKS), "hard"]
)
@pytest.mark.parametrize("slot", ["rotating", "1", "3"])
def test_linked_logs_block_rotation(tmp_path, kind, slot):
    live = tmp_path / "receipts.jsonl"
    for number, name in enumerate(["rotating", "1", "2", "3"]):
        if name != slot:
            (tmp_path / f"receipts.{name}.jsonl").write_bytes(receipt_lines(receipt_record(number)))
    link = tmp_path / f"receipts.{slot}.jsonl"
    outside = tmp_path / "outside"
    if kind != "dangling":
        outside.write_bytes(receipt_lines(receipt_record(55)))
    if kind == "hard":
        os.link(outside, link)
    else:
        link.symlink_to(outside)
    before = {p.name: p.lstat().st_ino for p in tmp_path.glob("*.jsonl")}
    with pytest.raises(StorageError, match="not a receipt log"):
        receipt_log.read(live)
    with pytest.raises(StorageError, match="not a receipt log"):
        receipt_log.finish_rotation(live)
    with pytest.raises(StorageError, match="not a receipt log"):
        receipt_log.append_record(live, receipt_record(59))
    assert before == {p.name: p.lstat().st_ino for p in tmp_path.glob("*.jsonl")}


def test_resumed_rotation_avoids_duplicate_receipts(tmp_path):
    path = tmp_path / "receipts.jsonl"
    record = receipt_record(1, op="migrate")
    assert receipts.well_formed(record)
    path.write_bytes(receipt_lines(record)[:-1])
    receipt_log.append_record(path, record, once=True)
    receipt_log.append_record(path, record, once=True)
    receipt_log.append_record(path, receipt_record(2), rotate_at=64)
    receipt_log.append_record(path, record, once=True)
    assert receipt_log.read(path) == ([record, receipt_record(2)], False)
