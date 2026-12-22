"""Decode SQLite rows into snapshots and portable codebooks."""

from __future__ import annotations

import sqlite3
import xml.etree.ElementTree as ET
from collections.abc import Iterable, Sequence
from contextlib import closing
from pathlib import Path

from memoket_kite.agent.storage import DamagedMemory
from memoket_kite.agent.storage import database as sql
from memoket_kite.agent.storage.accounts import rows as access_rows
from memoket_kite.agent.storage.erasure.salt import FINGERPRINTS
from memoket_kite.agent.storage.notes.codebook import (
    ROOT_TOPIC,
    check_root,
    empty_memory,
    xml_tombstones,
)
from memoket_kite.agent.storage.notes.records import KITE_KINDS, Note, Snapshot
from memoket_kite.agent.storage.notes.revisions import decode_sources, validate_links, validate_note
from memoket_kite.storage import GOVERNED

NOTE_FIELDS = (
    "id, kind, text, topics, source, scope, project, project_name, by, at, origin, speaker, trust"
)
_REVISION_FIELDS = "valid_until, superseded_by, sources"
LEGACY_FIELDS = f"{NOTE_FIELDS}, classes, session_id, session_date, source_id"
ROW_FIELDS = f"{LEGACY_FIELDS}, {_REVISION_FIELDS}, sensitive"
ROW_INDEX = {name: i for i, name in enumerate(ROW_FIELDS.split(", "))}
NOTE_TEXT = tuple(
    ROW_INDEX[name]
    for name in NOTE_FIELDS.split(", ")
    if name not in ("source", "project", "project_name")
)
CODEBOOK_TEXT = (
    *NOTE_TEXT,
    ROW_INDEX["classes"],
    ROW_INDEX["session_id"],
    ROW_INDEX["session_date"],
)
_TEXT_OR_NONE = frozenset((str, type(None)))
GONE = ("id", "at", "by", "reason", "v", *FINGERPRINTS)
GONE_COLUMNS = ", ".join(name.replace("-", "_") for name in GONE)


def text_fields(row: tuple, required: Sequence[int]) -> tuple:
    """Reject non-text values and missing required fields, even on damaged pages."""
    if not _TEXT_OR_NONE.issuperset(map(type, row)) or None in map(row.__getitem__, required):
        raise DamagedMemory("the memory database has a missing or non-text value in a field")
    return row


def read_meta(db: sqlite3.Connection) -> dict[str, str | None]:
    with closing(db.execute("SELECT key, value FROM main.meta")) as rows:
        return dict(text_fields(row, (0,)) for row in rows)


def read_header(db: sqlite3.Connection, path: Path) -> ET.Element:
    """Build only the header and tombstones needed by the salt and policy checks."""
    meta = read_meta(db)
    root = empty_memory()
    root.set("format", meta.get("format") or "")
    root.set(GOVERNED, meta.get("governed") or "")
    check_root(root, path)
    if not meta.get("memory_id"):
        raise DamagedMemory(f"the memory file {path} has no memory id")
    forgotten = root.find("forgotten")
    if key := meta.get("salt_key"):
        forgotten.set("key", key)
    with closing(db.execute(f"SELECT {GONE_COLUMNS} FROM main.tombstones ORDER BY rowid")) as rows:
        for row in rows:
            text_fields(row, (0,))
            ET.SubElement(forgotten, "gone", {k: v for k, v in zip(GONE, row) if v is not None})
    if db.execute("SELECT 1 FROM main.tombstones JOIN main.notes USING(id) LIMIT 1").fetchone():
        raise DamagedMemory(f"{path} lists a note as forgotten that it still holds")
    return root


def _history(db: sqlite3.Connection) -> dict[str, tuple[str, str]]:
    events = {}
    with closing(db.execute("SELECT note_id, at, by, action FROM main.history")) as rows:
        for row in rows:
            key, at, actor, action = text_fields(row, (0, 1, 2, 3))
            if action != "supersede" or key in events:
                raise DamagedMemory("the memory holds an invalid history entry")
            events[key] = at, actor
    return events


def decode_note(row: tuple, event: tuple[str, str] | None = None) -> Note:
    until, successor, sources, sensitive = row[-4:]
    at, actor = event or (None, None)
    note = Note(
        *row[:3],
        tuple(row[3].split()),
        *row[4:13],
        until,
        successor,
        at,
        actor,
        *decode_sources(sources),
        sensitive=tuple((sensitive or "").split()),
    )
    validate_note(note)
    return note


def decode_notes(
    db: sqlite3.Connection, root: ET.Element, rows: list[tuple], previous: Snapshot | None = None
) -> Snapshot:
    """Reuse a cached note only if its row and separate history entry match."""
    history = _history(db)
    linked = bool(history)
    notes = []
    cached = previous._read_rows if previous is not None else ()
    for position, row in enumerate(rows):
        event = history.pop(row[0], None) if history else None
        if position < len(cached) and row == cached[position]:
            old = previous.notes[position]
            if event == (
                (old.superseded_at, old.superseded_by_agent) if old.superseded_at else None
            ):
                rows[position] = cached[position]
                notes.append(old)
                continue
        if previous is not None:
            text_fields(sql.checked_row(None, row), NOTE_TEXT)
        notes.append(decode_note(row, event))
    if history:
        raise DamagedMemory("the memory holds history for a missing note")
    if linked:
        validate_links(notes)
    return Snapshot(
        tuple(notes), tuple(xml_tombstones(root)), tuple(rows) if previous is not None else ()
    )


def note_rows(db: sqlite3.Connection, fields: str) -> list[tuple]:
    with closing(db.cursor()) as cursor:
        cursor.row_factory = None
        return cursor.execute(f"SELECT {fields} FROM notes ORDER BY position").fetchall()


def read_snapshot(
    db: sqlite3.Connection, root: ET.Element, previous: Snapshot | None = None
) -> Snapshot:
    rows = note_rows(db, f"{NOTE_FIELDS}, {_REVISION_FIELDS}, sensitive")
    return decode_notes(db, root, rows, previous or Snapshot())


def render_codebook(
    db: sqlite3.Connection,
    path: Path,
    rows: Sequence[tuple] | None = None,
    *,
    check_access: bool = True,
) -> ET.Element:
    """Render all or selected notes with the full set of tombstones."""
    if check_access:
        access_rows.validate(db)
    root = read_header(db, path)
    if rows is not None:
        return _render_notes(root, rows, {})
    version = db.execute("PRAGMA main.user_version").fetchone()[0]
    fields = ROW_FIELDS
    if version < 4:
        revisions = _REVISION_FIELDS if version >= 3 else "NULL, superseded_by, NULL"
        fields = f"{LEGACY_FIELDS}, {revisions}, NULL"
    history = _history(db) if version >= 3 else {}
    # A validation error can keep a cursor with unread rows alive in its traceback.
    # Close it before the connection so SQLite releases the writer lock immediately.
    with closing(db.execute(f"SELECT {fields} FROM main.notes ORDER BY position")) as notes:
        return _render_notes(root, notes, history)


def _render_notes(
    root: ET.Element, rows: Iterable[tuple], history: dict[str, tuple[str, str]]
) -> ET.Element:
    vocab, timeline = root.find("vocab"), root.find("timeline")
    topics = {ROOT_TOPIC: vocab.find("topic")}
    sessions = {}
    uses = set()
    for row in rows:
        text_fields(row, CODEBOOK_TEXT)
        (
            note_id,
            kind,
            text,
            codes,
            source,
            scope,
            project,
            name,
            by,
            at,
            origin,
            speaker,
            trust,
            classes,
            session_id,
            day,
            source_id,
            valid_until,
            successor,
            sources,
            sensitive,
        ) = row
        if session_id not in sessions:
            attrs = {"id": session_id, "date": day, "t": at[11:16], "agent": by}
            if project:
                attrs.update(title=name or "", project=project)
            sessions[session_id] = ET.SubElement(timeline, "session", attrs)
        session = sessions[session_id]
        fact = {
            "id": note_id,
            "kind": KITE_KINDS.get(kind, "other"),
            "who": by,
            "topics": codes,
            "note": kind,
            "scope": scope,
            "origin": origin,
            "speaker": speaker,
            "trust": trust,
            "classes": classes,
        }
        if at != day:
            fact["at"] = at
        fact["by"] = by
        if valid_until is not None:
            fact["valid-until"] = valid_until
        if successor is not None:
            fact["superseded-by"] = successor
        if note_id in history:
            fact["superseded-at"], fact["superseded-by-agent"] = history.pop(note_id)
        if sensitive is not None:
            fact["sensitive"] = sensitive
        if sources is not None:
            fact["sources"] = sources
        if source is not None:
            fact["src"] = source_id or ""
            ET.SubElement(session, "line", id=fact["src"], who=by).text = source
        ET.SubElement(session, "fact", fact).text = text
        for code in sorted(codes.split()):
            if (session_id, code) in uses:
                continue
            uses.add((session_id, code))
            if code not in topics:
                topics[code] = ET.SubElement(
                    vocab,
                    "topic",
                    code=code,
                    status="canonical",
                    parents=ROOT_TOPIC,
                    born=session_id,
                )
            ET.SubElement(topics[code], "use", unit=session_id, bucket=day[:7])
    if history:
        raise DamagedMemory("the memory holds history for a missing note")
    return root
