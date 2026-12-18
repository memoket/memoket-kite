"""Check that an edit produces a loadable codebook."""

from __future__ import annotations

import re
import sqlite3
import xml.etree.ElementTree as ET
from collections.abc import Sequence
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path

from memoket_kite.agent.storage import schema
from memoket_kite.agent.storage.dates import valid_day, valid_stamp
from memoket_kite.agent.storage.notes.codebook import check_tree
from memoket_kite.agent.storage.notes.records import NAME, SCOPES, Snapshot
from memoket_kite.agent.storage.notes.rows import (
    CODEBOOK_TEXT,
    ROW_FIELDS,
    ROW_INDEX,
    decode_notes,
    note_rows,
    read_snapshot,
    render_codebook,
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
        rows = note_rows(db, ROW_FIELDS)
    except (sqlite3.Error, UnicodeError):
        return read_snapshot(db, root), None
    found = _loadable(rows)
    if found is None:
        return read_snapshot(db, root), WriteCheck(False)
    snapshot = decode_notes(db, root, rows)
    # A shared legacy session takes its project from the first row when rendered.
    if any(note.superseded_at for note in snapshot.notes) and len(
        {r[ROW_INDEX["session_id"]] for r in rows}
    ) != len(rows):
        return snapshot, WriteCheck(False)
    return snapshot, WriteCheck(True, *found)


def _xml_characters(text: str) -> bool:
    """Whether XML 1.0 can carry every character of `text`, as KITE's loader requires."""
    try:
        data = text.encode("utf-8")
    except UnicodeEncodeError:
        return False
    if data.translate(None, _XML_BYTES):
        return False
    return text.isascii() or _NOT_CHARACTERS.search(data) is None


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
        ids = columns[ROW_INDEX["id"]]
        sessions = columns[ROW_INDEX["session_id"]]
        days = columns[ROW_INDEX["session_date"]]
        cited = [
            line
            for source, line in zip(columns[ROW_INDEX["source"]], columns[ROW_INDEX["source_id"]])
            if source is not None
        ]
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
        and set(columns[ROW_INDEX["scope"]]).issubset(SCOPES)
        and all(
            NAME.fullmatch(project)
            for project in set(columns[ROW_INDEX["project"]])
            if project is not None
        )
        and all(map(valid_stamp, set(columns[ROW_INDEX["at"]])))
        and all(map(valid_day, set(days)))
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
