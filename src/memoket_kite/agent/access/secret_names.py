"""Index keychain names and placeholder ids without storing secret values."""

from __future__ import annotations

import re
from collections.abc import Iterator, Sequence
from contextlib import AbstractContextManager, contextmanager
from dataclasses import asdict, dataclass
from datetime import datetime
from pathlib import Path

from memoket_kite.agent.access import keychain
from memoket_kite.agent.storage.index import locked_index, read_index, write_index
from memoket_kite.agent.storage.store import MemoryFile, Note
from memoket_kite.errors import ConfigurationError, StorageError

_INLINE = re.compile(rf"\[secret ({keychain.NAME.pattern}) in the system keychain\]")


def placeholder(name: str) -> str:
    return f"[secret {name} in the system keychain]"


@dataclass(frozen=True)
class SecretName:
    memory: str
    name: str
    note: str
    created: str

    def matches(self, note: Note) -> bool:
        """Check the placeholder as well as the id, which an import can reuse."""
        if note.id != self.note:
            return False
        if note.source == f"keychain:{self.name}":
            return True
        marker = placeholder(self.name)
        return note.origin == "agent" and (marker in note.text or marker in (note.source or ""))


def locked(home: Path) -> AbstractContextManager[None]:
    return locked_index(home, "secrets")


def load(home: Path) -> list[SecretName]:
    entries = []
    seen = set()
    try:
        for row in read_index(home, "secrets"):
            entry = SecretName(**row)
            keychain.validate_name(entry.name)
            pair = (entry.memory, entry.name)
            if (
                not re.fullmatch(r"[a-f0-9]{24}", entry.memory)
                or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", entry.note)
                or pair in seen
            ):
                raise ValueError
            datetime.strptime(entry.created, "%Y-%m-%dT%H:%M:%SZ")
            entries.append(entry)
            seen.add(pair)
    except (ConfigurationError, TypeError, ValueError):
        raise StorageError(f"{home / 'secrets.json'} is damaged") from None
    return entries


def save(home: Path, entries: Sequence[SecretName]) -> None:
    """Replace the index while holding its lock."""
    write_index(home, "secrets", [asdict(entry) for entry in entries])


@contextmanager
def changing(home: Path, before: list[SecretName], after: list[SecretName]) -> Iterator[None]:
    """Under lock, restore the prior index if the save or keychain change fails."""
    try:
        save(home, after)
        yield
    except BaseException:
        # A failed directory flush can leave the replacement visible.
        if load(home) != before:
            save(home, before)
        raise


def for_memory(entries: Sequence[SecretName], ids: tuple[str, str]) -> list[SecretName]:
    return [entry for entry in entries if entry.memory in ids]


def list_secrets(home: Path, file: MemoryFile) -> list[tuple[SecretName, bool]]:
    """Show which names still have placeholders, including those in other projects."""
    ids = keychain.memory_ids(file.path)
    entries = for_memory(load(home), ids)
    return check_placeholders(file, entries)


def check_placeholders(
    file: MemoryFile, entries: Sequence[SecretName]
) -> list[tuple[SecretName, bool]]:
    notes = {note.id: note for note in file.snapshot().notes}
    return [(entry, entry.note in notes and entry.matches(notes[entry.note])) for entry in entries]


def find(entries: Sequence[SecretName], path: Path, name: str) -> SecretName | None:
    """Find an account by name, preferring the supplied path spelling."""
    current, supplied = keychain.memory_ids(path)
    for entry in entries:
        if entry.memory == supplied and entry.name == name:
            return entry
    return next((e for e in entries if e.memory == current and e.name == name), None)


def backend_for(path: Path, entry: SecretName | None) -> keychain.Keychain:
    """Use the path spelling recorded for this account."""
    if entry is not None and entry.memory != keychain.memory_id(path):
        backend = keychain.backend(path, legacy=True)
    else:
        backend = keychain.backend(path)
    if not backend.available():
        raise StorageError(keychain.UNAVAILABLE)
    return backend


def placeholders(notes: Sequence[Note]) -> Iterator[tuple[str, str]]:
    """Find terminal and inline placeholders independently of the local index."""
    for note in notes:
        if note.origin == "agent":
            for field in (note.text, note.source or ""):
                for name in _INLINE.findall(field):
                    yield name, note.id
            continue
        if note.origin != "user" or not note.source or not note.source.startswith("keychain:"):
            continue
        name = note.source.removeprefix("keychain:")
        try:
            keychain.validate_name(name)
        except ConfigurationError:
            continue
        yield name, note.id
