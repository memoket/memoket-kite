"""Manage 182-day grants for one agent in one project."""

from __future__ import annotations

import secrets
from collections.abc import Callable, Sequence
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from pathlib import Path

from memoket_kite._durable import (
    fsync_directory,
    private_directory,
    remove_file,
    sidecar_folder,
)
from memoket_kite.agent.hosts.project import Project
from memoket_kite.agent.storage import receipt_log
from memoket_kite.agent.storage.accounts import index as access_index
from memoket_kite.agent.storage.accounts import location as locations
from memoket_kite.agent.storage.accounts.index import IndexNotFlushed, locked_index, write_index
from memoket_kite.agent.storage.accounts.location import Location
from memoket_kite.agent.storage.accounts.rows import (
    INDEX_LIMIT,
    LIFETIME,
    Grant,
    decode_grants,
    parse_time,
)
from memoket_kite.agent.storage.receipts import Receipt
from memoket_kite.errors import StorageError

# A full grant index plus the header and an escaped Windows receipt path.
_PENDING_LIMIT = INDEX_LIMIT + (256 << 10)
_FORMAT = "%Y-%m-%dT%H:%M:%SZ"


def new_id() -> str:
    return f"g-{secrets.token_hex(6)}"


def load(home: Location) -> list[Grant]:
    """Read all grants, including expired entries."""
    return decode_grants(locations.read_rows(home, "grants"))


@dataclass(frozen=True)
class _Change:
    op: str
    at: str
    log: Path | None
    entries: list[Grant]

    @property
    def ids(self) -> set[str]:
        return {entry.id for entry in self.entries}

    def prepare(self, home: Location) -> None:
        folder = sidecar_folder(locations.folder(home) / "grants.json")
        private_directory(folder)
        header = {"op": self.op, "at": self.at, "log": str(self.log) if self.log else None}
        rows = [header, *(entry.as_dict() for entry in self.entries)]
        write_index(folder, "pending", rows, compact=True, limit=_PENDING_LIMIT)


def _pending(home: Location) -> _Change | None:
    folder = sidecar_folder(locations.folder(home) / "grants.json")
    rows = access_index.read_pending(folder, "pending", limit=_PENDING_LIMIT)
    if not rows:
        return None
    header = rows[0]
    try:
        if (
            header.keys() != {"op", "at", "log"}
            or header["op"] not in ("grant", "revoke")
            or (header["log"] is not None and not isinstance(header["log"], str))
            or len(rows) < 2
            or (header["op"] == "grant" and len(rows) != 2)
        ):
            raise ValueError
        parse_time(header["at"])
        log = Path(header["log"]) if header["log"] is not None else None
        return _Change(header["op"], header["at"], log, decode_grants(rows[1:]))
    except (TypeError, ValueError, OverflowError):
        raise StorageError(f"the pending grant change in {folder} is damaged") from None


def check_pending(home: Location) -> None:
    change = _pending(home)
    if change:
        first = change.entries[0].id
        others = f" and {len(change.entries) - 1} more" if len(change.entries) > 1 else ""
        raise StorageError(
            f"pending {change.op} for {first}{others}. "
            "Retry the grant command with the same memory file."
        )


def list_grants(home: Location, now: datetime, *, strict: bool = False) -> list[Grant]:
    """List active grants, returning no grants on read errors unless strict is set."""
    at = now.astimezone(timezone.utc).strftime(_FORMAT)
    try:
        entries = load(home)
        if not entries:
            return []
        change = _pending(home)
        pending = change.ids if change else set()
        # A rollback can remove the grant and its marker between the two reads.
        confirmed = set(load(home))
        return [
            entry
            for entry in entries
            if entry in confirmed
            and entry.id not in pending
            and entry.granted <= at < entry.expires
        ]
    except StorageError:
        if strict:
            raise
        return []


def _rows(entries: Sequence[Grant], now: datetime) -> list[dict]:
    at = now.astimezone(timezone.utc).strftime(_FORMAT)
    rows = [entry.as_dict() for entry in entries if entry.expires > at]
    try:
        decode_grants(rows)
    except (ValueError, OverflowError):
        raise StorageError("cannot save invalid grants") from None
    return rows


def save(home: Location, entries: Sequence[Grant], now: datetime) -> None:
    """Replace the grant index while holding its lock."""
    locations.save_rows(home, "grants", _rows(entries, now))


def _clear(home: Location) -> None:
    folder = sidecar_folder(locations.folder(home) / "grants.json")
    remove_file(folder / "pending.json")
    fsync_directory(folder)


def _record_revocations(change: _Change, seen: set[tuple[str, str]]) -> None:
    if change.log is None:
        return
    failure = None
    for entry in change.entries:
        if ("revoke", entry.id) in seen:
            continue
        if change.op == "grant" and ("grant", entry.id) not in seen:
            continue
        try:
            # A writer may read the clock before waiting for the grants lock.
            receipt_log.append(change.log, entry.receipt("revoke"), max(change.at, entry.granted))
        except StorageError as error:
            failure = error
    if failure:
        raise StorageError(f"grants revoked, but some receipts are pending. {failure}") from failure


def _recover(home: Location, log: Path | None, now: datetime) -> list[Grant]:
    """Under the grants lock, recover the pending change using only the caller's log."""
    change = _pending(home)
    if not change:
        return []
    if change.log is not None and change.log != log:
        if log is None or change.log.name != log.name or not change.log.parent.samefile(log.parent):
            raise StorageError("retry the pending grant change with the same memory file")
        change = replace(change, log=log)
    ids = change.ids
    entries = load(home)
    kept = [entry for entry in entries if entry.id not in ids]
    if len(kept) != len(entries):
        save(home, kept, now)
    else:
        fsync_directory(locations.folder(home))
    if change.log is not None and log is not None:
        seen = receipt_log.grant_events(log, ids)
        _record_revocations(change, seen)
        fsync_directory(log.parent)
    _clear(home)
    return change.entries if change.op == "revoke" else []


def _apply(
    home: Location,
    change: _Change,
    after: list[Grant],
    now: datetime,
    issue: Receipt | None = None,
) -> None:
    """Apply a change under the grants lock, taking the receipt lock second."""
    try:
        change.prepare(home)
    except IndexNotFlushed:
        _clear(home)
        raise
    try:
        save(home, after, now)
    except IndexNotFlushed:
        if change.op == "grant":
            _recover(home, change.log, now)
        raise
    except StorageError:
        _clear(home)
        raise
    if change.op == "revoke":
        _record_revocations(change, set())
        _clear(home)
        return
    try:
        if change.log is not None:
            assert issue is not None
            receipt_log.append(change.log, issue, change.at)
        _clear(home)
    except (StorageError, OSError) as error:
        # A failed flush can leave a visible grant without a marker. Recovery needs both.
        if not _pending(home):
            try:
                change.prepare(home)
            except (StorageError, OSError) as failure:
                raise StorageError(
                    f"grant {change.entries[0].id} was recorded but cleanup failed. "
                    "Check kite grants before retrying."
                ) from failure
        _recover(home, change.log, now)
        if isinstance(error, OSError):
            raise StorageError("could not flush the pending grant folder") from error
        raise


def add(
    home: Location,
    agent: str,
    classes: Sequence[str],
    project: Project,
    now: datetime,
    how: str = "cli",
    *,
    log: Path | None = None,
    describe: Callable[[Receipt], None] | None = None,
) -> Grant:
    """Save a grant and record its receipt when a log is supplied."""
    utc = now.astimezone(timezone.utc)
    entry = Grant(
        new_id(),
        agent,
        tuple(dict.fromkeys(classes)),
        project.id,
        project.name,
        utc.strftime(_FORMAT),
        (utc + LIFETIME).strftime(_FORMAT),
        how,
    )
    issue = entry.receipt("grant")
    if describe is not None:
        describe(issue)
    with locked_index(locations.folder(home), "grants"):
        _recover(home, log, now)
        change = _Change("grant", entry.granted, log, [entry])
        _apply(home, change, [*load(home), entry], now, issue)
    return entry


def revoke(
    home: Location, grant_id: str | None, now: datetime, *, log: Path | None = None
) -> list[Grant]:
    """Revoke one grant or all grants if grant_id is None."""
    at = now.astimezone(timezone.utc).strftime(_FORMAT)
    with locked_index(locations.folder(home), "grants"):
        recovered = _recover(home, log, now)
        entries = load(home)
        kept = [entry for entry in entries if grant_id is not None and entry.id != grant_id]
        removed = [
            entry
            for entry in entries
            if (grant_id is None or entry.id == grant_id) and entry.expires > at
        ]
        if removed:
            _apply(home, _Change("revoke", at, log, removed), kept, now)
        elif any(entry.expires <= at for entry in entries):
            save(home, kept, now)
        return [e for e in recovered if grant_id is None or e.id == grant_id] + removed
