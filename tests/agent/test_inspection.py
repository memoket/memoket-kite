"""Health checks must preserve every supported database schema."""

import os
import sqlite3
from contextlib import closing

import pytest

from memoket_kite.agent.storage import schema
from memoket_kite.agent.storage.maintenance.health import check_memory
from memoket_kite.agent.storage.store import open_file


def _contents(db):
    return db.execute("PRAGMA user_version").fetchone(), list(db.iterdump())


@pytest.mark.parametrize("version", range(1, schema.SCHEMA_VERSION))
def test_check_reads_live_wal_without_upgrading(memory_file, home, version):
    file = open_file(memory_file, home)
    file.sidecar.prepare()
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        db.execute("PRAGMA journal_mode=WAL")
        for migration in schema.MIGRATIONS[:version]:
            for statement in migration:
                db.execute(statement)
        db.execute(f"PRAGMA user_version={version}")
        db.executemany(
            "INSERT INTO meta VALUES(?,?)",
            [
                ("memory_id", "legacy"),
                ("schema_version", str(version)),
                ("format", "1"),
                ("governed", "kite-policy/0.1"),
            ],
        )
        if os.name != "nt":
            memory_file.chmod(0o600)
        db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        db.execute("INSERT INTO tombstones (id, v) VALUES('legacyF1', '2')")
        (home / "grants.json").write_text('{"version":1,"grants":[]}')
        file.sidecar.keep_version(db)
        if os.name != "nt":
            for side in ("-wal", "-shm"):
                os.chmod(f"{memory_file}{side}", 0o600)
        before = _contents(db)
        report = check_memory(memory_file)
        assert report["tombstones"] == 1
        assert not report["problems"]
        assert _contents(db) == before
        assert report["snapshot_current"]
