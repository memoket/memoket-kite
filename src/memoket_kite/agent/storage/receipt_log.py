"""Append, rotate and merge private, text-free memory receipts."""

from __future__ import annotations

import errno
import hashlib
import io
import json
import os
import re
import secrets
import stat
from collections import Counter
from collections.abc import Iterator, Sequence
from contextlib import AbstractContextManager, contextmanager, nullcontext, suppress
from contextvars import ContextVar
from dataclasses import asdict, dataclass
from pathlib import Path

from memoket_kite import _platform
from memoket_kite._durable import (
    STAGED,
    UnsafeLocation,
    change_mode,
    check_managed_folder,
    fsync_directory,
    list_managed,
    place,
    private_directory,
    remove_file,
    remove_managed,
    stage,
)
from memoket_kite.agent.deadline import QueryTimeout
from memoket_kite.agent.storage.locks import exclusive_lock
from memoket_kite.agent.storage.publication import Publication
from memoket_kite.agent.storage.receipts import (
    SHORTEST,
    Receipt,
    Records,
    decode_line,
    encode_record,
    logs_coverage,
    parse_record,
    valid_count,
    valid_digest,
    well_formed,
)
from memoket_kite.errors import StorageError

ROTATE_BYTES = 4 * 1024 * 1024
KEEP = 3

_GENERATION = "generation.json"
_NO_FOLLOW = getattr(os, "O_NOFOLLOW", 0)


_pending: ContextVar[tuple[Path, str] | None] = ContextVar("pending_receipt", default=None)


@contextmanager
def pending(path: Path, operation: Publication) -> Iterator[None]:
    """Keep the previous log generation visible until the SQLite commit."""
    try:
        with _log_lock(path):
            _settle(path)
            with _guarded_append(path, operation):
                token = _pending.set((path, operation.run))
                try:
                    yield
                finally:
                    _pending.reset(token)
    except OSError as error:
        raise StorageError("Could not publish the memory receipt.") from error


def append(path: Path, receipt: Receipt, at: str) -> None:
    """Append one receipt, stamped `at`, to the log at `path`."""
    record = receipt.as_record(at)
    try:
        if _pending.get() == (path, receipt.run):
            _append_locked(path, record, encode_record(record), ROTATE_BYTES)
        else:
            append_record(path, record)
    except QueryTimeout:
        if not receipt.stopped:
            raise
        # An expired reader cannot wait for a busy receipt writer.
        run = secrets.token_hex(16)
        folder = path.with_suffix(".stopped")
        try:
            private_directory(folder)
            data = encode_record(record | {"run": run})
            place(stage(folder, data), folder / f"{run}.jsonl")
        except OSError as error:
            raise StorageError(f"could not save the stopped receipt: {error}") from error


def _stopped(path: Path) -> Iterator[tuple[Path, dict]]:
    """Read complete pending timeout receipts without waiting on the live log."""
    folder = path.with_suffix(".stopped")
    for name in list_managed(folder, re.compile(r"[0-9a-f]{32}\.jsonl")):
        entry = folder / name
        data = _log_data(entry)
        if data is None:
            continue
        record = parse_record(data)
        if not record or not record.get("stopped") or record.get("run") != entry.stem:
            raise StorageError(f"invalid stopped receipt in {entry}")
        yield entry, record


def _contains_receipt(log: Path, record: dict, data: bytes) -> bool:
    run = record.get("run")
    for line in io.BytesIO(_bytes(log)):
        if not line.endswith(b"\n"):
            continue
        if _identity(line) == data:
            return True
        if run and b'"run"' in line and (saved := parse_record(line)) and saved.get("run") == run:
            return True
    return False


@contextmanager
def _guarded_append(path: Path, operation: Publication | None = None) -> Iterator[None]:
    """Keep the old generation visible until an attachment receipt is flushed and closed."""
    logs = [_bytes(log) for log in [path, *reversed(archives(path))]]
    while len(logs) > 1 and not logs[-1]:
        logs.pop()
    _stage_generation(path, logs, operation)
    try:
        yield
        if operation is None:
            remove_file(_merging(path) / _GENERATION)
    except BaseException:
        # The mark keeps the old logs authoritative even if restoration is interrupted.
        with suppress(OSError, StorageError):
            _switch(path)
        raise
    with suppress(OSError, StorageError):
        _discard(path)


def append_record(
    path: Path, record: dict, *, rotate_at: int | None = None, once: bool = False
) -> None:
    """Append durably under the log lock. With once, check the archives for retries."""
    data = encode_record(record)
    limit = rotate_at or ROTATE_BYTES
    try:
        with _log_lock(path):
            attachment = record.get("op") in ("attach", "detach")
            _settle(path, appending=not attachment)
            if once:
                logs = [path, *archives(path)]
                if _platform.windows():
                    logs.append(_rotating(path))
                for log in logs:
                    if _contains_receipt(log, record, data):
                        # A crash could have left the complete line just before fsync.
                        with os.fdopen(_open_log(log, os.O_RDWR), "r+b") as handle:
                            os.fsync(handle.fileno())
                        fsync_directory(path.parent)
                        return
            with _guarded_append(path) if attachment else nullcontext():
                _append_locked(path, record, data, limit)
    except OSError as error:
        raise StorageError(f"could not write the receipt to {path}: {error}") from error


def _append_locked(path: Path, record: dict, data: bytes, limit: int) -> None:
    """The caller must hold the receipt log lock."""
    created = not os.path.lexists(path)
    descriptor = _open_live(path)
    try:
        end, partial = _complete_end(descriptor)
        gap = partial if end else any(os.path.lexists(log) for log in archives(path))
        if partial:
            os.ftruncate(descriptor, end)
        if end and end + len(data) > limit:
            previous, descriptor = descriptor, -1
            os.close(previous)
            rotated, missing = _rotate(path)
            created |= rotated
            gap |= missing
            descriptor = _open_live(path)
        if gap and well_formed(record):
            data = encode_record(record | {"coverage": record["at"]})
        written = 0
        while written < len(data):
            count = os.write(descriptor, data[written:])
            if count == 0:
                raise OSError("the file took no more bytes")
            written += count
        os.fsync(descriptor)
        if created:
            fsync_directory(path.parent)
    finally:
        if descriptor >= 0:
            os.close(descriptor)


def stamp(path: Path) -> tuple[tuple[int, int, int] | None, ...]:
    """Changes whenever any log of `path` is appended to, rotated or replaced."""
    stamps = []
    try:
        for folder in (path.parent, _merging(path)):
            with suppress(FileNotFoundError):
                check_managed_folder(folder)
        for log in [*archives(path), _rotating(path), path, _merging(path) / _GENERATION]:
            status = _check_log(log, missing=True)
            stamps.append(
                None if status is None else (status.st_ino, status.st_size, status.st_mtime_ns)
            )
    except OSError as error:
        raise StorageError(f"could not read the receipts in {path}: {error}") from error
    return tuple(stamps)


def archives(path: Path) -> list[Path]:
    """The rotated logs of `path`, oldest first."""
    return [_archive(path, number) for number in range(KEEP, 0, -1)]


@dataclass(frozen=True)
class ReceiptPaths:
    logs: tuple[Path, ...]
    staging: Path
    staged: tuple[Path, ...]


def managed_paths(path: Path) -> ReceiptPaths:
    """List every log slot and the files used to publish a merged generation."""
    folder = _merging(path)
    slots = (*archives(path), path)
    return ReceiptPaths(
        (*slots, _rotating(path)),
        folder,
        (folder / _GENERATION, *(folder / slot.name for slot in slots)),
    )


def read(path: Path, *, strict: bool = False) -> tuple[Records, bool]:
    """Read one log generation, reporting gaps and incomplete lines."""
    records, incomplete, _ = read_with_size(path)
    if strict and records.problems:
        raise StorageError(records.problems[0])
    return records, incomplete


def read_with_size(path: Path) -> tuple[Records, bool, int]:
    """Report the byte count for the same generation that supplied the records."""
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


def _read_all(path: Path) -> tuple[Records, bool, int]:
    records = Records()
    try:
        logs = _logs(path)
    except OSError as error:
        raise StorageError(f"could not read the receipts in {path}: {error}") from error
    size = 0
    incomplete = False
    rotating = _rotating(path)
    for log in logs:
        found, partial, length = _read_one(log)
        records += found
        records.problems.extend(found.problems)
        if not length and size and log != rotating:
            records.problems.append(f"missing or empty receipt log {log}")
            records.continuous_from = len(records)
        if partial:
            incomplete = True
            records.continuous_from = len(records)
        size += length
    try:
        for entry, record in _stopped(path):
            if not any(isinstance(row, dict) and row.get("run") == entry.stem for row in records):
                records.append(record)
    except OSError as error:
        raise StorageError(f"cannot read stopped receipts: {error}") from error
    return records, incomplete, size


def _logs(path: Path) -> list[Path]:
    """The logs of `path` in effect, oldest first: a merged set still being moved counts."""
    generation = _generation(path)
    if generation is None:
        return [*archives(path), _rotating(path), path]
    logs = []
    for number in range(len(generation) - 1, -1, -1):
        target = _slot(path, number)
        staged = _merging(path) / target.name
        logs.append(staged if os.path.lexists(staged) else target)
    return logs


def _read_one(path: Path) -> tuple[Records, bool, int]:
    try:
        data = _log_data(path)
    except OSError as error:
        raise StorageError(f"could not read the receipts in {path}: {error}") from error
    records = Records()
    if data is None:
        return records, False, 0
    lines = data.split(b"\n")
    incomplete = lines.pop() != b""
    for number, line in enumerate(lines, start=1):
        try:
            records.append(json.loads(line))
        except (ValueError, RecursionError):
            records.append({})
            if not records.problems:
                records.problems.append(f"line {number} of {path} is not a receipt")
    return records, incomplete, len(data)


def _log_lock(path: Path) -> AbstractContextManager[None]:
    """Hold the lock file beside `path`; it stays put while the log itself is renamed."""
    check_managed_folder(path.parent)
    return exclusive_lock(path.with_name(f"{path.name}.lock"))


def _open_live(path: Path) -> int:
    try:
        descriptor = _open_log(path, os.O_RDWR | os.O_CREAT | os.O_APPEND)
    except PermissionError as error:
        if _platform.windows() and _read_only(path):
            raise PermissionError(
                errno.EACCES,
                "is read-only. Clear the attribute before appending",
                str(path),
            ) from error
        raise
    try:
        change_mode(descriptor, path, 0o600)
    except BaseException:
        os.close(descriptor)
        raise
    return descriptor


def _read_only(path: Path) -> bool:
    try:
        return _platform.read_only(os.lstat(path))
    except OSError:
        return False


def _open_log(path: Path, flags: int) -> int:
    """Open a single-link binary log with private access on creation."""
    _check_log(path, missing=True)
    flags |= _NO_FOLLOW | getattr(os, "O_NONBLOCK", 0) | _platform.BINARY
    descriptor = _platform.open_file(path, flags, 0o600, repair=bool(flags & os.O_CREAT))
    try:
        status = os.fstat(descriptor)
        if status.st_nlink == 0 and not flags & os.O_CREAT:
            # After a concurrent rotation the reader verifies the log stamps again.
            raise FileNotFoundError(path)
        if not stat.S_ISREG(status.st_mode) or status.st_nlink != 1:
            raise UnsafeLocation(errno.EINVAL, "is not a receipt log KITE made", str(path))
    except BaseException:
        os.close(descriptor)
        raise
    return descriptor


def _check_log(path: Path, *, missing: bool = False) -> os.stat_result | None:
    """Refuse a log at `path` that is a link, not a regular file or has another name too."""
    try:
        status = os.lstat(path)
    except FileNotFoundError:
        if missing:
            return None
        raise
    if _platform.is_link(status) or not stat.S_ISREG(status.st_mode) or status.st_nlink != 1:
        raise UnsafeLocation(errno.EINVAL, "is not a receipt log KITE made", str(path))
    return status


def _log_data(path: Path) -> bytes | None:
    """The bytes of the log at `path`, or None when there is none, never through a link."""
    try:
        descriptor = _open_log(path, os.O_RDONLY)
    except FileNotFoundError:
        return None
    with os.fdopen(descriptor, "rb") as handle:
        return handle.read()


def _rotate(path: Path) -> tuple[bool, bool]:
    """Return whether the live log moved and whether renumbering could hide a gap."""
    _check_log(path)
    slots = [_check_log(log, missing=True) is not None for log in archives(path)]
    missing = slots != sorted(slots)
    if _platform.windows() and os.path.lexists(_rotating(path)):
        return False, missing
    try:
        _platform.replace(path, _rotating(path))
    except PermissionError as error:
        if _platform.windows() and not _platform.held_by_another(error):
            raise
        return False, missing
    _promote(path)
    return True, missing


def log_bytes(path: Path) -> list[tuple[str, bytes]]:
    """The name and bytes of every log of `path`, oldest first, read under the writers' lock."""
    found = []
    try:
        with _log_lock(path):
            _settle(path)
            for log in [*archives(path), path]:
                data = _log_data(log)
                if data is not None:
                    found.append((log.name, data))
    except OSError as error:
        raise StorageError(f"could not read the receipts in {path}: {error}") from error
    return found


def grant_events(path: Path, ids: set[str]) -> set[tuple[str, str]]:
    """Return durable grant and revocation events for the requested grants."""
    found = set()
    try:
        with _log_lock(path):
            _settle(path)
            for log in [*archives(path), path]:
                try:
                    descriptor = _open_log(log, os.O_RDWR)
                except FileNotFoundError:
                    continue
                with os.fdopen(descriptor, "rb") as handle:
                    for line in handle:
                        if not line.endswith(b"\n") or b'"grant"' not in line:
                            continue
                        record = parse_record(line)
                        if (
                            record
                            and record["op"] in ("grant", "revoke")
                            and record["grant"] in ids
                        ):
                            found.add((record["op"], record["grant"]))
                    # A complete line can survive a failed flush.
                    os.fsync(descriptor)
    except OSError as error:
        raise StorageError(f"could not confirm grant receipts in {path}: {error}") from error
    return found


@dataclass(frozen=True)
class Merged:
    """What a merge kept: lines in the logs, lines skipped and the oldest imported time."""

    kept: int
    skipped: int
    since: str | None


def merge(path: Path, logs: Sequence[bytes], *, unchanged_at: str | None = None) -> Merged:
    """Keep the newest receipts, preserving local coverage on unchanged imports."""
    skipped, since = 0, None
    try:
        with _log_lock(path):
            _settle(path)
            current = [_bytes(log) for log in [*archives(path), path]]
            floor = (logs_coverage(current) or unchanged_at) if unchanged_at else None
            local = [line for data in current for line in io.BytesIO(data) if line.endswith(b"\n")]
            have = Counter(map(_identity, local))
            merged = [(_time_of(line), line) for line in local]
            for data in logs:
                for line in io.BytesIO(data):
                    record = parse_record(line) if len(line) >= SHORTEST else None
                    if record is None or not line.endswith(b"\n"):
                        skipped += 1
                        continue
                    since = min(since or record["at"], record["at"])
                    line = encode_record(record)
                    key = _identity(line)
                    if have[key]:
                        have[key] -= 1
                    else:
                        merged.append((record["at"], line))
            if not merged:
                return Merged(0, skipped, since)
            merged.sort(key=_moment)
            if floor and merged[0][0] < floor:
                for index in reversed(range(len(merged))):
                    at, line = merged[index]
                    if record := parse_record(line):
                        record["coverage"] = max(record.get("coverage", ""), floor)
                        merged[index] = at, encode_record(record)
                        break
            chunks = _rotated([line for _, line in merged], ROTATE_BYTES)
            _stage_generation(path, [b"".join(chunk) for chunk in reversed(chunks)])
            _switch(path)
    except OSError as error:
        raise StorageError(f"could not merge the receipts into {path}: {error}") from error
    return Merged(sum(len(chunk) for chunk in chunks), skipped, since)


def _bytes(path: Path) -> bytes:
    data = _log_data(path)
    return b"" if data is None else data


def _identity(line: bytes) -> bytes:
    """Exclude generation-specific coverage when matching events."""
    if b'"coverage"' in line and (record := parse_record(line)):
        record.pop("coverage", None)
        return encode_record(record)
    return line


def _moment(entry: tuple[str, bytes]) -> str:
    return entry[0]


def _time_of(line: bytes) -> str:
    record = decode_line(line)
    moment = record.get("at") if isinstance(record, dict) else None
    return moment if isinstance(moment, str) else ""


def _rotated(lines: Sequence[bytes], limit: int) -> list[list[bytes]]:
    """Split `lines` into logs as appends would have, oldest first, keeping the newest."""
    chunks: list[list[bytes]] = [[]]
    size = 0
    for line in reversed(lines):
        if chunks[-1] and size + len(line) > limit:
            if len(chunks) == KEEP + 1:
                break
            chunks.append([])
            size = 0
        chunks[-1].append(line)
        size += len(line)
    return [chunk[::-1] for chunk in reversed(chunks)]


def _stage_generation(
    path: Path, logs: Sequence[bytes], operation: Publication | None = None
) -> None:
    """Write `logs`, the live log first, in full to the merging folder, then mark them whole.

    The mark lists the size and SHA-256 of each log, so the move can check every one.
    """
    folder = _merging(path)
    private_directory(folder)
    for number, data in enumerate(logs):
        place(stage(folder, data), folder / _slot(path, number).name)
    entries = [_entry(data) for data in logs]
    metadata = {"operation": asdict(operation)} if operation else {}
    marker = json.dumps({"logs": entries, **metadata}).encode("utf-8")
    place(stage(folder, marker), folder / _GENERATION)


def _switch(path: Path) -> None:
    """Move a whole merged set into place, removing the logs it leaves out. Safe to repeat.

    A merged log whose move fails stays in the merging folder, and the mark goes only once
    every log in place is the one it lists, so a later writer can finish the move.
    """
    folder = _merging(path)
    entries = _generation(path)
    if entries is None:
        return
    for target in [path, *archives(path)]:
        _check_log(target, missing=True)
        _check_log(folder / target.name, missing=True)
    for number in range(KEEP + 1):
        target = _slot(path, number)
        staged = folder / target.name
        if number >= len(entries):
            remove_file(target)
        elif os.path.lexists(staged):
            place(staged, target, keep=True)
    for number, entry in enumerate(entries):
        target = _slot(path, number)
        data = _log_data(target)
        if data is None or _entry(data) != entry:
            raise OSError(
                errno.EIO,
                f"{target} is not the log merged in {folder}, which KITE keeps until it is; "
                f"move {folder} away to keep the logs as they are",
            )
    remove_file(_rotating(path), reject_links=True)
    fsync_directory(path.parent)
    remove_file(folder / _GENERATION)
    _discard(path)


def _entry(data: bytes) -> dict[str, object]:
    return {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def _settle(path: Path, *, appending: bool = False) -> None:
    """Finish a merge or a rotation an interrupted writer left. The caller holds the lock.

    A merged set that was marked whole is moved into place. One that was not is
    discarded: the logs it would have replaced are still as they were.
    """
    folder = _merging(path)
    if os.path.lexists(folder):
        check_managed_folder(folder)
        if _generation(path) is not None:
            _switch(path)
        else:
            _discard(path)
    _promote(path)
    # Readers include the rotating log, so a merge must retire it first.
    if not appending and _platform.windows() and os.path.lexists(_rotating(path)):
        raise PermissionError(
            errno.EACCES, "cannot finish receipt rotation. Close other readers and retry", str(path)
        )
    for entry, record in _stopped(path):
        data = encode_record(record)
        if not any(_contains_receipt(log, record, data) for log in _logs(path)):
            _append_locked(path, record, data, ROTATE_BYTES)
        remove_file(entry)
        fsync_directory(entry.parent)


def _discard(path: Path) -> None:
    """Remove what a merge left in its folder: only the names a merge gives its files."""
    folder = _merging(path)
    remove_managed(folder, STAGED)
    names = [_slot(path, number).name for number in range(KEEP + 1)] + [_GENERATION]
    remove_managed(folder, re.compile("|".join(map(re.escape, names))))
    with suppress(OSError):
        os.rmdir(folder)
    fsync_directory(folder.parent)


def _generation(path: Path) -> list[dict[str, object]] | None:
    """The size and SHA-256 of each log of a merged set marked whole, live log first, or None."""
    try:
        check_managed_folder(_merging(path))
        data = _log_data(_merging(path) / _GENERATION)
        record = json.loads(data) if data is not None else None
    except FileNotFoundError:
        return None
    except (ValueError, RecursionError):
        return None  # cut short while it was written: the set is not whole
    entries = record.get("logs") if isinstance(record, dict) else None
    if type(entries) is not list or not 1 <= len(entries) <= KEEP + 1:
        return None
    for entry in entries:
        if (
            type(entry) is not dict
            or set(entry) != {"bytes", "sha256"}
            or not valid_count(entry["bytes"])
            or not valid_digest(entry["sha256"])
        ):
            return None
    if "operation" in record and Publication.parse(record["operation"]).committed():
        return None
    return entries


def finish_rotation(path: Path) -> bool:
    """Finish a rotation or a merge an interrupted writer left halfway. Whether there was one."""
    try:
        with _log_lock(path):
            pending = os.path.lexists(_rotating(path)) or os.path.lexists(_merging(path))
            _settle(path)
    except OSError as error:
        raise StorageError(f"could not finish the rotation of {path}: {error}") from error
    return pending


def _promote(path: Path) -> None:
    """Move older archives first so rotation can resume without overwriting a newer log."""
    pending = _rotating(path)
    if _check_log(pending, missing=True) is None:
        return
    logs = [pending, *(log for log in reversed(archives(path)) if _check_log(log, missing=True))]
    for dropped in logs[KEEP:]:
        try:
            remove_file(dropped)
        except StorageError as error:
            if _platform.held_by_another(error.__cause__):
                return
            raise
    for number, log in reversed(list(enumerate(logs[:KEEP], start=1))):
        target = _archive(path, number)
        if log != target:
            try:
                _platform.replace(log, target)
            except PermissionError as error:
                if _platform.held_by_another(error):
                    return
                raise


def _slot(path: Path, number: int) -> Path:
    return path if number == 0 else _archive(path, number)


def _merging(path: Path) -> Path:
    return path.with_name(f"{path.stem}.merging")


def _archive(path: Path, number: int) -> Path:
    return path.with_name(f"{path.stem}.{number}{path.suffix}")


def _rotating(path: Path) -> Path:
    return path.with_name(f"{path.stem}.rotating{path.suffix}")


def _complete_end(descriptor: int) -> tuple[int, bool]:
    """Find the last newline without reading the whole log."""
    end = size = os.lseek(descriptor, 0, os.SEEK_END)
    while end > 0:
        start = max(0, end - 4096)
        os.lseek(descriptor, start, os.SEEK_SET)
        block = os.read(descriptor, end - start)
        found = block.rfind(b"\n")
        if found >= 0:
            complete = start + found + 1
            return complete, complete < size
        end = start
    return 0, bool(size)
