"""Repair local memory and coordinate imports and exports."""

from __future__ import annotations

import dataclasses
import json
import os
import stat
import xml.etree.ElementTree as ET
from collections.abc import Callable
from datetime import datetime, timezone
from pathlib import Path

from memoket_kite import _platform
from memoket_kite._durable import (
    check_managed_folder,
    fsync_directory,
    list_managed,
    private_directory,
    private_file,
    remove_file,
)
from memoket_kite.agent.access import secret_names
from memoket_kite.agent.hosts.shell import command_line
from memoket_kite.agent.storage import DamagedMemory, receipt_log, receipts
from memoket_kite.agent.storage import database as sql
from memoket_kite.agent.storage.accounts import index as access_index
from memoket_kite.agent.storage.accounts.rows import DamagedAccess, MigrationError
from memoket_kite.agent.storage.dates import utc_stamp
from memoket_kite.agent.storage.erasure import retention
from memoket_kite.agent.storage.erasure.salt import SALT_BYTES, read_salt, salt_key, salt_problem
from memoket_kite.agent.storage.files import SNAPSHOT_NAME
from memoket_kite.agent.storage.maintenance import archive, backups
from memoket_kite.agent.storage.maintenance.archive import NOTES_FILE, POLICY_FILE, SALT_FILE
from memoket_kite.agent.storage.notes.codebook import (
    check_writes,
    parse_memory,
    read_legacy,
    same_memory,
    validated,
    xml_snapshot,
)
from memoket_kite.agent.storage.store import MemoryFile, open_file
from memoket_kite.errors import StorageError
from memoket_kite.governance.policy import current_policy, kite_home

NOT_BLOCKED = "the forgotten notes do not stop writes, so their fingerprints are kept"

Clock = Callable[[], datetime]


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def repair_memory(
    memory: str | os.PathLike[str] | None = None,
    home: str | os.PathLike[str] | None = None,
    *,
    drop_fingerprints: bool = False,
    clock: Clock = _utc_now,
) -> dict[str, object]:
    """Recover the latest valid snapshot and finish interrupted maintenance."""
    file = open_file(memory, home)
    report: dict[str, object] = {"path": str(file.path), "state": "whole"}
    loose = [
        folder
        for folder in _managed_folders(file)
        if _loose(folder, follow=not _platform.windows() and folder == file.path.parent)
    ]
    loose_locks = _loose_locks(file) if _platform.windows() else []
    with file.locked():
        try:
            report["tidied"] = _tidy(file, len(loose), loose_locks)
        except OSError as error:
            raise StorageError(
                f"could not tidy the folder {file.sidecar.directory}: {error}"
            ) from error
        pending = file.sidecar.pending_import()
        if pending is not None and pending["rollback"] is not None:
            report |= {"state": "import", "problem": file.sidecar.pending_message(pending)}
            return report
        if pending is not None:
            file.sidecar.end_import()
            report["import_ended"] = True
        access_damage = False
        try:
            data, root, problem = backups.inspect(file)
            if problem and root is not None:
                put = _put_back_salt(file, root, clock)
                if put is not None:
                    report["salt"] = put
                elif not drop_fingerprints:
                    return report | {"state": "unrepaired", "problem": problem}
                data, root, problem = backups.inspect(file, drop_fingerprints=put is None)
        except DamagedAccess as error:
            data, root, problem = backups.read(file.path), None, str(error)
            access_damage = True
        except MigrationError as error:
            return report | {"state": "migration", "problem": str(error)}
        own = read_salt(file.sidecar.directory / "salt")
        if data is None and not file.sidecar.versions():
            report["state"] = "empty"
        elif problem is not None:
            chosen = backups.usable(file, None if drop_fingerprints else [own])
            if chosen is None:
                report |= {"state": "unrepaired", "problem": problem}
                return report
            version, restored, _, restored_root = chosen
            if data is not None:
                kept = backups.keep_damaged(
                    file, data, clock, ".xml" if file.sidecar.has_legacy() else ".sqlite3"
                )
                report["damaged"] = {"path": str(kept), "notes": backups.entries(file, data)}
            taken = datetime.fromtimestamp(version.stat().st_mtime, timezone.utc)
            if access_damage:
                report["tables"] = access_index.restore_tables(file, version)
            else:
                file.restore(version, restored)
            report |= {
                "state": "restored",
                "problem": problem,
                "restored": {
                    "snapshot": version.name,
                    "taken": utc_stamp(taken),
                    "notes": len(xml_snapshot(restored_root).notes),
                },
            }
        elif root is not None:
            if file.finish_erase():
                report["erased"] = True
            put = _put_back_salt(file, root, clock)
            if put is not None:
                report["salt"] = put
            retention.finish_prune(file)
        if removed := secret_names.repair(file):
            report["removed_secrets"] = removed
        if drop_fingerprints and "salt" not in report:
            report |= _drop_fingerprints(file)
        elif root is not None and salt_problem(root, own, file.sidecar.directory / "salt") is None:
            report |= retention.prune(file, root, clock(), own, repairing=True)
        if root is not None:
            if report.get("erased") or report.get("dropped") or report.get("pruned"):
                data = file.sidecar.xml_bytes()
            if not file.sidecar.holds_current(data):
                try:
                    with sql.connection(file.path) as db:
                        file.sidecar.keep_version(db)
                except (OSError, StorageError) as error:
                    raise StorageError(
                        f"could not keep a current snapshot of {file.path}: {error}"
                    ) from error
    return report


def prune_fingerprints(
    memory: str | os.PathLike[str] | None = None,
    home: str | os.PathLike[str] | None = None,
    *,
    every_days: int | None = None,
    clock: Clock = _utc_now,
) -> dict[str, object]:
    """Prune eligible fingerprints when the requested interval has elapsed."""
    if every_days is not None and (type(every_days) is not int or every_days < 1):
        raise StorageError("the pruning interval must be a positive number of days")
    file = open_file(memory, home)
    with file.locked():
        if (pending := file.sidecar.pending_import()) is not None:
            raise StorageError(file.sidecar.pending_message(pending))
        file.sidecar.remove_staged()
        data, root, problem = backups.inspect(file)
        if problem and (data is not None or file.sidecar.versions()):
            raise StorageError(f"{problem}. {file.sidecar.repair_hint()}")
        if root is not None:
            retention.finish_prune(file)
        now = clock()
        if every_days and not retention.due(file, now, every_days):
            return {"pruned": 0, "deferred": 0, "skipped": True}
        path = file.sidecar.directory / "salt"
        salt = read_salt(path)
        if root is not None and (issue := salt_problem(root, salt, path)) is not None:
            raise StorageError(f"{issue}. Run {file.sidecar.repair_command}")
        return retention.prune(file, root, now, salt) | {"skipped": False}


def export_memory(
    target: str | os.PathLike[str],
    memory: str | os.PathLike[str] | None = None,
    home: str | os.PathLike[str] | None = None,
    *,
    clock: Clock = _utc_now,
) -> dict[str, object]:
    """Write a private archive of governed notes, salt, receipts and policy."""
    file = open_file(memory, home)
    out = archive.new_file(target)
    with file.locked():
        pending = file.sidecar.pending_import()
        if pending is not None:
            raise StorageError(file.sidecar.pending_message(pending))
        file.migrate()
        try:
            data = file.sidecar.xml_bytes()
            root = validated(data, file.path)
        except FileNotFoundError:
            file.sidecar.missing()
            raise StorageError(f"there is no memory file at {file.path} to export") from None
        except OSError as error:
            raise StorageError(f"cannot read the memory file {file.path}: {error}") from error
        except DamagedMemory as error:
            raise StorageError(f"{error}. {file.sidecar.repair_hint()}") from error
        salt_path = file.sidecar.directory / "salt"
        salt = read_salt(salt_path)
        problem = salt_problem(root, salt, salt_path)
        if problem is not None:
            raise StorageError(
                f"{problem}, so an import of this memory would be refused. To put back a salt "
                f"KITE keeps, run: {file.sidecar.repair_command}. Add --drop-fingerprints if the salt "
                "was lost"
            )
        retention.finish_prune(file)
        packed, manifest = archive.bundle(file, data, root, salt, home, clock)
    archive.publish(out, packed)
    return {
        "path": str(out),
        "notes": manifest["notes"],
        "tombstones": manifest["tombstones"],
        "bytes": len(packed),
    }


def export_notes(
    target: str | os.PathLike[str],
    memory: str | os.PathLike[str] | None = None,
    home: str | os.PathLike[str] | None = None,
) -> dict[str, object]:
    """Write all retained revisions as private JSON lines, including expired and superseded notes."""
    file = open_file(memory, home)
    out = archive.new_file(target)
    with file.locked():
        pending = file.sidecar.pending_import()
        if pending is not None:
            raise StorageError(file.sidecar.pending_message(pending))
        file.migrate()
        notes = file.snapshot().notes
    lines = [json.dumps(dataclasses.asdict(note), ensure_ascii=False) + "\n" for note in notes]
    archive.publish(out, "".join(lines).encode("utf-8"))
    return {"path": str(out), "notes": len(notes)}


def import_memory(
    source: str | os.PathLike[str],
    memory: str | os.PathLike[str] | None = None,
    home: str | os.PathLike[str] | None = None,
    *,
    replace: bool = False,
    accept_policy: bool = False,
    warn: Callable[[str], object] | None = None,
    clock: Clock = _utc_now,
) -> dict[str, object]:
    """Verify the archive and policy before installing or resuming an import."""
    origin = Path(source).expanduser().absolute()
    manifest, files, digest = archive.read_with_digest(origin)
    data, salt = files[NOTES_FILE], files.get(SALT_FILE)
    try:
        root = validated(data, f"{origin}:{NOTES_FILE}")
    except DamagedMemory as error:
        raise StorageError(f"the export {origin} does not load: {error}") from error
    snapshot = xml_snapshot(root)
    if (len(snapshot.notes), len(snapshot.tombstones)) != (
        manifest["notes"],
        manifest["tombstones"],
    ):
        raise StorageError(f"the export {origin} holds other notes than its manifest lists")
    problem = salt_problem(root, salt, f"{origin}:{SALT_FILE}")
    if problem is not None:
        raise StorageError(
            f"the salt in the export {origin} does not match its forgotten notes ({problem}). "
            "Run kite memory repair --drop-fingerprints where it was exported, then export again"
        )
    file = open_file(memory, home)
    report: dict[str, object] = {
        "path": str(file.path),
        "source": str(origin),
        "notes": len(snapshot.notes),
        "tombstones": len(snapshot.tombstones),
        "created": manifest["created"],
        "kite": manifest["kite"],
    }
    current = current_policy(home)
    here = check_writes(snapshot, salt, current)
    rules = current[1]
    difference, can_copy = archive.policy_difference(manifest, files, here, rules)
    if difference is not None:
        report["policy"] = {"same": False, "carried": POLICY_FILE in files, "accepted": False}
    with file.locked():
        sql.check_folder(file.path)
        pending = file.sidecar.pending_import()
        report["resumed"] = pending is not None
        logs = [files.get(log.name, b"") for log in receipt_log.archives(file.sidecar.receipts)]
        if "receipts.rotating.jsonl" in files:
            logs.append(files["receipts.rotating.jsonl"])
        logs.append(files.get("receipts.jsonl", b""))
        back = pending is not None and pending["rollback_archive"] == digest
        if pending is not None and not back and pending["archive"] != digest:
            how = file.sidecar.pending_message(pending)
            raise StorageError(
                f"{origin} is not the export that an import cut short was reading, so nothing "
                f"was changed. {how[0].upper()}{how[1:]}"
            )
        if pending is not None and pending["replaces"] and not replace:
            raise StorageError(file.sidecar.pending_message(pending))
        if pending is None and _holds(file, root):
            file.sidecar.remove_staged()
            here_salt = file.sidecar.directory / "salt"
            if salt_problem(root, read_salt(here_salt), here_salt) is not None:
                _install_salt(file, root, salt, clock=clock)
            file.migrate()
            at = utc_stamp(clock())
            merged = receipt_log.merge(file.sidecar.receipts, logs, unchanged_at=at)
            try:
                file.finish_erase()
            except StorageError as error:
                raise StorageError(f"the memory already holds this export, but {error}") from error
            return (
                report
                | backups.newest(file)
                | {
                    "unchanged": True,
                    "receipts": merged.kept,
                    "receipts_skipped": merged.skipped,
                }
            )
        accepted = None
        if difference is not None and not back:
            if not (accept_policy or (pending is not None and pending["accepted_policy"])):
                raise StorageError(_policy_refusal(origin, difference, can_copy, home))
            accepted = {"export": manifest["policy"], "here": here}
            report["policy"]["accepted"] = True  # type: ignore[index]
            if warn is not None:
                warn(
                    f"the export was made under other policy rules than this KITE folder's: "
                    f"{difference}. As --accept-policy asks, agents will read its notes under "
                    "this folder's rules"
                )
        file.require_policy(here)
        file.sidecar.remove_staged()
        if pending is None:
            forgotten = root.find("forgotten")
            incoming_key = forgotten.get("key") if forgotten is not None else None
            pending = backups.set_aside(
                file,
                origin,
                digest,
                home,
                incoming=snapshot,
                incoming_key=salt_key(salt) if salt else incoming_key,
                accepted=accepted,
                replace=replace,
                clock=clock,
            )
        if pending["replaces"]:
            read = [origin, pending["source"]]
            spared = [*pending["kept"], *backups.kept_as(file, read)]
            file.sidecar.drop_versions(keep=spared, backup=file.sidecar.migration_backup())
            report |= backups.report(file, pending)
        if back:
            report.pop("kept", None)
            report["went_back"] = True
        how = file.sidecar.pending_message(pending)
        try:
            # Record the coverage boundary before readers can see imported notes.
            since = receipts.logs_coverage(logs)
            key = "rollback_receipt_at" if back else "receipt_at"
            retry = report["resumed"] and key in pending
            if key not in pending:
                # A resumed undo needs its own stable receipt timestamp.
                pending[key] = utc_stamp(clock())
                file.sidecar.begin_import(pending)
            receipt = _import_receipt(str(pending[key]), since)
            receipt_log.append_record(file.sidecar.receipts, receipt, once=bool(retry))
        except StorageError as error:
            raise StorageError(
                f"nothing was imported, since {error}. {how[0].upper()}{how[1:]}"
            ) from error
        _install_salt(file, root, salt)
        unerased = file.install(data, policy=here)
        try:
            merged = receipt_log.merge(file.sidecar.receipts, logs)
        except StorageError as error:
            raise StorageError(
                f"the memory was imported, but {error}. {how[0].upper()}{how[1:]}"
            ) from error
        file.sidecar.end_import()
        if unerased is not None:
            raise StorageError(f"the memory was imported, but {unerased}")
        report |= {"receipts": merged.kept, "receipts_skipped": merged.skipped}
    return report


def _install_salt(
    file: MemoryFile, root: ET.Element, salt: bytes | None, *, clock: Clock | None = None
) -> None:
    """Install the exported salt, retaining a usable local salt when possible."""
    here = file.sidecar.directory / "salt"
    own = read_salt(here)
    if salt is None and own is not None and salt_problem(root, own, here) is None:
        salt = own
    if salt == own:
        return
    if clock is not None and own is not None and len(own) >= SALT_BYTES:
        backups.keep_damaged(file, own, clock, suffix=".salt")
    if salt is None:
        remove_file(here)
    else:
        backups.keep(file, salt, here.name)


def _import_receipt(at: str, since: str | None) -> dict[str, object]:
    """Record the start of the imported receipt history."""
    return receipts.Receipt("import", "user", None).as_record(at) | {"since": min(since or at, at)}


def _holds(file: MemoryFile, root: ET.Element) -> bool:
    """Check for an already installed export by comparing governed content."""
    try:
        if file.sidecar.has_legacy() and not sql.exists(file.path):
            assert file.legacy is not None
            return same_memory(parse_memory(read_legacy(file.legacy), file.legacy), root)
        return same_memory(parse_memory(file.sidecar.xml_bytes(), file.path), root)
    except (FileNotFoundError, DamagedMemory):
        return False
    except OSError as error:
        raise StorageError(f"cannot read the memory file {file.path}: {error}") from error


def _policy_refusal(
    origin: Path, difference: str, can_copy: bool, home: str | os.PathLike[str] | None
) -> str:
    """Explain how to resolve the policy mismatch."""
    folder = kite_home(home)
    carry = (
        f" To carry its rules instead, extract them into an empty folder with "
        f"{command_line(['tar', '-xzf', str(origin), POLICY_FILE])}, check them with "
        "kite policy check --home FOLDER, "
        f"copy the file into {folder} and import again."
        if can_copy
        else ""
    )
    return (
        f"the export {origin} was made under other policy rules than the KITE folder "
        f"{folder}: {difference}. Agents would read its notes under this folder's rules, so a "
        "note its rules held could be shared, and nothing was changed. Review the rules with "
        f"{command_line(['kite', 'policy', 'show', '--home', str(folder)])}. To read its notes "
        f"under this folder's rules, run the import again with --accept-policy.{carry}"
    )


def _put_back_salt(file: MemoryFile, root: ET.Element, clock: Clock) -> dict[str, str] | None:
    """Restore a matching salt and keep the damaged one."""
    kept = file.sidecar.kept_salt(root)
    if kept is None:
        return None
    report = {"restored": kept.name}
    current = read_salt(file.sidecar.directory / "salt")
    if current is not None:
        report["kept"] = str(backups.keep_damaged(file, current, clock, suffix=".salt"))
    backups.keep(file, backups.read(kept), "salt")
    return report


def _drop_fingerprints(file: MemoryFile) -> dict[str, object]:
    """Remove fingerprints without losing the record of each deletion."""
    try:
        data = file.sidecar.xml_bytes()
    except FileNotFoundError:
        return {"not_dropped": "there is no memory file, so there are no fingerprints to drop"}
    root = validated(data, file.path)
    path = file.sidecar.directory / "salt"
    salt = read_salt(path)
    damaged_salt = salt is not None and len(salt) < SALT_BYTES
    if salt_problem(root, salt, path) is None:
        return {"not_dropped": NOT_BLOCKED}
    dropped = file.drop_fingerprints()
    if damaged_salt:
        try:
            remove_file(path)
            fsync_directory(file.sidecar.directory)
        except (OSError, StorageError) as error:
            raise StorageError(f"could not remove the damaged salt {path}: {error}") from error
    return {"dropped": dropped, "salt_removed": damaged_salt}


def _loose_locks(file: MemoryFile) -> list[Path]:
    """Identify loose locks before acquisition changes their permissions."""
    try:
        check_managed_folder(file.sidecar.directory)
    except OSError:
        return []
    locks = [file.sidecar.directory / "lock", file.sidecar.directory / "receipts.jsonl.lock"]
    return [path for path in locks if _platform.access_problem(path) is not None]


def _tidy(file: MemoryFile, loose_folders: int, loose_locks: list[Path]) -> dict[str, object]:
    """Clear staging files, finish receipt rotation and restore private access."""
    staging = len(file.sidecar.remove_staged())
    linked = file.sidecar.remove_linked_versions()
    rotation = receipt_log.finish_rotation(file.sidecar.receipts)
    private = loose_folders
    if _loose(file.sidecar.snapshots):
        private_directory(file.sidecar.snapshots)
        private += 1
    files = [*sql.files(file.path), *file.sidecar.sidecar_files()]
    if _platform.windows():
        files += file.sidecar.snapshot_files()
        for entry, directory in access_index.managed_paths(file):
            if not directory:
                files.append(entry)
            elif _loose(entry):
                private_directory(entry)
                private += 1
    else:
        files += [
            file.sidecar.snapshots / name
            for name in list_managed(file.sidecar.snapshots, SNAPSHOT_NAME)
        ]
    for path in files:
        if os.path.lexists(path) and (
            private_file(path) or (path in loose_locks and _platform.access_problem(path) is None)
        ):
            private += 1
    for path in access_index.backups(file):
        if os.path.lexists(path) and private_file(path):
            private += 1
    backup = file.sidecar.migration_backup()
    if backup is not None and os.path.lexists(backup) and private_file(backup):
        private += 1
    return {"staging": staging, "rotation": rotation, "private": private, "linked": linked}


def _managed_folders(file: MemoryFile) -> list[Path]:
    return (
        [file.path.parent, file.sidecar.directory]
        if file.sidecar.own_folder
        else [file.sidecar.directory]
    )


def _loose(path: Path, *, follow: bool = False) -> bool:
    """Check access by other accounts."""
    if _platform.windows():
        return _platform.access_problem(path, folder=True, follow=follow) is not None
    try:
        status = os.stat(path) if follow else os.lstat(path)
        return bool(stat.S_IMODE(status.st_mode) & 0o077)
    except FileNotFoundError:
        return False
