"""A read-only check of a shared memory file, its sidecar folder and the policy."""

from __future__ import annotations

import os
import stat
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

from memoket_kite._durable import list_managed
from memoket_kite.agent.access import grants
from memoket_kite.agent.memory import note_problem
from memoket_kite.agent.storage import receipts
from memoket_kite.agent.storage.store import (
    SALT_BYTES,
    DamagedMemory,
    MemoryFile,
    _parse,
    _snapshot,
    loads,
    open_file,
    read_salt,
    salt_problem,
)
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
        grants.check(folder)
    except StorageError as error:
        problems.append(str(error))
    _, errors = PolicySource(folder).current()
    if errors:
        problems.append(f"the policy file has {len(errors)} errors; run kite policy check")
    try:
        pending = file.pending_import()
    except StorageError as error:
        problems.append(str(error))
    else:
        if pending is not None:
            problems.append(file.pending_message(pending))
    root = _check_file(file, report, problems)
    _check_sidecar(file, root, report, problems)
    return report


def _check_file(file: MemoryFile, report: dict, problems: list[str]) -> ET.Element | None:
    """Parse the file the way readers do, then validate it the way every write does."""
    path = file.path
    versions: list[Path] | None = None
    try:
        versions = file.versions()
    except StorageError as error:
        problems.append(str(error))
    report["snapshots"] = len(versions or ())
    try:
        data = path.read_bytes()
    except FileNotFoundError:
        report |= {"exists": False, "notes": 0}
        if report["snapshots"]:
            report["repair"] = file.repair_hint()
            problems.append("the memory file is missing, but KITE keeps snapshots of it")
        return None
    except OSError as error:
        problems.append(f"cannot read the memory file: {error}")
        return None
    report |= {"exists": True, "bytes": len(data)}
    try:
        root = _parse(data, path)
    except StorageError as error:  # damaged, or written by a newer KITE
        problems.append(str(error))
        if isinstance(error, DamagedMemory):
            report["repair"] = file.repair_hint()
        return None
    snapshot = _snapshot(root)
    report |= {
        "notes": len(snapshot.notes),
        "projects": len({note.project for note in snapshot.notes if note.project}),
        "tombstones": len(snapshot.tombstones),
    }
    if versions is not None:
        report["snapshot_current"] = file.holds_current(data, versions)
    try:
        loads(data, path)
    except DamagedMemory as error:
        problems.append(f"the memory file fails validation, so writes will fail: {error}")
        report["repair"] = file.repair_hint()
    outside = sum(note_problem(note) is not None for note in snapshot.notes)
    if outside:
        problems.append(
            f"{outside} notes are outside the limits every write enforces, so reads withhold "
            "them; forget them, or remember them again in shorter notes"
        )
    problems += _private(path, 0o600)
    return root


def _check_sidecar(
    file: MemoryFile, root: ET.Element | None, report: dict, problems: list[str]
) -> None:
    salt_path = file.sidecar / "salt"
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
            if file.kept_salt(root) is not None:
                report["repair"] = (
                    f"To put back the matching salt KITE keeps, run: {file.repair_command}"
                )
        except StorageError as error:
            problems.append(str(error))
    if not os.path.lexists(file.sidecar):
        return
    if file.sidecar.is_symlink() or not file.sidecar.is_dir():
        problems.append(f"{file.sidecar} should be a folder; move the file away")
        return
    problems += _private(file.sidecar, 0o700)
    if salt is not None:
        problems += _private(salt_path, 0o600)
    try:
        leftovers = list_managed(file.sidecar)
    except StorageError as error:
        problems.append(str(error))
        return
    if leftovers:
        report["staging"] = len(leftovers)  # removed by the next write
    sizes = 0
    for log in [*receipts.archives(file.receipts), file.receipts]:
        try:
            sizes += log.stat().st_size
        except FileNotFoundError:
            continue  # absent, or rotated away since the listing
        problems += _private(log, 0o600)
    report["receipt_bytes"] = sizes
    try:
        records, report["incomplete_receipt"] = receipts.read(file.receipts)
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
