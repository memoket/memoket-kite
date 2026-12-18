"""Sentences held locally beside an engine codebook."""

from __future__ import annotations

import json
import secrets
import sqlite3
from collections.abc import Callable, Iterator, Sequence
from contextlib import closing, contextmanager, nullcontext
from dataclasses import dataclass
from pathlib import Path

from memoket_kite._durable import (
    check_managed_folder,
    exclusive_lock,
    place,
    private_directory,
    remove_file,
    remove_staged,
    sidecar_folder,
    stage,
    writable_target,
)
from memoket_kite.agent.diagnostics import PRIVATE_STORE_UNAVAILABLE
from memoket_kite.agent.storage import database, receipt_log
from memoket_kite.agent.storage.erasure.fingerprint import Fingerprint, fingerprint
from memoket_kite.agent.storage.notes.edit import Edit
from memoket_kite.agent.storage.notes.records import Tombstone, repeated_field
from memoket_kite.agent.storage.publication import (
    PREVIOUS_CONVERSATION,
    PRIVATE_DATABASE,
    Publication,
    recover_locked,
)
from memoket_kite.agent.storage.receipts import Receipt
from memoket_kite.errors import StorageError


@dataclass(frozen=True)
class PrivateSentence:
    session_id: str
    line_id: str
    classes: tuple[str, ...]
    original: str
    placeholder: str


def _store(path: Path) -> Path:
    return sidecar_folder(writable_target(path.expanduser())) / PRIVATE_DATABASE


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


@contextmanager
def _writable(path: Path) -> Iterator[sqlite3.Connection]:
    target = _store(path)
    private_directory(target.parent)
    with exclusive_lock(target.parent / "lock"):
        recover_locked(writable_target(path.expanduser()))
        remove_staged(target.parent)
        remove_file(target.parent / PREVIOUS_CONVERSATION, reject_links=True)
        if not _exists(target):
            _create(target)
        with closing(sqlite3.connect(target.as_uri() + "?mode=rw", uri=True)) as db:
            if db.execute("PRAGMA journal_mode").fetchone() != ("delete",):
                raise StorageError("Invalid private journal mode.")
            db.execute("PRAGMA synchronous=FULL")
            db.execute("PRAGMA secure_delete=ON")
            db.execute("CREATE TABLE IF NOT EXISTS publication (run TEXT PRIMARY KEY)")
            db.execute(
                "CREATE TABLE IF NOT EXISTS forgotten "
                "(salt BLOB NOT NULL, digest TEXT PRIMARY KEY, prints TEXT NOT NULL)"
            )
            db.execute("BEGIN IMMEDIATE")
            yield db


@contextmanager
def transaction(path: Path) -> Iterator[sqlite3.Connection]:
    """Validate the private store before extraction. Only publication commits the batch."""
    prepared = False
    try:
        with _writable(path) as db:
            fields = {row[1] for row in db.execute("PRAGMA table_info(sentences)")}
            if fields != {"session_id", "line_id", "classes", "original", "placeholder"}:
                raise StorageError("Invalid private store.")
            prepared = True
            yield db
    except (OSError, StorageError, sqlite3.Error, ValueError):
        if prepared:
            raise
        raise StorageError(PRIVATE_STORE_UNAVAILABLE) from None


def forgotten(db: sqlite3.Connection) -> Callable[[str], bool]:
    entries: dict[bytes, list[Tombstone]] = {}
    for salt, digest, prints in db.execute("SELECT salt, digest, prints FROM forgotten"):
        made = Fingerprint(digest, frozenset(prints.split()))
        entries.setdefault(salt, []).append(Tombstone(digest, (made,)))

    def matches(text: str) -> bool:
        return any(repeated_field(text, None, rows, salt) for salt, rows in entries.items())

    return matches


def write_private(
    path: Path, rows: Sequence[PrivateSentence], *, db: sqlite3.Connection | None = None
) -> None:
    if not rows:
        return
    try:
        with _writable(path) if db is None else nullcontext(db) as connection:
            inserted = connection.executemany(
                "INSERT INTO sentences (session_id, line_id, classes, original, placeholder) "
                "VALUES (?, ?, ?, ?, ?)",
                (
                    (r.session_id, r.line_id, json.dumps(r.classes), r.original, r.placeholder)
                    for r in rows
                ),
            ).rowcount
            if inserted != len(rows):
                raise StorageError("Incomplete private write.")
            if db is None:
                connection.commit()
    except (OSError, StorageError, sqlite3.Error, ValueError):
        raise StorageError("Could not save private entries.") from None


def forget_private(
    path: Path, sessions: Sequence[str], edit: Edit, receipt: Receipt, at: str, reason: str
) -> None:
    """The first note tombstone commits the private deletion and its receipt."""
    try:
        path = writable_target(path.expanduser())
        log = edit.memory.sidecar.receipts
        operation = Publication.new(edit.memory.path, forget=True)
        with _writable(path) as db:
            originals = [
                row[0]
                for key in dict.fromkeys(sessions)
                for row in db.execute("SELECT original FROM sentences WHERE session_id=?", (key,))
            ]
            if not originals:
                receipt_log.append(log, receipt, at)
                return
            receipt.private_sentences = len(originals)
            receipt.run = operation.run
            with operation.protect(path), receipt_log.pending(log, operation), closing(db):
                stored = db.execute("SELECT salt FROM forgotten LIMIT 1").fetchone()
                salt = stored[0] if stored else secrets.token_bytes(32)
                for index, text in enumerate(originals):
                    edit.forget_sentence(
                        text,
                        by=receipt.agent,
                        at=at,
                        reason=reason,
                        run=operation.run if index == 0 else None,
                    )
                    made = fingerprint(text, salt)
                    db.execute(
                        "INSERT INTO forgotten(salt, digest, prints) VALUES (?, ?, ?) "
                        "ON CONFLICT(digest) DO NOTHING",
                        (salt, made.digest, " ".join(sorted(made.prints))),
                    )
                removed = db.executemany(
                    "DELETE FROM sentences WHERE session_id=?", ((key,) for key in sessions)
                ).rowcount
                if removed != len(originals):
                    raise StorageError("Incomplete private erase.")
                receipt_log.append(log, receipt, at)
                db.commit()
                edit.commit()
    except (OSError, sqlite3.Error, ValueError, TypeError):
        raise StorageError("Could not forget private entries.") from None


def read_private(path: Path) -> list[PrivateSentence]:
    """Read the private rows in insertion order for the person's terminal."""
    try:
        target = _store(path)
        try:
            check_managed_folder(target.parent)
        except FileNotFoundError:
            return []
        with exclusive_lock(target.parent / "lock"):
            recover_locked(writable_target(path.expanduser()))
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
        raise StorageError("Could not read private entries.") from None
