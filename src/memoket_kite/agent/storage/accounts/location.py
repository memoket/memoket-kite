"""Bind a home, memory or active edit to the same local access tables."""

from __future__ import annotations

from pathlib import Path

from memoket_kite.agent.storage.accounts import index as access_index
from memoket_kite.agent.storage.notes.edit import Edit
from memoket_kite.agent.storage.store import MemoryFile, open_file

Location = Path | MemoryFile | Edit


def memory(location: Location) -> MemoryFile:
    if isinstance(location, Edit):
        return location.memory
    if isinstance(location, MemoryFile):
        return location
    return open_file(home=location)


def folder(location: Location) -> Path:
    if isinstance(location, Path):
        return location
    return memory(location).home


def read_rows(location: Location, key: str) -> list[dict]:
    db = location.db if isinstance(location, Edit) else None
    return access_index.read_rows(memory(location), key, db)


def other_accounts(location: Location) -> set[tuple[str, str]]:
    db = location.db if isinstance(location, Edit) else None
    return access_index.other_accounts(memory(location), db)


def save_rows(location: Location, key: str, rows: list[dict]) -> None:
    if isinstance(location, Edit):
        access_index.save_rows(location.memory, key, rows, location.db)
        location.changed = True
    else:
        access_index.save_rows(memory(location), key, rows)
