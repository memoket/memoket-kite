"""Decode SQLite rows into snapshots and portable codebooks."""

from __future__ import annotations

import sqlite3
import xml.etree.ElementTree as ET
from collections.abc import Iterable, Sequence
from contextlib import closing
from pathlib import Path

from memoket_kite.agent.storage import DamagedMemory
from memoket_kite.agent.storage.accounts import rows as access_rows
from memoket_kite.agent.storage.erasure.salt import FINGERPRINTS
from memoket_kite.agent.storage.notes.codebook import (
    ROOT_TOPIC,
    check_root,
    empty_memory,
    xml_tombstones,
)
from memoket_kite.agent.storage.notes.records import KITE_KINDS, Note, Snapshot
from memoket_kite.storage import GOVERNED

NOTE_FIELDS = (
    "id, kind, text, topics, source, scope, project, project_name, by, at, origin, speaker, trust"
)
ROW_FIELDS = f"{NOTE_FIELDS}, classes, session_id, session_date, source_id"
# The columns of a note row that must hold text: all but source, project and project_name.
NOTE_TEXT = (0, 1, 2, 3, 5, 8, 9, 10, 11, 12)
# A codebook row adds classes, session_id and session_date, and the optional source_id.
CODEBOOK_TEXT = (*NOTE_TEXT, 13, 14, 15)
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


def read_snapshot(db: sqlite3.Connection, root: ET.Element) -> Snapshot:
    with closing(db.execute(f"SELECT {NOTE_FIELDS} FROM notes ORDER BY position")) as rows:
        notes = tuple(
            Note(*row[:3], tuple(row[3].split()), *row[4:])
            for row in (text_fields(row, NOTE_TEXT) for row in rows)
        )
    return Snapshot(notes, tuple(xml_tombstones(root)))


def render_codebook(
    db: sqlite3.Connection, path: Path, rows: Sequence[tuple] | None = None
) -> ET.Element:
    """Render all or selected notes with the full set of tombstones."""
    access_rows.validate(db)
    root = read_header(db, path)
    if rows is not None:
        return _render_notes(root, rows)
    # Tracebacks can retain cursors and their locks after validation fails.
    with closing(db.execute(f"SELECT {ROW_FIELDS} FROM main.notes ORDER BY position")) as notes:
        return _render_notes(root, notes)


def _render_notes(root: ET.Element, rows: Iterable[tuple]) -> ET.Element:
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
            "at": at,
            "by": by,
        }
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
    return root
