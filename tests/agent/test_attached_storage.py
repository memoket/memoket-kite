"""Storage, snapshots and publication of attached memory."""

import os
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from time import sleep

import pytest

from memoket_kite import StorageError, _platform, storage
from memoket_kite.agent import PERSON, NoteError, attached
from memoket_kite.agent.notes import Deadline, QueryTimeout
from memoket_kite.agent.storage import receipt_log, receipts
from memoket_kite.core.vocab import Vocab
from tests.fake_windows import windows_environment

from .helpers import fail_receipt, read_receipts, receipt_ops, remember_id, write_book


@pytest.fixture
def meeting(tmp_path, owner):
    path = write_book(tmp_path / "team.xml", '<fact id="1">Meet at 9:00.</fact>')
    return owner, path, tmp_path / "team.xml.kite" / "attached"


def test_windows_codebook_read_allows_engine_replacement(meeting, demo, home, monkeypatch):
    owner, path, _ = meeting
    owner.attach(path, "team", lambda _: None)
    session = {"id": "second", "speakers": [], "date": "2026-02-02", "utterances": []}
    opened, waiting = Event(), Event()
    original, lock = attached.open_regular, _platform.lock

    def pause_read(target, **kwargs):
        fd = original(target, **kwargs)
        if target == path:
            try:
                assert not _platform.in_use(target)
                opened.set()
                assert waiting.wait(timeout=3)
            except BaseException:
                os.close(fd)
                raise
        return fd

    def observe_lock(fd, *, wait=None):
        def contended():
            waiting.set()
            sleep(0.01)

        lock(fd, wait=wait or contended)

    with windows_environment(monkeypatch), ThreadPoolExecutor(max_workers=1) as pool:
        monkeypatch.setattr(attached, "open_regular", pause_read)
        monkeypatch.setattr(_platform, "lock", observe_lock)
        read = pool.submit(attached.AttachedSources(home).notes, demo, False)
        assert opened.wait(timeout=3)
        storage.append_session(path, session, [], Vocab())
        (note,) = read.result(timeout=3)
        assert note.text == "Meet at 9:00."
        assert b'session id="second"' in path.read_bytes()


def test_windows_delete_sharing_does_not_allow_overwriting_open_target(meeting, monkeypatch):
    _, path, _ = meeting
    staged = path.with_suffix(".tmp")
    staged.write_bytes(b"replacement")
    with windows_environment(monkeypatch):
        with os.fdopen(attached.open_regular(path, share_delete=True), "rb"):
            assert not _platform.in_use(path)
            with pytest.raises(PermissionError) as error:
                os.replace(staged, path)
            assert error.value.winerror == _platform.ERROR_ACCESS_DENIED
        os.replace(staged, path)


def test_windows_detects_in_place_edits_despite_unchanged_size_and_stamp(
    meeting, demo, home, monkeypatch
):
    owner, path, _ = meeting
    owner.attach(path, "team", lambda _: None)
    sources = attached.AttachedSources(home)
    original = _platform.file_status
    initial = path.stat()

    def status(target):
        return initial if target == path else original(target)

    with windows_environment(monkeypatch):
        monkeypatch.setattr(_platform, "file_status", status)
        (before,) = sources.notes(demo, False)
        revision = sources.revision(demo)
        write_book(path, '<fact id="1">Meet at 9:30.</fact>')
        os.utime(path, ns=(initial.st_atime_ns, initial.st_mtime_ns))
        assert path.stat().st_size == initial.st_size
        (after,) = sources.notes(demo, False)
        assert before.text == "Meet at 9:00." and after.text == "Meet at 9:30."
        assert after.id == before.id and sources.changed_ids() == {before.id}
        assert sources.revision(demo) != revision


def test_detach_retries_after_marker_removal_failure(meeting, monkeypatch):
    owner, path, marker = meeting
    owner.attach(path, "team", lambda _: None)
    remove = attached.remove_file

    def deny(target):
        if target == marker:
            raise StorageError(f"cannot remove {target}")
        remove(target)

    with monkeypatch.context() as patch:
        patch.setattr(attached, "remove_file", deny)
        with pytest.raises(StorageError, match="attached"):
            owner.detach("team")
    assert marker.exists() and receipt_ops(owner) == ["attach"]
    assert owner.list_attached()[0]["name"] == "team"
    owner.detach("team")
    assert not marker.exists() and path.exists()
    assert receipt_ops(owner) == ["attach", "detach"]


@pytest.mark.parametrize("operation", ["attach", "detach"])
def test_failed_receipt_flush_preserves_attachment_state(meeting, open_as, monkeypatch, operation):
    owner, path, marker = meeting
    remember_id(owner, "Display train times in UTC.")

    def attach():
        owner.attach(path, "team", lambda _: None)

    def detach():
        owner.detach("team")

    change = attach if operation == "attach" else detach
    if operation == "detach":
        attach()
        monkeypatch.setattr(receipt_log, "ROTATE_BYTES", 1)
    before = read_receipts(owner)
    coverage = receipts.usage(before)[1]
    fsync = os.fsync

    def fail_log_flush(descriptor):
        if owner.receipts_path.exists() and os.path.samestat(
            os.fstat(descriptor), owner.receipts_path.stat()
        ):
            raise OSError("receipt flush failed")
        fsync(descriptor)

    with monkeypatch.context() as patch:
        patch.setattr(os, "fsync", fail_log_flush)
        with pytest.raises(StorageError, match="receipt flush failed"):
            change()
    assert marker.exists() == (operation == "detach")
    assert bool(open_as(caller=PERSON).list_attached()) == marker.exists()
    recovered, partial = receipt_log.read(owner.receipts_path, strict=True)
    assert not partial and recovered == before
    assert receipts.usage(recovered)[1] == coverage
    change()
    after = read_receipts(owner)
    assert after[:-1] == before and after[-1]["op"] == operation
    assert receipts.usage(after)[1] == coverage


@pytest.mark.parametrize("fault", ["persistent", "truncate", "close", "offline"])
def test_attachment_failure_keeps_registry_and_log_in_sync(meeting, open_as, monkeypatch, fault):
    owner, path, _ = meeting
    owner.attach(path, "team", lambda _: None)
    second = write_book(path.with_name("brief.xml"), '<fact id="b">Lunch at noon.</fact>')
    marker = second.parent / "brief.xml.kite" / "attached"
    registry = owner.home / "attached.json"
    original = registry.read_bytes()
    target = owner.receipts_path.stat()
    if fault == "truncate":
        with owner.receipts_path.open("ab") as log:
            log.write(b'{"op":')
    truncations = []
    sync, truncate, close = os.fsync, os.ftruncate, os.close
    failed = False

    def is_log(fd):
        return os.path.samestat(os.fstat(fd), target)

    def fail_sync(fd):
        nonlocal failed
        if (failed and fault in ("persistent", "offline")) or is_log(fd):
            failed = True
            raise OSError("receipt volume failed")
        sync(fd)

    replace = _platform.replace

    def fail_replace(*args, **kwargs):
        if failed:
            raise OSError("volume unavailable")
        return replace(*args, **kwargs)

    def fail_truncate(fd, end):
        if is_log(fd):
            truncations.append(end)
            raise OSError("receipt volume failed")
        truncate(fd, end)

    def fail_close(fd):
        receipt = is_log(fd)
        close(fd)
        if receipt:
            raise OSError("receipt close failed")

    with monkeypatch.context() as patch:
        if fault == "close":
            patch.setattr(os, "close", fail_close)
        elif fault == "truncate":
            patch.setattr(os, "ftruncate", fail_truncate)
        else:
            patch.setattr(os, "fsync", fail_sync)
            if fault == "offline":
                patch.setattr(_platform, "replace", fail_replace)
        with pytest.raises(StorageError):
            owner.attach(second, "brief", lambda _: None)
    reader = open_as(caller=PERSON)
    assert [row["name"] for row in reader.list_attached()] == ["team"]
    assert registry.read_bytes() == original
    if fault == "truncate":
        assert truncations == [target.st_size]
    events, incomplete = receipt_log.read(reader.receipts_path, strict=True)
    assert incomplete == (fault == "truncate") and all(map(receipts.well_formed, events))
    assert [event["attached"] for event in events] == ["team"]
    assert not marker.exists()
    owner.attach(second, "brief", lambda _: None)
    assert marker.exists()
    assert [event["attached"] for event in read_receipts(reader)] == ["team", "brief"]


def test_owner_listing_excludes_uncommitted_attachment(meeting, open_as, monkeypatch):
    owner, path, _ = meeting
    observer = open_as(caller=PERSON)
    pending, finish, attempted = Event(), Event(), Event()
    lock = _platform.lock

    def observe(fd, **kwargs):
        if pending.is_set():
            attempted.set()
        return lock(fd, **kwargs)

    monkeypatch.setattr(_platform, "lock", observe)

    def fail(receipt):
        pending.set()
        assert finish.wait(timeout=5)
        raise StorageError("receipt unavailable")

    monkeypatch.setattr(owner, "_record", fail)
    assert not observer.list_attached()
    with ThreadPoolExecutor(max_workers=2) as pool:
        writer = pool.submit(owner.attach, path, "team", lambda _: None)
        try:
            assert pending.wait(timeout=3)
            listing = pool.submit(observer.list_attached)
            listing.add_done_callback(lambda _: attempted.set())
            assert attempted.wait(timeout=2)
        finally:
            finish.set()
        with pytest.raises(StorageError, match="receipt unavailable"):
            writer.result(timeout=2)
        assert not listing.result(timeout=2)
    assert not observer.list_attached()


def test_preview_rechecks_space_after_earlier_book_grows(meeting, monkeypatch):
    owner, path, _ = meeting
    monkeypatch.setattr(attached, "MAX_ATTACHED_NOTES", 2)
    owner.attach(path, "team", lambda _: None)
    second = write_book(path.with_name("brief.xml"), '<fact id="b">Lunch at noon.</fact>')

    def update(preview):
        write_book(
            path.with_name("latest.xml"),
            '<fact id="1">Meet at 9:00.</fact><fact id="2">Lunch.</fact>',
        ).replace(path)

    with pytest.raises(NoteError, match="preview"):
        owner.attach(second, "brief", update)
    assert [row["name"] for row in owner.list_attached()] == ["team"]
    assert receipt_ops(owner) == ["attach"]


def test_interrupted_receipt_rotation_preserves_attachment_and_allows_retry(meeting, monkeypatch):
    owner, path, marker = meeting
    owner.attach(path, "team", lambda _: None)
    before = read_receipts(owner)
    promote = receipt_log._promote

    def interrupted(log):
        if receipt_log._rotating(log).exists():
            raise OSError("cannot finish rotation")
        promote(log)

    monkeypatch.setattr(receipt_log, "ROTATE_BYTES", 1)
    with monkeypatch.context() as patch:
        patch.setattr(receipt_log, "_promote", interrupted)
        with pytest.raises(StorageError, match="cannot finish rotation"):
            owner.detach("team")
    assert marker.exists() and receipt_log.read(owner.receipts_path, strict=True) == (before, False)
    owner.detach("team")
    assert receipt_ops(owner) == ["attach", "detach"]
    assert receipts.usage(read_receipts(owner))[1] == receipts.usage(before)[1]


@pytest.mark.parametrize("limit", [16, 1])
@pytest.mark.parametrize("crossing", [False, True])
def test_timeout_keeps_completed_parses_until_a_full_refresh(
    meeting, open_as, monkeypatch, limit, crossing, other
):
    owner, path, _ = meeting
    for i in range(16):
        book = write_book(
            path.with_name(f"book{i}.xml"), '<fact id="1">Noon.</fact>', session=f"s{i}"
        )
        owner.attach(book, None, lambda _: None)
    reader = open_as(project=other) if crossing else open_as()
    plan = {"select": "count", "all_projects": crossing}
    original = attached.Store.load
    loads = []

    def load(files):
        store, vocab = original(files)
        loads.extend(store.units)
        return store, vocab

    def timer(seconds):
        return Deadline(seconds, lambda: 0.7 * len(loads))

    monkeypatch.setattr(attached, "MAX_ATTACHED_NOTES", limit)
    monkeypatch.setattr(attached.Store, "load", load)
    monkeypatch.setattr("memoket_kite.agent.memory.Deadline", timer)
    with pytest.raises(QueryTimeout):
        reader.query(plan)
    assert not reader._attached.statuses(reader.project)["attached"]
    if crossing:
        assert not reader.overview()["notes"]
    assert reader.query(plan)["count"] == limit
    assert loads == [f"s{i}" for i in range(16)]
    monkeypatch.setattr(attached, "MAX_ATTACHED_NOTES", 16)
    reader.query_seconds = 12
    assert reader.query(plan)["count"] == 16


@pytest.mark.parametrize("commit", [False, True])
def test_concurrent_append_survives_detach_commit_or_rollback(
    meeting, open_as, monkeypatch, commit
):
    owner, path, marker = meeting
    owner.attach(path, "team", lambda _: None)
    sync = os.fsync
    log = owner.receipts_path.stat()
    protected = []

    def append(fd):
        if os.path.samestat(os.fstat(fd), log):
            session = {"id": "second", "speakers": [], "date": "2026-02-02", "utterances": []}
            storage.append_session(path, session, [], Vocab())
            protected.append(attached.attached_name(path, home=path.parent / "other"))
            if not commit:
                raise OSError("receipt flush failed")
        sync(fd)

    monkeypatch.setattr(os, "fsync", append)
    if commit:
        owner.detach("team")
    else:
        with pytest.raises(StorageError):
            owner.detach("team")
    reader = open_as(caller=PERSON)
    assert protected == ["team"]
    assert marker.exists() == bool(reader.list_attached()) == (not commit)
    assert receipt_ops(reader) == (["attach", "detach"] if commit else ["attach"])
    assert b'session id="second"' in path.read_bytes()


@pytest.mark.parametrize("fault", ["directory-close", "unlock"])
def test_attachment_receipt_commit_survives_cleanup_error(meeting, open_as, monkeypatch, fault):
    owner, path, marker = meeting
    remove, unlock = receipt_log.remove_file, _platform.unlock
    lock = owner.receipts_path.with_suffix(".jsonl.lock")

    def late_close(target, **kwargs):
        remove(target, **kwargs)
        if target.name == "generation.json":
            raise OSError("directory close failed")

    def late_unlock(fd):
        unlock(fd)
        if lock.exists() and os.path.samestat(os.fstat(fd), lock.stat()):
            raise OSError("receipt unlock failed")

    with monkeypatch.context() as patch:
        if fault == "directory-close":
            patch.setattr(receipt_log, "remove_file", late_close)
        else:
            patch.setattr(_platform, "unlock", late_unlock)
        with pytest.raises(StorageError):
            owner.attach(path, "team", lambda _: None)
    reader = open_as(caller=PERSON)
    assert receipt_ops(reader) == ["attach"]
    assert [row["name"] for row in reader.list_attached()] == ["team"]
    assert marker.exists()


@pytest.mark.parametrize("operation", ["attach", "detach"])
def test_registry_replays_committed_change_once(meeting, open_as, monkeypatch, operation):
    owner, path, marker = meeting
    if operation == "detach":
        owner.attach(path, "team", lambda _: None)
    write = attached.write_index

    def offline(home, key, rows, **kwargs):
        if key == "attached":
            raise StorageError("registry offline")
        write(home, key, rows, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(attached, "write_index", offline)
        with pytest.raises(StorageError, match="registry offline"):
            if operation == "attach":
                owner.attach(path, "team", lambda _: None)
            else:
                owner.detach("team")
    assert attached.attached_name(path, home=path.parent / "other") == "team"
    fresh = open_as(caller=PERSON)
    expected = operation == "attach"
    assert bool(fresh.list_attached()) == marker.exists() == expected
    assert bool(open_as().recall("Meet")["notes"]) == expected
    assert receipt_ops(owner) == (["attach"] if expected else ["attach", "detach"]) + ["recall"]
    assert not (owner.home / "attached.pending.json").exists()


def test_stale_rollback_preserves_another_homes_marker(meeting, demo, monkeypatch):
    from memoket_kite.agent import AgentMemory

    owner, path, marker = meeting
    remove = attached.remove_file

    def keep_pending(target):
        if target.name == "attached.pending.json":
            raise StorageError("journal cleanup unavailable")
        remove(target)

    with monkeypatch.context() as patch:
        patch.setattr(owner, "_record", fail_receipt)
        patch.setattr(attached, "remove_file", keep_pending)
        with pytest.raises(StorageError):
            owner.attach(path, "team", lambda _: None)
    assert not marker.exists()
    home = path.parent / "second-home"
    second = AgentMemory(
        home / "memory" / "agents.sqlite3", home=home, project=demo, caller=PERSON, interactive=True
    )
    second.attach(path, "team", lambda _: None)
    assert not owner.list_attached()
    assert attached.attached_name(path, home=owner.home) == "team"
