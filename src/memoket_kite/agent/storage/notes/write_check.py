"""Check that an edit produces a loadable codebook."""

from __future__ import annotations

import re
import sqlite3
import xml.etree.ElementTree as ET
from collections.abc import Sequence
from contextlib import closing
from dataclasses import dataclass
from datetime import date
from pathlib import Path

from memoket_kite.agent.storage import database as sql
from memoket_kite.agent.storage import schema
from memoket_kite.agent.storage.notes.codebook import check_tree, xml_tombstones
from memoket_kite.agent.storage.notes.records import Note, Snapshot
from memoket_kite.agent.storage.notes.rows import (
    CODEBOOK_TEXT,
    NOTE_TEXT,
    ROW_FIELDS,
    read_snapshot,
    render_codebook,
    text_fields,
)
from memoket_kite.errors import StorageError

# XML excludes most control bytes and the code points U+FFFE and U+FFFF.
_XML_BYTES = bytes([9, 10, 13, *range(0x20, 0x100)])
_NOT_CHARACTERS = re.compile(b"\xef\xbf[\xbe\xbf]")
# Bound the number of SQL parameters in the query for added rows.
_ADDED_LIMIT = 256


def read_edit(db: sqlite3.Connection, root: ET.Element) -> tuple[Snapshot, WriteCheck | None]:
    """Read every note once and retain the evidence needed for validation."""
    try:
        with closing(db.cursor()) as cursor:
            cursor.row_factory = None
            rows = cursor.execute(f"SELECT {ROW_FIELDS} FROM notes ORDER BY position").fetchall()
    except (sqlite3.Error, UnicodeError):
        return read_snapshot(db, root), None
    found = _loadable(rows)
    if found is None:
        for row in rows:
            text_fields(sql.checked_row(None, row[:13]), NOTE_TEXT)
    notes = tuple(Note(*row[:3], tuple(row[3].split()), *row[4:13]) for row in rows)
    snapshot = Snapshot(notes, tuple(xml_tombstones(root)))
    return snapshot, (WriteCheck(True, *found) if found is not None else WriteCheck(False))


def _xml_characters(text: str) -> bool:
    """Whether XML 1.0 can carry every character of `text`, as KITE's loader requires."""
    try:
        data = text.encode("utf-8")
    except UnicodeEncodeError:
        return False
    if data.translate(None, _XML_BYTES):
        return False
    return text.isascii() or _NOT_CHARACTERS.search(data) is None


def _unit_date(day: str) -> bool:
    """Whether KITE's loader takes `day` as the date of a session."""
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day):
        return False
    try:
        date.fromisoformat(day)
    except ValueError:
        return False
    return True


def _loadable(rows: Sequence[tuple]) -> tuple[frozenset[str], frozenset[str]] | None:
    """Return unique note and citation ids when each row is safe to render."""
    if not rows:
        return frozenset(), frozenset()
    columns = tuple(zip(*rows))
    try:
        # Joining also rejects non-text values in a single pass.
        values = "\n".join(
            "\n".join(column)
            if index in CODEBOOK_TEXT
            else "\n".join([value for value in column if value is not None])
            for index, column in enumerate(columns)
        )
        ids, sessions, days = columns[0], columns[14], columns[15]
        cited = [line for source, line in zip(columns[4], columns[16]) if source is not None]
        # The loader splits line ids on whitespace.
        shaped = " ".join(cited).split() == cited
    except TypeError:
        return None
    if not (
        shaped
        and _xml_characters(values)
        and all(map(str.strip, ids))
        and "" not in sessions
        and tuple(map(str.strip, sessions)) == sessions
        and all(map(_unit_date, set(days)))
    ):
        return None
    unique, lines = frozenset(ids), frozenset(cited)
    if len(unique) != len(ids) or len(lines) != len(cited):
        return None
    return unique, lines


@dataclass(frozen=True)
class WriteCheck:
    """Loadability, note ids and cited line ids at the start of an edit."""

    loadable: bool
    ids: frozenset[str] = frozenset()
    cited: frozenset[str] = frozenset()

    def loadable_after(self, db: sqlite3.Connection, path: Path, added: Sequence[int]) -> bool:
        """Prove unchanged rows and new rows load together, or require a full load."""
        if not self.loadable or len(added) > _ADDED_LIMIT:
            return False
        try:
            # UTF-16 byte sequences can compare unequal in SQLite but decode identically.
            if db.execute("PRAGMA main.encoding").fetchone() != ("UTF-8",):
                return False
            if not schema.kite_schema(db):
                return False
            marks = ", ".join("?" * len(added))
            with closing(db.cursor()) as cursor:
                selected = cursor.execute(
                    f"SELECT position, {ROW_FIELDS} FROM notes WHERE position IN ({marks}) "
                    "ORDER BY position",
                    tuple(added),
                ).fetchall()
            # A custom adapter can bind a different rowid. Render the verified rows directly.
            if [row[0] for row in selected] != sorted(added):
                return False
            rows = [row[1:] for row in selected]
            found = _loadable(rows)
            if found is None or not self.ids.isdisjoint(found[0]):
                return False
            if not self.cited.isdisjoint(found[1]):
                return False
            check_tree(render_codebook(db, path, rows), path)
        except (StorageError, sqlite3.Error, ValueError):
            return False
        return True
