"""A read-only check of a shared memory file, its sidecar folder and the policy."""

from __future__ import annotations

import os
import stat
import xml.etree.ElementTree as ET
from collections.abc import Callable
from datetime import datetime, timezone
from pathlib import Path

from memoket_kite import _platform
from memoket_kite._durable import check_managed_folder, list_managed
from memoket_kite.agent.access import grants, secret_names
from memoket_kite.agent.storage import DamagedMemory, receipt_log, receipts
from memoket_kite.agent.storage import database as sql
from memoket_kite.agent.storage.accounts import index as access_index
from memoket_kite.agent.storage.erasure.salt import SALT_BYTES, read_salt, salt_problem
from memoket_kite.agent.storage.files import KEEP_SNAPSHOTS, STAGED_FILES
from memoket_kite.agent.storage.notes.codebook import loads, parse_memory, read_legacy, xml_snapshot
from memoket_kite.agent.storage.notes.records import Snapshot, expired, note_problem
from memoket_kite.agent.storage.receipts import unused, unused_before
from memoket_kite.agent.storage.store import MemoryFile, open_file
from memoket_kite.errors import StorageError
from memoket_kite.governance.policy import PolicySource, kite_home


def check_memory(
    memory: str | os.PathLike[str] | None = None,
    home: str | os.PathLike[str] | None = None,
    *,
    clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
) -> dict[str, object]:
    """Report sizes and every problem that needs the person's action. Changes nothing."""
    file = open_file(memory, home)
    path = file.path
    problems: list[str] = []
    report: dict[str, object] = {
        "path": str(path),
        "problems": problems,
        "expired": [],
        "unused": [],
    }

    blocked = False
    if _platform.windows():
        # A missing or damaged main file can still have a WAL with complete notes.
        if (folder := sql.folder_problem(path)) is not None:
            problems.append(folder)
        if _platform.valid_name(path.name):
            for each in sql.files(path):
                problems += _private(each, 0o600)
        try:
            check_managed_folder(file.sidecar.directory)
            file.sidecar.check_recovery()
        except FileNotFoundError:
            pass
        except StorageError as error:
            problems.append(str(error))
        except OSError as error:
            problems.append(f"{file.sidecar.directory} should be a folder ({error})")
            report |= {
                "exists": path.exists(),
                "snapshots": 0,
                "receipt_bytes": 0,
                "incomplete_receipt": False,
            }
            return report
        blocked = bool(problems)
        try:
            for entry, directory in access_index.managed_paths(file):
                problems += _private_windows(entry, folder=directory)
        except (OSError, StorageError) as error:
            problems.append(str(error))
    folder = kite_home(home)
    try:
        grants.check_pending(folder)
    except StorageError as error:
        problems.append(str(error))
    try:
        access_index.check_legacy(file)
    except StorageError as error:
        problems.append(str(error))
    _, errors = PolicySource(folder).current()
    if errors:
        problems.append(f"the policy file has {len(errors)} errors; run kite policy check")
    try:
        pending = file.sidecar.pending_import()
    except StorageError as error:
        problems.append(str(error))
    else:
        if pending is not None:
            problems.append(file.sidecar.pending_message(pending))
    checked = _check_file(file, report, problems, blocked)
    root, snapshot = checked if checked is not None else (None, None)
    records = _check_sidecar(file, root, report, problems)
    if snapshot is not None:
        now = clock().astimezone(timezone.utc)
        today = now.date().isoformat()
        used, since = receipts.usage(records or [])
        before = unused_before(now, since)
        for note in snapshot.notes:
            if note.superseded_at is not None:
                continue
            if expired(note, today):
                report["expired"].append(note.id)
            elif unused(note, used, before):
                report["unused"].append(note.id)
    if root is not None or not report.get("exists", True):
        try:
            secret_names.check_pending(file)
        except StorageError as error:
            problems.append(str(error))
    return report


def _check_file(
    file: MemoryFile, report: dict, problems: list[str], blocked: bool
) -> tuple[ET.Element, Snapshot] | None:
    """Parse the file the way readers do, then validate it the way every write does."""
    path = file.path
    versions: list[Path] | None = None
    try:
        versions = file.sidecar.versions()
    except StorageError as error:
        problems.append(str(error))
    report["snapshots"] = len(versions or ())
    try:
        linked = file.sidecar.linked_versions() if versions else []
    except StorageError as error:
        problems.append(str(error))
        linked = []
    for version in linked:
        problems.append(
            f"the snapshot {version} is a link or has another hard link, which KITE never "
            f"makes. To remove its name, run: {file.sidecar.repair_command}"
        )
    if len(versions or ()) > KEEP_SNAPSHOTS:
        problems.append(
            f"{len(versions or ())} snapshots are kept, more than the {KEEP_SNAPSHOTS} KITE "
            "keeps; the next write removes the oldest"
        )
    if _platform.windows() and versions is not None:
        try:
            for version in file.sidecar.snapshot_files():
                if version not in linked:
                    problems += _private(version, 0o600)
        except StorageError as error:
            problems.append(str(error))
    try:
        legacy = not sql.exists(path) and file.sidecar.has_legacy()
        if legacy:
            path = file.legacy
        elif not blocked and (conflict := file.legacy_conflict()) is not None:
            problems.append(conflict)
        report |= {"exists": True, "bytes": path.stat().st_size}
        # Even a read can create a WAL with the database permissions.
        if blocked:
            return None
        if not legacy and not _platform.windows() and (loose := _private(path, 0o600)):
            problems += loose
            return None
        data = read_legacy(path) if legacy else file.sidecar.xml_bytes()
        root = parse_memory(data, path)
        if not legacy and file.unerased():
            problems.append(
                "a forget was committed, but the text it erased is still in the files of "
                f"{path}: another program held the memory open, or the forget was stopped"
            )
            report["repair"] = (
                f"To erase it, close other programs that read the memory, then run: "
                f"{file.sidecar.repair_command}"
            )
    except FileNotFoundError:
        report |= {"exists": False, "notes": 0}
        if report["snapshots"]:
            report["repair"] = file.sidecar.repair_hint()
            problems.append("the memory file is missing, but KITE keeps snapshots of it")
        return None
    except OSError as error:
        problems.append(f"cannot read the memory file: {error}")
        return None
    except StorageError as error:  # damaged, or written by a newer KITE
        problems.append(str(error))
        if isinstance(error, DamagedMemory):
            report["repair"] = file.sidecar.repair_hint()
        return None
    snapshot = xml_snapshot(root)
    report |= {
        "notes": len(snapshot.notes),
        "projects": len({note.project for note in snapshot.notes if note.project}),
        "tombstones": len(snapshot.tombstones),
    }
    if versions is not None:
        report["snapshot_current"] = file.sidecar.holds_current(data, versions)
    try:
        loads(data, path)
    except DamagedMemory as error:
        problems.append(f"the memory file fails validation, so writes will fail: {error}")
        report["repair"] = file.sidecar.repair_hint()
    outside = sum(note_problem(note) is not None for note in snapshot.notes)
    if outside:
        problems.append(
            f"{outside} notes are outside the limits every write enforces, so reads withhold "
            "them; forget them, or remember them again in shorter notes"
        )
    backup = None if legacy else file.sidecar.migration_backup()
    if not _platform.windows() or legacy:
        for each in sql.files(path):
            problems += _private(each, 0o600)
    if not _platform.windows():
        for version in versions or ():
            if version not in linked:
                problems += _private(version, 0o600)
    if backup is not None:
        problems += _private(backup, 0o600)
    for entry in access_index.backups(file):
        problems += _private(entry, 0o600)
    return root, snapshot


def _check_sidecar(
    file: MemoryFile, root: ET.Element | None, report: dict, problems: list[str]
) -> list[dict[str, object]] | None:
    salt_path = file.sidecar.directory / "salt"
    report |= {"receipt_bytes": 0, "incomplete_receipt": False}
    try:
        salt = read_salt(salt_path)
    except StorageError as error:
        problems.append(str(error))
        salt = None
    else:
        if root is not None:
            problem = salt_problem(root, salt, salt_path)
            if problem is not None:
                problems.append(f"{problem}, so writes will fail")
        elif salt is not None and len(salt) < SALT_BYTES:
            problems.append(f"the salt file {salt_path} is damaged; restore it from a backup")
    if root is not None:
        try:
            if file.sidecar.kept_salt(root) is not None:
                report["repair"] = (
                    f"To put back the matching salt KITE keeps, run: {file.sidecar.repair_command}"
                )
        except StorageError as error:
            problems.append(str(error))
    if not os.path.lexists(file.sidecar.directory):
        return
    try:
        check_managed_folder(file.sidecar.directory)
    except OSError:
        problems.append(f"{file.sidecar.directory} should be a folder; move the file away")
        return
    problems += _private(file.sidecar.directory, 0o700)
    if _platform.windows():
        problems += _private(file.sidecar.snapshots, 0o700)
        try:
            for each in file.sidecar.sidecar_files():
                problems += _private(each, 0o600)
        except StorageError as error:
            problems.append(str(error))
    else:
        if salt is not None:
            problems += _private(salt_path, 0o600)
        for log in receipt_log.managed_paths(file.sidecar.receipts).logs:
            problems += _private(log, 0o600)
    _check_merge(file.sidecar.receipts, problems)
    try:
        leftovers = list_managed(file.sidecar.directory, STAGED_FILES)
    except StorageError as error:
        problems.append(str(error))
        return
    if leftovers:
        report["staging"] = len(leftovers)  # removed by the next write
        if _platform.windows():
            for name in leftovers:
                problems += _private(file.sidecar.directory / name, 0o600)
    try:
        records, report["incomplete_receipt"], report["receipt_bytes"] = receipt_log.read_with_size(
            file.sidecar.receipts
        )
    except StorageError as error:
        problems.append(str(error))
        return
    problems.extend(records.problems)
    damaged = sum(not receipts.well_formed(record) for record in records)
    if damaged:
        problems.append(f"{damaged} receipts are damaged; review and kite receipts skip them")
    return records


def _check_merge(path: Path, problems: list[str]) -> None:
    """Check every managed merge file, even before the generation is marked complete."""
    paths = receipt_log.managed_paths(path)
    folder = paths.staging
    try:
        check_managed_folder(folder)
    except FileNotFoundError:
        return
    except OSError as error:
        problems.append(f"cannot check {folder}: {error}")
        return
    problems += _private(folder, 0o700)
    for log in paths.staged:
        problems += _private(log, 0o600)
    try:
        for name in list_managed(folder):
            problems += _private(folder / name, 0o600)
    except StorageError as error:
        problems.append(str(error))


def _private(path: Path, mode: int) -> list[str]:
    if _platform.windows():
        return _private_windows(path, folder=bool(mode & 0o100))
    try:
        actual = stat.S_IMODE(path.lstat().st_mode)
    except FileNotFoundError:
        return []
    except OSError as error:
        return [f"cannot check {path}: {error}"]
    if actual & 0o077:
        return [f"{path} can be read by other users (mode {actual:o}, expected {mode:o})"]
    return []


def _private_windows(path: Path, *, folder: bool) -> list[str]:
    """Windows keeps access rules and a read-only flag instead of a mode."""
    problems = []
    if not folder and not path.name.endswith("lock"):
        try:
            if _platform.read_only(path.lstat()):
                problems.append(f"{path} is read-only. Clear the attribute to allow changes")
        except FileNotFoundError:
            return []
        except OSError as error:
            return [f"cannot check {path}: {error}"]
    problem = _platform.access_problem(path, folder=folder)
    return problems + ([problem] if problem is not None else [])
