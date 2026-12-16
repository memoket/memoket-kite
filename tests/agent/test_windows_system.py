"""Native Windows permissions, locks and cleanup."""

from __future__ import annotations

import multiprocessing
import stat
import subprocess
import sys
from pathlib import Path

import pytest

from memoket_kite import StorageError, _durable, _platform
from memoket_kite.agent import NoteInput
from memoket_kite.agent.storage import receipt_log
from memoket_kite.agent.storage.maintenance.health import check_memory
from memoket_kite.agent.storage.maintenance.recovery import export_memory, repair_memory
from memoket_kite.agent.storage.store import MemoryFile

pytestmark = pytest.mark.skipif(sys.platform != "win32", reason="requires native Windows file APIs")


def test_private_acl_inheritance_and_repair(open_as, memory_file, tmp_path, home, observer):
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    file = MemoryFile(memory_file)
    exports = tmp_path / "exports"
    exports.mkdir()
    subprocess.run(["icacls.exe", str(exports), "/grant", "*S-1-1-0:(OI)(CI)R"], check=True)
    archive = exports / "O'Brien & 100% ^ 记忆.tar.gz"
    export_memory(archive, memory_file, home)
    assert _platform.access_problem(archive) is None
    with observer(memory_file):
        for path in memory_file.parent.rglob("*"):
            assert _platform.access_problem(path, folder=path.is_dir()) is None, path
        for suffix in ("-wal", "-shm"):
            assert Path(f"{memory_file}{suffix}").exists()
    for path in [
        memory_file,
        file.sidecar.receipts,
        file.sidecar.snapshots,
        file.sidecar.versions()[0],
        memory_file.parent,
    ]:
        subprocess.run(["icacls.exe", str(path), "/grant", "*S-1-1-0:R"], check=True)
        assert any(str(path) in problem for problem in check_memory(memory_file)["problems"])
        repair_memory(memory_file)
        assert check_memory(memory_file)["problems"] == []
        assert _platform.access_problem(path, folder=path.is_dir()) is None
    child = memory_file.parent / "new-child"
    child.mkdir()
    inherited = child / "file.txt"
    inherited.write_bytes(b"test")
    assert _platform.access_problem(inherited) is None


def test_real_junction_and_pinned_directory(tmp_path):
    folder = tmp_path / "outside"
    folder.mkdir()
    saved = folder / "staging-abcdef12.xml"
    saved.write_bytes(b"untouched")
    with _durable._open_folder(folder, folder.lstat()):
        with pytest.raises(PermissionError):
            folder.rename(tmp_path / "renamed")
    subprocess.run(
        ["cmd.exe", "/d", "/c", "mklink", "/J", "junction", "outside"], cwd=tmp_path, check=True
    )
    junction = tmp_path / "junction"
    try:
        assert _platform.is_link_at(junction)
        with pytest.raises(StorageError, match="link or junction"):
            _durable.remove_staged(junction)
        assert saved.read_bytes() == b"untouched"
    finally:
        junction.rmdir()


def test_windows_read_only_and_delete_sharing(tmp_path):
    name = tmp_path / "staging-abcdef12.xml"
    name.write_bytes(b"old")
    name.chmod(stat.S_IREAD)
    _durable.remove_staged(tmp_path)
    assert not name.exists()
    name.write_bytes(b"kept")
    with name.open("rb"):
        assert _platform.in_use(name)
        with pytest.raises(StorageError, match="another program"):
            _durable.remove_file(name)
        assert name.read_bytes() == b"kept"
    _durable.remove_file(name)
    assert not name.exists()


def test_receipt_reader_can_hold_live_log_across_rotation(tmp_path):
    log = tmp_path / "receipts.jsonl"
    lines = [{"op": "recall", "at": f"2026-12-01T08:00:0{i}Z"} for i in range(3)]
    receipt_log.append_record(log, lines[0])
    with log.open("rb"):
        receipt_log.append_record(log, lines[1], rotate_at=1)
        assert receipt_log.read(log) == (lines[:2], False)
    receipt_log.append_record(log, lines[2], rotate_at=1)
    assert receipt_log.read(log) == (lines, False)
    assert log.with_name("receipts.1.jsonl").exists()


@pytest.mark.parametrize("suffix", ["", "-wal", "-shm", "-journal"])
@pytest.mark.usefixtures("private_parent")
def test_held_database_family_refuses_replacement_before_moving_any_file(tmp_path, suffix):
    path = tmp_path / "agents.sqlite3"
    file = MemoryFile(path)
    file.sidecar.prepare()
    originals = {
        path: b"damaged",
        Path(f"{path}-wal"): bytes.fromhex("377f0682") + b"wal",
        Path(f"{path}-shm"): bytes(32),
        Path(f"{path}-journal"): bytes.fromhex("d9d505f920a163d7"),
    }
    for name, data in originals.items():
        name.write_bytes(data)
    staged = file.sidecar.stage(b"replacement")
    with Path(f"{path}{suffix}").open("rb"):
        with pytest.raises(StorageError, match="open in another program"):
            file._publish(staged, existing=True)
    assert {name: name.read_bytes() for name in originals} == originals
    file._publish(staged, existing=True)
    assert path.read_bytes() == b"replacement"
    assert all(not name.exists() for name in originals if name != path)


def _take_lock(path, started, acquired, release):
    started.set()
    with _durable.exclusive_lock(path):
        acquired.set()
        release.wait(30)


def test_kernel_releases_the_lock_after_process_exit(tmp_path):
    ctx = multiprocessing.get_context("spawn")
    lock = tmp_path / "lock"
    release = ctx.Event()
    first, waiting, second = ctx.Event(), ctx.Event(), ctx.Event()
    owner = ctx.Process(target=_take_lock, args=(lock, ctx.Event(), first, ctx.Event()))
    waiter = ctx.Process(target=_take_lock, args=(lock, waiting, second, release))
    try:
        owner.start()
        assert first.wait(15)
        waiter.start()
        assert waiting.wait(15) and not second.wait(0.25)
        owner.terminate()
        owner.join(timeout=10)
        assert second.wait(15)
        release.set()
        waiter.join(timeout=10)
        assert waiter.exitcode == 0
    finally:
        for process in (owner, waiter):
            if process.is_alive():
                process.kill()
                process.join(timeout=10)


def test_repair_of_an_existing_directory_and_a_null_dacl(tmp_path):
    import os

    _durable.private_directory(tmp_path)
    assert _platform.access_problem(tmp_path, folder=True) is None
    path = tmp_path / "empty"
    path.touch()
    descriptor = _platform.open_file(path, os.O_RDONLY, repair=True)
    try:
        what = _platform.DACL_SECURITY_INFORMATION | _platform.PROTECTED_DACL_SECURITY_INFORMATION
        code = _platform._windows_api().advapi32.SetSecurityInfo(
            _platform._handle(descriptor), _platform.SE_FILE_OBJECT, what, None, None, None, None
        )
        assert code == 0
        assert _platform.access_problem(path)
        assert _platform.protect(descriptor)
    finally:
        os.close(descriptor)
    assert _platform.access_problem(path) is None
