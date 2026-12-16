"""Apply note changes in a single SQLite transaction."""

from __future__ import annotations

import re
import secrets
import sqlite3
import xml.etree.ElementTree as ET
from collections.abc import Mapping, Sequence
from contextlib import closing
from datetime import date
from pathlib import Path
from typing import TYPE_CHECKING

from memoket_kite.agent.hosts.project import Project
from memoket_kite.agent.storage import DamagedMemory
from memoket_kite.agent.storage.erasure.fingerprint import VERSION, note_fingerprints
from memoket_kite.agent.storage.erasure.salt import salt_key
from memoket_kite.agent.storage.notes.codebook import FORMAT, GOVERNED_BY, iter_note_rows
from memoket_kite.agent.storage.notes.records import Draft, Note, Writer, xml_text
from memoket_kite.agent.storage.notes.rows import GONE, GONE_COLUMNS, NOTE_FIELDS, read_snapshot
from memoket_kite.agent.storage.notes.write_check import read_edit
from memoket_kite.errors import StorageError

if TYPE_CHECKING:
    from memoket_kite.agent.storage.store import MemoryFile


_ID_LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789"


def _project(db: sqlite3.Connection, project: str | None, name: str | None) -> None:
    if project:
        db.execute("INSERT OR IGNORE INTO projects (id, name) VALUES (?, ?)", (project, name))


def _insert(
    db: sqlite3.Connection, note: Note, classes: str, session: str, day: str, source_id: str | None
) -> int:
    """Insert one note row and return its position."""
    _project(db, note.project, note.project_name)
    return db.execute(
        f"""INSERT INTO notes ({NOTE_FIELDS}, classes, session_id, session_date, source_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (
            note.id,
            note.kind,
            note.text,
            " ".join(note.topics),
            note.source,
            note.scope,
            note.project,
            note.project_name,
            note.by,
            note.at,
            note.origin,
            note.speaker,
            note.trust,
            classes,
            session,
            day,
            source_id,
        ),
    ).lastrowid


def _tombstone(db: sqlite3.Connection, attributes: Mapping[str, str]) -> None:
    db.execute(
        f"INSERT INTO tombstones ({GONE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        tuple(attributes.get(name) for name in GONE),
    )


def populate(
    db: sqlite3.Connection, root: ET.Element, policy: str | None, extra: dict[str, str]
) -> None:
    """Translate a validated legacy codebook into rows in a single transaction."""
    db.execute("DELETE FROM notes")
    db.execute("DELETE FROM projects")
    db.execute("DELETE FROM tombstones")
    db.execute("DELETE FROM meta WHERE key IN ('migration_digest', 'migration_time')")
    forgotten = root.find("forgotten")
    meta = {
        "memory_id": secrets.token_hex(16),
        "format": str(FORMAT),
        "governed": GOVERNED_BY,
        "policy_fingerprint": policy,
        "salt_key": forgotten.get("key") if forgotten is not None else None,
        **extra,
    }
    db.executemany("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", meta.items())
    for note, classes, session, day, source_id in iter_note_rows(root):
        _insert(db, note, classes, session, day, source_id)
    for gone in root.iterfind("forgotten/gone"):
        _tombstone(db, gone.attrib)


class Edit:
    """A single IMMEDIATE transaction and its original view of the notes."""

    def __init__(
        self,
        db: sqlite3.Connection,
        root: ET.Element,
        salt: bytes,
        memory: MemoryFile,
        staged: Path | None,
        policy_digest: str | None,
        *,
        _owned: bool = False,
    ) -> None:
        self._policy_digest = policy_digest
        self._commit_edit = memory.commit_edit
        self._connection: sqlite3.Connection | None = db
        self.salt = salt
        if _owned:
            self.snapshot, self._rows = read_edit(db, root)
        else:
            self.snapshot, self._rows = read_snapshot(db, root), None
        self._added: list[int] = []
        self.changed = False
        self.problem: str | None = None
        self.gone: set[str] = set()
        self.memory = memory
        self._staged = staged

    @property
    def _db(self) -> sqlite3.Connection:
        if self._connection is None or not self._connection.in_transaction:
            raise StorageError("the memory edit's transaction has ended")
        return self._connection

    @property
    def db(self) -> sqlite3.Connection:
        """Raw access permits arbitrary writes and temporary triggers. Load all rows at commit."""
        self._rows = None
        return self._db

    def add(self, draft: Draft, *, writer: Writer, project: Project | None, at: str) -> str:
        """One session per note keeps the id independent of the batch size."""
        while True:
            suffix = "".join(secrets.choice(_ID_LETTERS) for _ in range(6))
            session = f"m{at[:10].replace('-', '')}{suffix}"
            note_id = f"{session}F1"
            if not self._db.execute(
                """SELECT 1 FROM notes WHERE session_id=? OR id=?
                   UNION ALL SELECT 1 FROM tombstones WHERE id=?""",
                (session, note_id, note_id),
            ).fetchone():
                break
        note = Note(
            note_id,
            draft.kind,
            draft.text,
            draft.topics,
            draft.source,
            draft.scope,
            project.id if project else None,
            xml_text(project.name) if project else None,
            writer.by,
            at,
            writer.origin,
            writer.speaker,
            writer.trust,
        )
        position = _insert(
            self._db,
            note,
            " ".join(sorted(draft.classes)),
            session,
            at[:10],
            f"{session}L1" if draft.source is not None else None,
        )
        self._added.append(position)
        self.changed = True
        return note_id

    def rebind(self, notes: Sequence[Note], project: Project) -> None:
        self._rows = None
        name = xml_text(project.name)
        _project(self._db, project.id, name)
        self._db.executemany(
            "UPDATE notes SET project=?, project_name=? WHERE id=?",
            ((project.id, name, note.id) for note in notes),
        )
        self.changed = True

    def forget(self, notes: Sequence[Note], *, by: str, at: str, reason: str) -> None:
        """Remove all content, retaining only metadata and optional keyed fingerprints."""
        for note in notes:
            self.gone.add(note.id)
            self._db.execute("DELETE FROM notes WHERE id=?", (note.id,))
            attributes = {"id": note.id, "at": at, "by": by, "reason": reason, "v": str(VERSION)}
            if reason != "replaced":
                for field, made in note_fingerprints(note.text, note.source, self.salt).items():
                    prefix = "" if field == "text" else "source-"
                    attributes[f"{prefix}digest"] = made.digest
                    attributes[f"{prefix}prints"] = " ".join(sorted(made.prints))
            _tombstone(self._db, attributes)
        self.changed = True

    def commit(self) -> bool:
        if not self.changed:
            return False
        db, memory = self._db, self.memory
        db.execute(
            "DELETE FROM projects WHERE NOT EXISTS (SELECT 1 FROM notes WHERE project=projects.id)"
        )
        try:
            with closing(db.execute("SELECT DISTINCT session_date FROM notes")) as days:
                for (day,) in days:
                    if not isinstance(day, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day):
                        raise ValueError
                    date.fromisoformat(day)
        except ValueError as error:
            raise DamagedMemory(
                f"the memory file {memory.path} fails validation: invalid session date"
            ) from error
        db.executemany(
            "UPDATE meta SET value=? WHERE key=?",
            [(salt_key(self.salt), "salt_key"), (self._policy_digest, "policy_fingerprint")],
        )
        if self.gone:
            db.execute("DELETE FROM meta WHERE key IN ('migration_digest', 'migration_time')")
            left = db.execute("SELECT count(*) FROM notes JOIN tombstones USING(id)").fetchone()[0]
            if left:
                raise StorageError(
                    f"it would still hold {left} of the notes being forgotten. The previous file is unchanged"
                )
        self._connection = None
        self.problem = self._commit_edit(
            db, staged=self._staged, copies=bool(self.gone), rows=self._rows, added=self._added
        )
        return True
