"""Snapshots, damaged copies and rollback archives for local memory."""

from __future__ import annotations

import hashlib
import os
import re
import xml.etree.ElementTree as ET
from collections.abc import Callable, Sequence
from contextlib import suppress
from datetime import datetime, timezone
from pathlib import Path

from memoket_kite import _platform
from memoket_kite._durable import list_managed, place, read_regular
from memoket_kite.agent.storage import DamagedMemory
from memoket_kite.agent.storage import database as sql
from memoket_kite.agent.storage.accounts.rows import DamagedAccess, MigrationError
from memoket_kite.agent.storage.dates import utc_stamp
from memoket_kite.agent.storage.erasure import retention
from memoket_kite.agent.storage.erasure.salt import read_salt, salt_problem
from memoket_kite.agent.storage.files import DAMAGED, KEPT_COPY, REPLACED
from memoket_kite.agent.storage.maintenance import archive
from memoket_kite.agent.storage.maintenance.archive import NOTES_FILE, SALT_FILE, read_export
from memoket_kite.agent.storage.notes.codebook import validated, xml_snapshot
from memoket_kite.agent.storage.notes.records import Snapshot
from memoket_kite.agent.storage.store import LegacySaltError, MemoryFile
from memoket_kite.errors import StorageError

_FACT = re.compile(rb"<fact[\s/>]")


def inspect(
    file: MemoryFile, *, drop_fingerprints: bool = False
) -> tuple[bytes | None, ET.Element | None, str | None]:
    """Return the memory bytes, validated tree and any damage found."""
    try:
        migration = None
        try:
            file.migrate(drop_fingerprints=drop_fingerprints)
        except LegacySaltError as error:
            return error.data, error.root, str(error)
        except (DamagedMemory, FileNotFoundError) as error:
            if file.sidecar.has_legacy() and not sql.exists(file.path):
                raise
            migration = error
        data = file.sidecar.xml_bytes()
        root = validated(data, file.path)
        if migration:
            raise MigrationError(str(migration)) from migration
        return data, root, None
    except FileNotFoundError:
        return None, None, "the memory file is missing"
    except DamagedMemory as error:
        if isinstance(error, DamagedAccess):
            raise DamagedAccess(f"{error}. Run {file.sidecar.repair_command}") from error
        path = file.legacy if file.sidecar.has_legacy() else file.path
        return read(path), None, str(error)
    except OSError as error:
        raise StorageError(f"cannot read the memory file {file.path}: {error}") from error


def _loadable_snapshots(file: MemoryFile) -> list[tuple[Path, bytes, ET.Element]]:
    """Read snapshots newest first, skipping damage but propagating read errors."""
    found = []
    for version in file.sidecar.versions():
        try:
            data = file.sidecar.xml_bytes(version)
            root = validated(data, version)
        except DamagedMemory:
            continue
        except (OSError, StorageError) as error:
            raise StorageError(f"{error}; nothing was replaced") from error
        found.append((version, data, root))
    return found


def usable(
    file: MemoryFile, salts: Sequence[bytes | None] | None
) -> tuple[Path, bytes, bytes | None, ET.Element] | None:
    """Find the newest valid snapshot, optionally requiring a matching salt."""
    for version, data, root in _loadable_snapshots(file):
        if salts is None:
            return version, data, None, root
        salt = _matching(root, salts)
        if salt is not False:
            return version, data, salt, root
    return None


def _matching(root: ET.Element, salts: Sequence[bytes | None]) -> bytes | None | bool:
    """Return the first matching salt, or False if none fits."""
    for salt in salts:
        if salt_problem(root, salt, "kept") is None:
            return salt
    return False


def set_aside(
    file: MemoryFile,
    origin: Path,
    digest: str,
    home: str | os.PathLike[str] | None,
    *,
    incoming: Snapshot,
    incoming_key: str | None,
    accepted: dict[str, str | None] | None,
    replace: bool,
    clock: Callable[[], datetime],
) -> dict[str, object]:
    """Keep a rollback copy before replacing a memory."""
    data, root, problem = inspect(file)
    held: Snapshot | None = None
    kept: list[str] = []
    record: dict[str, object] = {
        "kind": "kite-memory-import",
        "version": 1,
        "source": str(origin),
        "archive": digest,
        "receipt_at": utc_stamp(clock()),
        "replaces": False,
        "rollback": None,
        "rollback_archive": None,
        "kept": kept,
        "accepted_policy": accepted,
    }
    empty = data is None and not file.sidecar.versions()
    if root is not None:
        held = xml_snapshot(root)
        empty = not (held.notes or held.tombstones)
    if empty:
        file.sidecar.begin_import(record)
        return record
    if not replace:
        raise StorageError(_occupied(file, held))
    if _platform.windows():
        file.sidecar.check_copies(file.sidecar.migration_backup(), keep=kept_as(file, [origin]))
    snapshots = _loadable_snapshots(file)
    own = read_salt(file.sidecar.directory / "salt")
    salts = [own, *_kept_salts(file), None]
    rollback = None
    if root is not None:
        salt = _matching(root, salts)
        if salt is False:
            raise StorageError(
                f"{file.path} holds forgotten notes that no salt KITE keeps can match, so it "
                "cannot be kept to go back to, and nothing was replaced. Run "
                f"{file.sidecar.repair_command} --drop-fingerprints first, or move it and its .kite "
                "folder away"
            )
        rollback = (data, salt, root)
    elif snapshots:
        version, xml, kept_root = snapshots[0]
        if version.suffix == ".xml" and any(p.suffix == ".sqlite3" for p, _, _ in snapshots):
            raise StorageError(
                f"The newest notes in {version} are newer than the local access records. "
                f"Run {file.sidecar.repair_command} before replacing this memory."
            )
        salt = _matching(kept_root, salts)
        if salt is False:
            raise StorageError(
                f"{file.path} cannot be read ({problem}), and its newest snapshot that loads, "
                f"{version.name}, holds forgotten notes that no salt KITE keeps can match, so "
                f"nothing was replaced. Run {file.sidecar.repair_command} --drop-fingerprints first, "
                "or move it and its .kite folder away"
            )
        rollback = (xml, salt, kept_root)
    elif file.sidecar.versions():
        raise StorageError(
            f"{file.path} cannot be read ({problem}), and none of its snapshots loads, so "
            f"nothing was replaced. Run {file.sidecar.repair_command}, or move it and its .kite "
            "folder away"
        )
    stamp = _free_stamp(file, clock)
    record["replaces"] = True
    if rollback is not None:
        xml, salt, kept_root = rollback
        retention.check_import(held or xml_snapshot(kept_root), salt, incoming, incoming_key)
        if root is not None:
            if problem:
                if salt is not None:
                    keep(file, salt, "salt")
                file.migrate()
            retention.finish_prune(file)
        packed, _ = archive.bundle(file, xml, kept_root, salt, home, clock)
        name = f"{REPLACED}{stamp}.tar.gz"
        keep(file, packed, name)
        _check_kept(file, name, xml, salt)
        kept.append(name)
        record["rollback"] = name
        record["rollback_archive"] = hashlib.sha256(packed).hexdigest()
    if own is not None:
        name = f"{REPLACED}{stamp}.salt"
        keep(file, own, name)
        kept.append(name)
    if data is not None and root is None:
        name = f"{DAMAGED}{stamp}" + (".xml" if file.sidecar.has_legacy() else ".sqlite3")
        keep(file, data, name)
        kept.append(name)
    if root is None and snapshots:
        version, xml, _ = snapshots[0]
        if version.suffix == ".sqlite3" and not file.readable_database():
            file.restore(version, xml)
    file.sidecar.begin_import(record)
    return record


def _occupied(file: MemoryFile, held: Snapshot | None) -> str:
    if held is None:
        what = f"{file.path} cannot be read, or is missing while its snapshots remain"
    else:
        what = (
            f"{file.path} already holds {len(held.notes)} notes and "
            f"{len(held.tombstones)} forgotten notes"
        )
    return (
        f"{what}. kite memory import --replace replaces it with the export and keeps the "
        "current memory in its folder; two memories are never merged"
    )


def _check_kept(file: MemoryFile, name: str, data: bytes, salt: bytes | None) -> None:
    """Verify the rollback archive before replacing the original."""
    path = file.sidecar.directory / name
    try:
        _, files = read_export(path)
        root = validated(files[NOTES_FILE], f"{path}:{NOTES_FILE}")
        same = files[NOTES_FILE] == data and files.get(SALT_FILE) == salt
        if not same or salt_problem(root, files.get(SALT_FILE), path) is not None:
            raise StorageError("it does not hold the memory and salt it was written with")
    except StorageError as error:
        raise StorageError(
            f"could not keep the memory {file.path} replaces as {path} ({error}); "
            "nothing was replaced"
        ) from error


def report(file: MemoryFile, record: dict[str, object]) -> dict[str, object]:
    """Describe the copies kept during replacement."""
    report: dict[str, object] = {}
    if record["rollback"] is not None:
        path = file.sidecar.directory / str(record["rollback"])
        with suppress(StorageError):
            report["kept"] = {"path": str(path), "notes": read_export(path)[0]["notes"]}
    damaged = [name for name in record["kept"] if name.startswith(DAMAGED)]
    if damaged:
        report["damaged"] = str(file.sidecar.directory / damaged[0])
    return report


def newest(file: MemoryFile) -> dict[str, object]:
    """Find the newest readable rollback archive."""
    names = list_managed(file.sidecar.directory, KEPT_COPY)
    exports = [name for name in names if name.startswith(REPLACED) and name.endswith(".tar.gz")]
    for name in sorted(exports, key=_stamp_order, reverse=True):
        kept = report(file, {"rollback": name, "kept": []}).get("kept")
        if kept is not None:
            return {"earlier": kept}
    return {}


def _stamp_order(name: str) -> tuple[str, int]:
    stamp, _, number = name.partition(".")[0].split("-", 1)[1].partition("-")
    return stamp, int(number or 1)


def _same(path: object, file: MemoryFile, name: str) -> bool:
    """Whether `path` is the copy `name` kept in the sidecar folder."""
    try:
        return os.path.samefile(path, file.sidecar.directory / name)  # type: ignore[arg-type]
    except (OSError, ValueError):
        return False


def kept_as(file: MemoryFile, paths: Sequence[object]) -> list[str]:
    """Find sidecar copies that an import must keep."""
    names = list_managed(file.sidecar.directory, KEPT_COPY)
    return [name for name in names if any(_same(path, file, name) for path in paths)]


def _kept_salts(file: MemoryFile) -> list[bytes]:
    """Read salts from earlier replacements, newest first."""
    found = []
    names = [
        name for name in list_managed(file.sidecar.directory, KEPT_COPY) if name.endswith(".salt")
    ]
    for name in reversed(names):
        try:
            salt = read_salt(file.sidecar.directory / name)
        except StorageError:
            continue
        if salt is not None:
            found.append(salt)
    return found


def keep_damaged(
    file: MemoryFile, data: bytes, clock: Callable[[], datetime], suffix: str = ".xml"
) -> Path:
    name = f"{DAMAGED}{_free_stamp(file, clock)}{suffix}"
    keep(file, data, name)
    return file.sidecar.directory / name


def _free_stamp(file: MemoryFile, clock: Callable[[], datetime]) -> str:
    """Choose a unique timestamp for a backup."""
    stamp = clock().astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    taken = list_managed(file.sidecar.directory, KEPT_COPY)
    candidate, number = stamp, 2
    while any(name.split("-", 1)[1].startswith(f"{candidate}.") for name in taken):
        candidate, number = f"{stamp}-{number}", number + 1
    return candidate


def read(path: Path) -> bytes:
    try:
        return read_regular(path)
    except OSError as error:
        raise StorageError(f"cannot read {path}: {error}") from error


def keep(file: MemoryFile, data: bytes, name: str) -> None:
    """Publish a private copy in the sidecar folder."""
    target = file.sidecar.directory / name
    try:
        place(file.sidecar.stage(data), target)
    except OSError as error:
        raise StorageError(f"could not write {target}: {error}") from error


def entries(file: MemoryFile, data: bytes) -> int | None:
    """Count readable entries without guessing the contents of a damaged database."""
    if not file.sidecar.has_legacy():
        try:
            with sql.connection(file.path) as db:
                return db.execute("SELECT count(*) FROM notes").fetchone()[0]
        except StorageError:
            return None
    try:
        return sum(1 for _ in ET.fromstring(data).iter("fact"))
    except (ET.ParseError, LookupError, ValueError):
        return len(_FACT.findall(data))
