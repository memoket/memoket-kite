"""Text-free receipts are flushed before a memory call returns.

A log rotates at `ROTATE_BYTES` into `NAME.1.jsonl` ... `NAME.{KEEP}.jsonl`, so the
receipts of a busy memory stay bounded while recent use stays readable.
"""

from __future__ import annotations

import json
import os
from collections import Counter
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path

from memoket_kite.agent.store import _set_lock, fsync_directory
from memoket_kite.errors import StorageError

ROTATE_BYTES = 4 * 1024 * 1024
KEEP = 3


@dataclass
class Receipt:
    """One memory call, with ids and policy outcomes only."""

    op: str
    agent: str
    project: str | None
    crossing: bool = False
    notes: list[dict[str, str]] = field(default_factory=list)
    forgot: list[str] = field(default_factory=list)
    moved: list[str] = field(default_factory=list)
    withheld: int = 0
    refused: int = 0
    rules: Counter[str] = field(default_factory=Counter)

    def disclosed(self, note_id: str, action: str, rule: str) -> None:
        self.notes.append({"id": note_id, "action": action, "rule": rule})

    def decided(self, rule: str) -> None:
        self.rules[rule] += 1

    def as_record(self, at: str) -> dict[str, object]:
        record: dict[str, object] = {
            "at": at,
            "agent": self.agent,
            "op": self.op,
            "project": self.project,
        }
        if self.crossing:
            record["crossing"] = True
        if self.moved:
            record["moved"] = self.moved
        return record | {
            "notes": self.notes,
            "forgot": self.forgot,
            "withheld": self.withheld,
            "refused": self.refused,
            "rules": dict(sorted(self.rules.items())),
        }


def append(path: Path, receipt: Receipt, at: str) -> None:
    """Append one receipt, stamped `at`, to the log at `path`."""
    append_record(path, receipt.as_record(at))


def append_record(path: Path, record: dict, *, rotate_at: int | None = None) -> None:
    """Append `record` durably. A lock file beside the log serializes every writer, so
    finishing an interrupted rotation, rotating a full log and appending are one step.
    """
    data = (json.dumps(record, separators=(",", ":")) + "\n").encode("utf-8")
    limit = rotate_at or ROTATE_BYTES
    try:
        with _log_lock(path):
            _promote(path)
            created = not path.exists()
            descriptor = _open_live(path)
            try:
                end = _complete_end(descriptor)
                os.ftruncate(descriptor, end)
                if end and end + len(data) > limit:
                    os.close(descriptor)
                    descriptor = -1
                    created = _rotate(path) or created
                    descriptor = _open_live(path)
                written = 0
                while written < len(data):
                    count = os.write(descriptor, data[written:])
                    if count == 0:
                        raise OSError("the file took no more bytes")
                    written += count
                os.fsync(descriptor)
            finally:
                if descriptor >= 0:
                    os.close(descriptor)
        if created:
            fsync_directory(path.parent)
    except OSError as error:
        raise StorageError(f"could not write the receipt to {path}: {error}") from error


def well_formed(record: object) -> bool:
    """Whether a read receipt has the fields readers use, each of the right type."""
    if not isinstance(record, dict) or not isinstance(record.get("at"), str):
        return False
    notes = record.get("notes", [])
    if not isinstance(notes, list) or not all(
        isinstance(note, dict) and isinstance(note.get("action", ""), str) for note in notes
    ):
        return False
    lists = (record.get("forgot", []), record.get("moved", []))
    counts = (record.get("withheld", 0), record.get("refused", 0))
    return (
        all(isinstance(value, list) for value in lists)
        and all(isinstance(value, int) for value in counts)
        and isinstance(record.get("op", ""), str)
        and isinstance(record.get("agent", ""), str)
    )


def stamp(path: Path) -> tuple[tuple[int, int, int] | None, ...]:
    """Changes whenever any log of `path` is appended to, rotated or replaced."""
    stamps = []
    for log in [*archives(path), _rotating(path), path]:
        try:
            status = log.stat()
        except FileNotFoundError:
            stamps.append(None)
        else:
            stamps.append((status.st_ino, status.st_size, status.st_mtime_ns))
    return tuple(stamps)


def archives(path: Path) -> list[Path]:
    """The rotated logs of `path`, oldest first."""
    return [_archive(path, number) for number in range(KEEP, 0, -1)]


def read(path: Path) -> tuple[list[dict[str, object]], bool]:
    """Read the archives, then the live log. Ignore and report an incomplete last line.

    A rotation between two of those reads would skip or repeat a log, so a read that
    sees one tries again, and in the end reads under the writers' lock.
    """
    for _ in range(3):
        before = stamp(path)
        found = _read_all(path)
        if stamp(path) == before:
            return found
    try:
        with _log_lock(path):
            return _read_all(path)
    except OSError:
        return found  # a folder this reader may not write to; the last read stands


def _read_all(path: Path) -> tuple[list[dict[str, object]], bool]:
    records: list[dict[str, object]] = []
    for log in [*archives(path), _rotating(path)]:
        records += _read_one(log)[0]
    live, incomplete = _read_one(path)
    return records + live, incomplete


def _read_one(path: Path) -> tuple[list[dict[str, object]], bool]:
    try:
        data = path.read_bytes()
    except FileNotFoundError:
        return [], False
    except OSError as error:
        raise StorageError(f"could not read the receipts in {path}: {error}") from error
    lines = data.split(b"\n")
    incomplete = lines.pop() != b""
    records = []
    for number, line in enumerate(lines, start=1):
        try:
            records.append(json.loads(line))
        except ValueError:
            raise StorageError(f"line {number} of {path} is not a receipt") from None
    return records, incomplete


@contextmanager
def _log_lock(path: Path) -> Iterator[None]:
    """Hold the lock file beside `path`; it stays put while the log itself is renamed."""
    lock = path.with_name(f"{path.name}.lock")
    descriptor = os.open(lock, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        _set_lock(descriptor, acquire=True)
        try:
            yield
        finally:
            _set_lock(descriptor, acquire=False)
    finally:
        os.close(descriptor)


def _open_live(path: Path) -> int:
    descriptor = os.open(path, os.O_RDWR | os.O_CREAT | os.O_APPEND, 0o600)
    try:
        os.chmod(path, 0o600)
    except BaseException:
        os.close(descriptor)
        raise
    return descriptor


def _rotate(path: Path) -> bool:
    """Archive the live log as `.1`, shifting older archives up and dropping the oldest.

    The live log moves aside first: where an open file cannot be renamed, as on
    Windows, nothing changes and the log keeps growing.
    """
    try:
        os.replace(path, _rotating(path))
    except PermissionError:
        return False
    _promote(path)
    return True


def _promote(path: Path) -> None:
    """Move a log set aside for rotation to `.1`, also after a rotation was interrupted.

    The logs are renumbered newest first into the slots `.1` to `.KEEP`, oldest move
    first, so no rename overwrites a log that is still to be kept.
    """
    pending = _rotating(path)
    if not pending.exists():
        return
    logs = [pending, *(log for log in reversed(archives(path)) if log.exists())]
    for dropped in logs[KEEP:]:
        dropped.unlink()
    for number, log in reversed(list(enumerate(logs[:KEEP], start=1))):
        target = _archive(path, number)
        if log != target:
            os.replace(log, target)


def _archive(path: Path, number: int) -> Path:
    return path.with_name(f"{path.stem}.{number}{path.suffix}")


def _rotating(path: Path) -> Path:
    return path.with_name(f"{path.stem}.rotating{path.suffix}")


def _complete_end(descriptor: int) -> int:
    """Find the last newline without reading the whole log."""
    end = os.lseek(descriptor, 0, os.SEEK_END)
    while end > 0:
        start = max(0, end - 4096)
        os.lseek(descriptor, start, os.SEEK_SET)
        block = os.read(descriptor, end - start)
        found = block.rfind(b"\n")
        if found >= 0:
            return start + found + 1
        end = start
    return 0
