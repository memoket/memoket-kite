"""Repair, export and import a shared memory. Only the person runs these, from the terminal.

An export is one gzip-compressed tar file: a single private file that is easy to copy
to another computer, written and read with the standard library alone.

An import that replaces a memory first keeps that memory as an export in its sidecar
folder, written, flushed and read back, then records the import there before it removes
or replaces anything. Until the import finishes, writes stop and name the commands that
finish it or go back, and running an import of the same export again finishes it with the
copy it kept.
"""

from __future__ import annotations

import dataclasses
import errno
import gzip
import hashlib
import io
import json
import os
import re
import stat
import sys
import tarfile
import xml.etree.ElementTree as ET
import zlib
from collections.abc import Callable, Sequence
from datetime import datetime, timezone
from pathlib import Path

from memoket_kite._durable import (
    STAGED,
    fsync_directory,
    list_managed,
    place,
    private_directory,
    private_file,
    remove_file,
    remove_managed,
    remove_staged,
)
from memoket_kite.agent.memory import note_problem
from memoket_kite.agent.storage import receipts
from memoket_kite.agent.storage.fingerprint import VERSION
from memoket_kite.agent.storage.store import (
    DAMAGED,
    FINGERPRINTS,
    FORMAT,
    KEPT_COPY,
    REPLACED,
    SALT_BYTES,
    SIDECAR_FILE,
    SNAPSHOT_NAME,
    DamagedMemory,
    MemoryFile,
    Snapshot,
    _notes,
    _snapshot,
    command_line,
    encoding_problem,
    loads,
    open_file,
    printable,
    read_salt,
    salt_problem,
    to_bytes,
)
from memoket_kite.errors import StorageError
from memoket_kite.governance.policy import (
    Policy,
    PolicySource,
    kite_home,
    policy_from_override,
    policy_path,
)

NOT_BLOCKED = "the forgotten notes do not stop writes, so their fingerprints are kept"

KIND = "kite-memory-export"
BUNDLE = 1
MANIFEST = "manifest.json"
NOTES_FILE = "memory.xml"
SALT_FILE = "salt"
POLICY_FILE = "policy.json"
_LOG_NAME = re.compile(rf"receipts(?:\.[1-{receipts.KEEP}]|\.rotating)?\.jsonl")
# Each part of an export is bounded before it is read, and so is all an export expands
# to, so a small file cannot unpack into more than a memory KITE could have written. A
# receipt log rotates at ROTATE_BYTES, so twice that holds any log KITE writes.
_LIMITS = {MANIFEST: 1 << 20, NOTES_FILE: 64 << 20, SALT_FILE: 1 << 12, POLICY_FILE: 1 << 20}
_LOG_LIMIT = 2 * receipts.ROTATE_BYTES
_TOTAL_LIMIT = 128 << 20
_MEMBERS = len(_LIMITS) + receipts.KEEP + 2
# Parsing the memory file costs memory for every tag and attribute, so their marks, each
# `<` and `=`, are bounded in all and by the bytes of the export: the notes KITE writes
# need far fewer than eight for every byte they compress to.
_MARKS = 1 << 22
_MARKS_PER_BYTE = 8
_HEX = re.compile(r"[0-9a-f]{64}")
_TIME = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z")
_KITE_VERSION = re.compile(r"[0-9A-Za-z][0-9A-Za-z.+!_-]{0,63}")
WINDOWS_ACCESS = (
    "on Windows, the file takes the access rules of the folder it is written to; "
    "keep it in a folder only you can open"
)

_FACT = re.compile(rb"<fact[\s/>]")

Clock = Callable[[], datetime]
# The parts of a policy, as `kite policy show` prints it, that an import names when they differ.
_POLICY_PARTS = (
    ("classes", lambda rules: rules["classes"]),
    ("read rules", lambda rules: rules["rules"]["read"]),
    ("write rules", lambda rules: rules["rules"]["write"]),
    ("trusted places", lambda rules: rules["places"]),
    ("alerts", lambda rules: rules["alerts"]),
    ("profile", lambda rules: (rules["profile"], rules["version"])),
)


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def repair_memory(
    memory: str | os.PathLike[str] | None = None,
    home: str | os.PathLike[str] | None = None,
    *,
    drop_fingerprints: bool = False,
    clock: Clock = _utc_now,
) -> dict[str, object]:
    """Restore a damaged or missing memory file from its newest usable snapshot.

    A whole file is left as it is, unless its salt cannot match its forgotten notes while
    a salt kept by an import can: that salt is put back. Either way, leftover staging
    copies are removed, an interrupted receipt rotation or merge is finished and file
    modes are made private again. `drop_fingerprints` removes the fingerprints of
    forgotten notes when they stop every write, as after the salt was lost. While an
    import that kept the memory it replaces is cut short, repair changes nothing else and
    reports how to finish or undo it; one that kept nothing to go back to is ended.
    """
    file = open_file(memory, home)
    report: dict[str, object] = {"path": str(file.path), "state": "whole"}
    loose = [folder for folder in _managed_folders(file) if _loose(folder)]
    with file.locked():
        try:
            report["tidied"] = _tidy(file, len(loose))
        except OSError as error:
            raise StorageError(f"could not tidy the folder {file.sidecar}: {error}") from error
        pending = file.pending_import()
        if pending is not None and pending["rollback"] is not None:
            report |= {"state": "import", "problem": file.pending_message(pending)}
            return report
        if pending is not None:
            file.end_import()
            report["import_ended"] = True
        data, root, problem = _inspect(file)
        own = read_salt(file.sidecar / "salt")
        if data is None and not file.versions():
            report["state"] = "empty"
        elif problem is not None:
            chosen = _usable(file, None if drop_fingerprints else [own])
            if chosen is None:
                report |= {"state": "unrepaired", "problem": problem}
                return report
            version, restored, _, restored_root = chosen
            if data is not None:
                kept = _keep_damaged(file, data, clock)
                report["damaged"] = {"path": str(kept), "notes": _entries(data)}
            taken = datetime.fromtimestamp(version.stat().st_mtime, timezone.utc)
            file.install(restored, keep=False)
            report |= {
                "state": "restored",
                "problem": problem,
                "restored": {
                    "snapshot": version.name,
                    "taken": taken.strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "notes": len(_snapshot(restored_root).notes),
                },
            }
        elif root is not None:
            put = _put_back_salt(file, root, clock)
            if put is not None:
                report["salt"] = put
        if drop_fingerprints and "salt" not in report:
            report |= _drop_fingerprints(file)
    return report


def export_memory(
    target: str | os.PathLike[str],
    memory: str | os.PathLike[str] | None = None,
    home: str | os.PathLike[str] | None = None,
    *,
    clock: Clock = _utc_now,
) -> dict[str, object]:
    """Write the memory file, its salt, its receipts and the policy to one private file.

    The export holds the salt and the full text of every note, so keep it as private as
    the memory itself. Only a memory an import could take back is exported: it passes
    every check a write makes and its salt matches its forgotten notes. An existing
    `target`, also one another export creates meanwhile, is never replaced.
    """
    file = open_file(memory, home)
    out = _new_file(target)
    with file.locked():
        pending = file.pending_import()
        if pending is not None:
            raise StorageError(file.pending_message(pending))
        try:
            data = file.path.read_bytes()
        except FileNotFoundError:
            file.missing()
            raise StorageError(f"there is no memory file at {file.path} to export") from None
        except OSError as error:
            raise StorageError(f"cannot read the memory file {file.path}: {error}") from error
        try:
            root = _validated(data, file.path)
        except DamagedMemory as error:
            raise StorageError(f"{error}. {file.repair_hint()}") from error
        salt_path = file.sidecar / "salt"
        salt = read_salt(salt_path)
        problem = salt_problem(root, salt, salt_path)
        if problem is not None:
            raise StorageError(
                f"{problem}, so an import of this memory would be refused. To put back a salt "
                f"KITE keeps, run: {file.repair_command}. Add --drop-fingerprints if the salt "
                "was lost"
            )
        packed, manifest = _bundle(file, data, root, salt, _policy(home), clock)
    _publish(out, packed)
    result: dict[str, object] = {
        "path": str(out),
        "notes": manifest["notes"],
        "tombstones": manifest["tombstones"],
        "bytes": len(packed),
    }
    if _windows():
        result["warning"] = WINDOWS_ACCESS
    return result


def _bundle(
    file: MemoryFile,
    data: bytes,
    root: ET.Element,
    salt: bytes | None,
    policy: tuple[bytes | None, str | None],
    clock: Clock,
) -> tuple[bytes, dict]:
    """An export of `data` with `salt`, the policy and the memory's receipts, and its manifest."""
    files = {NOTES_FILE: data}
    if salt is not None:
        files[SALT_FILE] = salt
    rules, fingerprint = policy
    if rules is not None:
        files[POLICY_FILE] = rules
    files |= dict(receipts.log_bytes(file.receipts))
    for name, value in files.items():
        if len(value) > _limit(name):
            raise StorageError(
                f"{name} of {file.path} is larger than an export holds ({_limit(name):,} bytes)"
            )
    if sum(map(len, files.values())) > _TOTAL_LIMIT:
        raise StorageError(f"{file.path} and its receipts are larger than an export holds")
    snapshot = _snapshot(root)
    created = clock().astimezone(timezone.utc)
    manifest = {
        "kind": KIND,
        "bundle": BUNDLE,
        "memory_format": int(root.get("format", "1")),
        "fingerprints": VERSION,
        "kite": _kite_version(),
        "created": created.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "notes": len(snapshot.notes),
        "tombstones": len(snapshot.tombstones),
        "policy": fingerprint,
        "files": {
            name: {"bytes": len(value), "sha256": hashlib.sha256(value).hexdigest()}
            for name, value in files.items()
        },
    }
    packed = _packed(manifest, files, int(created.timestamp()))
    problem = _markup_problem(data, len(packed))
    if problem is not None:
        raise StorageError(f"the memory file {file.path} {problem}, so an import would refuse it")
    return packed, manifest


def export_notes(
    target: str | os.PathLike[str],
    memory: str | os.PathLike[str] | None = None,
    home: str | os.PathLike[str] | None = None,
) -> dict[str, object]:
    """Write every live note with its full text as JSON lines to a private file at `target`.

    Policy rules decide what agents see; this export is the person's own view of the file.
    """
    file = open_file(memory, home)
    out = _new_file(target)
    with file.locked():
        pending = file.pending_import()
        if pending is not None:
            raise StorageError(file.pending_message(pending))
        notes = file.snapshot().notes
    lines = [json.dumps(dataclasses.asdict(note), ensure_ascii=False) + "\n" for note in notes]
    _publish(out, "".join(lines).encode("utf-8"))
    result: dict[str, object] = {"path": str(out), "notes": len(notes)}
    if _windows():
        result["warning"] = WINDOWS_ACCESS
    return result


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
    """Install an export after checking its manifest, its checksums and that its file loads.

    A memory that holds notes or forgotten notes is replaced only with `replace`, which
    first keeps the current memory as an export in its folder. Two memories are never
    merged. An export made under other policy rules than those in effect here is refused
    before anything changes, unless `accept_policy` lets agents read its notes under the
    rules here; `warn` is then called with the difference before anything is installed.
    The record of an import names its export by SHA-256: an import cut short is finished
    by this call with that export, importing the copy it kept instead goes back, and any
    other export is refused until then. An import never removes the export it reads, nor
    the one an import cut short was reading. A memory file that already is the export, as
    after an import that finished just before it was stopped, keeps every copy it has:
    only a salt that cannot serve it is replaced, by the export's, and the receipts merged.
    """
    origin = Path(source).expanduser().absolute()
    manifest, files, digest = _read_export(origin)
    data, salt = files[NOTES_FILE], files.get(SALT_FILE)
    try:
        root = _validated(data, f"{origin}:{NOTES_FILE}")
    except DamagedMemory as error:
        raise StorageError(f"the export {origin} does not load: {error}") from error
    snapshot = _snapshot(root)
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
    here, rules = _policy_here(home)
    difference, can_copy = _policy_difference(manifest, files, here, rules)
    if difference is not None:
        report["policy"] = {"same": False, "carried": POLICY_FILE in files, "accepted": False}
    with file.locked():
        remove_staged(file.sidecar)
        pending = file.pending_import()
        report["resumed"] = pending is not None
        logs = sorted((name for name in files if _LOG_NAME.fullmatch(name)), key=_log_order)
        back = pending is not None and pending["rollback_archive"] == digest
        if pending is not None and not back and pending["archive"] != digest:
            how = file.pending_message(pending)
            raise StorageError(
                f"{origin} is not the export that an import cut short was reading, so nothing "
                f"was changed. {how[0].upper()}{how[1:]}"
            )
        if pending is not None and pending["replaces"] and not replace:
            raise StorageError(file.pending_message(pending))
        if pending is None and _holds(file, data):
            here_salt = file.sidecar / "salt"
            if salt_problem(root, read_salt(here_salt), here_salt) is not None:
                _install_salt(file, root, salt, clock=clock)
            merged = receipts.merge(file.receipts, [files[name] for name in logs])
            return (
                report
                | _newest_kept(file)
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
        if pending is None:
            pending = _set_aside(
                file, origin, digest, home, accepted=accepted, replace=replace, clock=clock
            )
        if pending["replaces"]:
            read = [origin, pending["source"]]
            file.drop_versions(keep=[*pending["kept"], *_kept_as(file, read)])
            report |= _kept(file, pending)
        if back:
            report.pop("kept", None)  # the copy it kept is the memory going back in
            report["went_back"] = True
        how = file.pending_message(pending)
        try:
            # The use of its notes is known only as far back as its receipts, so this is
            # recorded before any note can be read.
            since = receipts.logs_coverage([files[name] for name in logs])
            receipts.append_record(file.receipts, _import_receipt(clock, since))
        except StorageError as error:
            raise StorageError(
                f"nothing was imported, since {error}. {how[0].upper()}{how[1:]}"
            ) from error
        _install_salt(file, root, salt)
        file.install(data)
        try:
            merged = receipts.merge(file.receipts, [files[name] for name in logs])
        except StorageError as error:
            raise StorageError(
                f"the memory was imported, but {error}. {how[0].upper()}{how[1:]}"
            ) from error
        file.end_import()
        report |= {"receipts": merged.kept, "receipts_skipped": merged.skipped}
    return report


def _set_aside(
    file: MemoryFile,
    origin: Path,
    digest: str,
    home: object,
    *,
    accepted: dict[str, str | None] | None,
    replace: bool,
    clock: Clock,
) -> dict[str, object]:
    """Keep the memory an import replaces in the sidecar folder and record the import.

    Returns the record, which names the export by `digest` and any policy difference the
    person accepted. A memory without notes or forgotten notes takes the export without
    keeping anything, and its record says it replaces nothing, so an import into it that
    is cut short is finished the same way. Any other memory is kept as one export that
    loads and whose salt matches its forgotten notes: the current file, else its newest
    snapshot that is not damaged, with a salt that matches it. Its salt is kept on its own
    too, and a damaged file as a damaged copy. Each is written, flushed and the export
    read back before the record is kept, and nothing is removed until then. A memory is
    not replaced while its file or any snapshot cannot be read or was written by a newer
    KITE, or when the copy to keep cannot be kept that way. A damaged file without any
    snapshot is kept only as a damaged copy, since an export is how it is restored.
    """
    try:
        data: bytes | None = file.path.read_bytes()
    except FileNotFoundError:
        data = None
    except OSError as error:
        raise StorageError(f"cannot read the memory file {file.path}: {error}") from error
    root: ET.Element | None = None
    held: Snapshot | None = None
    kept: list[str] = []
    record: dict[str, object] = {
        "kind": "kite-memory-import",
        "version": 1,
        "source": str(origin),
        "archive": digest,
        "replaces": False,
        "rollback": None,
        "rollback_archive": None,
        "kept": kept,
        "accepted_policy": accepted,
    }
    empty = False
    if data is None:
        empty = not file.versions()
        problem = "the memory file is missing while its snapshots remain"
    else:
        try:
            root = _validated(data, file.path)
        except DamagedMemory as error:
            problem = str(error)
        else:
            held = _snapshot(root)
            empty = not (held.notes or held.tombstones)
    if empty:
        file.begin_import(record)
        return record
    if not replace:
        raise StorageError(_occupied(file, held))
    snapshots = _loadable_snapshots(file)
    own = read_salt(file.sidecar / "salt")
    salts = [own, *_kept_salts(file), None]
    rollback = None
    if root is not None:
        salt = _matching(root, salts)
        if salt is False:
            raise StorageError(
                f"{file.path} holds forgotten notes that no salt KITE keeps can match, so it "
                "cannot be kept to go back to, and nothing was replaced. Run "
                f"{file.repair_command} --drop-fingerprints first, or move it and its .kite "
                "folder away"
            )
        rollback = (data, salt, root)
    elif snapshots:
        version, xml, kept_root = snapshots[0]
        salt = _matching(kept_root, salts)
        if salt is False:
            raise StorageError(
                f"{file.path} cannot be read ({problem}), and its newest snapshot that loads, "
                f"{version.name}, holds forgotten notes that no salt KITE keeps can match, so "
                f"nothing was replaced. Run {file.repair_command} --drop-fingerprints first, "
                "or move it and its .kite folder away"
            )
        rollback = (xml, salt, kept_root)
    elif file.versions():
        raise StorageError(
            f"{file.path} cannot be read ({problem}), and none of its snapshots loads, so "
            f"nothing was replaced. Run {file.repair_command}, or move it and its .kite "
            "folder away"
        )
    stamp = _free_stamp(file, clock)
    record["replaces"] = True
    if rollback is not None:
        xml, salt, kept_root = rollback
        packed, _ = _bundle(file, xml, kept_root, salt, _policy(home), clock)
        name = f"{REPLACED}{stamp}.tar.gz"
        _keep(file, packed, name)
        _check_kept(file, name, xml, salt)
        kept.append(name)
        record["rollback"] = name
        record["rollback_archive"] = hashlib.sha256(packed).hexdigest()
    if own is not None:
        name = f"{REPLACED}{stamp}.salt"
        _keep(file, own, name)
        kept.append(name)
    if data is not None and root is None:
        name = f"{DAMAGED}{stamp}.xml"
        _keep(file, data, name)
        kept.append(name)
    file.begin_import(record)
    return record


def _check_kept(file: MemoryFile, name: str, data: bytes, salt: bytes | None) -> None:
    """Read back the export an import keeps and check that it can be imported again."""
    path = file.sidecar / name
    try:
        _, files = read_export(path)
        root = _validated(files[NOTES_FILE], f"{path}:{NOTES_FILE}")
        same = files[NOTES_FILE] == data and files.get(SALT_FILE) == salt
        if not same or salt_problem(root, files.get(SALT_FILE), path) is not None:
            raise StorageError("it does not hold the memory and salt it was written with")
    except StorageError as error:
        raise StorageError(
            f"could not keep the memory {file.path} replaces as {path} ({error}); "
            "nothing was replaced"
        ) from error


def _kept(file: MemoryFile, record: dict[str, object]) -> dict[str, object]:
    """What an import kept of the memory it replaces, as its report names it."""
    report: dict[str, object] = {}
    if record["rollback"] is not None:
        path = file.sidecar / str(record["rollback"])
        try:
            report["kept"] = {"path": str(path), "notes": read_export(path)[0]["notes"]}
        except StorageError:
            pass  # removed by hand since; the import still finishes as asked
    damaged = [name for name in record["kept"] if name.startswith(DAMAGED)]
    if damaged:
        report["damaged"] = str(file.sidecar / damaged[0])
    return report


def _install_salt(
    file: MemoryFile, root: ET.Element, salt: bytes | None, *, clock: Clock | None = None
) -> None:
    """Put the export's salt in place. A memory without one keeps a whole salt it finds.

    With `clock`, a whole salt this replaces is kept first as a damaged copy.
    """
    here = file.sidecar / "salt"
    own = read_salt(here)
    if salt is None and own is not None and salt_problem(root, own, here) is None:
        salt = own  # a whole salt serves a memory without fingerprints
    if salt == own:
        return
    if clock is not None and own is not None and len(own) >= SALT_BYTES:
        _keep_damaged(file, own, clock, suffix=".salt")
    if salt is None:
        remove_file(here)  # a damaged salt would stop every write; this memory needs none
    else:
        _keep(file, salt, here.name)


def _import_receipt(clock: Clock, since: str | None) -> dict[str, object]:
    """The receipt of an import. `since` says how far back the usage of its notes reaches."""
    at = clock().astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {
        "at": at,
        "agent": "user",
        "op": "import",
        "project": None,
        "notes": [],
        "forgot": [],
        "withheld": 0,
        "refused": 0,
        "rules": {},
        "since": min(since or at, at),
    }


def _validated(data: bytes, label: object) -> ET.Element:
    """The tree of a memory file that passes every check a write makes, its notes included.

    The notes are checked against the limits of a write before KITE indexes them.
    """

    def within_limits(root: ET.Element) -> None:
        for note in _notes(root):
            problem = note_problem(note)
            if problem is not None:
                raise DamagedMemory(f"{label} holds the note {note.id!r} with {problem}")

    return loads(data, label, check=within_limits)


def _matching(root: ET.Element, salts: Sequence[bytes | None]) -> bytes | None | bool:
    """The first of `salts` that serves the forgotten notes of `root`, or False."""
    for salt in salts:
        if salt_problem(root, salt, "kept") is None:
            return salt
    return False


def _newest_kept(file: MemoryFile) -> dict[str, object]:
    """The newest memory an import kept in the sidecar folder, as a report names it."""
    names = list_managed(file.sidecar, KEPT_COPY)
    exports = [name for name in names if name.startswith(REPLACED) and name.endswith(".tar.gz")]
    for name in sorted(exports, key=_stamp_order, reverse=True):
        kept = _kept(file, {"rollback": name, "kept": []}).get("kept")
        if kept is not None:
            return {"earlier": kept}
    return {}


def _stamp_order(name: str) -> tuple[str, int]:
    stamp, _, number = name.partition(".")[0].split("-", 1)[1].partition("-")
    return stamp, int(number or 1)


def _holds(file: MemoryFile, data: bytes) -> bool:
    """Whether the memory file is exactly `data`, as after an import of it finished."""
    try:
        return file.path.read_bytes() == data
    except FileNotFoundError:
        return False
    except OSError as error:
        raise StorageError(f"cannot read the memory file {file.path}: {error}") from error


def _same(path: object, file: MemoryFile, name: str) -> bool:
    """Whether `path` is the copy `name` kept in the sidecar folder."""
    try:
        return os.path.samefile(path, file.sidecar / name)  # type: ignore[arg-type]
    except (OSError, ValueError):
        return False


def _kept_as(file: MemoryFile, paths: Sequence[object]) -> list[str]:
    """The copies kept in the sidecar folder that are one of `paths`, as an import reads one."""
    names = list_managed(file.sidecar, KEPT_COPY)
    return [name for name in names if any(_same(path, file, name) for path in paths)]


def _kept_salts(file: MemoryFile) -> list[bytes]:
    """The salts kept in the sidecar folder, newest first."""
    found = []
    names = [name for name in list_managed(file.sidecar, KEPT_COPY) if name.endswith(".salt")]
    for name in reversed(names):
        try:
            salt = read_salt(file.sidecar / name)
        except StorageError:
            continue
        if salt is not None:
            found.append(salt)
    return found


def read_export(source: Path) -> tuple[dict, dict[str, bytes]]:
    """The manifest and files of an export, each file checked against its manifest entry.

    The export is read as one stream with every part and the whole bounded, so a file
    that expands far beyond what an export holds is refused before it fills memory. An
    entry other than a plain file, such as an extended tar header, is refused before its
    data is read, and so is a memory file in another encoding than UTF-8 or with more
    tags and attributes than its export could hold. The stream is read to its end, so a
    file cut short or changed after it was written fails the gzip check.
    """
    manifest, files, _ = _read_export(source)
    return manifest, files


def _read_export(source: Path) -> tuple[dict, dict[str, bytes], str]:
    """`read_export`, with the SHA-256 of the export file as it was read."""
    try:
        with open(source, "rb") as raw:
            size = os.fstat(raw.fileno()).st_size
            limit = _TOTAL_LIMIT + (_TOTAL_LIMIT >> 8) + (1 << 16)  # gzip adds little
            packed = _Bounded(raw, limit, "it is larger than an export can be")
            with gzip.GzipFile(fileobj=packed, mode="rb") as unpacked:
                stream = _Bounded(unpacked, _TOTAL_LIMIT)
                with tarfile.open(fileobj=stream, mode="r|", tarinfo=_Entry) as tar:
                    members = _members(tar, source)
                while stream.read(1 << 16):
                    pass  # gzip checks its trailer only once the stream is read to the end
            while packed.read(1 << 16):
                pass
    except _Unexpected as error:
        raise _not_export(source, str(error)) from None
    except (tarfile.TarError, OSError, EOFError, zlib.error, ValueError, RecursionError) as error:
        raise StorageError(f"cannot read the export {source}: {printable(error)}") from error
    if MANIFEST not in members:
        raise _not_export(source, "it has no manifest")
    try:
        manifest = json.loads(members[MANIFEST])
    except (ValueError, RecursionError) as error:
        raise StorageError(f"cannot read the export {source}: {error}") from error
    entries = _check_manifest(manifest, source)
    if set(entries) != set(members) - {MANIFEST}:
        raise _not_export(source, "its manifest lists other files than it holds")
    for name, entry in entries.items():
        value = members[name]
        if len(value) != entry["bytes"]:
            raise _not_export(source, f"{name} has another size than its manifest lists")
        if hashlib.sha256(value).hexdigest() != entry["sha256"]:
            raise _not_export(source, f"{name} does not match its checksum")
    problem = _markup_problem(members[NOTES_FILE], size)
    if problem is not None:
        raise _not_export(source, f"its {NOTES_FILE} {problem}")
    files = {name: value for name, value in members.items() if name != MANIFEST}
    return manifest, files, packed.hexdigest()


def _markup_problem(data: bytes, size: int) -> str | None:
    """Why parsing `data`, kept in an export of `size` bytes, could cost far more memory
    than a memory KITE writes, or None.

    A declaration could expand entities into tags no count sees, so none is allowed, and
    the bytes must be UTF-8, so that a declaration is spelled as this check looks for it.
    """
    problem = encoding_problem(data)
    if problem is not None:
        return problem
    if b"<!" in data:
        return "holds a declaration, comment or CDATA section, which KITE never writes"
    marks = data.count(b"<") + data.count(b"=")
    if marks > _MARKS:
        return f"holds more than {_MARKS:,} tags and attributes, more than an export holds"
    if marks > _MARKS_PER_BYTE * size:
        return "holds far more tags and attributes than an export of its size can"
    return None


class _Unexpected(tarfile.TarError):
    """An export entry that is not a plain file, refused before tarfile reads its data."""


class _Entry(tarfile.TarInfo):
    """A tar header that is processed only when it is a plain file, as every export entry is.

    Extended and long-name headers carry data that tarfile reads whole before any size
    can be checked, and sparse headers chain without end, so they are refused first.
    """

    def _proc_member(self, archive):  # type: ignore[no-untyped-def]
        if self.type not in (tarfile.REGTYPE, tarfile.AREGTYPE):
            raise _Unexpected(f"it holds the unexpected entry {self.name!r}")
        return super()._proc_member(archive)


def _members(tar: tarfile.TarFile, source: Path) -> dict[str, bytes]:
    """The files of an export as the stream holds them, each checked before it is read."""
    found: dict[str, bytes] = {}
    for member in tar:
        name = member.name
        if len(found) == _MEMBERS:
            raise _not_export(source, "it holds more entries than an export has")
        if name in found:
            raise _not_export(source, f"it lists {name!r} twice")
        if (
            member.type not in (tarfile.REGTYPE, tarfile.AREGTYPE)
            or member.issparse()
            or not _member_name(name)
        ):
            raise _not_export(source, f"it holds the unexpected entry {name!r}")
        if member.size > _limit(name):
            raise _not_export(source, f"{name} is larger than an export holds")
        handle = tar.extractfile(member)
        value = handle.read(member.size + 1) if handle is not None else b""
        if len(value) != member.size:
            raise _not_export(source, f"{name} is cut short")
        found[name] = value
    return found


class _Bounded(io.RawIOBase):
    """A stream that refuses to give more than `limit` bytes of the one it reads.

    It hashes what it gives, so a reader knows the SHA-256 of exactly what it read.
    """

    def __init__(
        self, inner: object, limit: int, why: str = "it expands to more than an export holds"
    ) -> None:
        self._inner, self._left, self._why = inner, limit, why
        self._hash = hashlib.sha256()

    def readable(self) -> bool:
        return True

    def readinto(self, buffer) -> int:  # type: ignore[no-untyped-def]
        data = self._inner.read(min(len(buffer), self._left + 1))  # type: ignore[attr-defined]
        if len(data) > self._left:
            raise OSError(errno.EFBIG, self._why)
        self._left -= len(data)
        self._hash.update(data)
        buffer[: len(data)] = data
        return len(data)

    def hexdigest(self) -> str:
        return self._hash.hexdigest()


def _check_manifest(manifest: object, source: Path) -> dict[str, dict]:
    if not isinstance(manifest, dict) or manifest.get("kind") != KIND:
        raise _not_export(source, "its manifest is not a KITE memory export")
    bundle, written = manifest.get("bundle"), manifest.get("memory_format")
    if (_count(bundle) and bundle > BUNDLE) or (_count(written) and written > FORMAT):
        raise StorageError(
            f"the export {source} was written by a newer version of KITE; upgrade KITE to import it"
        )
    files, policy = manifest.get("files"), manifest.get("policy")
    if (
        bundle != BUNDLE
        or not _count(written)
        or not all(_count(manifest.get(key)) for key in ("notes", "tombstones"))
        or not _matches(_TIME, manifest.get("created"))
        or not _matches(_KITE_VERSION, manifest.get("kite"))
        or not (policy is None or (isinstance(policy, str) and _HEX.fullmatch(policy)))
        or not isinstance(files, dict)
        or NOTES_FILE not in files
    ):
        raise _not_export(source, "its manifest lacks fields an export has")
    for name, entry in files.items():
        if (
            not isinstance(entry, dict)
            or not _count(entry.get("bytes"))
            or not isinstance(entry.get("sha256"), str)
            or not _HEX.fullmatch(entry["sha256"])
        ):
            raise _not_export(source, f"its manifest entry for {name!r} is unreadable")
    return files


def _matches(form: re.Pattern[str], value: object) -> bool:
    return isinstance(value, str) and form.fullmatch(value) is not None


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


def _packed(manifest: dict, files: dict[str, bytes], mtime: int) -> bytes:
    buffer = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=buffer, mtime=mtime) as packed:
        with tarfile.open(fileobj=packed, mode="w", format=tarfile.PAX_FORMAT) as tar:
            members = {MANIFEST: json.dumps(manifest, indent=2).encode("utf-8"), **files}
            for name, value in members.items():
                info = tarfile.TarInfo(name)
                info.size, info.mode, info.mtime = len(value), 0o600, mtime
                tar.addfile(info, io.BytesIO(value))
    return buffer.getvalue()


def _policy(home: object, *, rules: bool = True) -> tuple[bytes | None, str | None]:
    """The bytes of `policy.json`, when there is one, and the fingerprint of the policy in effect.

    The fingerprint is None while the policy has errors, since reads then stop.
    """
    data = None
    if rules:
        path = policy_path(home)  # type: ignore[arg-type]
        try:
            status = os.stat(path)
            if not stat.S_ISREG(status.st_mode) or status.st_size > _LIMITS[POLICY_FILE]:
                raise StorageError(f"{path} is not a policy file an export can hold")
            data = path.read_bytes()
        except FileNotFoundError:
            data = None
        except OSError as error:
            raise StorageError(f"cannot read the policy file {path}: {error}") from error
    policy, errors = PolicySource(home).current()  # type: ignore[arg-type]
    return data, None if errors else policy_fingerprint(policy)


def policy_fingerprint(policy: Policy) -> str:
    """The SHA-256 of the policy in effect, the same for equal rules wherever they are."""
    text = json.dumps(policy.as_dict(), sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _policy_here(home: object) -> tuple[str | None, Policy]:
    """The fingerprint of the policy in effect here, None while it has errors, and the policy."""
    policy, errors = PolicySource(home).current()  # type: ignore[arg-type]
    return (None if errors else policy_fingerprint(policy)), policy


def _policy_difference(
    manifest: dict, files: dict[str, bytes], here: str | None, rules: Policy
) -> tuple[str | None, bool]:
    """How the rules differ and whether copying the override would restore the export's rules."""
    there = manifest["policy"]
    if there is not None and there == here:
        return None, False
    if here is None:
        return (
            "this folder's policy has errors, so the rules its notes would be read under are "
            "not known; kite policy check lists them",
            False,
        )
    if there is None:
        return "the policy of the KITE folder it was exported from had errors", False
    if POLICY_FILE not in files:
        return (
            f"it carries no policy.json, so its notes were read under the default rules of "
            f"KITE {manifest['kite']}, and this folder's rules differ from them",
            False,
        )
    try:
        carried, errors = policy_from_override(json.loads(files[POLICY_FILE].decode("utf-8")))
    except (ValueError, RecursionError):
        carried, errors = rules, ("unreadable",)
    if errors:
        return "its policy.json has errors here", False
    if policy_fingerprint(carried) != there:
        return (
            "applying the exported policy.json to the installed defaults gives different rules. "
            "Copying policy.json cannot restore defaults from another version of KITE",
            False,
        )
    mine, theirs = rules.as_dict(), carried.as_dict()
    parts = [name for name, part in _POLICY_PARTS if part(mine) != part(theirs)]
    if not parts:
        return "its policy.json sets different rules", True
    named = parts[0] if len(parts) == 1 else f"{', '.join(parts[:-1])} and {parts[-1]}"
    return f"its policy.json sets other {named}", True


def _policy_refusal(origin: Path, difference: str, can_copy: bool, home: object) -> str:
    """Why an import under other rules is refused, and how to go on."""
    folder = kite_home(home)  # type: ignore[arg-type]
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


def _new_file(target: str | os.PathLike[str]) -> Path:
    out = Path(target).expanduser().absolute()
    if out.exists() or out.is_symlink():
        raise StorageError(f"{out} already exists; choose a new file name")
    if not out.parent.is_dir():
        raise StorageError(f"the folder {out.parent} does not exist")
    return out


def _publish(out: Path, data: bytes) -> None:
    """Write `out` as a new 0600 file, never over a file that exists or appears meanwhile.

    `out` is created only if its path is free, written there and flushed, so no other
    copy of the bytes is made; it is removed if it cannot be written whole. One cut short
    by a crash stays at `out`, where import refuses it as incomplete.
    """
    try:
        _create_new(out, data)
        fsync_directory(out.parent)
    except OSError as error:
        raise StorageError(f"could not write {out}: {error}") from error


def _create_new(out: Path, data: bytes) -> None:
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    flags |= getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
    try:
        descriptor = os.open(out, flags, 0o600)
    except FileExistsError:
        raise StorageError(f"{out} already exists; choose a new file name") from None
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
    except BaseException:
        out.unlink(missing_ok=True)
        raise


def _member_name(name: str) -> bool:
    return name in _LIMITS or _LOG_NAME.fullmatch(name) is not None


def _limit(name: str) -> int:
    return _LIMITS.get(name, _LOG_LIMIT)


def _log_order(name: str) -> tuple[int, int]:
    """Archives oldest first, then a log set aside for rotation, then the live log."""
    middle = name[len("receipts.") : -len(".jsonl")]
    if middle.isdigit():
        return 0, -int(middle)
    return (1, 0) if middle == "rotating" else (2, 0)


def _count(value: object) -> bool:
    return type(value) is int and value >= 0


def _not_export(source: Path, why: str) -> StorageError:
    return StorageError(f"{source} is not a KITE memory export: {why}")


def _kite_version() -> str:
    from memoket_kite import __version__

    return __version__


def _inspect(file: MemoryFile) -> tuple[bytes | None, ET.Element | None, str | None]:
    """The file's bytes, its tree when it passes every check, and what fails, if anything."""
    try:
        data = file.path.read_bytes()
    except FileNotFoundError:
        return None, None, "the memory file is missing"
    except OSError as error:
        raise StorageError(f"cannot read the memory file {file.path}: {error}") from error
    try:
        return data, _validated(data, file.path), None  # a newer format is no damage: it raises
    except DamagedMemory as error:
        return data, None, str(error)


def _loadable_snapshots(file: MemoryFile) -> list[tuple[Path, bytes, ET.Element]]:
    """Every snapshot that is not damaged, newest first, with its bytes and its tree.

    A snapshot that cannot be read, or that a newer KITE wrote, may hold the newest notes,
    so it raises `StorageError` and nothing is replaced. Only damage is passed over.
    """
    found = []
    for version in file.versions():
        try:
            data = version.read_bytes()
        except OSError as error:
            raise StorageError(
                f"cannot read the snapshot {version}: {error}, so nothing was replaced"
            ) from error
        try:
            root = _validated(data, version)
        except DamagedMemory:
            continue
        except StorageError as error:  # written by a newer KITE
            raise StorageError(f"{error}; nothing was replaced") from error
        found.append((version, data, root))
    return found


def _usable(
    file: MemoryFile, salts: Sequence[bytes | None] | None
) -> tuple[Path, bytes, bytes | None, ET.Element] | None:
    """The newest snapshot that passes every check a write makes, with a salt that serves it.

    With `salts` None the salt is not checked. Returns the snapshot, its bytes, the salt
    and its tree. A snapshot that cannot be checked raises, as `_loadable_snapshots` says.
    """
    for version, data, root in _loadable_snapshots(file):
        if salts is None:
            return version, data, None, root
        salt = _matching(root, salts)
        if salt is not False:
            return version, data, salt, root
    return None


def _put_back_salt(file: MemoryFile, root: ET.Element, clock: Clock) -> dict[str, str] | None:
    """Put back a kept salt when the one in use cannot match the forgotten notes.

    The salt it replaces is kept as a damaged copy.
    """
    kept = file.kept_salt(root)
    if kept is None:
        return None
    report = {"restored": kept.name}
    current = read_salt(file.sidecar / "salt")
    if current is not None:
        report["kept"] = str(_keep_damaged(file, current, clock, suffix=".salt"))
    _keep(file, _read(kept), "salt")
    return report


def _drop_fingerprints(file: MemoryFile) -> dict[str, object]:
    """Strip the fingerprints of every forgotten note, keeping its id, time, writer and reason."""
    try:
        data = file.path.read_bytes()
    except FileNotFoundError:
        return {"not_dropped": "there is no memory file, so there are no fingerprints to drop"}
    root = file.parse(data)
    path = file.sidecar / "salt"
    salt = read_salt(path)
    damaged_salt = salt is not None and len(salt) < SALT_BYTES
    if salt_problem(root, salt, path) is None:
        return {"not_dropped": NOT_BLOCKED}
    dropped = 0
    for gone in root.iterfind("forgotten/gone"):
        if any(name in gone.attrib for name in FINGERPRINTS) or gone.get("v") != str(VERSION):
            dropped += 1
        for name in FINGERPRINTS:
            gone.attrib.pop(name, None)
        gone.set("v", str(VERSION))
    forgotten = root.find("forgotten")
    if forgotten is not None:
        forgotten.attrib.pop("key", None)
    if dropped:
        file.install(to_bytes(root))
    if damaged_salt:
        try:
            remove_file(path)  # nothing is keyed by it now; the next write makes a new one
            fsync_directory(file.sidecar)
        except (OSError, StorageError) as error:
            raise StorageError(f"could not remove the damaged salt {path}: {error}") from error
    return {"dropped": dropped, "salt_removed": damaged_salt}


def _keep_damaged(file: MemoryFile, data: bytes, clock: Clock, suffix: str = ".xml") -> Path:
    name = f"{DAMAGED}{_free_stamp(file, clock)}{suffix}"
    _keep(file, data, name)
    return file.sidecar / name


def _free_stamp(file: MemoryFile, clock: Clock) -> str:
    """The time of now as kept copies are named, numbered when a copy already has it."""
    stamp = clock().astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    taken = list_managed(file.sidecar, KEPT_COPY)
    candidate, number = stamp, 2
    while any(name.split("-", 1)[1].startswith(f"{candidate}.") for name in taken):
        candidate, number = f"{stamp}-{number}", number + 1
    return candidate


def _read(path: Path) -> bytes:
    try:
        return path.read_bytes()
    except OSError as error:
        raise StorageError(f"cannot read {path}: {error}") from error


def _keep(file: MemoryFile, data: bytes, name: str) -> None:
    """Put `data` in the sidecar folder as `name`, in one step, as a private file."""
    target = file.sidecar / name
    try:
        place(file.stage(data), target)
    except OSError as error:
        raise StorageError(f"could not write {target}: {error}") from error


def _entries(data: bytes) -> int:
    """The notes in a file that parses, else the note entries that begin in what is left."""
    try:
        return sum(1 for _ in ET.fromstring(data).iter("fact"))
    except (ET.ParseError, LookupError, ValueError):
        return len(_FACT.findall(data))


def _tidy(file: MemoryFile, loose_folders: int) -> dict[str, object]:
    """Remove staging copies, finish a receipt rotation and make every managed file private.

    Only files KITE names are touched; a link among them is refused.
    """
    staging = len(remove_managed(file.sidecar, STAGED))
    rotation = receipts.finish_rotation(file.receipts)
    private = loose_folders
    if _loose(file.snapshots):
        private_directory(file.snapshots)
        private += 1
    files = [file.path]
    files += [file.sidecar / name for name in list_managed(file.sidecar, SIDECAR_FILE)]
    files += [file.snapshots / name for name in list_managed(file.snapshots, SNAPSHOT_NAME)]
    for path in files:
        if os.path.lexists(path) and private_file(path):
            private += 1
    return {"staging": staging, "rotation": rotation, "private": private}


def _managed_folders(file: MemoryFile) -> list[Path]:
    return [file.path.parent, file.sidecar] if file.own_folder else [file.sidecar]


def _windows() -> bool:
    return sys.platform == "win32"


def _loose(path: Path) -> bool:
    """Whether other users have any access to `path`, itself and not what a link leads to."""
    if _windows():
        return False
    try:
        return bool(stat.S_IMODE(os.lstat(path).st_mode) & 0o077)
    except FileNotFoundError:
        return False
