"""Conversation memory writes lock, re-read, stage in the sidecar folder and flush."""

from __future__ import annotations

import errno
import multiprocessing
import os
import pickle
import stat
import sys
import threading
import xml.etree.ElementTree as ET
from pathlib import Path

import pytest

import memoket_kite.memory as memory_module
from memoket_kite import Memory, StorageError, storage
from memoket_kite import _durable as durable
from memoket_kite import _platform as platform
from memoket_kite.core.algebra import Store
from memoket_kite.research import Codebook, CodebookLoadError

ROOT = Path(__file__).resolve().parents[2]
DEMO = ROOT / "examples" / "data" / "demo_codebook.xml"
FIXTURES = sorted((ROOT / "tests" / "fixtures" / "corpus" / "codebooks").rglob("*.xml"))
POSIX = pytest.mark.skipif(sys.platform == "win32", reason="POSIX locks and file modes")


def fake_extract(vocab, session, model, include_facets):
    """One fact per session that uses an existing topic, as extraction would."""
    vocab.touch_topic("activities", session["id"], "2026-07")
    return [
        {
            "content": f"Fact of {session['id']}.",
            "kind": "other",
            "who": "alice",
            "t": "",
            "conf": "high",
            "topics": ["activities"],
            "entities": (),
            "src": [f"{session['id']}L1"],
        }
    ]


def _offline(monkeypatch, extract=fake_extract) -> None:
    monkeypatch.setattr(memory_module, "ensure_configured", lambda model: None)
    monkeypatch.setattr(memory_module, "extract_facts", extract)


def _remember(memory: Memory, session_id: str) -> None:
    memory.remember([("alice", f"Message {session_id}.")], session_id=session_id, date="2026-07-29")


def _sessions(path: Path) -> set[str]:
    store, _ = Store.load([str(path)])
    return set(store.units)


@pytest.fixture
def memory_path(tmp_path) -> Path:
    path = tmp_path / "memory.xml"
    path.write_bytes(DEMO.read_bytes())
    return path


def _write_sessions(path: str, tag: str, count: int, start) -> None:
    """Exit 0 only if every remember() call returned success."""
    memory_module.ensure_configured = lambda model: None
    memory_module.extract_facts = fake_extract
    start.wait(timeout=60)
    for number in range(count):
        _remember(Memory.load(path, model="test:model"), f"{tag}{number}")


def test_writers_in_several_processes_each_keep_every_session(memory_path):
    context = multiprocessing.get_context("spawn")
    start = context.Barrier(3)
    writers = [
        context.Process(target=_write_sessions, args=(str(memory_path), tag, 4, start))
        for tag in "abc"
    ]
    try:
        for process in writers:
            process.start()
        for process in writers:
            process.join(timeout=120)
            assert process.exitcode == 0
    finally:
        for process in writers:
            if process.is_alive():
                process.kill()
                process.join()
    written = {f"{tag}{number}" for tag in "abc" for number in range(4)}
    assert written <= _sessions(memory_path)
    _, vocab = Store.load([str(memory_path)])
    assert written <= set(vocab.topics["activities"].usage)
    assert sorted(p.name for p in memory_path.parent.iterdir()) == ["memory.xml", "memory.xml.kite"]
    assert [p.name for p in durable.sidecar_folder(memory_path).iterdir()] == ["lock"]


def test_a_writer_loaded_before_another_wrote_keeps_that_session_and_its_topic_uses(
    memory_path, monkeypatch
):
    _offline(monkeypatch)
    first = Memory.load(memory_path, model="test:model")
    second = Memory.load(memory_path, model="test:model")
    _remember(first, "first")
    _remember(second, "second")
    assert {"first", "second"} <= _sessions(memory_path)
    _, vocab = Store.load([str(memory_path)])
    assert {"first", "second"} <= set(vocab.topics["activities"].usage)


def test_a_changed_vocabulary_is_a_retryable_conflict_that_writes_nothing(memory_path, monkeypatch):
    def proposing(vocab, session, model, include_facets):
        vocab.propose_topic(f"topic_{session['id']}", "activities", session["id"], "2026-07")
        return fake_extract(vocab, session, model, include_facets)

    _offline(monkeypatch, proposing)
    first = Memory.load(memory_path, model="test:model")
    second = Memory.load(memory_path, model="test:model")
    _remember(first, "first")
    before = memory_path.read_bytes()
    with pytest.raises(storage.VocabularyConflict, match="changed since it was loaded") as error:
        _remember(second, "second")
    assert isinstance(error.value, StorageError)
    assert memory_path.read_bytes() == before
    _remember(second, "second")  # the conflict reloaded the memory, so a retry succeeds
    _, vocab = Store.load([str(memory_path)])
    assert {"topic_first", "topic_second"} <= set(vocab.topics)
    assert {"first", "second"} <= _sessions(memory_path)


@POSIX
def test_the_lock_is_held_from_the_read_to_the_replace(memory_path, monkeypatch):
    import fcntl

    _offline(monkeypatch)
    seen = []
    verify = storage._verify_loadable

    def checking(staged):
        with (durable.sidecar_folder(memory_path) / "lock").open("r+b") as lock:
            with pytest.raises(BlockingIOError):
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        seen.append(staged.parent)
        verify(staged)

    monkeypatch.setattr(storage, "_verify_loadable", checking)
    _remember(Memory.load(memory_path), "locked")
    assert seen == [durable.sidecar_folder(memory_path)]


def test_the_staged_copy_and_its_folder_are_flushed_before_success(memory_path, monkeypatch):
    _offline(monkeypatch)
    flushed, folders = [], []
    real_fsync, real_folder = os.fsync, durable.fsync_directory
    monkeypatch.setattr(durable.os, "fsync", lambda fd: flushed.append(fd) or real_fsync(fd))
    monkeypatch.setattr(
        durable, "fsync_directory", lambda path: folders.append(path) or real_folder(path)
    )
    _remember(Memory.load(memory_path), "durable")
    assert flushed
    assert memory_path.parent in folders


def test_an_unflushed_folder_is_reported_with_the_session_on_disk(memory_path, monkeypatch):
    _offline(monkeypatch)
    _remember(Memory.load(memory_path), "first")  # creates the sidecar folder
    real_folder = durable.fsync_directory

    def failing(path):
        if path == memory_path.parent:
            raise OSError("flush failed")
        real_folder(path)

    monkeypatch.setattr(durable, "fsync_directory", failing)
    with pytest.raises(StorageError, match="'unflushed' was written.*could not be flushed"):
        _remember(Memory.load(memory_path), "unflushed")
    assert "unflushed" in _sessions(memory_path)


def test_a_staged_copy_left_by_a_killed_writer_is_removed_by_the_next_write(
    memory_path, monkeypatch
):
    _offline(monkeypatch)
    sidecar = durable.sidecar_folder(memory_path)
    sidecar.mkdir()
    left = sidecar / "staging-k1ll3d00.xml"
    left.write_text("<codebook>a full copy of the memory</codebook>", "utf-8")
    _remember(Memory.load(memory_path), "after")
    assert not left.exists()
    assert sorted(p.name for p in memory_path.parent.iterdir()) == ["memory.xml", "memory.xml.kite"]


@POSIX
def test_removing_a_staged_copy_is_flushed_before_the_write_replaces_the_file(
    memory_path, monkeypatch
):
    _offline(monkeypatch)
    sidecar = durable.sidecar_folder(memory_path)
    sidecar.mkdir()
    (sidecar / "staging-k1ll3d00.xml").write_text("<codebook>a full copy</codebook>", "utf-8")
    events: list[tuple[str, Path]] = []
    real_fsync, real_replace = os.fsync, platform.replace

    def flushing(descriptor):
        if os.path.samestat(os.fstat(descriptor), sidecar.stat()):
            events.append(("flush", sidecar))
        real_fsync(descriptor)

    def replacing(source, target):
        events.append(("replace", Path(target)))
        real_replace(source, target)

    monkeypatch.setattr(os, "fsync", flushing)
    monkeypatch.setattr(platform, "replace", replacing)
    _remember(Memory.load(memory_path), "after")
    assert events.index(("flush", sidecar)) < events.index(("replace", memory_path))


@POSIX
def test_a_sidecar_that_cannot_be_flushed_after_cleanup_stops_the_write(memory_path, monkeypatch):
    _offline(monkeypatch)
    sidecar = durable.sidecar_folder(memory_path)
    sidecar.mkdir()
    (sidecar / "staging-k1ll3d00.xml").write_text("<codebook>a full copy</codebook>", "utf-8")
    before = memory_path.read_bytes()
    real_fsync = os.fsync

    def failing(descriptor):
        if os.path.samestat(os.fstat(descriptor), sidecar.stat()):
            raise OSError(errno.EIO, "flush failed")
        real_fsync(descriptor)

    monkeypatch.setattr(os, "fsync", failing)
    with pytest.raises(StorageError, match="cannot flush the folder"):
        _remember(Memory.load(memory_path), "refused")
    assert memory_path.read_bytes() == before


def test_a_failed_write_leaves_the_file_and_no_staged_copy(memory_path, monkeypatch):
    _offline(monkeypatch)
    before = memory_path.read_bytes()
    monkeypatch.setattr(
        storage,
        "_verify_loadable",
        lambda staged: (_ for _ in ()).throw(StorageError("unreadable on purpose")),
    )
    with pytest.raises(StorageError, match="unreadable on purpose"):
        _remember(Memory.load(memory_path), "doomed")
    assert memory_path.read_bytes() == before
    assert [p.name for p in durable.sidecar_folder(memory_path).iterdir()] == ["lock"]


@POSIX
def test_the_written_file_keeps_its_mode(memory_path, monkeypatch):
    _offline(monkeypatch)
    memory_path.chmod(0o640)
    _remember(Memory.load(memory_path), "mode")
    assert stat.S_IMODE(memory_path.stat().st_mode) == 0o640


@POSIX
def test_the_staged_copy_takes_its_mode_before_it_is_flushed(memory_path, monkeypatch):
    _offline(monkeypatch)
    memory_path.chmod(0o644)
    modes = []
    real_fsync = os.fsync

    def recording(descriptor):
        status = os.fstat(descriptor)
        if stat.S_ISREG(status.st_mode):
            modes.append(stat.S_IMODE(status.st_mode))
        real_fsync(descriptor)

    monkeypatch.setattr(durable.os, "fsync", recording)
    _remember(Memory.load(memory_path), "flushed")
    assert modes == [0o644]


@POSIX
@pytest.mark.parametrize(
    ("failure", "message"),
    [("refused", "Operation not permitted"), ("ignored", "did not take the mode 644")],
)
def test_a_staged_copy_that_does_not_take_the_mode_leaves_the_file_unchanged(
    memory_path, monkeypatch, failure, message
):
    _offline(monkeypatch)
    memory_path.chmod(0o644)
    _remember(Memory.load(memory_path), "first")
    before = memory_path.read_bytes()
    setting = durable.change_mode

    def failing(descriptor, path, mode):
        if not Path(path).name.startswith("staging-"):
            return setting(descriptor, path, mode)
        if failure == "refused":
            raise PermissionError(errno.EPERM, "Operation not permitted", str(path))

    monkeypatch.setattr(durable, "change_mode", failing)
    with pytest.raises(StorageError, match=message):
        _remember(Memory.load(memory_path), "refused")
    assert memory_path.read_bytes() == before
    assert stat.S_IMODE(memory_path.stat().st_mode) == 0o644
    assert [p.name for p in durable.sidecar_folder(memory_path).iterdir()] == ["lock"]


@POSIX
def test_a_sidecar_that_does_not_take_its_mode_stops_the_write(memory_path, monkeypatch):
    _offline(monkeypatch)
    memory_path.chmod(0o664)
    before = memory_path.read_bytes()
    setting = os.fchmod

    def ignoring(descriptor, mode):
        if not stat.S_ISDIR(os.fstat(descriptor).st_mode):
            setting(descriptor, mode)

    monkeypatch.setattr(os, "fchmod", ignoring)
    with pytest.raises(StorageError, match="did not take the mode 770"):
        _remember(Memory.load(memory_path), "refused")
    assert memory_path.read_bytes() == before


def test_a_file_whose_permissions_cannot_be_read_is_left_unchanged(memory_path, monkeypatch):
    _offline(monkeypatch)
    memory = Memory.load(memory_path, model="test:model")
    before = memory_path.read_bytes()

    def unreadable(path):
        raise PermissionError(errno.EACCES, "Permission denied", str(path))

    monkeypatch.setattr(storage, "_access", unreadable)
    with pytest.raises(StorageError, match="Permission denied"):
        _remember(memory, "refused")
    assert memory_path.read_bytes() == before


@POSIX
@pytest.mark.parametrize(
    ("mode", "folder", "lock"),
    [(0o644, 0o700, 0o600), (0o664, 0o770, 0o660), (0o666, 0o777, 0o666)],
    ids=["0644", "0664", "0666"],
)
def test_the_sidecar_lets_every_account_that_can_write_the_file_take_the_lock(
    memory_path, monkeypatch, mode, folder, lock
):
    _offline(monkeypatch)
    memory_path.chmod(mode)
    _remember(Memory.load(memory_path), "shared")
    sidecar = durable.sidecar_folder(memory_path)
    assert stat.S_IMODE(sidecar.stat().st_mode) == folder
    assert stat.S_IMODE((sidecar / "lock").stat().st_mode) == lock


@POSIX
def test_a_sidecar_another_account_owns_is_used_without_changing_its_mode(memory_path, monkeypatch):
    _offline(monkeypatch)
    memory_path.chmod(0o664)
    _remember(Memory.load(memory_path), "first")  # creates the sidecar and its lock
    sidecar = durable.sidecar_folder(memory_path)
    real_chmod = os.chmod

    def foreign_chmod(path, mode, *args, **kwargs):
        if Path(path) in (sidecar, sidecar / "lock"):
            raise PermissionError(1, "Operation not permitted", str(path))
        return real_chmod(path, mode, *args, **kwargs)

    monkeypatch.setattr(os, "getuid", lambda: sidecar.stat().st_uid + 1)
    monkeypatch.setattr(os, "chmod", foreign_chmod)
    _remember(Memory.load(memory_path), "second")
    assert {"first", "second"} <= _sessions(memory_path)


def _accounts(monkeypatch, *, owners: dict, members=()) -> None:
    """Report the owners of the memory file and of its folder, and the file group's members."""
    access = storage._access

    def reported(path):
        mode, group, owner = access(path)
        return mode, group, owners["file" if Path(path).name == "memory.xml" else "folder"]

    monkeypatch.setattr(storage, "_access", reported)
    monkeypatch.setattr(storage, "_in_group", lambda account, group: account in members)


@POSIX
@pytest.mark.parametrize("trusted", ["folder owner", "group member"])
def test_two_accounts_sharing_a_memory_write_it_in_any_order(memory_path, monkeypatch, trusted):
    """Each write hands the file to its writer; the sidecar stays with the account that made it."""
    _offline(monkeypatch)
    memory_path.chmod(0o664)
    first = os.getuid()  # makes the sidecar and its lock
    second = first + 1
    owners = {"file": first, "folder": first if trusted == "folder owner" else first + 2}
    _accounts(
        monkeypatch, owners=owners, members={first, second} if trusted == "group member" else ()
    )
    for number, writer in enumerate([first, second, second, first, second]):
        monkeypatch.setattr(os, "getuid", lambda writer=writer: writer)
        _remember(Memory.load(memory_path), f"turn{number}")
        owners["file"] = writer
    assert {f"turn{number}" for number in range(5)} <= _sessions(memory_path)


@POSIX
def test_a_sidecar_or_lock_of_an_account_neither_writing_nor_owning_the_file_is_refused(
    memory_path, monkeypatch
):
    _offline(monkeypatch)
    memory_path.chmod(0o664)
    _remember(Memory.load(memory_path), "first")  # the folder and lock belong to this account
    sidecar = durable.sidecar_folder(memory_path)
    mine = sidecar.stat().st_uid
    before = memory_path.read_bytes()
    monkeypatch.setattr(os, "getuid", lambda: mine + 1)  # another account writes
    # The file and its folder belong to a third account, and this one left the file's group.
    _accounts(monkeypatch, owners={"file": mine + 2, "folder": mine + 2})
    with pytest.raises(StorageError, match="belongs to another account"):
        _remember(Memory.load(memory_path), "refused")
    assert memory_path.read_bytes() == before
    with pytest.raises(durable.UnsafeLocation, match="belongs to another account"):
        with durable.exclusive_lock(sidecar / "lock", 0o660, repair=False):
            pass
    with durable.exclusive_lock(sidecar / "lock", 0o660, repair=False, owners=(mine,)):
        pass


@POSIX
@pytest.mark.parametrize("opening", ["others", "another group"])
def test_a_sidecar_another_account_keeps_open_to_more_accounts_than_the_file_is_refused(
    memory_path, monkeypatch, opening
):
    _offline(monkeypatch)
    memory_path.chmod(0o664)
    _remember(Memory.load(memory_path), "first")
    sidecar = durable.sidecar_folder(memory_path)
    mine = sidecar.stat().st_uid
    if opening == "others":
        sidecar.chmod(0o777)
    else:
        other = next((group for group in os.getgroups() if group != sidecar.stat().st_gid), None)
        if other is None:
            pytest.skip("this account belongs to one group only")
        os.chown(sidecar, -1, other)
        sidecar.chmod(0o770)
    kept = sidecar.stat()
    before = memory_path.read_bytes()
    monkeypatch.setattr(os, "getuid", lambda: mine + 1)  # a member of the file's group writes
    with pytest.raises(StorageError, match="lets more accounts change it"):
        _remember(Memory.load(memory_path), "refused")
    assert memory_path.read_bytes() == before
    assert (sidecar.stat().st_mode, sidecar.stat().st_gid) == (kept.st_mode, kept.st_gid)
    assert durable.list_managed(sidecar) == []


def test_a_write_records_the_codebook_format(memory_path, monkeypatch):
    _offline(monkeypatch)
    assert ET.parse(memory_path).getroot().get("format") is None
    _remember(Memory.load(memory_path), "formatted")
    assert ET.parse(memory_path).getroot().get("format") == "1"
    assert "formatted" in _sessions(memory_path)


@pytest.mark.parametrize(
    ("value", "message"),
    [("2", "newer version of KITE"), ("x1", "unreadable codebook format")],
)
def test_a_codebook_this_version_cannot_read_is_refused_everywhere(
    memory_path, monkeypatch, value, message
):
    _offline(monkeypatch)
    memory = Memory.load(memory_path, model="test:model")
    root = ET.parse(memory_path)
    root.getroot().set("format", value)
    root.write(memory_path, encoding="utf-8", xml_declaration=True)
    before = memory_path.read_bytes()
    with pytest.raises(StorageError, match=message):
        Memory.load(memory_path)
    with pytest.raises(CodebookLoadError, match=message):
        Codebook.load(memory_path)
    with pytest.raises(StorageError, match=message):
        _remember(memory, "refused")
    assert memory_path.read_bytes() == before


@pytest.mark.parametrize("path", [DEMO, *FIXTURES], ids=lambda path: path.name)
def test_shipped_codebooks_without_a_format_load_unchanged(path):
    assert ET.parse(path).getroot().get("format") is None
    store, _ = Store.load([str(path)])
    assert store.units


def test_threads_sharing_one_memory_never_drop_each_others_vocabulary(memory_path, monkeypatch):
    other_wrote = threading.Event()

    def extract(vocab, session, model, include_facets):
        if session["id"] == "slow":
            other_wrote.wait(10)  # extraction runs while the other thread writes
            return fake_extract(vocab, session, model, include_facets)
        vocab.propose_topic("topic_fast", "activities", session["id"], "2026-07")
        facts = fake_extract(vocab, session, model, include_facets)
        facts[0]["topics"] = ["topic_fast"]
        return facts

    _offline(monkeypatch, extract)
    memory = Memory.load(memory_path, model="test:model")
    errors: dict[str, Exception] = {}

    def write(session_id: str) -> None:
        try:
            _remember(memory, session_id)
        except Exception as error:  # noqa: BLE001 - the test reports what each thread saw
            errors[session_id] = error
        finally:
            if session_id == "fast":
                other_wrote.set()

    slow = threading.Thread(target=write, args=("slow",))
    slow.start()
    write("fast")
    slow.join(30)
    assert set(errors) == {"slow"} and isinstance(errors["slow"], storage.VocabularyConflict)
    Store.load([str(memory_path)], strict=True)
    _remember(memory, "slow")  # the conflict reloaded the shared memory
    _, vocab = Store.load([str(memory_path)], strict=True)
    assert "topic_fast" in vocab.topics and {"fast", "slow"} <= _sessions(memory_path)


def test_a_write_removes_only_the_staged_copies_kite_names(memory_path, monkeypatch):
    _offline(monkeypatch)
    sidecar = durable.sidecar_folder(memory_path)
    sidecar.mkdir()
    kept = ["staging-notes.txt", "staging-abc.xml", "staging-abc-defg.xml", "notes.xml"]
    for name in kept:
        (sidecar / name).write_text("someone's file", "utf-8")
    upper = sidecar / "staging-ABCDEFGH.xml"
    upper.write_text("case variant", "utf-8")
    if sys.platform != "win32" or not (sidecar / upper.name.lower()).exists():
        kept.append(upper.name)
    (sidecar / "staging-f0lder00.xml").mkdir()
    _remember(Memory.load(memory_path), "after")
    assert sorted(p.name for p in sidecar.iterdir()) == sorted(
        [*kept, "lock", "staging-f0lder00.xml"]
    )


@pytest.mark.parametrize("failure", [PermissionError, FileNotFoundError])
def test_a_sidecar_that_cannot_be_listed_stops_the_write(memory_path, monkeypatch, failure):
    _offline(monkeypatch)
    sidecar = durable.sidecar_folder(memory_path)
    sidecar.mkdir()
    left = sidecar / "staging-k1ll3d00.xml"
    left.write_text("<codebook>a full copy of the memory</codebook>", "utf-8")
    before = memory_path.read_bytes()
    listing = os.scandir

    def refused(path="."):
        status = os.fstat(path) if isinstance(path, int) else os.stat(path)
        if os.path.samestat(status, sidecar.stat()):
            raise failure(13, "The listing failed", str(path))
        return listing(path)

    monkeypatch.setattr(os, "scandir", refused)
    with pytest.raises(StorageError, match="cannot list the folder"):
        _remember(Memory.load(memory_path), "refused")
    assert memory_path.read_bytes() == before and left.exists()


@POSIX
def test_a_sidecar_or_lock_that_is_a_link_is_refused(memory_path, tmp_path, monkeypatch):
    _offline(monkeypatch)
    memory_path.chmod(0o664)
    private = tmp_path / "private.txt"
    private.write_text("someone's file", "utf-8")
    private.chmod(0o600)
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    (elsewhere / "staging-abcdefgh.xml").write_text("someone's file", "utf-8")
    sidecar = durable.sidecar_folder(memory_path)
    before = memory_path.read_bytes()
    sidecar.symlink_to(elsewhere, target_is_directory=True)
    with pytest.raises(StorageError, match="link or junction"):
        _remember(Memory.load(memory_path), "folder")
    sidecar.unlink()
    sidecar.mkdir()
    (sidecar / "lock").symlink_to(private)
    with pytest.raises(StorageError, match="link or junction"):
        _remember(Memory.load(memory_path), "lock")
    assert memory_path.read_bytes() == before
    assert (elsewhere / "staging-abcdefgh.xml").exists()
    assert stat.S_IMODE(private.stat().st_mode) == 0o600


@POSIX
def test_a_lock_with_another_name_keeps_its_mode(memory_path, tmp_path, monkeypatch):
    _offline(monkeypatch)
    memory_path.chmod(0o664)
    private = tmp_path / "private.txt"
    private.write_text("someone's file", "utf-8")
    private.chmod(0o600)
    sidecar = durable.sidecar_folder(memory_path)
    sidecar.mkdir()
    os.link(private, sidecar / "lock")
    _remember(Memory.load(memory_path), "linked")
    assert stat.S_IMODE(private.stat().st_mode) == 0o600
    assert "linked" in _sessions(memory_path)


@POSIX
def test_a_path_through_a_folder_link_and_dot_dot_writes_the_file_it_loaded(tmp_path, monkeypatch):
    _offline(monkeypatch)
    team, work = tmp_path / "team", tmp_path / "work"
    (team / "sub").mkdir(parents=True)
    work.mkdir()
    for folder in (team, work):
        (folder / "memory.xml").write_bytes(DEMO.read_bytes())
    (work / "link").symlink_to(team / "sub", target_is_directory=True)
    unrelated = (work / "memory.xml").read_bytes()
    _remember(Memory.load(work / "link" / ".." / "memory.xml", model="test:model"), "linked")
    assert "linked" in _sessions(team / "memory.xml")
    assert (work / "memory.xml").read_bytes() == unrelated
    assert not durable.sidecar_folder(work / "memory.xml").exists()
    with pytest.raises(StorageError, match="session_id already exists"):
        storage.append_session(
            work / "link" / ".." / "memory.xml",
            {"id": "linked", "speakers": ["alice"]},
            [],
            Store.load([str(team / "memory.xml")])[1],
        )
    assert (work / "memory.xml").read_bytes() == unrelated


def test_a_loaded_memory_can_be_pickled_and_written_from_the_copy(memory_path, monkeypatch):
    _offline(monkeypatch)
    copied = pickle.loads(pickle.dumps(Memory.load(memory_path, model="test:model")))
    _remember(copied, "copied")
    assert "copied" in _sessions(memory_path)


@POSIX
def test_a_write_through_a_symlink_updates_the_file_it_leads_to(memory_path, tmp_path, monkeypatch):
    _offline(monkeypatch)
    alias = tmp_path / "alias" / "memory.xml"
    alias.parent.mkdir()
    alias.symlink_to(memory_path)
    _remember(Memory.load(memory_path), "canonical")
    _remember(Memory.load(alias), "alias")
    assert alias.is_symlink() and {"canonical", "alias"} <= _sessions(memory_path)
    assert not durable.sidecar_folder(alias).exists()
    assert sorted(p.name for p in memory_path.parent.iterdir()) == [
        "alias",
        "memory.xml",
        "memory.xml.kite",
    ]


@POSIX
def test_a_group_folder_keeps_its_set_group_id_bit(tmp_path):
    folder = tmp_path / "memory.xml.kite"
    folder.mkdir()
    folder.chmod(0o2770)
    if not folder.stat().st_mode & stat.S_ISGID:
        pytest.skip("this file system does not keep the set-group-ID bit")
    durable.managed_directory(folder, 0o770, repair=False)
    assert stat.S_IMODE(folder.stat().st_mode) == 0o2770
    durable.managed_directory(folder, 0o700, repair=False)
    assert stat.S_IMODE(folder.stat().st_mode) == 0o700


def _other_group(path: Path) -> int:
    groups = [group for group in os.getgroups() if group != path.stat().st_gid]
    if not groups:
        pytest.skip("this account belongs to one group only")
    return groups[0]


@POSIX
def test_the_written_file_keeps_a_group_that_may_read_it(memory_path, monkeypatch):
    _offline(monkeypatch)
    memory_path.chmod(0o660)
    group = _other_group(memory_path)
    os.chown(memory_path, -1, group)
    _remember(Memory.load(memory_path), "grouped")
    assert memory_path.stat().st_gid == group
    assert stat.S_IMODE(memory_path.stat().st_mode) == 0o660
    assert (durable.sidecar_folder(memory_path) / "lock").stat().st_gid == group


def _refuse_groups(monkeypatch) -> None:
    def refused(descriptor, uid, gid):
        raise PermissionError(errno.EPERM, "Operation not permitted")

    monkeypatch.setattr(os, "fchown", refused)


@POSIX
def test_a_file_whose_group_cannot_be_kept_is_left_unchanged(memory_path, monkeypatch):
    _offline(monkeypatch)
    memory_path.chmod(0o660)
    os.chown(memory_path, -1, _other_group(memory_path))
    before = memory_path.read_bytes()
    sidecar = durable.sidecar_folder(memory_path)
    _refuse_groups(monkeypatch)
    for mode in (0o660, 0o664):  # 0664: the group may write where everyone else may only read
        memory_path.chmod(mode)
        with pytest.raises(StorageError, match="cannot be given the group"):
            _remember(Memory.load(memory_path), "refused")
        assert memory_path.read_bytes() == before
        # The new folder stays closed to the group it would have been opened to.
        assert stat.S_IMODE(sidecar.stat().st_mode) == 0o700 and list(sidecar.iterdir()) == []
    # A group with the same access as everyone else need not be kept.
    for mode, session in ((0o644, "shared"), (0o600, "private")):
        memory_path.chmod(mode)
        _remember(Memory.load(memory_path), session)
        assert session in _sessions(memory_path)
        assert stat.S_IMODE(memory_path.stat().st_mode) == mode


@POSIX
def test_a_staged_copy_whose_group_cannot_be_given_is_refused_before_it_is_written(
    tmp_path, monkeypatch
):
    staging = tmp_path / "memory.xml.kite"
    staging.mkdir()
    target = tmp_path / "memory.xml"
    target.write_bytes(DEMO.read_bytes())
    _refuse_groups(monkeypatch)
    with pytest.raises(PermissionError, match="cannot be given the group"):
        durable.replace_durably(
            target,
            ET.parse(target),
            staging=staging,
            check=lambda staged: None,
            mode=0o660,
            group=_other_group(staging),
        )
    assert target.read_bytes() == DEMO.read_bytes() and list(staging.iterdir()) == []


@POSIX
def test_a_read_only_leftover_on_windows_is_made_writable_and_removed(tmp_path, monkeypatch):
    folder = tmp_path / "memory.xml.kite"
    folder.mkdir()
    left = folder / "staging-k1ll3d00.xml"
    left.write_text("<codebook/>", "utf-8")
    removing, changed = os.unlink, []

    def unlink(path, *args, **kwargs):
        if not changed:
            raise PermissionError(errno.EACCES, "Access is denied", str(path))
        return removing(path, *args, **kwargs)

    monkeypatch.setattr(platform, "read_only", lambda status: True)
    monkeypatch.setattr(os, "unlink", unlink)
    monkeypatch.setattr(os, "chmod", lambda path, mode: changed.append((Path(path), mode)))
    durable.remove_staged(folder)
    assert not left.exists() and changed == [(left, stat.S_IREAD | stat.S_IWRITE)]


def test_a_read_only_target_on_windows_is_refused_before_staging(memory_path, monkeypatch):
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(platform, "read_only", lambda status: True)
    sidecar = durable.sidecar_folder(memory_path)
    sidecar.mkdir()
    with pytest.raises(PermissionError, match="read-only"):
        durable.replace_durably(
            memory_path, ET.parse(memory_path), staging=sidecar, check=lambda staged: None
        )
    assert list(sidecar.iterdir()) == []


def _sharing_violation() -> PermissionError:
    error = PermissionError(errno.EACCES, "The process cannot access the file")
    error.winerror = 32
    return error


def test_a_replace_on_windows_waits_for_a_reader_to_close_the_file(tmp_path, monkeypatch):
    source, target = tmp_path / "staged.xml", tmp_path / "memory.xml"
    source.write_text("new", "utf-8")
    target.write_text("old", "utf-8")
    replacing, blocked, pauses = os.replace, [_sharing_violation(), _sharing_violation()], []

    def replace(src, dst):
        if blocked:
            raise blocked.pop()
        replacing(src, dst)

    if os.name != "nt":
        monkeypatch.setattr(platform, "_reparse", lambda path: False)
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(os, "replace", replace)
    monkeypatch.setattr(platform.time, "sleep", pauses.append)
    platform.replace(source, target)
    assert target.read_text("utf-8") == "new" and len(pauses) == 2


def test_a_replace_on_windows_gives_up_after_about_a_second(tmp_path, monkeypatch):
    pauses: list[float] = []
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(os, "replace", lambda src, dst: (_ for _ in ()).throw(_sharing_violation()))
    monkeypatch.setattr(platform.time, "sleep", pauses.append)
    with pytest.raises(PermissionError):
        platform.replace(tmp_path / "a", tmp_path / "b")
    assert 0.5 < sum(pauses) < 2
    monkeypatch.setattr(sys, "platform", "linux")
    pauses.clear()
    with pytest.raises(PermissionError):
        platform.replace(tmp_path / "a", tmp_path / "b")
    assert pauses == []
