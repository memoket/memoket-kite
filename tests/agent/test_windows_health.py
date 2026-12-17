"""Windows memory checks for interrupted writes and mixed-case names."""

from __future__ import annotations

import os
import sqlite3
from contextlib import closing
from pathlib import Path

import pytest

from memoket_kite import StorageError, _durable, _platform
from memoket_kite.agent import NoteInput
from memoket_kite.agent.storage import receipt_log
from memoket_kite.agent.storage.accounts import index as access_index
from memoket_kite.agent.storage.files import KEPT_COPY
from memoket_kite.agent.storage.maintenance.health import check_memory
from memoket_kite.agent.storage.maintenance.recovery import repair_memory
from memoket_kite.agent.storage.store import MemoryFile
from tests.fake_windows import FAKES, LOOSE, MOUNT_POINT, simulated, windows_environment

pytestmark = pytest.mark.usefixtures("verify_windows_teardown")

LINE = b'{"op":"recall","at":"2026-12-03T02:00:00Z"}\n'


@FAKES
@pytest.mark.parametrize("snapshot", [False, True])
def test_missing_database_reports_exposed_wal_folder_and_snapshots(
    memory_file, monkeypatch, snapshot
):
    file = MemoryFile(memory_file, own_folder=True)
    with simulated(monkeypatch) as fake:
        file.sidecar.prepare()
        wal = Path(f"{memory_file}-wal")
        with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("CREATE TABLE notes (text)")
            db.execute("INSERT INTO notes VALUES ('Beacon uses port 7070.')")
            content = wal.read_bytes()
            assert b"Beacon uses port 7070." in content
        memory_file.unlink()
        wal.write_bytes(content)
        exposed = [wal, memory_file.parent]
        if snapshot:
            _durable.private_directory(file.sidecar.snapshots)
            version = file.sidecar.snapshots / "000001.sqlite3"
            version.write_bytes(b"copy")
            exposed.append(version)
        for each in exposed:
            fake.set_rules(each, LOOSE)
        with monkeypatch.context() as fault:
            fault.setattr(sqlite3, "connect", lambda *a, **kw: pytest.fail("opened the database"))
            report = check_memory(memory_file)
            assert report["exists"] is False
            assert any(
                f"the folder {memory_file.parent} needs" in line for line in report["problems"]
            )
            for each in exposed:
                assert any(str(each) in line for line in report["problems"])
            assert wal.read_bytes() == content
            assert not memory_file.exists()


@FAKES
@pytest.mark.parametrize("state", ["pending", "loose"])
def test_check_finds_exposed_snapshots_when_database_is_blocked(
    open_as, memory_file, monkeypatch, state
):
    with simulated(monkeypatch) as fake:
        open_as().remember([NoteInput("Beacon uses port 7070.")])
        file = MemoryFile(memory_file)
        version = file.sidecar.versions()[0]
        fake.set_rules(version, LOOSE)
        if state == "pending":
            (file.sidecar.directory / "recovery-abcdefgh.json").write_bytes(b"{}")
            expected = "Interrupted publication"
        else:
            fake.set_rules(memory_file, LOOSE)
            expected = f"{memory_file} can be read"
        with monkeypatch.context() as fault:
            fault.setattr(sqlite3, "connect", lambda *a, **kw: pytest.fail("opened the database"))
            report = check_memory(memory_file)
            assert any(expected in line for line in report["problems"])
            assert any(str(version) in line for line in report["problems"])


@FAKES
def test_check_counts_the_marked_receipt_generation_and_checks_its_files(
    open_as, memory_file, monkeypatch
):
    with simulated(monkeypatch) as fake:
        open_as().remember([NoteInput("Beacon uses port 7070.")])
        path = MemoryFile(memory_file).sidecar.receipts
        old = path.read_bytes()
        receipt_log._stage_generation(path, [LINE, LINE * 2])
        folder = receipt_log._merging(path)
        archive = receipt_log.archives(path)[-1]
        (folder / archive.name).rename(archive)
        loose = [
            folder,
            folder / "generation.json",
            folder / path.name,
            folder / "staging-abcdefgh.xml",
        ]
        loose[-1].write_bytes(b"partial copy")
        for each in loose:
            fake.set_rules(each, LOOSE)
        report = check_memory(memory_file)
        for each in loose:
            assert any(str(each) in line for line in report["problems"])
        assert any(f"the folder {folder} needs" in line for line in report["problems"])
        assert report["receipt_bytes"] == 3 * len(LINE)
        assert len(receipt_log.read(path)[0]) == 3
        assert path.read_bytes() == old
        assert repair_memory(memory_file)["tidied"]["rotation"]
        assert check_memory(memory_file)["problems"] == []


@FAKES
def test_check_counts_the_pending_rotation(open_as, memory_file, monkeypatch):
    with simulated(monkeypatch) as fake:
        open_as().remember([NoteInput("Beacon uses port 7070.")])
        path = MemoryFile(memory_file).sidecar.receipts
        rotating = receipt_log._rotating(path)
        path.rename(rotating)
        path.write_bytes(LINE)
        fake.set_rules(rotating, LOOSE)
        report = check_memory(memory_file)
        assert report["receipt_bytes"] == len(LINE) + rotating.stat().st_size
        assert any(str(rotating) in line for line in report["problems"])
        assert len(receipt_log.read(path)[0]) == 2


@FAKES
@pytest.mark.parametrize("name", ["lock", "receipts.jsonl.lock"])
def test_repair_counts_each_loose_lock_once(memory_file, monkeypatch, name):
    with simulated(monkeypatch) as fake:
        assert repair_memory(memory_file)["tidied"]["private"] == 0
        file = MemoryFile(memory_file)
        lock = file.sidecar.directory / name
        fake.set_rules(lock, LOOSE)
        salt = file.sidecar.directory / "salt"
        salt.write_bytes(b"s" * 32)
        fake.set_rules(salt, "D:AI(A;ID;FA;;;{user})")
        assert repair_memory(memory_file)["tidied"]["private"] == 1
        assert _platform.access_problem(lock) is None
        assert repair_memory(memory_file)["tidied"]["private"] == 0


@FAKES
def test_check_and_repair_cover_case_changed_salt_and_kept_copies(
    open_as, memory_file, monkeypatch
):
    with simulated(monkeypatch) as fake:
        open_as().remember([NoteInput("Beacon uses port 7070.")])
        file = MemoryFile(memory_file)
        if not _durable.folds_case(file.sidecar.directory):
            pytest.skip("needs a case-insensitive folder")
        kept = file.sidecar.directory / "damaged-20261203T020000Z-2.salt"
        kept.write_bytes(b"s" * 32)
        for each in (file.sidecar.directory / "salt", file.sidecar.versions()[0], kept):
            each.rename(each.with_name("temp")).rename(each.with_name(each.name.swapcase()))
            fake.set_rules(each, LOOSE)
            assert any(str(each) in line for line in check_memory(memory_file)["problems"])
            assert repair_memory(memory_file)["tidied"]["private"] == 1
            assert _platform.access_problem(each) is None
        assert check_memory(memory_file)["problems"] == []


def test_forget_erases_mixed_case_snapshots_and_kept_copies(open_as, memory_file, monkeypatch):
    with windows_environment(monkeypatch):
        memory = open_as()
        (stored,) = memory.remember([NoteInput("Beacon uses port 7070.")])["stored"]
        file = MemoryFile(memory_file)
        if not _durable.folds_case(file.sidecar.snapshots):
            pytest.skip("needs a case-insensitive folder")
        version = file.sidecar.versions()[0]
        changed = version.rename(version.with_name("temp")).rename(version.with_suffix(".SQLITE3"))
        kept = file.sidecar.directory / "REPLACED-20261203t020000z.TAR.GZ"
        kept.write_bytes(changed.read_bytes())
        assert b"Beacon uses port 7070." in kept.read_bytes()
        assert file.sidecar.versions() == [version]
        assert _durable.list_managed(file.sidecar.directory, KEPT_COPY) == [
            "replaced-20261203T020000Z.tar.gz"
        ]
        assert memory.forget([stored["id"]])["forgot"]
        assert not kept.exists()
        for copy in file.sidecar.snapshots.iterdir():
            assert b"Beacon uses port 7070." not in copy.read_bytes()


@FAKES
def test_preflight_rejects_a_busy_mixed_case_copy(memory_file, monkeypatch):
    with simulated(monkeypatch) as fake:
        file = MemoryFile(memory_file, own_folder=True)
        file.sidecar.prepare()
        if not _durable.folds_case(file.sidecar.directory):
            pytest.skip("needs a case-insensitive folder")
        kept = file.sidecar.directory / "DAMAGED-20261203t020000z.XML"
        kept.write_bytes(b"kept")
        fake.busy.add(str(kept.with_name("damaged-20261203T020000Z.xml")))
        monkeypatch.setattr(_platform.time, "sleep", lambda delay: None)
        with pytest.raises(StorageError, match="another program"):
            file.sidecar.check_copies(None)
        assert kept.read_bytes() == b"kept"


def test_windows_listing_skips_a_case_variant_that_names_a_distinct_file(tmp_path, monkeypatch):
    name = "damaged-20261203T020000Z.xml"
    other = name.upper()
    first, second = tmp_path / "one", tmp_path / "two"
    first.touch()
    second.touch()
    stats = {name: first.lstat(), other: second.lstat()}
    with monkeypatch.context() as patch:
        patch.setattr(os, "lstat", lambda path: stats[path.name])
        assert not list(_durable._windows_names(tmp_path, {other}, KEPT_COPY))
        assert list(_durable._windows_names(tmp_path, {other, name}, KEPT_COPY)) == [name]
        stats[other] = stats[name]
        assert list(_durable._windows_names(tmp_path, {other}, KEPT_COPY)) == [name]


@FAKES
def test_access_locks_and_journal_are_private_and_repairable(home, open_as, monkeypatch):
    with simulated(monkeypatch) as fake:
        open_as().remember([NoteInput("Beacon uses port 7070.")])
        journal = home / "grants.json.kite"
        with access_index.locked_index(home, "grants"), access_index.locked_index(home, "secrets"):
            _durable.private_directory(journal)
            access_index.write_index(journal, "pending", [])
        files = [home / "grants.json.lock", home / "secrets.json.lock", journal / "pending.json"]
        staged = journal / "staging-abcdefgh.xml"
        staged.write_bytes(b"partial")
        files.append(staged)
        folders = [home, journal]
        for entry in [*folders, *files]:
            assert _platform.access_problem(entry, folder=entry in folders) is None
        assert fake.dacl(journal / "pending.json") == f"D:P(A;;FA;;;{fake.user})"
        for entry in [*folders, *files]:
            fake.set_rules(entry, LOOSE)
        problems = check_memory(home=home)["problems"]
        for entry in [*folders, *files]:
            assert any(f"{entry} " in problem for problem in problems)
        repair_memory(home=home)
        assert check_memory(home=home)["problems"] == []
        for entry in [*folders, *files]:
            assert _platform.access_problem(entry, folder=entry in folders) is None


@FAKES
def test_access_repair_rejects_redirected_grant_journal(home, open_as, monkeypatch):
    with simulated(monkeypatch) as fake:
        open_as().remember([NoteInput("Beacon uses port 7070.")])
        journal = home / "grants.json.kite"
        journal.mkdir()
        pending = journal / "pending.json"
        pending.write_bytes(b"untouched")
        fake.set_rules(pending, LOOSE)
        fake.links[str(journal)] = MOUNT_POINT
        assert any(str(journal) in p for p in check_memory(home=home)["problems"])
        with pytest.raises(StorageError, match="link or junction"):
            repair_memory(home=home)
        assert pending.read_bytes() == b"untouched"
        assert _platform.access_problem(pending) is not None
