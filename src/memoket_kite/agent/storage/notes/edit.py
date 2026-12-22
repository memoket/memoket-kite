"""Apply note changes in a single SQLite transaction."""

from __future__ import annotations

import secrets
import sqlite3
import xml.etree.ElementTree as ET
from collections.abc import Mapping, Sequence
from contextlib import closing
from dataclasses import replace
from pathlib import Path
from typing import TYPE_CHECKING

from memoket_kite.agent.hosts.project import Project
from memoket_kite.agent.storage import DamagedMemory
from memoket_kite.agent.storage.dates import valid_day
from memoket_kite.agent.storage.erasure.fingerprint import VERSION, note_fingerprints
from memoket_kite.agent.storage.erasure.salt import salt_key
from memoket_kite.agent.storage.notes.codebook import FORMAT, GOVERNED_BY, iter_note_rows
from memoket_kite.agent.storage.notes.records import Draft, Note, Source, Writer, xml_text
from memoket_kite.agent.storage.notes.revisions import contribution_id, encode_sources
from memoket_kite.agent.storage.notes.rows import (
    GONE,
    GONE_COLUMNS,
    LEGACY_FIELDS,
    ROW_FIELDS,
    decode_note,
    read_snapshot,
)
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
        f"""INSERT INTO notes ({LEGACY_FIELDS}, valid_until, sources, sensitive)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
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
            note.valid_until,
            encode_sources(note.sources, note.primary_id),
            " ".join(note.sensitive) or None,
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
    db.execute("DELETE FROM history")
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
    revisions = []
    for note, classes, session, day, source_id in iter_note_rows(root):
        if note.superseded_at is not None:
            revisions.append(note)
        _insert(db, note, classes, session, day, source_id)
    # Successor foreign keys can point to later rows.
    for note in revisions:
        _record_successor(
            db, note.id, note.superseded_by, note.superseded_by_agent, note.superseded_at
        )
    for gone in root.iterfind("forgotten/gone"):
        _tombstone(db, gone.attrib)


def _record_successor(db: sqlite3.Connection, old: str, new: str | None, by: str, at: str) -> None:
    db.execute("UPDATE notes SET superseded_by=? WHERE id=?", (new, old))
    db.execute(
        "INSERT INTO history(note_id, at, by, action) VALUES (?, ?, ?, 'supersede')", (old, at, by)
    )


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
            draft.valid_until,
            sensitive=draft.sensitive,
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

    def supersede(self, note: Note, successor: str, *, by: str, at: str) -> None:
        self._rows = None
        _record_successor(self._db, note.id, successor, by, at)
        self.changed = True

    def extend(self, note: Note, valid_until: str) -> None:
        self._rows = None
        self._db.execute("UPDATE notes SET valid_until=? WHERE id=?", (valid_until, note.id))
        self.changed = True

    def _set_sources(self, note_id: str, sources: Sequence[Source], primary_id: str | None) -> None:
        self._db.execute(
            "UPDATE notes SET sources=? WHERE id=?", (encode_sources(sources, primary_id), note_id)
        )

    def merge(self, note: Note, source: Source) -> None:
        self._rows = None
        contributions = (*(note.sources or ()), replace(source, id="s" + secrets.token_hex(20)))
        self._set_sources(note.id, contributions, note.primary_id)
        self.changed = True

    def contribution(self, note_id: str, by: str) -> tuple[Note, Source]:
        """Include earlier drafts in this transaction when checking a retry."""
        row = self._db.execute(f"SELECT {ROW_FIELDS} FROM notes WHERE id=?", (note_id,)).fetchone()
        note = decode_note(row)
        return note, next(item for item in note.contributors if item.by == by)

    def tighten(self, note: Note, item: Source) -> None:
        if note.by == item.by:
            self._db.execute(
                "UPDATE notes SET sensitive=? WHERE id=?", (" ".join(item.sensitive), note.id)
            )
        else:
            entries = [item if s.by == item.by else s for s in note.sources]
            self._set_sources(note.id, entries, note.primary_id)
        self._rows = None
        self.changed = True

    def _record_forget(
        self, key: str, text: str | None, source: str | None, *, by: str, at: str, reason: str
    ) -> None:
        """A withdrawn source leaves the shared text available to other writers."""
        attributes = {"id": key, "at": at, "by": by, "reason": reason, "v": str(VERSION)}
        if reason != "replaced":
            fields = note_fingerprints(text or "", source, self.salt)
            if text is None:
                del fields["text"]
            for name, made in fields.items():
                prefix = "" if name == "text" else "source-"
                attributes[f"{prefix}digest"] = made.digest
                attributes[f"{prefix}prints"] = " ".join(sorted(made.prints))
        _tombstone(self._db, attributes)

    def forget_sentence(
        self, text: str, *, by: str, at: str, reason: str, run: str | None = None
    ) -> None:
        self._record_forget(
            "private-" + (run or secrets.token_hex(16)), text, None, by=by, at=at, reason=reason
        )
        self.changed = True

    def _forget_source(self, note: Note, source: Source, *, by: str, at: str, reason: str) -> None:
        key = contribution_id(note.id, source)
        self._record_forget(key, None, source.source, by=by, at=at, reason=reason)

    def withdraw(self, note: Note, *, by: str, at: str, reason: str) -> None:
        """Remove one contributor and promote the next writer if needed."""
        self._rows = None
        contributors = note.contributors
        removed = next(source for source in contributors if source.by == by)
        primary, *extras = [item for item in contributors if item.by != by]
        if note.by == by:
            text = primary.text or note.text
            if text != note.text:
                extras = [
                    replace(item, text=None if item.text == text else item.text or note.text)
                    for item in extras
                ]
            line = "l" + secrets.token_hex(16) if primary.source is not None else None
            self._db.execute(
                """UPDATE notes SET by=?, at=?, trust=?, source=?, source_id=?, topics=?,
                   kind=?, text=?, classes='', sensitive=? WHERE id=?""",
                (
                    primary.by,
                    primary.at,
                    primary.trust,
                    primary.source,
                    line,
                    " ".join(primary.topics),
                    primary.kind,
                    text,
                    " ".join(primary.sensitive) or None,
                    note.id,
                ),
            )
        self._set_sources(note.id, extras, primary.id)
        self._forget_source(note, removed, by=by, at=at, reason=reason)
        self.gone.add(note.id)
        self.changed = True

    def forget(self, notes: Sequence[Note], *, by: str, at: str, reason: str) -> None:
        """Remove all content, retaining only metadata and optional keyed fingerprints."""
        for note in notes:
            self.gone.add(note.id)
            # Earlier deletions in this transaction can change the next link and its author.
            if note.superseded_at is not None:
                self._db.execute(
                    """UPDATE history SET (at, by)=(SELECT at, by FROM history WHERE note_id=?)
                       WHERE note_id IN (SELECT id FROM notes WHERE superseded_by=?)""",
                    (note.id, note.id),
                )
            changed = self._db.execute(
                """UPDATE notes SET superseded_by=(SELECT superseded_by FROM notes WHERE id=?)
                   WHERE superseded_by=?""",
                (note.id, note.id),
            ).rowcount
            events = self._db.execute("DELETE FROM history WHERE note_id=?", (note.id,)).rowcount
            if changed or events:
                self._rows = None
            self._db.execute("DELETE FROM notes WHERE id=?", (note.id,))
            self._record_forget(note.id, note.text, note.source, by=by, at=at, reason=reason)
            for source in note.sources or ():
                self._forget_source(note, source, by=by, at=at, reason=reason)
        self.changed = True

    def commit(self) -> bool:
        if not self.changed:
            return False
        db, memory = self._db, self.memory
        db.execute(
            "DELETE FROM projects WHERE NOT EXISTS (SELECT 1 FROM notes WHERE project=projects.id)"
        )
        with closing(db.execute("SELECT DISTINCT session_date FROM notes")) as days:
            if any(not valid_day(day) for (day,) in days):
                raise DamagedMemory(
                    f"the memory file {memory.path} fails validation: invalid session date"
                )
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
