"""Interruption and concurrency tests for the grant index and its receipts."""

import json
import multiprocessing
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

import pytest

from memoket_kite import StorageError
from memoket_kite.agent import PERSON, AgentMemory, NoteInput
from memoket_kite.agent.access import grants
from memoket_kite.agent.hosts.project import Project
from memoket_kite.agent.storage import receipt_log
from memoket_kite.agent.storage.maintenance.health import check_memory

from .helpers import fail_grant_save, read_receipts

NOW = datetime(2026, 12, 5, tzinfo=timezone.utc)


def _owner(home):
    return AgentMemory(
        home / "memory" / "agents.xml",
        caller=PERSON,
        home=home,
        project=Project(home.parent / "demo"),
        interactive=True,
        clock=lambda: NOW,
    )


def _events(owner):
    return [(r["op"], r["grant"]) for r in read_receipts(owner)]


def _assert_grant_then_revoke(owner):
    issued, revoked = _events(owner)
    assert issued[0] == "grant"
    assert revoked == ("revoke", issued[1])


@pytest.mark.parametrize("operation", ["grant", "revoke"])
def test_uncertain_grant_commit_recovers(home, monkeypatch, operation):
    owner = _owner(home)
    keep = owner.add_grant("keep", ["health"])
    if operation == "revoke":
        removed = owner.add_grant("remove", ["salary"])
    fail_grant_save(monkeypatch, after_commit=True)
    with pytest.raises(StorageError, match="uncertain grant commit"):
        if operation == "grant":
            owner.add_grant("another", ["health"])
        else:
            owner.revoke_grants(removed.id)
    assert grants.load(home) == [keep]
    expected = [("grant", keep.id)]
    if operation == "revoke":
        expected += [("grant", removed.id), ("revoke", removed.id)]
        assert any("pending revoke" in p for p in check_memory(home=home)["problems"])
        assert _owner(home).revoke_grants(removed.id) == [removed]
        assert _owner(home).revoke_grants(removed.id) == []
    assert _events(owner) == expected
    assert not check_memory(home=home)["problems"]


def test_bulk_revoke_recovers_at_the_grant_size_limit(home, monkeypatch):
    owner = _owner(home)
    sample = owner.add_grant("reader", ["health"])
    owner.revoke_grants(sample.id)
    rows = [sample.as_dict() | {"id": f"g-{i:012x}"} for i in range(2)]
    doc = {"version": 1, "grants": rows}
    rows[-1]["projectName"] += "a" * ((4 << 20) - len(json.dumps(doc)))
    path = home / "grants.json"
    path.write_text(json.dumps(doc))
    assert path.stat().st_size == 4 << 20
    entries = grants.load(home)
    grants.save(home, entries, NOW)

    fail_grant_save(monkeypatch, after_commit=True)
    with pytest.raises(StorageError, match="uncertain grant commit"):
        owner.revoke_grants(None)
    assert not grants.load(home)
    assert any("pending revoke" in p for p in check_memory(home=home)["problems"])
    assert _owner(home).revoke_grants(None) == entries
    assert not owner.revoke_grants(None)
    revoked = [r["grant"] for r in read_receipts(owner) if r["op"] == "revoke"]
    assert revoked == [sample.id, *(g.id for g in entries)]
    assert not check_memory(home=home)["problems"]


def test_reader_keeps_only_unchanged_grants_during_a_write(home, monkeypatch):
    owner = _owner(home)
    stable = owner.add_grant("reader", ["health"])
    other = owner.add_grant("other", ["salary"])
    pending = grants._pending

    def interleave(location):
        change = pending(location)
        monkeypatch.setattr(grants, "_pending", pending)
        owner.revoke_grants(other.id)
        owner.add_grant("new", ["money"])
        return change

    monkeypatch.setattr(grants, "_pending", interleave)
    assert grants.list_grants(home, NOW) == [stable]
    assert [g.agent for g in grants.list_grants(home, NOW)] == ["reader", "new"]


def test_bulk_revoke_retries_missing_receipts_once(home, monkeypatch):
    owner = _owner(home)
    ids = [owner.add_grant(name, ["health"]).id for name in ("a", "b", "c")]
    append = receipt_log.append
    attempts = []

    def fail_middle(path, receipt, at):
        attempts.append(receipt.grant)
        if receipt.grant == ids[1]:
            raise StorageError("middle append failed")
        append(path, receipt, at)

    with monkeypatch.context() as fault:
        fault.setattr(receipt_log, "append", fail_middle)
        with pytest.raises(StorageError, match="middle append failed"):
            owner.revoke_grants(None)
    assert not grants.load(home)
    assert attempts == ids
    assert _events(owner)[-2:] == [("revoke", ids[0]), ("revoke", ids[2])]
    assert any("pending" in p for p in check_memory(home=home)["problems"])
    assert [e.id for e in _owner(home).revoke_grants(None)] == ids
    assert _owner(home).revoke_grants(None) == []
    assert sorted(_events(owner)) == sorted((op, i) for op in ("grant", "revoke") for i in ids)
    assert not check_memory(home=home)["problems"]


def test_a_failed_receipt_flush_records_one_revocation(home, monkeypatch):
    owner = _owner(home)
    with monkeypatch.context() as fault:

        def fail(_folder):
            raise OSError("receipt folder flush failed")

        fault.setattr(receipt_log, "fsync_directory", fail)
        with pytest.raises(StorageError, match="flush"):
            owner.add_grant("reader", ["health"])
    assert not grants.load(home)
    _owner(home).revoke_grants(None)
    _assert_grant_then_revoke(owner)
    assert not check_memory(home=home)["problems"]


def test_receipt_rotation_does_not_repeat_an_uncertain_revocation(home, monkeypatch):
    owner = _owner(home)
    append = receipt_log.append

    def uncertain(path, receipt, at):
        append(path, receipt, at)
        raise StorageError("uncertain append")

    with monkeypatch.context() as fault:
        fault.setattr(receipt_log, "append", uncertain)
        with pytest.raises(StorageError, match="uncertain append"):
            owner.add_grant("reader", ["health"])
    assert not grants.load(home)
    assert check_memory(home=home)["problems"]
    _assert_grant_then_revoke(owner)
    receipt_log.append_record(
        owner.receipts_path, {"op": "overview", "at": "2026-12-06T00:00:00Z"}, rotate_at=1
    )
    _owner(home).revoke_grants(None)
    assert [r["op"] for r in read_receipts(owner)] == [
        "grant",
        "revoke",
        "overview",
    ]
    assert not check_memory(home=home)["problems"]


def test_interrupted_rollback_holds_the_new_grant_until_recovery(home, monkeypatch):
    owner = _owner(home)
    keep = owner.add_grant("keep", ["health"])

    def interrupt(*args):
        fail_grant_save(monkeypatch)
        raise StorageError("receipt failed")

    with patch.object(receipt_log, "append", interrupt), pytest.raises(StorageError):
        owner.add_grant("reader", ["health"])
    assert len(grants.load(home)) == 2
    assert grants.list_grants(home, NOW) == [keep]
    assert check_memory(home=home)["problems"]
    assert _owner(home).revoke_grants(None) == [keep]
    assert _events(owner) == [("grant", keep.id), ("revoke", keep.id)]
    assert not check_memory(home=home)["problems"]


def test_a_clock_rollback_cannot_move_revocation_before_the_grant(home, tmp_path):
    owner = _owner(home)
    grant = owner.add_grant("reader", ["health"])
    owner._clock = lambda: NOW - timedelta(seconds=1)
    owner.revoke_grants(grant.id)
    merged = tmp_path / "merged.jsonl"
    receipt_log.merge(merged, [owner.receipts_path.read_bytes()])
    assert [r["op"] for r in receipt_log.read(merged)[0]] == ["grant", "revoke"]


def test_a_failed_pending_file_flush_rolls_back_the_grant(home, monkeypatch):
    owner = _owner(home)
    flush = grants.fsync_directory
    failed = False

    def fail_once(folder):
        nonlocal failed
        if folder == home / "grants.json.kite" and not failed:
            failed = True
            raise OSError("cleanup flush failed")
        flush(folder)

    monkeypatch.setattr(grants, "fsync_directory", fail_once)
    with pytest.raises(StorageError, match="flush"):
        owner.add_grant("reader", ["health"])
    assert failed and not grants.load(home)
    _assert_grant_then_revoke(owner)
    assert not check_memory(home=home)["problems"]


def _paused_issue(home, paused, proceed):
    append = receipt_log.append

    def pause(*args):
        paused.set()
        assert proceed.wait(15)
        append(*args)

    with patch.object(receipt_log, "append", pause):
        _owner(home).add_grant("reader", ["health"])


def _revoke(home, grant_id, started, done):
    started.set()
    assert len(_owner(home).revoke_grants(grant_id)) == 1
    done.set()


def _cycle_grant(home, barrier, rounds):
    owner = _owner(home)
    # Paired waits let the reader check access before, during and after revocation.
    for _ in range(rounds):
        grant = owner.add_grant("codex", ["health"])
        barrier.wait()
        barrier.wait()
        assert owner.revoke_grants(grant.id) == [grant]
        barrier.wait()
        barrier.wait()


def test_open_reader_stops_sharing_after_each_revoke(home, open_as):
    note = NoteInput("My dentist moved the visit to Friday.")
    _owner(home).remember([note])
    reader = open_as("codex")
    (held,) = reader.overview()["notes"]
    assert held["held"] == "ask" and "text" not in held

    ctx = multiprocessing.get_context("spawn")
    barrier = ctx.Barrier(2, timeout=5)
    rounds = 24
    writer = ctx.Process(target=_cycle_grant, args=(home, barrier, rounds))
    writer.start()
    try:
        for _ in range(rounds):
            barrier.wait()
            (shared,) = reader.overview()["notes"]
            assert shared["rule"] == "kite.read.granted" and shared["text"] == note.text
            barrier.wait()
            assert reader.overview()["notes"] in ([shared], [held])
            barrier.wait()
            for _ in range(4):
                assert reader.overview()["notes"] == [held]
            barrier.wait()
        writer.join(2)
        assert writer.exitcode == 0
    finally:
        if writer.is_alive():
            writer.terminate()
            writer.join(1)


def test_merge_keeps_a_grant_before_its_revocation_in_the_same_second(home, tmp_path):
    ctx = multiprocessing.get_context("spawn")
    paused, proceed, started, done = (ctx.Event() for _ in range(4))
    issue = ctx.Process(target=_paused_issue, args=(home, paused, proceed))
    revoke = ctx.Process(target=_revoke, args=(home, None, started, done))
    issue.start()
    try:
        assert paused.wait(15)
        revoke.start()
        assert started.wait(15)
        done.wait(0.5)
    finally:
        proceed.set()
        issue.join(15)
        if revoke.pid:
            revoke.join(15)
    assert issue.exitcode == revoke.exitcode == 0
    owner = _owner(home)
    _assert_grant_then_revoke(owner)
    merged = tmp_path / "merged.jsonl"
    receipt_log.merge(merged, [owner.receipts_path.read_bytes()])
    assert receipt_log.read(merged) == receipt_log.read(owner.receipts_path)


def test_revocation_is_visible_outside_an_open_snapshot(home, memory_file, observer):
    owner = _owner(home)
    keep = owner.add_grant("keep", ["health"])
    removed = owner.add_grant("remove", ["salary"])
    ctx = multiprocessing.get_context("spawn")
    started, done = ctx.Event(), ctx.Event()
    writer = ctx.Process(target=_revoke, args=(home, removed.id, started, done))
    with observer(memory_file) as db:
        db.execute("BEGIN")
        assert db.execute("SELECT count(*) FROM grants").fetchone() == (2,)
        writer.start()
        try:
            assert done.wait(15)
            assert db.execute("SELECT count(*) FROM grants").fetchone() == (2,)
            assert grants.load(home) == [keep]
        finally:
            db.execute("ROLLBACK")
            writer.join(15)
    assert writer.exitcode == 0
