"""Text-free receipts are flushed before a memory call returns.

A log rotates at `ROTATE_BYTES` into `NAME.1.jsonl` ... `NAME.{KEEP}.jsonl`, so the
receipts of a busy memory stay bounded while recent use stays readable. An import merges
the receipts of an export into the logs: the merged logs are written in full to
`NAME.merging/` and then moved into place, and the next writer finishes a move that was
cut short, so no receipt is lost on the way.

A log, or a merged log waiting to be moved, that is a link, not a regular file or a file
with a second name is refused before KITE appends to it, moves it or exports it.
"""

from __future__ import annotations

import errno
import hashlib
import io
import json
import os
import re
import stat
import sys
from collections import Counter
from collections.abc import Iterable, Sequence
from contextlib import AbstractContextManager, suppress
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path

from memoket_kite._durable import (
    STAGED,
    UnsafeLocation,
    check_managed_folder,
    exclusive_lock,
    fsync_directory,
    is_link,
    place,
    private_directory,
    remove_file,
    remove_managed,
    stage,
)
from memoket_kite.errors import StorageError

ROTATE_BYTES = 4 * 1024 * 1024
KEEP = 3

OPS = (
    "remember",
    "recall",
    "overview",
    "review",
    "forget",
    "move",
    "import",
    "grant",
    "revoke",
    "request_access",
)
ACTIONS = ("share", "summary", "store", "existing")
_STAMP = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z")
# Note ids, agent names, rule ids and project ids all have this form.
_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
_LISTS = ("forgot", "moved")
_COUNTS = ("withheld", "refused")
_FIELDS = {"at", "agent", "op", "project", "crossing", "notes", *_LISTS, *_COUNTS, "rules", "since"}
_GRANT_FIELDS = {"grant", "classes", "how"}
_GRANT_ID = re.compile(r"g-[0-9a-f]{12}")
_CLASS = re.compile(r"[a-z][a-z0-9_-]{0,31}")
_NOTE_FIELDS = {"id", "action", "rule", "grant"}
# The shortest line a receipt can be: a time and the shortest operation, and its newline.
_SHORTEST = len(json.dumps({"at": "0" * 20, "op": min(OPS, key=len)}, separators=(",", ":"))) + 1
_GENERATION = "generation.json"
_NO_FOLLOW = getattr(os, "O_NOFOLLOW", 0)
_SHA256 = re.compile(r"[0-9a-f]{64}")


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
    classes: tuple[str, ...] = ()
    how: str | None = None
    grant: str | None = None
    _grants: dict[str, str] = field(default_factory=dict, init=False, repr=False)

    def authorized(self, note_id: str, grant_id: str) -> None:
        """Associate a grant with a note without recording a disclosure yet."""
        self._grants[note_id] = grant_id

    def disclosed(self, note_id: str, action: str, rule: str, grant: str | None = None) -> None:
        note = {"id": note_id, "action": action, "rule": rule}
        if grant is None:
            grant = self._grants.get(note_id)
        if grant is not None:
            note["grant"] = grant
        self.notes.append(note)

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
        if self.op in ("grant", "revoke"):
            record.update(classes=list(self.classes), how=self.how, grant=self.grant)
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
            _settle(path)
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
    """Whether a record is a receipt: only receipt fields, each of its type and form.

    A receipt holds a time, names, ids, policy outcomes and counts. Readers skip any other
    record, and an import never copies one, so no other text reaches the logs that way.
    """
    if type(record) is not dict:
        return False
    op = record.get("op")
    if op not in OPS or not _stamp(record.get("at")):
        return False
    grant_event = op in ("grant", "revoke")
    allowed = _FIELDS | _GRANT_FIELDS if grant_event else _FIELDS
    if not allowed.issuperset(record):
        return False
    if grant_event:
        if record.get("how") not in ("once", "ask", "cli") or not valid_grant(
            record.get("agent"),
            record.get("project"),
            record.get("classes"),
            record.get("grant"),
            allow_empty=op == "grant" and record.get("how") == "once",
        ):
            return False
    if ("since" in record) != (op == "import") or (
        "since" in record and not _stamp(record["since"])
    ):
        return False
    project, notes, rules = record.get("project"), record.get("notes", []), record.get("rules", {})
    lists = [record.get(key, []) for key in _LISTS]
    return (
        _name(record.get("agent", "a"))
        and (project is None or _name(project))
        and type(notes) is list
        and all(_disclosed(note) for note in notes)
        and all(type(values) is list and all(map(_name, values)) for values in lists)
        and type(rules) is dict
        and all(map(_name, rules))
        and all(map(_count, rules.values()))
        and all(_count(record.get(key, 0)) for key in _COUNTS)
        and type(record.get("crossing", False)) is bool
    )


def valid_grant(
    agent: object, project: object, classes: object, grant: object, *, allow_empty: bool = False
) -> bool:
    """Validate the fields shared by a grant and its receipt."""
    return (
        _name(agent)
        and agent != "user"
        and _name(project)
        and _grant_id(grant)
        and type(classes) is list
        and (allow_empty or bool(classes))
        and all(type(name) is str and _CLASS.fullmatch(name) for name in classes)
        and len(set(classes)) == len(classes)
    )


def _grant_id(value: object) -> bool:
    return type(value) is str and _GRANT_ID.fullmatch(value) is not None


def _disclosed(note: object) -> bool:
    if type(note) is not dict or not _NOTE_FIELDS.issuperset(note):
        return False
    granted = note.get("rule") == "kite.read.granted"
    if granted or "grant" in note:
        if "id" not in note or not _grant_id(note.get("grant")):
            return False
        # A retry can use a grant to recognize a duplicate under its write rule.
        if note.get("action") != ("share" if granted else "existing"):
            return False
    return (
        note.get("action", "share") in ACTIONS
        and _name(note.get("id", "a"))
        and _name(note.get("rule", "a"))
    )


def _name(value: object) -> bool:
    return type(value) is str and _named(value)


@lru_cache(maxsize=4096)
def _named(value: str) -> bool:
    """Whether `value` has the form of an id or a name; receipts repeat a few of them often."""
    return _NAME.fullmatch(value) is not None


def _stamp(value: object) -> bool:
    return type(value) is str and _STAMP.fullmatch(value) is not None


def _count(value: object) -> bool:
    return type(value) is int and value >= 0


def stamp(path: Path) -> tuple[tuple[int, int, int] | None, ...]:
    """Changes whenever any log of `path` is appended to, rotated or replaced."""
    stamps = []
    for log in [*archives(path), _rotating(path), path, _merging(path) / _GENERATION]:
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
    try:
        *older, live = _logs(path)
    except OSError as error:
        raise StorageError(f"could not read the receipts in {path}: {error}") from error
    for log in older:
        records += _read_one(log)[0]
    newest, incomplete = _read_one(live)
    return records + newest, incomplete


def _logs(path: Path) -> list[Path]:
    """The logs of `path` in effect, oldest first: a merged set still being moved counts."""
    generation = _generation(path)
    if generation is None:
        return [*archives(path), _rotating(path), path]
    logs = []
    for number in range(len(generation) - 1, -1, -1):
        target = _slot(path, number)
        staged = _merging(path) / target.name
        logs.append(staged if staged.exists() else target)
    return logs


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


def _log_lock(path: Path) -> AbstractContextManager[None]:
    """Hold the lock file beside `path`; it stays put while the log itself is renamed."""
    return exclusive_lock(path.with_name(f"{path.name}.lock"))


def _open_live(path: Path) -> int:
    descriptor = _open_log(path, os.O_RDWR | os.O_CREAT | os.O_APPEND)
    try:
        if sys.platform == "win32":
            os.chmod(path, 0o600)
        else:
            os.fchmod(descriptor, 0o600)
    except BaseException:
        os.close(descriptor)
        raise
    return descriptor


def _open_log(path: Path, flags: int) -> int:
    """`path` opened with `flags`, refused unless it is a regular file with one name."""
    _check_log(path, missing=True)
    descriptor = os.open(path, flags | _NO_FOLLOW, 0o600)
    try:
        status = os.fstat(descriptor)
        if not stat.S_ISREG(status.st_mode) or status.st_nlink != 1:
            raise UnsafeLocation(errno.EINVAL, "is not a receipt log KITE made", str(path))
    except BaseException:
        os.close(descriptor)
        raise
    return descriptor


def _check_log(path: Path, *, missing: bool = False) -> None:
    """Refuse a log at `path` that is a link, not a regular file or has another name too."""
    try:
        status = os.lstat(path)
    except FileNotFoundError:
        if missing:
            return
        raise
    if is_link(status) or not stat.S_ISREG(status.st_mode) or status.st_nlink != 1:
        raise UnsafeLocation(errno.EINVAL, "is not a receipt log KITE made", str(path))


def _log_data(path: Path) -> bytes | None:
    """The bytes of the log at `path`, or None when there is none, never through a link."""
    try:
        descriptor = _open_log(path, os.O_RDONLY | getattr(os, "O_BINARY", 0))
    except FileNotFoundError:
        return None
    with os.fdopen(descriptor, "rb") as handle:
        return handle.read()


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
                    descriptor = _open_log(log, os.O_RDWR | getattr(os, "O_BINARY", 0))
                except FileNotFoundError:
                    continue
                with os.fdopen(descriptor, "rb") as handle:
                    for line in handle:
                        if not line.endswith(b"\n") or b'"grant"' not in line:
                            continue
                        record = _receipt(line)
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


def coverage(records: Iterable[object]) -> str | None:
    """How far back the use of a memory's notes is recorded, by its receipts, or None.

    That is the oldest receipt, unless an import brought the notes: then it is no earlier
    than how far back the receipts of the newest import reached.
    """
    dated = [record for record in records if well_formed(record)]
    if not dated:
        return None
    since = min(str(record["at"]) for record in dated)
    imports = [record for record in dated if record["op"] == "import"]
    if imports:
        since = max(since, str(max(imports, key=_at)["since"]))
    return since


def logs_coverage(logs: Sequence[bytes]) -> str | None:
    """`coverage` of the receipts in `logs`, as an export carries them."""
    return coverage(
        record
        for data in logs
        for line in io.BytesIO(data)
        if len(line) >= _SHORTEST
        and line.endswith(b"\n")
        and (record := _receipt(line)) is not None
    )


def _at(record: dict) -> str:
    return str(record["at"])


def merge(path: Path, logs: Sequence[bytes]) -> Merged:
    """Merge the receipts of `logs`, oldest first, into the logs of `path`.

    Lines are ordered by time. A receipt found on both sides is kept as many times as the
    side holding it most, so merging a copy of these logs changes nothing. An imported line
    that is not a receipt, including an incomplete last line, is skipped, and a receipt is
    written again from its fields alone. Imported lines are read one at a time, and one too
    short to be a receipt is skipped unparsed. The newest lines are kept within the
    archives a rotation keeps. The merged logs are written in full beside the logs before
    any of them is replaced, so a merge cut short loses nothing: the next writer finishes it.
    """
    skipped, since = 0, None
    try:
        with _log_lock(path):
            _settle(path)
            local = [line for log in [*archives(path), path] for line in _lines(_bytes(log))[0]]
            have = Counter(local)
            merged = [(_time_of(line), line) for line in local]
            for data in logs:
                for line in io.BytesIO(data):
                    record = _receipt(line) if len(line) >= _SHORTEST else None
                    if record is None or not line.endswith(b"\n"):
                        skipped += 1
                        continue
                    since = min(since or record["at"], record["at"])
                    line = (json.dumps(record, separators=(",", ":")) + "\n").encode("utf-8")
                    if have[line]:
                        have[line] -= 1
                    else:
                        merged.append((record["at"], line))
            if not merged:
                return Merged(0, skipped, since)
            merged.sort(key=_moment)
            chunks = _rotated([line for _, line in merged], ROTATE_BYTES)
            _stage_generation(path, [b"".join(chunk) for chunk in reversed(chunks)])
            _switch(path)
    except OSError as error:
        raise StorageError(f"could not merge the receipts into {path}: {error}") from error
    return Merged(sum(len(chunk) for chunk in chunks), skipped, since)


def _bytes(path: Path) -> bytes:
    data = _log_data(path)
    return b"" if data is None else data


def _lines(data: bytes) -> tuple[list[bytes], int]:
    """The complete lines of `data`, each with its newline, and whether a partial one follows."""
    end = data.rfind(b"\n") + 1
    return [line + b"\n" for line in data[:end].split(b"\n")[:-1]], int(end < len(data))


def _receipt(line: bytes) -> dict[str, object] | None:
    try:
        record = json.loads(line)
    except (ValueError, RecursionError):
        return None
    return record if well_formed(record) else None


def _moment(entry: tuple[str, bytes]) -> str:
    return entry[0]


def _time_of(line: bytes) -> str:
    try:
        moment = json.loads(line).get("at")
    except (ValueError, AttributeError, RecursionError):
        return ""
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


def _stage_generation(path: Path, logs: Sequence[bytes]) -> None:
    """Write `logs`, the live log first, in full to the merging folder, then mark them whole.

    The mark lists the size and SHA-256 of each log, so the move can check every one.
    """
    folder = _merging(path)
    private_directory(folder)
    for number, data in enumerate(logs):
        place(stage(folder, data), folder / _slot(path, number).name)
    entries = [{"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()} for data in logs]
    marker = json.dumps({"logs": entries}).encode("utf-8")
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
    for number in range(KEEP + 1):
        target = _slot(path, number)
        staged = folder / target.name
        if number >= len(entries):
            remove_file(target)
        elif os.path.lexists(staged):
            _check_log(staged)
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
    fsync_directory(path.parent)
    remove_file(folder / _GENERATION)
    _discard(path)


def _entry(data: bytes) -> dict[str, object]:
    return {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def _settle(path: Path) -> None:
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
        data = _log_data(_merging(path) / _GENERATION)
        record = json.loads(data) if data is not None else None
    except (ValueError, RecursionError):
        return None  # cut short while it was written: the set is not whole
    entries = record.get("logs") if isinstance(record, dict) else None
    if type(entries) is not list or not 1 <= len(entries) <= KEEP + 1:
        return None
    for entry in entries:
        if (
            type(entry) is not dict
            or set(entry) != {"bytes", "sha256"}
            or not _count(entry["bytes"])
            or type(entry["sha256"]) is not str
            or not _SHA256.fullmatch(entry["sha256"])
        ):
            return None
    return entries


def finish_rotation(path: Path) -> bool:
    """Finish a rotation or a merge an interrupted writer left halfway. Whether there was one."""
    try:
        with _log_lock(path):
            pending = _rotating(path).exists() or os.path.lexists(_merging(path))
            _settle(path)
    except OSError as error:
        raise StorageError(f"could not finish the rotation of {path}: {error}") from error
    return pending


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


def _slot(path: Path, number: int) -> Path:
    return path if number == 0 else _archive(path, number)


def _merging(path: Path) -> Path:
    return path.with_name(f"{path.stem}.merging")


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
