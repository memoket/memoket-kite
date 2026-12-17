"""Windows publication failures and recovery."""

from __future__ import annotations

import io
import json
import os
import sqlite3
import threading
from contextlib import closing
from pathlib import Path

import pytest

from memoket_kite import StorageError
from memoket_kite import _durable as durable
from memoket_kite import _platform as platform
from memoket_kite.agent.storage import database as sql
from memoket_kite.agent.storage.store import MemoryFile
from tests.fake_windows import (
    FAKES,
    USER,
    access_denied,
    sharing_violation,
    windows_environment,
)

pytestmark = pytest.mark.usefixtures("verify_windows_teardown")

HEADERS = {
    "-wal": bytes.fromhex("377f0682"),
    "-shm": bytes(32),
    "-journal": bytes.fromhex("d9d505f920a163d7"),
}


@pytest.fixture
def windows(tmp_path, monkeypatch):
    with windows_environment(monkeypatch) as fake:
        file = MemoryFile(tmp_path / "demo.sqlite3", own_folder=True, home=tmp_path)
        file.sidecar.prepare()
        yield file, fake


@pytest.mark.parametrize("existing", [False, True])
@pytest.mark.parametrize("suffix", ["", *HEADERS])
@FAKES
def test_publication_preserves_an_intervening_file(windows, monkeypatch, existing, suffix):
    file, fake = windows
    if existing:
        file.path.write_bytes(b"damaged")
    wal = Path(f"{file.path}-wal")
    wal.write_bytes(HEADERS["-wal"])
    target = Path(f"{file.path}{suffix}")
    if suffix and existing:
        target.write_bytes(HEADERS[suffix])
    fake.busy.add(str(wal))

    def save(_):
        fake.busy.remove(str(wal))
        if target.exists():
            target.rename(target.with_name("old"))
        target.write_bytes(b"concurrent save")
        fake.read_only.add(str(target))

    monkeypatch.setattr(platform.time, "sleep", save)
    with pytest.raises(StorageError, match="changed during publication"):
        file._publish(file.sidecar.stage(b"new"), existing=existing)
    assert target.read_bytes() == b"concurrent save"
    assert not fake.named("make_writable")
    if target != wal:
        assert wal.read_bytes() == HEADERS["-wal"]


def test_first_publication_never_replaces_a_late_creator(windows, monkeypatch):
    file, _ = windows
    rename = os.rename

    def create(source, target):
        target.write_bytes(b"other writer")
        rename(source, target)

    with monkeypatch.context() as fault:
        fault.setattr(os, "rename", create)
        with pytest.raises(FileExistsError):
            file._publish(file.sidecar.stage(b"new"), existing=False)
        assert file.path.read_bytes() == b"other writer"


def test_swap_during_retirement_restores_moved_siblings(windows, monkeypatch):
    file, _ = windows
    wal, shm = sql.files(file.path)[1:3]
    wal.write_bytes(HEADERS["-wal"])
    shm.write_bytes(HEADERS["-shm"])
    rename = os.rename

    def block(source, target):
        if source == shm:
            raise sharing_violation()
        rename(source, target)

    with monkeypatch.context() as fault:
        fault.setattr(os, "rename", block)
        fault.setattr(platform.time, "sleep", lambda _: file.path.write_bytes(b"late"))
        with pytest.raises(StorageError, match="changed during publication"):
            file._publish(file.sidecar.stage(b"new"), existing=False)
        assert file.path.read_bytes() == b"late"
        assert wal.read_bytes() == HEADERS["-wal"]
        assert shm.read_bytes() == HEADERS["-shm"]
        file.sidecar.check_recovery()


def test_failed_rollback_keeps_the_wal_and_stops_later_cleanup(windows, monkeypatch):
    file, _ = windows
    file.path.write_bytes(b"damaged")
    wal = Path(f"{file.path}-wal")
    source = file.path.with_name("source")
    with closing(sqlite3.connect(source, isolation_level=None)) as db:
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("CREATE TABLE entries(note TEXT)")
        db.execute("INSERT INTO entries VALUES ('last surviving note')")
        data = Path(f"{source}-wal").read_bytes()
    assert b"last surviving note" in data
    wal.write_bytes(data)
    rename = os.rename

    def blocked(source, target):
        if target in (file.path, wal):
            raise sharing_violation()
        if source == wal:
            (record,) = file.sidecar.directory.glob("recovery-*.json")
            assert json.loads(record.read_bytes())["originals"] == {target.name: str(wal)}
        rename(source, target)

    with monkeypatch.context() as patch:
        patch.setattr(os, "replace", blocked)
        patch.setattr(os, "rename", blocked)
        patch.setattr(platform.time, "sleep", lambda _: None)
        with pytest.raises(StorageError, match="restore .*displaced-.* to .*demo.sqlite3-wal"):
            file._publish(file.sidecar.stage(b"new"), existing=True)
    (saved,) = file.sidecar.directory.glob("displaced-*.bak")
    scratch = file.sidecar.stage(b"temporary")
    with pytest.raises(StorageError, match="Interrupted publication"):
        with file.edit():
            pytest.fail("a writer must stop before cleanup")
    assert scratch.exists()
    file.sidecar.remove_staged()
    assert saved.read_bytes() == data
    assert file.path.read_bytes() == b"damaged"
    assert not wal.exists()


@pytest.mark.parametrize("suffix", HEADERS)
@FAKES
def test_header_open_retries_sharing_only(windows, monkeypatch, suffix):
    file, fake = windows
    path = Path(f"{file.path}{suffix}")
    path.write_bytes(HEADERS[suffix])
    create = fake.kernel32.CreateFileW
    waits = []

    def blocked(name, access, *args):
        if name == str(path) and access & platform.GENERIC_READ and not waits:
            return fake._fail(32)
        return create(name, access, *args)

    monkeypatch.setattr(fake.kernel32, "CreateFileW", blocked)
    monkeypatch.setattr(platform.time, "sleep", waits.append)
    file._publish(file.sidecar.stage(b"new"), existing=False)
    assert waits == [0.01] and not path.exists()
    assert file.path.read_bytes() == b"new"
    assert not list(file.sidecar.directory.iterdir())


@pytest.mark.parametrize("suffix", HEADERS)
@FAKES
def test_empty_read_only_sibling_blocks_publication(windows, suffix):
    file, fake = windows
    path = Path(f"{file.path}{suffix}")
    path.touch()
    fake.read_only.add(str(path))
    with pytest.raises(StorageError, match=f"{suffix} is read-only"):
        file._publish(file.sidecar.stage(b"new"), existing=False)
    assert path.read_bytes() == b"" and not file.path.exists()
    assert not fake.named("make_writable")


@pytest.mark.parametrize("code,attempts", [(33, 1), (32, 7), (5, 7)])
@FAKES
def test_read_only_unlink_uses_one_budget(windows, monkeypatch, code, attempts):
    file, fake = windows
    target = file.sidecar.stage(b"data")
    fake.read_only.add(str(target))
    calls, waits = [], []

    def refuse(path):
        calls.append(path)
        if code == 5 and len(calls) == 1:
            raise access_denied(path)
        raise platform.windows_error(32 if code == 5 else code, path)

    monkeypatch.setattr(os, "unlink", refuse)
    monkeypatch.setattr(platform.time, "sleep", waits.append)
    with pytest.raises(StorageError):
        durable.remove_file(target)
    assert len(calls) == attempts and sum(waits) <= 0.79
    assert len(fake.named("make_writable")) == len(fake.named("make_read_only")) == (code == 5)
    assert str(target) in fake.read_only and target.read_bytes() == b"data"


@FAKES
def test_directory_repair_uses_initial_rights_and_null_acl_needs_no_sddl(windows, monkeypatch):
    file, fake = windows
    root = file.path.parent
    fake.set_rules(root, "D:NO_ACCESS_CONTROL")
    convert = fake.advapi32.ConvertSecurityDescriptorToStringSecurityDescriptorW

    def convert_non_null(*args):
        assert "NO_ACCESS_CONTROL" not in fake.dacl(root)
        return convert(*args)

    monkeypatch.setattr(
        fake.advapi32, "ConvertSecurityDescriptorToStringSecurityDescriptorW", convert_non_null
    )
    fake.calls.clear()
    assert platform.access_problem(root, folder=True)
    durable.private_directory(root)
    reads, repair = [c for c in fake.named("CreateFileW") if c[2] & platform.READ_CONTROL]
    assert not reads[2] & platform.WRITE_DAC
    assert repair[2] == platform.FILE_READ_ATTRIBUTES | platform.READ_CONTROL | platform.WRITE_DAC
    assert repair[5] == platform.FILE_FLAG_BACKUP_SEMANTICS | platform.FILE_FLAG_OPEN_REPARSE_POINT
    assert not fake.named("ReOpenFile") and len(fake.named("SetSecurityInfo")) == 1
    assert platform.access_problem(root, folder=True) is None
    assert not fake.handles


@FAKES
def test_share_checks_work_in_both_directions_and_close_releases_them(windows, monkeypatch):
    file, fake = windows
    path = file.sidecar.stage(b"data")
    monkeypatch.setattr(platform.time, "sleep", lambda _: None)
    fd = durable.open_regular(path)
    try:
        assert platform.in_use(path)
        assert (
            fake.kernel32.CreateFileW(str(path), 0, 0, None, 3, 0, None) == platform.INVALID_HANDLE
        )
        assert fake.error == 32
        assert fake.kernel32.ReOpenFile(fd, platform.WRITE_DAC, 7, 0) == platform.INVALID_HANDLE
        assert fake.error == 5
    finally:
        os.close(fd)
    assert not platform.in_use(path)
    assert not fake.handles


@pytest.mark.parametrize(
    "reader",
    [
        pytest.param(lambda path: open(path, "rb"), id="open"),
        pytest.param(lambda path: io.open(path, "rb"), id="io.open"),
        pytest.param(lambda path: os.fdopen(os.open(path, os.O_RDONLY), "rb"), id="os.open"),
    ],
)
def test_python_readers_deny_delete_until_close(windows, monkeypatch, reader):
    file, _ = windows
    target = file.sidecar.stage(b"old")
    replacement = file.sidecar.stage(b"new")
    monkeypatch.setattr(platform.time, "sleep", lambda _: None)
    with reader(target):
        assert platform.in_use(target)
        with pytest.raises(PermissionError):
            os.replace(replacement, target)
    assert not platform.in_use(target)
    os.replace(replacement, target)
    assert target.read_bytes() == b"new"


@FAKES
def test_hidden_reparse_tag_stops_removal_and_replacement(windows, monkeypatch):
    file, fake = windows
    path = file.sidecar.stage(b"preserved")
    original = os.lstat(path)
    fake.links[str(path)] = 0x9000601A
    assert platform.is_link(os.lstat(path)) and platform.is_link_at(path)
    lookup = os.lstat
    with monkeypatch.context() as fault:
        fault.setattr(os, "lstat", lambda p, **kw: original if p == path else lookup(p, **kw))
        assert platform.is_link_at(path)
        with pytest.raises(StorageError, match="reparse"):
            durable.remove_file(path)
        with pytest.raises(OSError, match="link or junction"):
            platform.replace(file.sidecar.stage(b"other"), path)
        assert path.read_bytes() == b"preserved"


@FAKES
def test_inheritance_depends_on_entry_type_and_creation_time(windows):
    file, fake = windows
    root = file.path.parent
    fake.set_rules(root, "D:P(A;CI;FA;;;{user})")
    child = root / "child"
    child.mkdir()
    leaf = root / "leaf"
    leaf.write_bytes(b"created under CI only")
    with closing(sqlite3.connect(file.path)) as db:
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("CREATE TABLE log(value)")
        fake.set_rules(root, "D:P(A;OICI;FA;;;{user})")
        assert fake.dacl(child) == f"D:AI(A;CIID;FA;;;{USER})"
        assert fake.dacl(leaf) == "D:AI"
        for path in sql.files(file.path)[:3]:
            assert fake.dacl(path) == "D:AI"
            assert platform.access_problem(path)


def test_busy_backup_stops_before_the_watchdog_releases_the_lock(windows, monkeypatch):
    file, _ = windows
    staged = file.sidecar.stage(b"")
    monkeypatch.setattr(sql, "BUSY_MS", 60)
    with (
        closing(sqlite3.connect(":memory:")) as source,
        closing(sqlite3.connect(staged, isolation_level=None, check_same_thread=False)) as holder,
    ):
        source.execute("CREATE TABLE demo(note)")
        holder.execute("PRAGMA journal_mode=WAL")
        holder.execute("BEGIN IMMEDIATE")
        watchdog = threading.Timer(3, holder.rollback)
        watchdog.start()
        try:
            with pytest.raises(StorageError, match="timed out waiting"):
                sql.backup(source, staged)
            assert holder.in_transaction
        finally:
            watchdog.cancel()
            watchdog.join()
        holder.rollback()
        sql.backup(source, staged)


def test_failed_validation_releases_the_cursor_while_the_error_is_retained(windows, demo):
    from memoket_kite.agent import AgentMemory, Caller, NoteInput

    file, _ = windows
    memory = AgentMemory(file.path, caller=Caller.agent("codex"), project=demo, home=file.home)
    memory.remember([NoteInput("Check lighthouse equipment.")])
    with closing(sqlite3.connect(file.path, isolation_level=None)) as db:
        db.execute("UPDATE notes SET classes=CAST('private' AS BLOB)")
    retained = []
    for number in range(2):
        with pytest.raises(StorageError, match="previous file is unchanged") as failure:
            memory.remember([NoteInput(f"Additional note {number}.")])
        retained.append(failure.value)
        if os.name == "nt":
            assert not platform.in_use(file.path)
        else:
            assert not Path(f"{file.path}-wal").exists()


@pytest.mark.parametrize("blocked", ["publish", "cleanup"])
def test_one_record_covers_displaced_xml_and_wal(windows, monkeypatch, blocked):
    file, _ = windows
    wal = sql.files(file.path)[1]
    wal.write_bytes(HEADERS["-wal"])
    file.legacy.write_bytes(b"damaged xml")
    staged = file.sidecar.stage(b"new")
    replacement = staged.stat()
    rename, unlink = os.rename, os.unlink

    def move(source, target):
        if blocked == "publish" and target == file.path:
            raise sharing_violation()
        rename(source, target)

    def remove(path):
        if blocked == "cleanup" and path.name.startswith("displaced-"):
            raise sharing_violation()
        unlink(path)

    with monkeypatch.context() as fault:
        fault.setattr(os, "rename", move)
        fault.setattr(os, "unlink", remove)
        fault.setattr(platform.time, "sleep", lambda _: None)
        if blocked == "publish":
            with pytest.raises(PermissionError):
                file._publish(staged, existing=False, retire_legacy=True)
            assert not file.path.exists()
            assert (
                file.legacy.read_bytes() == b"damaged xml" and wal.read_bytes() == HEADERS["-wal"]
            )
            file.sidecar.check_recovery()
        else:
            file._publish(staged, existing=False, retire_legacy=True)
            assert file.path.read_bytes() == b"new"
            (record,) = file.sidecar.directory.glob("published-*.json")
            plan = json.loads(record.read_bytes())
            assert plan["replacement"]["file_id"] == replacement.st_ino
            assert set(plan["originals"].values()) == {str(wal), str(file.legacy)}
            assert all((file.sidecar.directory / name).exists() for name in plan["originals"])
            with pytest.raises(StorageError, match="published-"):
                with file.locked():
                    pytest.fail("cleanup must be resolved first")


@FAKES
def test_byte_lock_is_specific_to_an_independent_handle_and_offset(windows):
    import ctypes

    file, fake = windows
    path = file.sidecar.stage(b"")
    first = durable.open_regular(path)
    second = durable.open_regular(path)
    try:
        platform.lock(first)
        where = platform.OVERLAPPED()
        flags = platform.LOCKFILE_EXCLUSIVE_LOCK | 1
        assert not fake.LockFileEx(second, flags, 0, 1, 0, ctypes.byref(where))
        assert fake.error == 33
        where.Offset = 1
        assert fake.LockFileEx(second, flags, 0, 1, 0, ctypes.byref(where))
        assert fake.UnlockFileEx(second, 0, 1, 0, ctypes.byref(where))
        platform.unlock(first)
    finally:
        os.close(first)
        os.close(second)


@FAKES
def test_empty_sibling_owned_by_another_user_blocks_publication(windows):
    from tests.fake_windows import LOOSE, OTHER

    file, fake = windows
    path = sql.files(file.path)[1]
    path.touch()
    fake.set_rules(path, LOOSE, owner=OTHER)
    with pytest.raises(StorageError, match="wal belongs to another account"):
        file._publish(file.sidecar.stage(b"new"), existing=False)
    assert not file.path.exists() and path.read_bytes() == b""
    assert not fake.named("make_writable")
