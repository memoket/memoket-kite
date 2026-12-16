"""A read-only check of a shared memory file, its sidecar folder and the policy."""

from __future__ import annotations

import os
import stat
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

from memoket_kite._durable import list_managed
from memoket_kite.agent.access import grants, secret_names
from memoket_kite.agent.storage import DamagedMemory, receipt_log, receipts
from memoket_kite.agent.storage import database as sql
from memoket_kite.agent.storage.accounts import index as access_index
from memoket_kite.agent.storage.erasure.salt import SALT_BYTES, read_salt, salt_problem
from memoket_kite.agent.storage.files import KEEP_SNAPSHOTS, STAGED_FILES
from memoket_kite.agent.storage.notes.codebook import loads, parse_memory, read_legacy, xml_snapshot
from memoket_kite.agent.storage.notes.records import note_problem
from memoket_kite.agent.storage.store import MemoryFile, open_file
from memoket_kite.errors import StorageError
from memoket_kite.governance.policy import PolicySource, kite_home


def check_memory(
    memory: str | os.PathLike[str] | None = None, home: str | os.PathLike[str] | None = None
) -> dict[str, object]:
    """Report sizes and every problem that needs the person's action. Changes nothing."""
    file = open_file(memory, home)
    path = file.path
    problems: list[str] = []
    report: dict[str, object] = {"path": str(path), "problems": problems}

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
    root = _check_file(file, report, problems)
    if root is not None or not report.get("exists", True):
        try:
            secret_names.check_pending(file)
        except StorageError as error:
            problems.append(str(error))
    _check_sidecar(file, root, report, problems)
    return report


def _check_file(file: MemoryFile, report: dict, problems: list[str]) -> ET.Element | None:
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
    try:
        legacy = not sql.exists(path) and file.sidecar.has_legacy()
        if legacy:
            path = file.legacy
        elif (conflict := file.legacy_conflict()) is not None:
            problems.append(conflict)
        report |= {"exists": True, "bytes": path.stat().st_size}
        # Even a read can create a WAL with the database permissions.
        if not legacy and (loose := _private(path, 0o600)):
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
    managed = [*sql.files(path), *(v for v in versions or () if v not in linked)]
    for each in [*managed, *access_index.backups(file), *([backup] if backup is not None else [])]:
        problems += _private(each, 0o600)
    return root


def _check_sidecar(
    file: MemoryFile, root: ET.Element | None, report: dict, problems: list[str]
) -> None:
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
    if file.sidecar.directory.is_symlink() or not file.sidecar.directory.is_dir():
        problems.append(f"{file.sidecar.directory} should be a folder; move the file away")
        return
    problems += _private(file.sidecar.directory, 0o700)
    if salt is not None:
        problems += _private(salt_path, 0o600)
    try:
        leftovers = list_managed(file.sidecar.directory, STAGED_FILES)
    except StorageError as error:
        problems.append(str(error))
        return
    if leftovers:
        report["staging"] = len(leftovers)  # removed by the next write
    paths = receipt_log.managed_paths(file.sidecar.receipts)
    for log in paths.logs:
        problems += _private(log, 0o600)
    if paths.staging.is_dir() and not paths.staging.is_symlink():
        problems += _private(paths.staging, 0o700)
        for log in paths.staged:
            problems += _private(log, 0o600)
    try:
        records, report["incomplete_receipt"], report["receipt_bytes"] = receipt_log.read_with_size(
            file.sidecar.receipts
        )
    except StorageError as error:
        problems.append(str(error))
        return
    damaged = sum(not receipts.well_formed(record) for record in records)
    if damaged:
        problems.append(f"{damaged} receipts are damaged; review and kite receipts skip them")


def _private(path: Path, mode: int) -> list[str]:
    if sys.platform == "win32":
        return []
    try:
        actual = stat.S_IMODE(path.lstat().st_mode)
    except FileNotFoundError:
        return []
    except OSError as error:
        return [f"cannot check {path}: {error}"]
    if actual & 0o077:
        return [f"{path} can be read by other users (mode {actual:o}, expected {mode:o})"]
    return []
