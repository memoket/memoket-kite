"""SQLite fixtures for migration, erasure and recovery."""

from __future__ import annotations

import os
import sqlite3
import tempfile
from contextlib import closing
from pathlib import Path

import pytest

from memoket_kite._durable import folds_case

POSIX = pytest.mark.skipif(os.name != "posix", reason="POSIX links to folders")


FOLDS = pytest.mark.skipif(
    not folds_case(Path(tempfile.gettempdir())),
    reason="requires a case-insensitive filesystem",
)


LEGACY_TEXT = "The lighthouse lens is made of zircon crystal."


def write_legacy(path, project, *, key="legacyF1"):
    path.parent.mkdir(parents=True, exist_ok=True)
    data = f"""<codebook id="agents" governed="kite-policy/0.1" format="1">
    <vocab><topic code="notes"/></vocab>
    <timeline>
      <session id="legacy" date="2026-12-04" project="{project.id}" title="demo">
        <line id="legacyL1" who="codex">file:design.md</line>
        <fact id="{key}" by="codex" origin="agent" speaker="agent"
              trust="user" src="legacyL1" at="2026-12-04T08:00:00Z">{LEGACY_TEXT}</fact>
      </session>
    </timeline>
    </codebook>""".encode()
    path.write_bytes(data)
    return data


def open_viewer(path: Path) -> sqlite3.Connection:
    """Open a database browser connection."""
    return sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True, isolation_level=None)


def damage_an_index(path: Path) -> None:
    """Flip one byte inside a key of an index. The b-tree stays well formed."""
    with closing(sqlite3.connect(path, isolation_level=None)) as db:
        (root,) = db.execute(
            "SELECT rootpage FROM sqlite_master WHERE name='notes_session'"
        ).fetchone()
        (session,) = db.execute("SELECT session_id FROM notes ORDER BY position LIMIT 1").fetchone()
    data = bytearray(path.read_bytes())
    size = int.from_bytes(data[16:18], "big")
    at = data.find(session.encode(), (root - 1) * size, root * size)
    assert at > 0
    data[at + len(session) - 1] ^= 0x01
    path.write_bytes(bytes(data))
    with closing(sqlite3.connect(path, isolation_level=None)) as db:
        assert db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]


def spoil_date_on_marker_change(db, action, key):
    row = "NEW" if action == "INSERT" else "OLD"
    db.execute(
        f"""CREATE TRIGGER spoil AFTER {action} ON meta WHEN {row}.key='{key}'
            BEGIN UPDATE notes SET session_date='2026-02-31'; END"""
    )
