"""Local state that must survive replacement by a portable archive."""

import sqlite3
from contextlib import closing
from datetime import datetime, timezone

import pytest

from memoket_kite import StorageError
from memoket_kite.agent import NoteInput
from memoket_kite.agent.access import grants, secret_names
from memoket_kite.agent.storage import store
from memoket_kite.agent.storage.accounts import index as access_index
from memoket_kite.agent.storage.maintenance.recovery import export_memory, import_memory


@pytest.fixture
def local_access(open_as, moved, tmp_path, demo, home):
    moved().remember([NoteInput("The beacon closes at sunset.")])
    archive = tmp_path / "incoming.tar.gz"
    export_memory(archive, moved.path)
    memory = open_as()
    memory.remember([NoteInput("The lantern uses a crystal lens.")])
    now = datetime(2026, 12, 5, 8, tzinfo=timezone.utc)
    grant = grants.add(home, "codex", ["health"], demo, now)
    secret = secret_names.SecretName(
        access_index.memory_id(memory.path), "release", "missing", grant.granted
    )
    secret_names.save(home, [secret])
    return memory._file, archive, grant, secret


@pytest.mark.parametrize(
    "table,damage",
    [
        ("grants", "how='once'"),
        ("secret_names", "name='../invalid'"),
        ("secret_names", "name=CAST(X'ff' AS TEXT)"),
    ],
)
def test_import_requires_repair_before_replacing_damaged_access(local_access, table, damage):
    file, archive, _, _ = local_access
    with closing(sqlite3.connect(file.path, isolation_level=None)) as db:
        assert db.execute(f"UPDATE {table} SET {damage}").rowcount == 1
    before = {path: path.read_bytes() for path in (file.path, *file.sidecar.versions())}
    with pytest.raises(StorageError, match=rf"{table}.*repair"):
        import_memory(archive, file.path, replace=True)
    assert all(path.read_bytes() == original for path, original in before.items())
    assert file.sidecar.pending_import() is None


def test_import_does_not_restore_older_notes_from_a_local_access_snapshot(local_access):
    file, archive, _, _ = local_access
    older = file.sidecar.versions()[0]
    newer = older.with_name("999999.xml")
    newer.write_bytes(file.sidecar.xml_bytes().replace(b"crystal lens", b"glass lens"))
    file.path.unlink()
    with pytest.raises(StorageError, match="repair"):
        import_memory(archive, file.path, replace=True)
    assert older.exists() and newer.exists()
    assert not file.path.exists()
    assert file.sidecar.pending_import() is None


@pytest.mark.parametrize("damaged", [False, True])
def test_import_preserves_local_access_from_snapshot(local_access, home, damaged):
    file, archive, grant, secret = local_access
    if damaged:
        file.path.write_bytes(b"unreadable database")
    else:
        file.path.unlink()
    import_memory(archive, file.path, replace=True)
    assert grants.load(home) == [grant]
    assert secret_names.load(home) == [secret]


def test_install_does_not_rebuild_an_existing_database_after_populate_fails(
    local_access, home, monkeypatch
):
    file, archive, grant, secret = local_access
    populate = store.populate

    def fail_in_place(db, *args, **kwargs):
        if db.execute("SELECT 1 FROM grants").fetchone():
            raise store.DamagedMemory("failed population")
        populate(db, *args, **kwargs)

    with monkeypatch.context() as fault:
        fault.setattr(store, "populate", fail_in_place)
        with pytest.raises(StorageError, match="failed population"):
            import_memory(archive, file.path, replace=True)
    assert grants.load(home) == [grant]
    assert secret_names.load(home) == [secret]


@pytest.mark.parametrize("state", ["missing", "mismatched", "kept"])
def test_import_protects_forgotten_legacy_notes_without_current_salt(
    open_as, memory_file, moved, tmp_path, state
):
    memory = open_as()
    (note,) = memory.remember([NoteInput("The lantern uses a crystal lens.")])["stored"]
    archive = tmp_path / "older.tar.gz"
    export_memory(archive, memory_file)
    memory.forget([note["id"]])
    xml = memory._file.sidecar.xml_bytes()
    file = store.open_file(moved.path, moved.path.parent.parent)
    file.sidecar.prepare()
    file.legacy.write_bytes(xml)
    if state == "mismatched":
        (file.sidecar.directory / "salt").write_bytes(b"X" * 32)
    if state == "kept":
        salt = (memory._file.sidecar.directory / "salt").read_bytes()
        (file.sidecar.directory / "replaced-20261201T000000Z.salt").write_bytes(salt)
    reason = "restore a forgotten" if state == "kept" else "repair.*--drop-fingerprints"
    with pytest.raises(StorageError, match=reason):
        import_memory(archive, file.path, file.home, replace=True)
    assert file.legacy.read_bytes() == xml
    assert not file.path.exists() and file.sidecar.pending_import() is None
    assert not list(file.sidecar.directory.glob("damaged-*"))
