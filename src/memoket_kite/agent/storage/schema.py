"""Apply ordered schema migrations and verify the resulting tables."""

from __future__ import annotations

import sqlite3
from contextlib import closing
from functools import cache
from itertools import zip_longest

from memoket_kite.agent.storage.notes.revisions import migrated_ids

# Execute migrations statement by statement because executescript can commit early.
MIGRATIONS = (
    (
        "CREATE TABLE meta (key TEXT PRIMARY KEY NOT NULL, value TEXT)",
        "CREATE TABLE projects (id TEXT PRIMARY KEY NOT NULL, name TEXT)",
        """CREATE TABLE notes (
            position INTEGER PRIMARY KEY,
            id TEXT UNIQUE NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
            topics TEXT NOT NULL, source TEXT, scope TEXT NOT NULL,
            project TEXT REFERENCES projects(id), project_name TEXT,
            by TEXT NOT NULL, at TEXT NOT NULL, origin TEXT NOT NULL,
            speaker TEXT NOT NULL, trust TEXT NOT NULL, classes TEXT NOT NULL,
            session_id TEXT NOT NULL, session_date TEXT NOT NULL, source_id TEXT,
            superseded_by TEXT REFERENCES notes(id)
        )""",
        "CREATE INDEX notes_project ON notes(project)",
        "CREATE INDEX notes_session ON notes(session_id)",
        """CREATE TABLE tombstones (
            id TEXT PRIMARY KEY NOT NULL, at TEXT, by TEXT, reason TEXT,
            v TEXT, digest TEXT, prints TEXT, source_digest TEXT, source_prints TEXT
        )""",
        """CREATE TABLE history (
            id INTEGER PRIMARY KEY, note_id TEXT NOT NULL, at TEXT NOT NULL, action TEXT NOT NULL
        )""",
    ),
    (
        """CREATE TABLE grants (
            home TEXT NOT NULL, id TEXT NOT NULL, agent TEXT NOT NULL, classes TEXT NOT NULL,
            project TEXT NOT NULL, project_name TEXT NOT NULL, granted TEXT NOT NULL,
            expires TEXT NOT NULL, how TEXT NOT NULL, PRIMARY KEY (home, id)
        )""",
        """CREATE TABLE secret_names (
            home TEXT NOT NULL, memory TEXT NOT NULL, name TEXT NOT NULL, note TEXT NOT NULL,
            created TEXT NOT NULL, PRIMARY KEY (home, memory, name)
        )""",
    ),
    (
        "ALTER TABLE notes ADD COLUMN valid_until TEXT",
        "ALTER TABLE notes ADD COLUMN sources TEXT",
        "ALTER TABLE history ADD COLUMN by TEXT",
        "CREATE UNIQUE INDEX history_note ON history(note_id)",
        "CREATE INDEX notes_successor ON notes(superseded_by) WHERE superseded_by IS NOT NULL",
    ),
    ("ALTER TABLE notes ADD COLUMN sensitive TEXT",),
)
SCHEMA_VERSION = len(MIGRATIONS)


def migrate(db: sqlite3.Connection, version: int) -> None:
    """Apply all outstanding migrations in the caller's IMMEDIATE transaction."""
    for index in range(version, SCHEMA_VERSION):
        for statement in MIGRATIONS[index]:
            db.execute(statement)
        db.execute(
            "INSERT OR REPLACE INTO meta(key, value) VALUES('schema_version', ?)", (index + 1,)
        )
        db.execute(f"PRAGMA user_version={index + 1}")


def has_dotted_ids(db: sqlite3.Connection) -> bool:
    return (
        db.execute(
            "SELECT 1 FROM main.notes WHERE id GLOB '*.*' "
            "UNION ALL SELECT 1 FROM main.tombstones WHERE id GLOB '*.*' LIMIT 1"
        ).fetchone()
        is not None
    )


def migrate_note_ids(db: sqlite3.Connection) -> None:
    """Rename notes and all references in the upgrade transaction."""
    ids = db.execute("SELECT id FROM main.notes UNION ALL SELECT id FROM main.tombstones")
    renamed = migrated_ids(key for (key,) in ids)
    if not renamed:
        return
    db.execute("PRAGMA defer_foreign_keys=ON")
    changes = [(new, old) for old, new in renamed.items()]
    for statement in (
        "UPDATE main.notes SET id=? WHERE id=?",
        "UPDATE main.notes SET superseded_by=? WHERE superseded_by=?",
        "UPDATE main.history SET note_id=? WHERE note_id=?",
        "UPDATE main.secret_names SET note=? WHERE note=?",
        "UPDATE main.tombstones SET id=? WHERE id=?",
    ):
        db.executemany(statement, changes)


_SCHEMA = "SELECT type, name, tbl_name, sql FROM main.sqlite_master ORDER BY type, name"


@cache
def _schema() -> list[tuple]:
    with closing(sqlite3.connect(":memory:", isolation_level=None)) as db:
        db.execute("BEGIN")
        migrate(db, 0)
        return db.execute(_SCHEMA).fetchall()


def same_contents(live: sqlite3.Connection, copy: sqlite3.Connection) -> bool:
    """Compare all restorable KITE rows under two read transactions."""
    layout = live.execute(_SCHEMA).fetchall()
    if layout != copy.execute(_SCHEMA).fetchall():
        return False
    tables = {name for kind, name, _, _ in layout if kind == "table"}
    for kind, name, _, _ in _schema():
        if kind == "table" and name in tables:
            query = f"SELECT * FROM main.{name} ORDER BY rowid"
            if any(a != b for a, b in zip_longest(live.execute(query), copy.execute(query))):
                return False
    return True


def kite_schema(db: sqlite3.Connection) -> bool:
    """Check for the exact migration schema, including the absence of triggers."""
    return db.execute(_SCHEMA).fetchall() == _schema()
