"""A read-only check of a shared memory file, its sidecar folder and the policy."""

from __future__ import annotations

import hashlib
import os
import stat
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

from memoket_kite._durable import list_managed
from memoket_kite.agent import receipts
from memoket_kite.agent.fingerprint import VERSION
from memoket_kite.agent.store import SALT_BYTES, MemoryFile, _parse, memory_location
from memoket_kite.core.algebra import Store
from memoket_kite.errors import StorageError
from memoket_kite.governance.policy import PolicySource, kite_home


def check_memory(
    memory: str | os.PathLike[str] | None = None, home: str | os.PathLike[str] | None = None
) -> dict[str, object]:
    """Report sizes and every problem that needs the person's action. Changes nothing."""
    file = MemoryFile(memory_location(memory, home))
    path = file.path
    problems: list[str] = []
    report: dict[str, object] = {"path": str(path), "problems": problems}

    _, errors = PolicySource(kite_home(home)).current()
    if errors:
        problems.append(f"the policy file has {len(errors)} errors; run kite policy check")
    root = _check_file(file, report, problems)
    _check_sidecar(file, root, report, problems)
    return report


def _check_file(file: MemoryFile, report: dict, problems: list[str]) -> ET.Element | None:
    """Parse the file the way readers do, then validate it the way every write does."""
    path = file.path
    try:
        data = path.read_bytes()
    except FileNotFoundError:
        report |= {"exists": False, "notes": 0}
        return None
    except OSError as error:
        problems.append(f"cannot read the memory file: {error}")
        return None
    try:
        root = _parse(data, path)
        snapshot = file.snapshot()
    except StorageError as error:
        problems.append(str(error))
        return None
    report |= {
        "exists": True,
        "bytes": len(data),
        "notes": len(snapshot.notes),
        "projects": len({note.project for note in snapshot.notes if note.project}),
        "tombstones": len(snapshot.tombstones),
    }
    try:
        Store.load([str(path)], allow_governed=True)
    except (OSError, ET.ParseError, ValueError) as error:
        problems.append(f"the memory file fails validation, so writes will fail: {error}")
    problems += _private(path, 0o600)
    return root


def _check_sidecar(
    file: MemoryFile, root: ET.Element | None, report: dict, problems: list[str]
) -> None:
    salt = file.sidecar / "salt"
    report |= {"receipt_bytes": 0, "incomplete_receipt": False}
    if root is not None:
        problems += _tombstone_problems(root, salt)
    if not file.sidecar.exists():
        return
    if not file.sidecar.is_dir():
        problems.append(f"{file.sidecar} should be a folder; move the file away")
        return
    problems += _private(file.sidecar, 0o700)
    problems += _salt_problems(salt)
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


def _tombstone_problems(root: ET.Element, salt: Path) -> list[str]:
    """The same conditions that stop writes, found without creating a salt."""
    gone = list(root.iterfind("forgotten/gone"))
    if any(tombstone.get("v") != str(VERSION) for tombstone in gone):
        return [f"a forgotten note has fingerprints that are not version {VERSION}"]
    if not any(tombstone.get("digest") for tombstone in gone):
        return []
    try:
        value = salt.read_bytes()
    except FileNotFoundError:
        return [f"the salt file {salt} is missing; restore it from the backup of this memory"]
    except OSError:
        return []  # reported by _salt_problems
    key = root.find("forgotten").get("key")
    if len(value) >= SALT_BYTES and key != hashlib.sha256(value).hexdigest()[:16]:
        return [f"the salt file {salt} does not match this memory's forgotten notes"]
    return []


def _salt_problems(salt: Path) -> list[str]:
    """A salt that exists must be whole and private, or the next write stops."""
    try:
        value = salt.read_bytes()
    except FileNotFoundError:
        return []
    except OSError as error:
        return [f"cannot read the salt file {salt}: {error}"]
    if len(value) < SALT_BYTES:
        return [f"the salt file {salt} is damaged; restore it from a backup"]
    return _private(salt, 0o600)


def _private(path: Path, mode: int) -> list[str]:
    if sys.platform == "win32":
        return []
    try:
        actual = stat.S_IMODE(path.stat().st_mode)
    except FileNotFoundError:
        return []
    except OSError as error:
        return [f"cannot check {path}: {error}"]
    if actual & 0o077:
        return [f"{path} can be read by other users (mode {actual:o}, expected {mode:o})"]
    return []
