"""Restore and pruning rules for forgotten notes."""

from __future__ import annotations

import io
import json
import multiprocessing
import os
import sqlite3
import xml.etree.ElementTree as ET
from contextlib import closing
from datetime import datetime, timedelta, timezone

import pytest

from memoket_kite import StorageError
from memoket_kite.agent import AgentMemory, Caller, NoteInput
from memoket_kite.agent.storage import receipt_log, receipts
from memoket_kite.agent.storage.maintenance.archive import read_export
from memoket_kite.agent.storage.maintenance.recovery import (
    export_memory,
    export_notes,
    import_memory,
    prune_fingerprints,
    repair_memory,
)
from memoket_kite.agent.storage.store import MemoryFile
from memoket_kite.core.algebra import Store

from .helpers import join_children, read_receipts, remember_id

TEXT = "The orchid deployment follows the winter holidays."
QUOTE = "Allow exactly three hours to finish the updates."


def _late():
    return datetime(2028, 1, 1, tzinfo=timezone.utc)


def _forget(memory):
    note = remember_id(memory, TEXT, source=QUOTE)
    assert memory.forget([note])["forgot"] == [note]
    return note


def _gone(path):
    return ET.fromstring(MemoryFile(path).sidecar.xml_bytes()).find("forgotten/gone").attrib


def _runs(memory):
    return [(r["pruned"], r["deferred"]) for r in read_receipts(memory) if r["op"] == "prune"]


def test_prune_receipts_distinguish_runs_in_same_second(open_as, memory_file, tmp_path):
    memory = open_as()
    spare = remember_id(memory, "Another note about the ferry timetable.")
    _forget(memory)
    bundle = tmp_path / "before.tar.gz"
    export_memory(bundle, memory_file)
    assert prune_fingerprints(memory_file, clock=_late)["pruned"] == 1
    import_memory(bundle, memory_file, replace=True, clock=_late)
    memory._clock = _late
    assert memory.forget([spare])["forgot"] == [spare]
    assert prune_fingerprints(memory_file, clock=_late)["pruned"] == 1
    assert _runs(memory) == [(1, 0), (1, 0)]
    records, _ = receipt_log.read(memory.receipts_path)
    first, second = (r for r in records if r["op"] == "prune")
    assert first["at"] == second["at"] and first["run"] != second["run"]
    assert not receipts.well_formed(first | {"run": "arbitrary text"})
    assert not receipts.well_formed(first | {"op": "recall"})


def test_pending_erase_defers_pruning_after_checkpoint(open_as, memory_file):
    _forget(open_as())
    original = _gone(memory_file)
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        db.execute("INSERT INTO meta VALUES ('erase_pending', 'log')")
        assert db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone() == (0, 0, 0)
    assert prune_fingerprints(memory_file, clock=_late)["deferred"] == 1
    assert _gone(memory_file) == original
    report = repair_memory(memory_file, clock=_late)
    assert report["erased"] and report["pruned"] == 1


def test_pruning_keeps_shingles_for_a_full_year(open_as, memory_file, tmp_path, home, demo):
    memory = open_as()
    _forget(memory)
    original = _gone(memory_file)
    assert original["prints"] and original["source-prints"]
    end = datetime.fromisoformat(original["at"][:-1] + "+00:00") + timedelta(days=365)
    before = end - timedelta(seconds=1)
    assert prune_fingerprints(memory_file, clock=lambda: before)["pruned"] == 0
    assert _gone(memory_file) == original
    assert prune_fingerprints(memory_file, clock=lambda: end)["pruned"] == 1
    assert _gone(memory_file) == {
        key: value for key, value in original.items() if not key.endswith("prints")
    }
    assert prune_fingerprints(memory_file, every_days=7, clock=lambda: end)["skipped"]
    assert not prune_fingerprints(memory_file, every_days=7, clock=lambda: end + timedelta(days=7))[
        "skipped"
    ]
    assert _runs(memory) == [(0, 0), (1, 0), (0, 0)]
    bundle = tmp_path / "after.tar.gz"
    export_memory(bundle, memory_file)
    target = home / "memory" / "other.sqlite3"
    import_memory(bundle, target)
    other = AgentMemory(target, caller=Caller.agent("test"), project=demo, home=home)
    for reader in (memory, other):
        rejected = reader.remember([NoteInput(TEXT.lower()), NoteInput("Another.", source=QUOTE)])
        assert [entry["code"] for entry in rejected["refused"]] == ["forgotten"] * 2
        assert remember_id(reader, TEXT + " In the afternoon.")


@pytest.mark.parametrize("copy", ["archive", "snapshot", "damaged", "migration", "unreadable"])
def test_uncertain_copy_defers_pruning(open_as, memory_file, tmp_path, copy):
    memory = open_as()
    file = MemoryFile(memory_file)
    note = remember_id(memory, TEXT, source=QUOTE)
    old = file.sidecar.versions()[0].read_bytes()
    bundle = tmp_path / "before.tar.gz"
    export_memory(bundle, memory_file)
    memory.forget([note])
    original = _gone(memory_file)
    if copy == "archive":
        backup = file.sidecar.directory / "replaced-20261206T093000Z.tar.gz"
        backup.write_bytes(bundle.read_bytes())
    elif copy == "migration":
        backup = memory_file.with_name("agents.xml.migrated-20261206T093000Z")
        backup.write_bytes(read_export(bundle)[1]["agents.xml"])
        with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
            db.execute("INSERT INTO meta VALUES ('migration_backup', ?)", (backup.name,))
    elif copy == "damaged":
        backup = file.sidecar.directory / "damaged-20261206T093000Z.sqlite3"
        backup.write_bytes(old)
    else:
        backup = file.sidecar.snapshots / "000099.sqlite3"
        backup.write_bytes(old if copy == "snapshot" else b"damaged")
    assert prune_fingerprints(memory_file, clock=_late) == {
        "skipped": False,
        "pruned": 0,
        "deferred": 1,
    }
    assert backup.exists() and _gone(memory_file) == original
    assert _runs(memory) == [(0, 1)]


def test_snapshot_defers_pruning_only_for_matching_tombstone(open_as, memory_file):
    memory = open_as()
    file = MemoryFile(memory_file)
    near = remember_id(memory, TEXT + " In the afternoon.")
    older = file.sidecar.xml_bytes()
    memory.remember([NoteInput("Unrelated replacement.", replaces=[near])])
    first, second = remember_id(memory, TEXT), remember_id(memory, QUOTE)
    memory.forget([first, second])
    (file.sidecar.snapshots / "000098.xml").write_bytes(older)
    report = repair_memory(memory_file, clock=_late)
    assert report["pruned"] == report["deferred"] == 1
    gone = ET.fromstring(file.sidecar.xml_bytes()).findall("forgotten/gone")
    assert [item.get("id") for item in gone if item.get("prints")] == [first]
    assert _runs(memory) == [(1, 1)]


@pytest.mark.parametrize(
    "which", ["id", "different salt", "secondary source", "omission", "damaged"]
)
def test_replacement_preserves_forgotten_note_protection(
    open_as, memory_file, tmp_path, demo, home, which
):
    memory = open_as()
    bundle = tmp_path / "before.tar.gz"
    if which == "omission":
        remember_id(memory, "Other unrelated note.")
        export_memory(bundle, memory_file)
    note = remember_id(memory, TEXT, source=QUOTE)
    if which in ("id", "damaged"):
        export_memory(bundle, memory_file)
    memory.forget([note])
    if which in ("different salt", "secondary source"):
        other = memory_file.with_name("other.sqlite3")
        first = AgentMemory(other, caller=Caller.agent("test"), project=demo, home=home)
        if which == "different salt":
            remember_id(first, TEXT.upper())
        else:
            second = AgentMemory(other, caller=Caller.agent("review"), project=demo, home=home)
            assert remember_id(first, "Other statement.") == remember_id(
                second, "Other statement.", source=QUOTE
            )
        export_memory(bundle, other)
    if which == "damaged":
        memory_file.write_bytes(b"broken header")
    else:
        prune_fingerprints(memory_file, clock=_late)
    before = memory_file.read_bytes()
    with pytest.raises(StorageError, match="forgotten"):
        import_memory(bundle, memory_file, replace=True)
    assert memory_file.read_bytes() == before
    assert not MemoryFile(memory_file).sidecar.pending_import()
    assert not list(MemoryFile(memory_file).sidecar.directory.glob("replaced-*"))


def test_archive_cannot_restore_withdrawn_reference(open_as, memory_file, tmp_path):
    writer, other = open_as(), open_as("second")
    note = remember_id(writer, TEXT)
    assert remember_id(other, TEXT, source="file:design.md") == note
    bundle = tmp_path / "merged.tar.gz"
    export_memory(bundle, memory_file)
    assert other.forget([note])["withdrawn"] == [note]
    with pytest.raises(StorageError, match="forgotten"):
        import_memory(bundle, memory_file, replace=True)
    assert writer.recall("orchid")["notes"][0]["id"] == note


def test_archive_preserves_history_sources_and_dates(open_as, memory_file, tmp_path):
    writer, other = open_as(), open_as("second")
    note = remember_id(writer, TEXT, source=QUOTE, valid_until="2027-01-01")
    assert remember_id(other, TEXT, source="file:design.md") == note
    newest = remember_id(other, "Release in August.", supersedes=[note])
    bundle = tmp_path / "history.tar.gz"
    export_memory(bundle, memory_file)
    data = read_export(bundle)[1]["agents.xml"]
    Store.load([io.BytesIO(data)], allow_governed=True)
    target = memory_file.with_name("other.sqlite3")
    import_memory(bundle, target)
    assert import_memory(bundle, target)["unchanged"]
    assert MemoryFile(target).snapshot() == MemoryFile(memory_file).snapshot()
    export_notes(tmp_path / "notes.jsonl", target)
    old, head = map(json.loads, (tmp_path / "notes.jsonl").read_text("utf-8").splitlines())
    assert old["valid_until"] == "2027-01-01"
    assert old["superseded_by_agent"] == "second"
    assert old["superseded_by"] == head["id"] == newest
    assert old["sources"][0]["source"] == "file:design.md"


def _scheduled(path, home, start):
    start.wait(timeout=30)
    prune_fingerprints(path, home, every_days=7, clock=_late)


def test_concurrent_schedulers_prune_once(open_as, home, memory_file):
    memory = open_as()
    _forget(memory)
    ctx = multiprocessing.get_context("spawn")
    start = ctx.Barrier(2)
    jobs = [ctx.Process(target=_scheduled, args=(memory_file, home, start)) for _ in range(2)]
    for job in jobs:
        job.start()
    join_children(jobs, timeout=60)
    assert "prints" not in _gone(memory_file)
    assert _runs(memory) == [(1, 0)]


def _interrupted(path, home, step):
    commit, append = MemoryFile.commit_edit, receipt_log.append_record

    def stop(where):
        if where == step:
            os._exit(77)

    def committing(self, *args, **kwargs):
        stage = "prune" if not kwargs.get("keep", True) else "clear"
        stop("before " + stage)
        result = commit(self, *args, **kwargs)
        stop("after " + stage)
        return result

    def appending(*args, **kwargs):
        append(*args, **kwargs)
        stop("after receipt")

    MemoryFile.commit_edit = committing
    receipt_log.append_record = appending
    prune_fingerprints(path, home, clock=_late)


@pytest.mark.parametrize(
    "step", ["before prune", "after prune", "after receipt", "before clear", "after clear"]
)
def test_repair_finishes_interrupted_pruning_once(open_as, home, memory_file, step):
    memory = open_as()
    _forget(memory)
    job = multiprocessing.get_context("spawn").Process(
        target=_interrupted, args=(memory_file, home, step)
    )
    job.start()
    join_children([job], expected=77, timeout=60)
    if step == "after receipt":
        records, _ = receipt_log.read(memory.receipts_path)
        memory.receipts_path.write_bytes(
            b"".join(json.dumps(record, sort_keys=True).encode() + b"\n" for record in records)
        )
    repair_memory(memory_file, home, clock=_late)
    repair_memory(memory_file, home, clock=_late)
    assert _runs(memory) == [(1, 0)]
    assert "prints" not in _gone(memory_file)
    assert memory.remember([NoteInput(TEXT)])["refused"][0]["code"] == "forgotten"


def test_jsonl_exports_expired_and_superseded_notes(open_as, memory_file, tmp_path):
    writer = open_as()
    old = remember_id(writer, TEXT)
    head = remember_id(writer, "Release in August.", supersedes=[old])
    expired = remember_id(writer, "Meet in May.", valid_until="2025-05-01")
    out = tmp_path / "all.jsonl"
    assert export_notes(out, memory_file)["notes"] == 3
    rows = {row["id"]: row for row in map(json.loads, out.read_text("utf-8").splitlines())}
    assert rows[old]["superseded_by"] == head
    assert rows[expired]["valid_until"] == "2025-05-01"
