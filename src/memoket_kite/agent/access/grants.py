"""Manage 182-day grants for one agent in one project."""

from __future__ import annotations

import os
import re
import secrets
from collections.abc import Callable, Sequence
from dataclasses import dataclass, replace
from datetime import datetime, timedelta, timezone
from pathlib import Path

from memoket_kite._durable import (
    check_managed_folder,
    fsync_directory,
    private_directory,
    remove_file,
    sidecar_folder,
)
from memoket_kite.agent.hosts.project import Project
from memoket_kite.agent.storage import receipts
from memoket_kite.agent.storage.index import IndexNotFlushed, locked_index, read_index, write_index
from memoket_kite.agent.storage.receipts import Receipt, valid_grant
from memoket_kite.errors import StorageError

_LIFETIME = timedelta(days=182)
_FORMAT = "%Y-%m-%dT%H:%M:%SZ"
_FIELDS = {"id", "agent", "classes", "project", "projectName", "granted", "expires", "how"}


@dataclass(frozen=True)
class Grant:
    id: str
    agent: str
    classes: tuple[str, ...]
    project: str
    project_name: str
    granted: str
    expires: str
    how: str

    def receipt(self, op: str) -> Receipt:
        return Receipt(
            op,
            self.agent,
            self.project,
            classes=self.classes,
            how="cli" if op == "revoke" else self.how,
            grant=self.id,
        )

    def as_dict(self) -> dict:
        return {
            "id": self.id,
            "agent": self.agent,
            "classes": list(self.classes),
            "project": self.project,
            "projectName": self.project_name,
            "granted": self.granted,
            "expires": self.expires,
            "how": self.how,
        }


def new_id() -> str:
    return f"g-{secrets.token_hex(6)}"


def _parse_time(value: str) -> datetime:
    # strptime accepts missing zeroes, but grant dates must sort chronologically as text.
    parsed = datetime.strptime(value, _FORMAT)
    if parsed.strftime(_FORMAT) != value:
        raise ValueError
    return parsed


def _checked(rows: list[dict]) -> list[Grant]:
    """Reject the entire index if any entry is invalid or ambiguous."""
    found = {}
    for row in rows:
        if (
            row.keys() != _FIELDS
            or not valid_grant(row["agent"], row["project"], row["classes"], row["id"])
            or row["id"] in found
            or not re.fullmatch(r"[0-9a-f]{12}", row["project"])
            or not isinstance(row["projectName"], str)
            or not row["projectName"]
            or not isinstance(row["granted"], str)
            or row["how"] not in ("cli", "ask")
        ):
            raise ValueError
        granted = _parse_time(row["granted"])
        if (granted + _LIFETIME).strftime(_FORMAT) != row["expires"]:
            raise ValueError
        found[row["id"]] = Grant(
            row["id"],
            row["agent"],
            tuple(row["classes"]),
            row["project"],
            row["projectName"],
            row["granted"],
            row["expires"],
            row["how"],
        )
    return list(found.values())


def load(home: Path) -> list[Grant]:
    """Read all grants, including expired entries."""
    try:
        return _checked(read_index(home, "grants"))
    except (ValueError, OverflowError):
        raise StorageError(f"{home / 'grants.json'} is damaged. No grants apply.") from None


@dataclass(frozen=True)
class _Change:
    op: str
    at: str
    log: Path | None
    entries: list[Grant]

    @property
    def ids(self) -> set[str]:
        return {entry.id for entry in self.entries}

    def prepare(self, home: Path) -> None:
        folder = sidecar_folder(home / "grants.json")
        private_directory(folder)
        header = {"op": self.op, "at": self.at, "log": str(self.log) if self.log else None}
        rows = [header, *(entry.as_dict() for entry in self.entries)]
        # A bulk revoke may cover the entire grants index. Leave room for the header.
        write_index(folder, "pending", rows, compact=True)


def _pending(home: Path) -> _Change | None:
    folder = sidecar_folder(home / "grants.json")
    try:
        check_managed_folder(folder)
    except FileNotFoundError:
        return None
    except OSError as error:
        raise StorageError(f"cannot check pending grants in {folder}") from error
    rows = read_index(folder, "pending")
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
        _parse_time(header["at"])
        log = Path(header["log"]) if header["log"] is not None else None
        return _Change(header["op"], header["at"], log, _checked(rows[1:]))
    except (TypeError, ValueError, OverflowError):
        raise StorageError(f"the pending grant change in {folder} is damaged") from None


def check(home: Path) -> None:
    """Check the grant index for damage or pending changes."""
    load(home)
    change = _pending(home)
    if change:
        first = change.entries[0].id
        others = f" and {len(change.entries) - 1} more" if len(change.entries) > 1 else ""
        raise StorageError(
            f"pending {change.op} for {first}{others}. "
            "Retry the grant command with the same memory file."
        )


def list_grants(home: Path, now: datetime, *, strict: bool = False) -> list[Grant]:
    """List active grants, returning no grants on read errors unless strict is set."""
    path = home / "grants.json"
    at = now.astimezone(timezone.utc).strftime(_FORMAT)
    try:
        for _ in range(3):
            before = path.lstat()
            entries = load(home)
            change = _pending(home)
            # A rollback between the two reads can remove both the grant and its marker.
            if os.path.samestat(before, path.lstat()):
                pending = change.ids if change else set()
                return [
                    entry
                    for entry in entries
                    if entry.id not in pending and entry.granted <= at < entry.expires
                ]
        raise StorageError(f"{path} kept changing. Try again.")
    except FileNotFoundError:
        return []
    except StorageError:
        if strict:
            raise
    except OSError as error:
        if strict:
            raise StorageError(f"cannot read {path}") from error
    return []


def _rows(entries: Sequence[Grant], now: datetime) -> list[dict]:
    at = now.astimezone(timezone.utc).strftime(_FORMAT)
    rows = [entry.as_dict() for entry in entries if entry.expires > at]
    try:
        _checked(rows)
    except (ValueError, OverflowError):
        raise StorageError("cannot save invalid grants") from None
    return rows


def save(home: Path, entries: Sequence[Grant], now: datetime) -> None:
    """Replace the grant index while holding its lock."""
    write_index(home, "grants", _rows(entries, now))


def _clear(home: Path) -> None:
    folder = sidecar_folder(home / "grants.json")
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
            receipts.append(change.log, entry.receipt("revoke"), max(change.at, entry.granted))
        except StorageError as error:
            failure = error
    if failure:
        raise StorageError(f"grants revoked, but some receipts are pending. {failure}") from failure


def _recover(home: Path, log: Path | None, now: datetime) -> list[Grant]:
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
        fsync_directory(home)  # The directory flush after replacement may have failed.
    if change.log is not None and log is not None:
        seen = receipts.grant_events(log, ids)
        _record_revocations(change, seen)
        fsync_directory(log.parent)
    _clear(home)
    return change.entries if change.op == "revoke" else []


def _apply(
    home: Path,
    change: _Change,
    after: list[Grant],
    now: datetime,
    issue: Receipt | None = None,
) -> None:
    """Apply a change under the grants lock, taking the receipt lock second."""
    rows = _rows(after, now)
    try:
        change.prepare(home)
    except IndexNotFlushed:
        _clear(home)
        raise
    try:
        write_index(home, "grants", rows)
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
            receipts.append(change.log, issue, change.at)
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
    home: Path,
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
        (utc + _LIFETIME).strftime(_FORMAT),
        how,
    )
    issue = entry.receipt("grant")
    if describe is not None:
        describe(issue)
    with locked_index(home, "grants"):
        _recover(home, log, now)
        change = _Change("grant", entry.granted, log, [entry])
        _apply(home, change, [*load(home), entry], now, issue)
    return entry


def revoke(
    home: Path, grant_id: str | None, now: datetime, *, log: Path | None = None
) -> list[Grant]:
    """Revoke one grant or all grants if grant_id is None."""
    at = now.astimezone(timezone.utc).strftime(_FORMAT)
    with locked_index(home, "grants"):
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
