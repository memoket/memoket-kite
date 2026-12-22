"""Local permissions and keychain references share the memory database."""

import hashlib
import json
import os
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import asdict, replace
from datetime import datetime, timezone
from threading import Barrier

import pytest

from memoket_kite import StorageError, _platform
from memoket_kite.agent import NoteInput
from memoket_kite.agent.access import grants, keychain, secret_names
from memoket_kite.agent.storage import receipt_log
from memoket_kite.agent.storage.accounts import index as access_index
from memoket_kite.agent.storage.files import MemorySidecar
from memoket_kite.agent.storage.maintenance.health import check_memory
from memoket_kite.agent.storage.maintenance.recovery import repair_memory
from memoket_kite.agent.storage.store import MemoryFile
from tests.fake_windows import FAKES, LOOSE, assert_private, simulated

from .helpers import on_lock_contention, read_receipts

NOW = datetime(2026, 12, 5, 8, tzinfo=timezone.utc)
PRIVATE = "My dentist moved the visit to Friday."


@pytest.fixture
def legacy_entries(memory_file, demo):
    grant = grants.Grant(
        "g-123abc456def",
        "codex",
        ("health",),
        demo.id,
        demo.name,
        "2026-12-05T08:00:00Z",
        "2027-06-05T08:00:00Z",
        "ask",
    )
    secret = secret_names.SecretName(
        access_index.memory_id(memory_file.with_suffix(".xml")), "release", "missing", grant.granted
    )
    return grant, secret


@pytest.mark.parametrize("location", ["home", "beside"])
def test_access_index_migration_keeps_private_backups_and_receipts(
    memory_file, home, legacy_entries, open_as, location
):
    open_as("cursor").remember([NoteInput(PRIVATE)])
    grant, secret = legacy_entries
    folder = home if location == "home" else memory_file.parent
    files = {}
    for key, row in (("grants", grant.as_dict()), ("secrets", asdict(secret))):
        path = folder / f"{key}.json"
        files[path] = json.dumps({"version": 1, key: [row]}).encode()
        path.write_bytes(files[path])
        if os.name == "posix":
            path.chmod(0o644)

    start = Barrier(2)

    def read():
        start.wait()
        assert open_as().recall("dentist")["notes"][0]["rule"] == "kite.read.granted"
        assert grants.load(home) == [grant]
        assert secret_names.list_secrets(home, MemoryFile(memory_file)) == [(secret, False)]

    with ThreadPoolExecutor(max_workers=2) as pool:
        readers = [pool.submit(read) for _ in range(2)]
        for future in readers:
            future.result()
    for path, data in files.items():
        assert not path.exists()
        (backup,) = folder.glob(f"{path.name}.migrated-*")
        assert backup.read_bytes() == data
        assert_private(backup)
    migrated = [r for r in read_receipts(open_as()) if r["op"] == "migrate"]
    assert len(migrated) == 2
    assert {rule for r in migrated for rule in r["rules"]} == {
        "kite.migrate.grants",
        "kite.migrate.secrets",
    }
    assert not check_memory(home=home)["problems"]


def test_resumed_migration_preserves_revocations(home, open_as, legacy_entries, monkeypatch):
    grant, _ = legacy_entries
    home.mkdir()
    path = home / "grants.json"
    data = json.dumps({"version": 1, "grants": [grant.as_dict()]}).encode()
    path.write_bytes(data)
    append = receipt_log.append_record

    def stop(*args, **kwargs):
        append(*args, **kwargs)
        raise StorageError("receipt interrupted")

    with monkeypatch.context() as fault:
        fault.setattr(receipt_log, "append_record", stop)
        with pytest.raises(StorageError, match="receipt interrupted"):
            grants.load(home)
    assert path.read_bytes() == data
    assert grants.load(home) == [grant] and not path.exists()
    assert [r["op"] for r in read_receipts(open_as())] == ["migrate"]
    assert grants.revoke(home, grant.id, NOW) == [grant]
    path.write_bytes(data)
    (problem,) = check_memory(home=home)["problems"]
    assert str(path) in problem and "aside" in problem
    with pytest.raises(StorageError, match="conflicts"):
        grants.load(home)
    assert not grants.list_grants(home, NOW)
    assert path.read_bytes() == data


@pytest.mark.parametrize("shared", [False, True])
def test_readers_see_committed_access_during_a_write(
    memory_file, home, open_as, legacy_entries, shared
):
    open_as("cursor").remember([NoteInput(PRIVATE)])
    grant, secret = legacy_entries
    grants.save(home, [grant], NOW)
    secret_names.save(home, [secret])
    file = MemoryFile(memory_file, home=home)
    if shared:
        other = replace(secret, memory=access_index.memory_id(home / "Elsewhere.xml"))
        _legacy_index(home, "secrets", asdict(other))

    def read():
        assert grants.list_grants(home, NOW) == [grant]
        assert secret_names.list_secrets(home, file) == [(secret, False)]
        assert open_as().recall("dentist")["notes"][0]["text"] == PRIVATE

    with ThreadPoolExecutor(max_workers=1) as pool:
        with file.edit() as edit:
            edit.db.execute("DELETE FROM grants")
            edit.db.execute("DELETE FROM secret_names")
            with on_lock_contention(lambda: pytest.fail("read waited for the writer")):
                pool.submit(read).result()


@pytest.mark.parametrize(
    "table,damage",
    [
        ("grants", "how='once'"),
        ("secret_names", "name='../invalid'"),
    ],
)
@pytest.mark.parametrize("upgrade", [False, True])
def test_corrupt_access_rows_block_writes_and_snapshot_restore(
    memory_file, home, open_as, legacy_entries, table, damage, upgrade
):
    grant, secret = legacy_entries
    memory = open_as("cursor")
    memory.remember([NoteInput(PRIVATE)])
    grants.save(home, [grant], NOW)
    secret_names.save(home, [secret])
    memory.remember([NoteInput("The lighthouse opens at noon.")])
    memory.remember([NoteInput("The harbor closes at dusk.")])
    latest = MemoryFile(memory_file).sidecar.versions()[0]
    for path in (memory_file, latest):
        with closing(sqlite3.connect(path, isolation_level=None)) as db:
            if upgrade:
                db.execute("ALTER TABLE notes DROP COLUMN sensitive")
                db.execute("UPDATE meta SET value='3' WHERE key='schema_version'")
                db.execute("PRAGMA user_version=3")
            assert db.execute(f"UPDATE {table} SET {damage}").rowcount == 1
            assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    assert check_memory(home=home)["problems"]
    assert open_as().recall("harbor")["notes"]
    if table == "grants":
        assert grants.list_grants(home, NOW) == []
        assert not open_as().recall("dentist")["notes"]
    else:
        with pytest.raises(StorageError):
            secret_names.load(home)
    with pytest.raises(StorageError):
        memory.remember([NoteInput("Check the tide tables.")])
    assert repair_memory(home=home)["state"] == "restored"
    assert grants.load(home) == [grant] and secret_names.load(home) == [secret]
    assert memory.recall("lighthouse")["notes"]
    assert memory.recall("harbor")["notes"]
    assert not check_memory(home=home)["problems"]


def _legacy_index(folder, key, *rows):
    path = folder / f"{key}.json"
    path.write_text(json.dumps({"version": 1, key: list(rows)}))
    return path


def _no_space(*args):
    raise OSError("snapshot disk full")


@pytest.mark.parametrize("key", ["grants", "secrets"])
def test_bad_index_never_displaces_a_newer_note(home, open_as, key, monkeypatch, kite):
    memory = open_as()
    memory.remember([NoteInput("The lighthouse opens at noon.")])
    with monkeypatch.context() as fault:
        fault.setattr(MemorySidecar, "keep_version", _no_space)
        memory.remember([NoteInput("The harbor closes at dusk.")])
    path = _legacy_index(home, key, {})
    before = memory._file.snapshot()
    assert len(before.notes) == 2
    report = repair_memory(home=home)
    assert memory._file.snapshot() == before
    assert str(path) in report["problem"] and "restored" not in report
    assert any(str(path) in message for message in check_memory(home=home)["problems"])
    code, _, error = kite("memory", "repair")
    assert code == 1 and str(path) in error and "no snapshot" not in error
    assert path.exists() and not list(memory._file.sidecar.directory.glob("damaged-*"))


def test_damaged_project_name_preserves_ordinary_reads(open_as, home, legacy_entries):
    memory = open_as()
    memory.remember([NoteInput("The lighthouse opens at noon.")])
    grant, _ = legacy_entries
    path = _legacy_index(home, "grants", grant.as_dict() | {"projectName": "private\ud800"})
    (problem,) = check_memory(home=home)["problems"]
    assert str(path) in problem and "private" not in problem.split(str(path))[-1]
    assert memory.overview()["notes"][0]["text"] == "The lighthouse opens at noon."
    assert not grants.list_grants(home, NOW)
    assert str(path) in repair_memory(home=home)["problem"]


@pytest.mark.parametrize("key", ["grants", "secrets", "marker"])
def test_repair_refreshes_access_only_snapshot(
    memory_file, home, legacy_entries, open_as, key, monkeypatch, tmp_path
):
    open_as().remember([NoteInput("Run the tests before shipping.")])
    grant, secret = legacy_entries
    file = MemoryFile(memory_file, home=tmp_path / "other-home")
    with monkeypatch.context() as fault:
        fault.setattr(MemorySidecar, "keep_version", _no_space)
        if key == "grants":
            grants.save(file, [grant], NOW)
        elif key == "secrets":
            secret_names.save(file, [secret])
        else:
            _legacy_index(home, "grants")
            assert grants.load(home) == []
    assert not check_memory(home=home)["snapshot_current"]
    assert repair_memory(home=home)["state"] == "whole"
    assert check_memory(home=home)["snapshot_current"]
    memory_file.unlink()
    assert repair_memory(home=home)["state"] == "restored"
    assert grants.load(file) == ([grant] if key == "grants" else [])
    assert secret_names.committed(file) == ([secret] if key == "secrets" else [])
    if key == "marker":
        _legacy_index(home, "grants", grant.as_dict())
        assert not grants.list_grants(home, NOW)


@pytest.mark.parametrize("location", ["home", "beside"])
@pytest.mark.usefixtures("private_parent")
def test_shared_index_partitions_names_by_memory(home, tmp_path, legacy_entries, location):
    directory = home if location == "home" else tmp_path
    home.mkdir()
    files = [MemoryFile(tmp_path / f"{name}.xml", home=home) for name in ("Alpha", "Beta")]
    _, secret = legacy_entries
    rows = [replace(secret, memory=access_index.memory_id(file.path)) for file in files]
    path = _legacy_index(directory, "secrets", *map(asdict, rows))
    original = path.read_bytes()
    with ThreadPoolExecutor(max_workers=2) as pool:
        assert list(pool.map(secret_names.committed, files)) == [[row] for row in rows]
    assert not path.exists()
    assert original in [backup.read_bytes() for backup in directory.glob("secrets.json.migrated-*")]
    for file, row in zip(files, rows):
        assert secret_names.list_secrets(home, file) == [(row, False)]
        assert not check_memory(file.path, home)["problems"]
        secret_names.save(file, [])
        assert not secret_names.committed(file)
    _legacy_index(directory, "secrets", *map(asdict, rows))
    for file in files:
        assert check_memory(file.path, home)["problems"]
        with pytest.raises(StorageError, match="conflicts"):
            secret_names.committed(file)


@pytest.mark.usefixtures("private_parent")
def test_original_xml_account_survives_migration_and_forget(
    home, tmp_path, legacy_entries, monkeypatch
):
    home.mkdir()
    xml = tmp_path / "Team.XML"
    xml.write_text(
        '<codebook id="agents" governed="kite-policy/0.1" format="1">'
        '<vocab><topic code="notes"/></vocab><timeline/></codebook>'
    )
    if not xml.with_suffix(".xml").exists():
        pytest.skip("case-sensitive filesystem")
    memory = hashlib.sha256(os.fsencode(xml.resolve())).hexdigest()[:24]
    _, secret = legacy_entries
    entry = replace(secret, memory=memory)
    _legacy_index(home, "secrets", asdict(entry))
    database = tmp_path / "team.sqlite3"
    assert secret_names.committed(MemoryFile(database, home=home)) == [entry]
    assert not xml.exists()
    with closing(sqlite3.connect(database, isolation_level=None)) as db:
        db.execute("DELETE FROM meta WHERE key='migration_backup'")
    monkeypatch.setattr(
        keychain, "backend", lambda path, **kw: keychain.Keychain(path, "fake", **kw)
    )
    for path in (xml, database, tmp_path / "Team.xml"):
        file = MemoryFile(path, home=home)
        assert secret_names.list_secrets(home, file) == [(entry, False)]
        backend = secret_names.backend_for(file.path, entry)
        assert backend._account(entry.name) == f"{memory}/{entry.name}"


def test_repair_preserves_revocations(home, demo, open_as, memory_file):
    open_as("cursor").remember([NoteInput(PRIVATE)])
    grant = grants.add(home, "codex", ["health"], demo, NOW)
    assert open_as().recall("dentist")["notes"]
    assert grants.revoke(home, grant.id, NOW) == [grant]
    memory_file.write_bytes(b"damaged database")
    assert repair_memory(home=home)["state"] == "restored"
    assert not grants.load(home)
    assert open_as().overview()["notes"][0]["held"] == "ask"


@FAKES
def test_check_and_repair_cover_migrated_index_permissions(home, open_as, monkeypatch):
    with simulated(monkeypatch) as fake:
        memory = open_as()
        memory.remember([NoteInput(PRIVATE)])
        for key in ("grants", "secrets"):
            path = home / f"{key}.json"
            path.write_bytes(json.dumps({"version": 1, key: []}).encode())
            fake.set_rules(path, LOOSE)
        memory.overview()
        backups = list(home.glob("*.json.migrated-*"))
        assert len(backups) == 2
        for backup in backups:
            assert _platform.access_problem(backup) is None
            fake.set_rules(backup, LOOSE)
        problems = check_memory(home=home)["problems"]
        for backup in backups:
            assert any(str(backup) in p for p in problems)
        repair_memory(home=home)
        assert not check_memory(home=home)["problems"]
        for backup in backups:
            assert _platform.access_problem(backup) is None
