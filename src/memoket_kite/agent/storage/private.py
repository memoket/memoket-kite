"""Sentences held locally beside an engine codebook."""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Sequence
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path

from memoket_kite._durable import (
    check_managed_folder,
    exclusive_lock,
    place,
    private_directory,
    remove_file,
    sidecar_folder,
    stage,
    writable_target,
)
from memoket_kite.agent.storage import database
from memoket_kite.errors import StorageError


@dataclass(frozen=True)
class PrivateSentence:
    session_id: str
    line_id: str
    classes: tuple[str, ...]
    original: str
    placeholder: str


def _store(path: Path) -> Path:
    return sidecar_folder(writable_target(path.expanduser())) / "private.sqlite3"


def _exists(path: Path) -> bool:
    if database.exists(path, private=True):
        return True
    if database.stale(path):
        raise StorageError("The private database is missing but has leftover SQLite files.")
    return False


def _create(target: Path) -> None:
    staged = stage(target.parent, b"")
    try:
        with closing(sqlite3.connect(staged.as_uri() + "?mode=rw", uri=True)) as db:
            db.execute(
                "CREATE TABLE sentences (session_id TEXT NOT NULL, line_id TEXT NOT NULL, "
                "classes TEXT NOT NULL, original TEXT NOT NULL, placeholder TEXT NOT NULL)"
            )
        place(staged, target, keep=True)
    finally:
        remove_file(staged)


def write_private(path: Path, rows: Sequence[PrivateSentence]) -> tuple[int, int] | None:
    """Commit one batch before extraction and return its inclusive rowid range."""
    if not rows:
        return None
    try:
        target = _store(path)
        private_directory(target.parent)
        with exclusive_lock(target.parent / "lock"):
            if not _exists(target):
                _create(target)
            uri = target.as_uri() + "?mode=rw"
            with closing(sqlite3.connect(uri, uri=True, isolation_level=None)) as db:
                db.execute("PRAGMA synchronous=FULL")
                db.execute("PRAGMA secure_delete=ON")
                db.execute("BEGIN IMMEDIATE")
                batch = db.executemany(
                    "INSERT INTO sentences (session_id, line_id, classes, original, placeholder) "
                    "VALUES (?, ?, ?, ?, ?)",
                    (
                        (r.session_id, r.line_id, json.dumps(r.classes), r.original, r.placeholder)
                        for r in rows
                    ),
                )
                if batch.rowcount != len(rows):
                    raise StorageError("Incomplete private write.")
                last = db.execute("SELECT last_insert_rowid()").fetchone()[0]
                db.commit()
                return last - len(rows) + 1, last
    except (OSError, StorageError, sqlite3.Error, ValueError):
        raise StorageError(
            "Could not save private sentences. KITE did not call the model provider."
        ) from None


def rollback_private(path: Path, batch: tuple[int, int]) -> None:
    """Remove just this write, even if another writer used the same session ID."""
    try:
        target = _store(path)
        check_managed_folder(target.parent)
        with exclusive_lock(target.parent / "lock"):
            if not _exists(target):
                return
            with closing(sqlite3.connect(target.as_uri() + "?mode=rw", uri=True)) as db:
                db.execute("PRAGMA secure_delete=ON")
                db.execute("DELETE FROM sentences WHERE rowid BETWEEN ? AND ?", batch)
                db.commit()
    except (OSError, StorageError, sqlite3.Error, ValueError):
        raise StorageError("Could not remove private sentences after a failed write.") from None


def read_private(path: Path) -> list[PrivateSentence]:
    """Read the private rows in insertion order for the person's terminal."""
    try:
        target = _store(path)
        try:
            check_managed_folder(target.parent)
        except FileNotFoundError:
            return []
        with exclusive_lock(target.parent / "lock"):
            if not _exists(target):
                return []
            with closing(sqlite3.connect(target.as_uri() + "?mode=ro", uri=True)) as db:
                rows = db.execute(
                    "SELECT session_id, line_id, classes, original, placeholder "
                    "FROM sentences ORDER BY rowid"
                )
                result = []
                for row in rows:
                    if not all(isinstance(value, str) for value in row):
                        raise ValueError
                    session, line, encoded, original, placeholder = row
                    classes = json.loads(encoded)
                    if (
                        not isinstance(classes, list)
                        or not classes
                        or not all(isinstance(name, str) and name for name in classes)
                    ):
                        raise ValueError
                    result.append(
                        PrivateSentence(session, line, tuple(classes), original, placeholder)
                    )
                return result
    except (OSError, StorageError, sqlite3.Error, ValueError, TypeError, RecursionError):
        raise StorageError("Could not read private sentences.") from None
