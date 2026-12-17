"""Windows memory databases, receipts and exports."""

from __future__ import annotations

import errno
import os
import sys
from pathlib import Path

import pytest

from memoket_kite import StorageError
from memoket_kite import _durable as durable
from memoket_kite import _platform as platform
from memoket_kite.agent import NoteInput
from memoket_kite.agent.storage import database as sql
from memoket_kite.agent.storage import files as memory_files
from memoket_kite.agent.storage import receipt_log
from memoket_kite.agent.storage.erasure import salt as salts
from memoket_kite.agent.storage.erasure.salt import read_salt
from memoket_kite.agent.storage.maintenance.health import check_memory
from memoket_kite.agent.storage.maintenance.recovery import export_memory, repair_memory
from memoket_kite.agent.storage.store import MemoryFile
from tests.fake_windows import (
    FAKES,
    OWN,
    OWN_FOLDER,
    USER,
    access_denied,
    sharing_violation,
    simulated,
)

pytestmark = pytest.mark.usefixtures("verify_windows_teardown")


def test_receipts_are_written_and_read_as_bytes(tmp_path):
    log = tmp_path / "receipts.jsonl"
    records = [{"at": f"2026-12-0{day}T08:00:00Z", "op": "recall"} for day in (1, 2, 3)]
    for record in records:
        receipt_log.append_record(log, record)
    receipt_log.append_record(log, records[1], once=True)
    data = log.read_bytes()
    assert b"\r" not in data and data.count(b"\n") == 3
    assert receipt_log.read(log) == (records, False)


@FAKES
def test_receipt_logs_open_in_binary_mode_with_private_access(tmp_path, monkeypatch):
    log = tmp_path / "receipts.jsonl"
    with simulated(monkeypatch) as fake:
        receipt_log.append_record(log, {"at": "2026-12-01T08:00:00Z", "op": "recall"})
        made = [call for call in fake.named("open_osfhandle") if call[2] & os.O_APPEND]
        assert made and all(call[2] & 0x8000 for call in made)  # O_BINARY
        assert fake.dacl(log) == OWN
        assert receipt_log.read(log)[0][0]["op"] == "recall"


@FAKES
def test_read_only_receipt_log_reports_remedy(tmp_path, monkeypatch):
    log = tmp_path / "receipts.jsonl"
    log.write_bytes(b"")
    with simulated(monkeypatch) as fake:
        fake.read_only.add(str(log))
        with pytest.raises(StorageError, match="is read-only. Clear the attribute"):
            receipt_log.append_record(log, {"at": "2026-12-01T08:00:00Z", "op": "recall"})


@FAKES
def test_rotation_resumes_after_a_reader_releases_an_archive(tmp_path, monkeypatch):
    log = tmp_path / "receipts.jsonl"
    replace = os.replace
    held = {"receipts.2.jsonl"}

    def append(number):
        record = {"at": "2026-12-01T08:00:00Z", "op": "recall", "agent": f"a{number}"}
        receipt_log.append_record(log, record, rotate_at=100)

    def renumber(source, target):
        if Path(target).name in held:
            raise sharing_violation(target)
        replace(source, target)

    def agents():
        return [record["agent"] for record in receipt_log.read(log)[0]]

    with simulated(monkeypatch):
        for number in range(1, 4):
            append(number)
        monkeypatch.setattr(os, "replace", renumber)
        monkeypatch.setattr(platform.time, "sleep", lambda pause: None)
        for number in range(4, 7):
            append(number)
        assert (tmp_path / "receipts.rotating.jsonl").exists()
        assert agents() == [f"a{number}" for number in range(1, 7)]
        held.clear()
        append(7)
        assert not (tmp_path / "receipts.rotating.jsonl").exists()
        assert agents() == [f"a{number}" for number in range(2, 8)]


def test_salt_bytes_round_trip(tmp_path):
    for number in range(16):
        path = tmp_path / f"salt-{number}"
        made = salts._new_salt(path)
        assert len(made) == salts.SALT_BYTES and read_salt(path) == made


@FAKES
def test_windows_salt_is_private_and_binary(tmp_path, monkeypatch):
    path = tmp_path / "salt"
    with simulated(monkeypatch) as fake:
        made = salts._new_salt(path)
        assert read_salt(path) == made and fake.dacl(path) == OWN
        ((_, _, crt), *_) = fake.named("open_osfhandle")
        assert crt & 0x8000


@FAKES
def test_forget_stops_before_removing_busy_copies(open_as, memory_file, monkeypatch):
    with simulated(monkeypatch) as fake:
        memory = open_as()
        for number in range(3):
            memory.remember([NoteInput(f"Beacon step {number} is documented.")])
        (entry,) = memory.remember([NoteInput("The zircon optics are retired.")])["stored"]
        file = MemoryFile(memory_file)
        versions = file.sidecar.versions()
        fake.busy.add(str(versions[-1]))
        with pytest.raises(StorageError, match="another program has it open"):
            memory.forget([entry["id"]])
        assert file.sidecar.versions() == versions
        assert [row["id"] for row in memory.recall("zircon")["notes"]] == [entry["id"]]
        fake.busy.clear()
        assert memory.forget([entry["id"]])["forgot"] == [entry["id"]]


@FAKES
def test_repair_rejects_a_busy_database(open_as, memory_file, monkeypatch):
    with simulated(monkeypatch) as fake:
        open_as().remember([NoteInput("Beacon uses port 7070.")])
        memory_file.write_bytes(b"not a database" * 10)
        fake.busy.add(str(memory_file))
        with pytest.raises(StorageError, match="is open in another program"):
            repair_memory(memory_file)
        assert memory_file.read_bytes() == b"not a database" * 10
        fake.busy.clear()
        assert repair_memory(memory_file)["state"] == "restored"


@FAKES
def test_migration_rejects_ambiguous_backup_names(open_as, memory_file, monkeypatch):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    with simulated(monkeypatch) as fake:
        fake.set_rules(memory_file.parent, OWN_FOLDER)
        for name in ("C:x.migrated-20261206T093000Z", "a.migrated-20261206T093000Z. "):
            with sql.connection(memory_file, write=True) as db:
                db.execute(
                    "INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)",
                    (memory_files.MIGRATION_BACKUP, name),
                )
                db.execute("COMMIT")
            assert MemoryFile(memory_file).sidecar.migration_backup() is None


@pytest.mark.parametrize(
    "path,uri",
    [
        ("C:\\Users\\José\\kite memory\\100%\\agents.sqlite3",
         "file:///C:/Users/Jos%C3%A9/kite%20memory/100%25/agents.sqlite3"),
        ("\\\\?\\C:\\kite\\agents.sqlite3", "file:///C:/kite/agents.sqlite3"),
        ("C:\\a#b?c\\agents.sqlite3", "file:///C:/a%23b%3Fc/agents.sqlite3"),
    ],
)  # fmt: skip
def test_sqlite_uri_encodes_windows_paths(monkeypatch, path, uri):
    monkeypatch.setattr(sys, "platform", "win32")
    assert sql._uri(Path(path)) == uri


@pytest.mark.parametrize("path", ["\\\\server\\share\\agents.sqlite3", "\\\\?\\UNC\\s\\x\\a.db"])
def test_sqlite_rejects_network_shares(monkeypatch, path):
    monkeypatch.setattr(sys, "platform", "win32")
    with pytest.raises(StorageError, match="network share.*local drive"):
        sql._uri(Path(path))


def test_sqlite_header_read_avoids_locked_ranges(tmp_path, monkeypatch):
    shm = tmp_path / "agents.sqlite3-shm"
    shm.write_bytes((3007000).to_bytes(4, sys.byteorder) + bytes(32 * 1024))
    asked, read = [], os.read
    monkeypatch.setattr(os, "read", lambda fd, size: asked.append(size) or read(fd, size))
    monkeypatch.setattr(sql, "open_regular", lambda path: os.open(path, os.O_RDONLY))
    monkeypatch.setattr(sys, "platform", "win32")
    assert sql._sqlite_made(shm, "-shm") is True
    assert sum(asked) == 8

    def locked(fd, size):
        error = PermissionError(errno.EACCES, "locked")
        error.winerror = platform.ERROR_LOCK_VIOLATION
        raise error

    monkeypatch.setattr(os, "read", locked)
    with pytest.raises(StorageError, match="cannot check"):
        sql._sqlite_made(shm, "-shm")


@FAKES
def test_writes_reject_shared_database_folders(tmp_path, monkeypatch, home, demo):
    from memoket_kite.agent import AgentMemory, Caller

    path = tmp_path / "shared" / "team.sqlite3"
    path.parent.mkdir()
    with simulated(monkeypatch) as fake:
        fake.set_rules(path.parent, "D:(A;OICI;FA;;;{user})(A;OICI;0x1200a9;;;BU)")
        memory = AgentMemory(path, caller=Caller.agent("codex"), project=demo, home=home)
        with pytest.raises(StorageError, match="needs an owner-only access rule"):
            memory.remember([NoteInput("Beacon uses port 7070.")])
        assert not list(path.parent.iterdir())
        fake.set_rules(path.parent, OWN_FOLDER)
        assert memory.remember([NoteInput("Beacon uses port 7070.")])["stored"]


@FAKES
def test_repair_restores_private_database_access(open_as, memory_file, monkeypatch):
    with simulated(monkeypatch) as fake:
        memory = open_as()
        memory.remember([NoteInput("Beacon uses port 7070.")])
        fake.set_rules(memory_file, "D:(A;;FA;;;{user})(A;;FR;;;BU)")
        with pytest.raises(
            StorageError, match="can be read by other accounts.*Run kite memory repair"
        ):
            memory.recall("beacon")
        report = check_memory(memory_file)
        assert any("can be read by other accounts" in line for line in report["problems"])
        assert repair_memory(memory_file)["tidied"]["private"] >= 1
        assert fake.dacl(memory_file) == OWN
        assert memory.recall("beacon")["notes"]
        assert check_memory(memory_file)["problems"] == []


@FAKES
def test_repair_preserves_read_only_files(open_as, memory_file, monkeypatch):
    with simulated(monkeypatch) as fake:
        open_as().remember([NoteInput("Beacon uses port 7070.")])
        log = memory_file.with_name("agents.xml.kite") / "receipts.jsonl"
        fake.read_only.add(str(log))
        report = check_memory(memory_file)
        assert f"{log} is read-only. Clear the attribute to allow changes" in report["problems"]
        repair_memory(memory_file)
        assert str(log) in fake.read_only and check_memory(memory_file)["problems"]


@FAKES
def test_memory_and_export_stay_private_after_forget(
    open_as, memory_file, home, tmp_path, monkeypatch
):
    with simulated(monkeypatch) as fake:
        memory = open_as()
        (stored,) = memory.remember([NoteInput("Beacon uses port 7070.")])["stored"]
        assert memory.recall("beacon")["notes"]
        assert memory.forget([stored["id"]])["forgot"]
        assert check_memory(memory_file)["problems"] == []
        sidecar = memory_file.with_name("agents.xml.kite")
        assert fake.dacl(memory_file.parent) == OWN_FOLDER
        for folder in (memory_file.parent, sidecar, sidecar / "snapshots"):
            assert platform.access_problem(folder, folder=True) is None, folder
        for path in (memory_file, sidecar / "salt", sidecar / "lock", sidecar / "receipts.jsonl"):
            assert platform.access_problem(path) is None, path
        export_memory(tmp_path / "out.tar.gz", memory_file, home)
        assert fake.dacl(tmp_path / "out.tar.gz") == OWN


@FAKES
@pytest.mark.parametrize("held", ["-wal", "-shm", "-journal", "target"])
def test_publication_restores_database_files_after_a_sharing_error(tmp_path, monkeypatch, held):
    path = tmp_path / "agents.sqlite3"
    file = MemoryFile(path, own_folder=True)
    originals = {
        path: b"damaged old database",
        Path(f"{path}-wal"): bytes.fromhex("377f0682") + b"wal",
        Path(f"{path}-shm"): bytes(32),
        Path(f"{path}-journal"): bytes.fromhex("d9d505f920a163d7"),
    }
    with simulated(monkeypatch):
        file.sidecar.prepare()
        for name, data in originals.items():
            name.write_bytes(data)
        staged = file.sidecar.stage(b"new")
        rename, replace = os.rename, os.replace
        pauses = []

        def move(source, target):
            if str(source) == str(path) + held:
                raise sharing_violation(source)
            rename(source, target)

        def publish(source, target):
            if held == "target" and target == path:
                raise access_denied(target)
            replace(source, target)

        with monkeypatch.context() as fault:
            fault.setattr(os, "rename", move)
            fault.setattr(os, "replace", publish)
            fault.setattr(platform.time, "sleep", pauses.append)
            with pytest.raises(PermissionError, match="another program"):
                file._publish(staged, existing=True)
            assert 0.5 < sum(pauses) < 2
            assert {name: name.read_bytes() for name in originals} == originals
            assert set(file.sidecar.directory.iterdir()) <= {staged}


@FAKES
def test_pending_rotation_cannot_lose_an_import_receipt(tmp_path, monkeypatch):
    path = tmp_path / "receipts.jsonl"
    record = {"at": "2026-12-04T10:00:00Z", "op": "import", "since": "2026-10-01T00:00:00Z"}
    live = {"at": "2026-12-04T10:00:01Z", "op": "recall"}
    replace = os.replace

    def held(source, target):
        if "rotating" in source.name:
            raise sharing_violation(source)
        replace(source, target)

    with simulated(monkeypatch):
        receipt_log.append_record(path, record)
        monkeypatch.setattr(platform.time, "sleep", lambda delay: None)
        monkeypatch.setattr(os, "replace", held)
        receipt_log.append_record(path, live, rotate_at=1)
        receipt_log.append_record(path, record, once=True)
        assert receipt_log.read(path) == ([record, live], False)
        with pytest.raises(StorageError, match="close other readers|Close other readers"):
            receipt_log.log_bytes(path)
        with pytest.raises(StorageError, match="Close other readers"):
            receipt_log.merge(path, [])
        monkeypatch.setattr(os, "replace", replace)
        assert len(receipt_log.log_bytes(path)) == 2
        assert receipt_log.read(path) == ([record, live], False)


@FAKES
def test_export_requires_private_permissions_before_writing(tmp_path, monkeypatch):
    from memoket_kite.agent.storage.maintenance.archive import _create_new

    with simulated(monkeypatch):
        monkeypatch.setattr(platform, "rules_of", lambda fd: f"O:{USER}D:(A;;FR;;;WD)")
        with pytest.raises(PermissionError, match="private file"):
            _create_new(tmp_path / "archive", b"never write this")
        assert not list(tmp_path.iterdir())


@FAKES
def test_writer_and_receipt_locks_require_separate_files(tmp_path, monkeypatch):
    lock = tmp_path / "lock"
    lock.write_bytes(b"")
    os.link(lock, tmp_path / "receipts.jsonl.lock")
    with simulated(monkeypatch) as fake:
        with pytest.raises(durable.UnsafeLocation, match="another hard link"):
            with durable.exclusive_lock(lock):
                pytest.fail("must refuse before waiting")
        assert not fake.named("LockFileEx")


@pytest.mark.parametrize("name", ["receipt:stream", "NUL.gz", "memory.tgz."])
def test_exports_reject_ambiguous_windows_names(tmp_path, monkeypatch, name):
    from memoket_kite.agent.storage.maintenance.archive import new_file

    monkeypatch.setattr(sys, "platform", "win32")
    with pytest.raises(StorageError, match="unambiguous Windows file name"):
        new_file(tmp_path / name)
