"""Protect forgotten notes during import and pruning under the memory writer lock."""

from __future__ import annotations

import json
import secrets
import xml.etree.ElementTree as ET
from collections.abc import Iterable, Iterator
from datetime import datetime

from memoket_kite._durable import list_managed
from memoket_kite.agent.storage import database as sql
from memoket_kite.agent.storage import receipt_log, receipts, schema
from memoket_kite.agent.storage.dates import parse_stamp, utc_stamp
from memoket_kite.agent.storage.erasure.fingerprint import (
    Fingerprint,
    fingerprint,
    is_reference,
    same_text,
)
from memoket_kite.agent.storage.erasure.salt import salt_key
from memoket_kite.agent.storage.files import KEPT_COPY, MIGRATION_BACKUP
from memoket_kite.agent.storage.notes.codebook import validated, xml_snapshot
from memoket_kite.agent.storage.notes.records import Snapshot, Tombstone
from memoket_kite.agent.storage.notes.revisions import contribution_id
from memoket_kite.agent.storage.store import ERASE_PENDING, MemoryFile
from memoket_kite.errors import StorageError

RETENTION_DAYS = 365


def _returning(gone: Iterable[Tombstone], incoming: Snapshot, salt: bytes | None) -> Iterator[str]:
    """Find forgotten ids and matching fingerprints using the local salt."""
    ids: set[str] = set()
    digests: dict[str, list[str]] = {}
    runs: dict[str, list[tuple[str, Fingerprint]]] = {}
    for tombstone in gone:
        ids.add(tombstone.id)
        for old in tombstone.fingerprints:
            digests.setdefault(old.digest, []).append(tombstone.id)
            for run in old.prints:
                runs.setdefault(run, []).append((tombstone.id, old))
    if not ids:
        return

    def matches(text: str) -> Iterator[str]:
        if not digests:
            return
        assert salt is not None
        made = fingerprint(text, salt)
        yield from digests.get(made.digest, ())
        for key, old in {p for run in made.prints for p in runs.get(run, ())}:
            if same_text(made, old):
                yield key

    for note in incoming.notes:
        if note.id in ids:
            yield note.id
        yield from matches(note.text)
        for source in note.contributors:
            if (key := contribution_id(note.id, source)) in ids:
                yield key
            if source.text is not None:
                yield from matches(source.text)
            if source.source and not is_reference(source.source):
                yield from matches(source.source)


def check_import(
    local: Snapshot, salt: bytes | None, incoming: Snapshot, incoming_key: str | None
) -> None:
    """Reject restores that would undo a local forget."""
    if any(_returning(local.tombstones, incoming, salt)):
        raise StorageError(
            "the export would restore a forgotten note or source. Nothing was replaced"
        )
    # Only a known independent memory can supply its own forget history.
    if incoming_key is None or (salt is not None and incoming_key == salt_key(salt)):
        protected = {item.id: item.fingerprints for item in incoming.tombstones}
        for old in local.tombstones:
            saved = protected.get(old.id)
            if saved is None or any(
                not any(p.digest == f.digest and p.prints >= f.prints for p in saved)
                for f in old.fingerprints
            ):
                raise StorageError(
                    "the export would discard protection for a forgotten note. Nothing was replaced"
                )


def _eligible(file: MemoryFile, gone: list[Tombstone], salt: bytes) -> set[str]:
    """Defer if a copy could return a forgotten field or cannot be checked."""
    eligible = {tombstone.id for tombstone in gone}
    try:
        with sql.connection(file.path) as db:
            if db.execute(
                "SELECT 1 FROM meta WHERE key IN (?, ?)", (ERASE_PENDING, MIGRATION_BACKUP)
            ).fetchone():
                return set()
        if any(
            not name.endswith(".salt") for name in list_managed(file.sidecar.directory, KEPT_COPY)
        ):
            return set()
        versions = file.sidecar.versions()
        # An immutable read would ignore a snapshot WAL.
        if set(versions) != set(file.sidecar.snapshot_files()):
            return set()
        for path in versions:
            copy = xml_snapshot(validated(file.sidecar.xml_bytes(path), path))
            eligible.difference_update(_returning(gone, copy, salt))
    except (OSError, StorageError):
        return set()
    return eligible


def _age(at: object, now: datetime) -> int | None:
    instant = parse_stamp(at)
    return (now - instant).days if instant is not None else None


def due(file: MemoryFile, now: datetime, every_days: int) -> bool:
    """Treat a missing pruning receipt as a reason to check again."""
    records, _ = receipt_log.read(file.sidecar.receipts)
    return not any(
        receipts.well_formed(record)
        and record["op"] == "prune"
        and (days := _age(record["at"], now)) is not None
        and 0 <= days < every_days
        for record in records
    )


def finish_prune(file: MemoryFile) -> None:
    """Publish the pending receipt exactly once."""
    with sql.connection(file.path) as db:
        row = db.execute("SELECT value FROM meta WHERE key='pending_prune'").fetchone()
    if row is None:
        return
    try:
        pending = json.loads(row[0])
        if not isinstance(pending, list) or len(pending) not in (3, 4):
            raise ValueError
        at, count, deferred = pending[:3]
        receipt = receipts.Receipt("prune", "user", None, pruned=count, deferred=deferred)
        record = receipt.as_record(at)
        if len(pending) == 4:
            record["run"] = pending[3]
        if not receipts.well_formed(record) or not count:
            raise ValueError
    except (ValueError, TypeError, RecursionError):
        raise StorageError("the pending fingerprint pruning receipt is damaged") from None
    try:
        receipt_log.append_record(file.sidecar.receipts, record, once=True)
    except StorageError as error:
        raise StorageError(
            f"the memory was changed, but {error}. Run {file.sidecar.repair_command}"
        ) from error
    with file.current_database(write=True) as db:
        db.execute("DELETE FROM meta WHERE key='pending_prune'")
        file.commit_edit(db, staged=None)


def prune(
    file: MemoryFile,
    root: ET.Element | None,
    now: datetime,
    salt: bytes | None,
    *,
    repairing: bool = False,
) -> dict[str, object]:
    """Retire eligible shingle sets while retaining exact digests and ids."""
    at = utc_stamp(now)
    candidates: list[Tombstone] = []
    if root is not None:
        ids = {
            item.get("id")
            for item in root.iterfind("forgotten/gone")
            if ("prints" in item.attrib or "source-prints" in item.attrib)
            and (days := _age(item.get("at"), now)) is not None
            and days >= RETENTION_DAYS
        }
        if ids:
            candidates = [t for t in xml_snapshot(root).tombstones if t.id in ids]
    if repairing and not candidates:
        return {}
    eligible = set()
    if candidates and salt is not None:
        eligible = _eligible(file, candidates, salt)
    count, deferred = len(eligible), len(candidates) - len(eligible)
    run = secrets.token_hex(16)
    if count:
        # A snapshot can be published only after the receipt reaches the separate log.
        with file.current_database(write=True) as db:
            if not schema.kite_schema(db):
                raise StorageError("cannot safely prune fingerprints on a modified database schema")
            db.executemany(
                "UPDATE tombstones SET prints=NULL, source_prints=NULL WHERE id=?",
                ((key,) for key in eligible),
            )
            db.execute(
                "INSERT INTO meta(key, value) VALUES('pending_prune', ?)",
                (json.dumps([at, count, deferred, run]),),
            )
            file.commit_edit(db, staged=None, keep=False)
        finish_prune(file)
    else:
        receipt = receipts.Receipt("prune", "user", None, deferred=deferred)
        receipt_log.append_record(file.sidecar.receipts, receipt.as_record(at) | {"run": run})
    return {"pruned": count, "deferred": deferred}
