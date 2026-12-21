"""Read time limits never apply to access decisions or partially publish a result."""

import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing
from dataclasses import replace
from threading import Event
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from memoket_kite import _platform
from memoket_kite.agent import PERSON, attached, attached_rows
from memoket_kite.agent.deadline import reading
from memoket_kite.agent.mcp import create_server
from memoket_kite.agent.notes import Deadline, QueryTimeout
from memoket_kite.agent.operations import plan
from memoket_kite.agent.storage import locks, receipt_log, receipts
from memoket_kite.agent.storage.notes.records import Snapshot
from tests.fake_windows import windows_environment

from .helpers import read_receipts, remember_id, write_book


@pytest.mark.parametrize(
    ("op", "args"),
    [
        ("recall", ("meeting",)),
        ("history", ("unknown",)),
        ("review", ()),
        ("overview", ()),
        ("query", ({},)),
    ],
)
def test_deadline_stops_every_read(open_as, op, args):
    reader = open_as()
    reader.query_seconds = 0
    with pytest.raises(QueryTimeout, match="Classification done so far is kept"):
        getattr(reader, op)(*args)
    (event,) = read_receipts(reader)
    assert event["op"] == op and event["stopped"] == 1
    assert not event["notes"] and not event["rules"]
    assert not receipts.well_formed(event | {"stopped": True})
    assert not receipts.well_formed(event | {"op": "remember"})


def test_stopped_receipts_merge_without_disclosing_or_counting_usage(open_as, tmp_path, kite):
    reader = open_as()
    reader.query_seconds = 0
    with pytest.raises(QueryTimeout):
        reader.query({"all_projects": True})
    assert "1 stopped" in kite("receipts")[1]
    dest = tmp_path / "receipts.jsonl"
    merged = receipt_log.merge(dest, [reader.receipts_path.read_bytes()])
    assert merged.kept == 1 and merged.skipped == 0
    rows, incomplete = receipt_log.read(dest)
    assert not incomplete and rows[0]["crossing"] and rows[0]["stopped"] == 1
    assert receipts.usage(rows) == ({}, rows[0]["at"])


def test_stopped_query_rejects_other_outcomes(open_as, tmp_path):
    reader = open_as()
    reader.query_seconds = 0
    with pytest.raises(QueryTimeout):
        reader.query({"select": "count"})
    (event,) = read_receipts(reader)
    assert receipts.well_formed(event | {"coverage": event["at"]})
    for field in ("forgot", "moved", "superseded", "merged", "withdrawn", "extended"):
        damaged = event | {field: ["m1F1"]}
        assert not receipts.well_formed(damaged)
        assert receipts.usage([damaged]) == ({}, None)
        merged = receipt_log.merge(tmp_path / "receipts.jsonl", [receipts.encode_record(damaged)])
        assert merged.skipped == 1 and not merged.kept
    for field in ("refused", "withheld", "expired", "pruned", "deferred"):
        assert not receipts.well_formed(event | {field: 1})


def test_writes_and_access_have_no_deadline(open_as):
    writer = open_as()
    writer.query_seconds = 0
    key = remember_id(writer, "Morning meetings only.")
    assert writer.forget([key])["forgot"] == [key]
    card = remember_id(open_as(caller=PERSON), "My dentist is here.")
    request = writer.access_request([card])
    assert writer.answer_access(request, "always")["granted"]


def test_windows_writer_waits_past_read_deadline(open_as, monkeypatch):
    writer = open_as()
    lock = _platform.lock
    now = 0

    def queued(fd, *, wait=None):
        def contended():
            nonlocal now
            now += writer.query_seconds + 1
            if wait is not None:
                wait()
            held.close()

        lock(fd, wait=contended)

    with windows_environment(monkeypatch), ExitStack() as held:
        held.enter_context(writer._file.locked())
        monkeypatch.setattr(locks, "time", SimpleNamespace(monotonic=lambda: now))
        monkeypatch.setattr(_platform, "lock", queued)
        key = remember_id(writer, "Morning meetings only.")
        assert now > writer.query_seconds
        assert open_as().recall("meetings")["notes"][0]["id"] == key


def _snapshot(reader, monkeypatch, count, text):
    remember_id(reader, text)
    (seed,) = reader._cache.snapshot().notes
    snapshot = Snapshot(tuple(replace(seed, id=f"note{i}") for i in range(count)))
    monkeypatch.setattr(reader._file, "snapshot", lambda seen: snapshot)


def test_timeout_keeps_classification_progress(open_as, monkeypatch):
    reader = open_as()
    _snapshot(reader, monkeypatch, 140, "Meeting at noon.")

    def timer(seconds):
        start = len(reader._cache.recognized)
        return Deadline(
            seconds, lambda: seconds if len(reader._cache.recognized) >= start + 32 else 0
        )

    monkeypatch.setattr("memoket_kite.agent.memory.Deadline", timer)
    for _ in range(2):
        before = len(reader._cache.recognized)
        with pytest.raises(QueryTimeout):
            reader.recall("meeting")
        assert len(reader._cache.recognized) > before
    assert reader.recall("meeting")["notes"]
    assert len(reader._cache.recognized) == 140


@pytest.mark.parametrize("change", [None, "book", "policy"])
def test_timeout_resumes_inside_one_attached_note(
    open_as, tmp_path, other, write_policy, monkeypatch, change
):
    owner = open_as(caller=PERSON, project=other)
    owner.interactive = True
    lines = "".join(f'<line id="a{i}">Sprint {i} starts at noon.</line>' for i in range(120))
    ids = " ".join(f"a{i}" for i in range(120))
    facts = f'{lines}<fact id="1" src="{ids}">Sprints start at noon.</fact>'
    path = write_book(tmp_path / "sprints.xml", facts)
    owner.attach(path, None, lambda _: None)
    reader = open_as()
    remember_id(reader, "Calendar date confirmed.")
    seen = []
    recognize = attached_rows.recognize

    def timed(field, *args, **kwargs):
        if field.startswith("Sprint "):
            seen.append(int(field.split()[1]))
        return recognize(field, *args, **kwargs)

    def timer(seconds):
        return Deadline(seconds, lambda: len(seen) / 10)

    monkeypatch.setattr(attached_rows, "recognize", timed)
    monkeypatch.setattr("memoket_kite.agent.memory.Deadline", timer)
    plan = {"select": "count", "where": {"part": ["notes"]}, "all_projects": True}
    with pytest.raises(QueryTimeout):
        reader.query(plan)
    assert seen == list(range(100))
    assert not reader._cache.recognized
    assert read_receipts(reader)[-1]["stopped"] == 1
    assert not reader.overview()["attached"]["attached"]
    if change == "book":
        write_book(path, facts.replace("Sprint 0 starts at noon.", "Sprint 0 with my son."))
    elif change == "policy":
        write_policy({})
    if change:
        seen.clear()
        with pytest.raises(QueryTimeout):
            reader.query(plan)
        assert seen == list(range(100))
    assert reader.query(plan)["count"] == 1
    assert seen == list(range(120))
    if change == "book":
        card = reader.recall("family", all_projects=True)["notes"][0]
        assert card["classes"] == ["family"] and "text" not in card


def test_deadline_bounds_screened_slow_grep(open_as, monkeypatch):
    reader = open_as()
    _snapshot(reader, monkeypatch, 2000, "a" * 2000)
    with reading(Deadline(1, lambda: 0)):
        assert reader.query({"select": "count"})["count"] == 2000

    pattern = "[a-z]+q"
    matcher = Mock(wraps=plan.compile_pattern(pattern))
    monkeypatch.setattr(plan, "compile_pattern", lambda value: matcher)
    with reading(Deadline(1, lambda: matcher.search.call_count)), pytest.raises(QueryTimeout):
        reader.query({"where": {"grep": pattern}})
    matcher.search.assert_called_once_with("a" * 2000)
    last = read_receipts(reader)[-1]
    assert last["stopped"] == 1 and not last["notes"] and not last["rules"]


@pytest.mark.anyio
async def test_mcp_timeout_drops_partial_disclosures(open_as, monkeypatch):
    sdk = pytest.importorskip("mcp")
    reader = open_as()
    remember_id(reader, "Beacon listens on port 7070.")
    from memoket_kite.agent.operations import recall

    answer = recall.answer
    now = 0

    query = reader.query

    def queued(*args, **kwargs):
        nonlocal now
        now = 4
        return query(*args, **kwargs)

    def slow_answer(*args, **kwargs):
        nonlocal now
        payload = answer(*args, **kwargs)
        now = 11
        return payload

    monkeypatch.setattr("memoket_kite.agent.memory.Deadline", lambda s: Deadline(s, lambda: now))
    monkeypatch.setattr(reader, "query", queued)
    monkeypatch.setattr(recall, "answer", slow_answer)
    async with sdk.Client(create_server(reader)) as client:
        result = await client.call_tool("query", {"plan": {}})
    assert result.is_error and "7070" not in result.model_dump_json()
    assert "KITE stopped this query after 10 seconds." in result.content[0].text
    events = read_receipts(reader)
    assert len(events) == 2 and events[-1]["stopped"] == 1 and not events[-1]["notes"]


def test_review_uses_one_usage_snapshot_before_receipt(memory_as, clock, monkeypatch):
    memory = memory_as(caller=PERSON)
    monkeypatch.setenv("KITE_UNUSED_DAYS", "90")
    monkeypatch.setattr(receipt_log, "ROTATE_BYTES", 1)
    remember_id(memory, "Party on Tuesday.")
    clock.advance(days=120)
    for _ in range(receipt_log.KEEP):
        memory.query({"select": "count"})
    since = memory._cache.usage_snapshot()[1]
    with monkeypatch.context() as patch:
        patch.setattr(receipt_log, "read", lambda path: pytest.fail("unexpected usage rescan"))
        result = memory.review()
    assert result["notes"][0]["why"] == "unused"
    assert result["usage_since"] == since
    assert memory._cache.usage_snapshot()[1] != since


@pytest.fixture
def contention_deadline(monkeypatch):
    expired = Event()
    lock = _platform.lock

    def queued(fd, *, wait=None):
        def contended():
            assert wait is not None
            expired.set()
            wait()

        lock(fd, wait=contended)

    monkeypatch.setattr(_platform, "lock", queued)
    return Deadline(1, expired.is_set)


def test_query_times_out_before_attachment_writer_finishes(
    open_as, owner, tmp_path, monkeypatch, contention_deadline
):
    path = write_book(tmp_path / "team.xml", '<fact id="1">Meet at noon.</fact>')
    pending, finish = Event(), Event()
    record = owner._record

    def paused(receipt):
        pending.set()
        finish.wait()
        record(receipt)

    monkeypatch.setattr(owner, "_record", paused)
    reader = open_as()
    with ThreadPoolExecutor(max_workers=1) as pool:
        writer = pool.submit(owner.attach, path, "team", lambda _: None)
        writer.add_done_callback(lambda _: pending.set())
        try:
            pending.wait()
            if writer.done():
                writer.result()
            with reading(contention_deadline), pytest.raises(QueryTimeout):
                reader.query({"select": "count"})
            assert not writer.done()
            (event,) = read_receipts(reader)
            assert event["stopped"] == 1 and not event["notes"] and not event["rules"]
        finally:
            finish.set()
        writer.result()
    assert reader.query({"select": "count"})["count"] == 1


def test_busy_receipt_lock_retains_one_stopped_read(open_as, contention_deadline):
    reader = open_as()
    remember_id(reader, "The team meets at noon.")
    with receipt_log._log_lock(reader.receipts_path):
        with reading(contention_deadline), pytest.raises(QueryTimeout):
            reader.query({"select": "notes"})
        stopped = read_receipts(reader)[-1]
        assert stopped["op"] == "query" and stopped["stopped"] == 1
        assert not stopped["notes"] and not stopped["rules"]
    assert reader.query({"select": "count"})["count"] == 1
    _, saved, success = read_receipts(reader)
    assert saved == stopped and not success.get("stopped")


def test_sqlite_exclusive_lock_obeys_read_deadline(open_as, monkeypatch):
    reader = open_as()
    remember_id(reader, "The team meets at noon.")
    expired = Event()
    deadline = Deadline(1, expired.is_set)

    def busy_budget():
        expired.set()
        return 0

    monkeypatch.setattr(deadline, "remaining", busy_budget)
    with closing(sqlite3.connect(reader.path, isolation_level=None)) as owner:
        owner.execute("PRAGMA locking_mode=EXCLUSIVE")
        owner.execute("BEGIN EXCLUSIVE")
        with reading(deadline), pytest.raises(QueryTimeout) as timeout:
            reader.query({"select": "count"})
        assert isinstance(timeout.value.__context__, sqlite3.OperationalError)
        event = read_receipts(reader)[-1]
        assert event["stopped"] == 1 and not event["notes"]
    assert reader.query({"select": "count"})["count"] == 1


def test_windows_engine_lock_obeys_source_deadline(
    owner, tmp_path, demo, monkeypatch, contention_deadline
):
    from memoket_kite._durable import exclusive_lock, sidecar_folder

    path = write_book(tmp_path / "team.xml", '<fact id="1">Meet at noon.</fact>')
    owner.attach(path, "team", lambda _: None)
    sources = attached.AttachedSources(owner.home)
    with windows_environment(monkeypatch):
        with exclusive_lock(sidecar_folder(path) / "lock"), pytest.raises(QueryTimeout):
            sources.notes(demo, False, contention_deadline)
        assert sources.notes(demo, False)[0].text == "Meet at noon."
