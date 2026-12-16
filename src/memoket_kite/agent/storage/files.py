"""Paths, snapshots and recovery records for one memory file."""

from __future__ import annotations

import json
import os
import re
import sqlite3
import stat
import xml.etree.ElementTree as ET
from collections.abc import Collection, Mapping, Sequence
from pathlib import Path

from memoket_kite import _platform
from memoket_kite._durable import (
    STAGED,
    check_managed_folder,
    fsync_directory,
    list_managed,
    place,
    private_directory,
    read_regular,
    remove_file,
    remove_managed,
    sidecar_folder,
    stage,
    stored_name,
    suffix_stem,
)
from memoket_kite.agent.hosts.shell import command_line, repair_command
from memoket_kite.agent.storage import DamagedMemory, receipt_log, receipts, schema
from memoket_kite.agent.storage import database as sql
from memoket_kite.agent.storage.dates import valid_stamp
from memoket_kite.agent.storage.erasure.salt import fingerprinted, read_salt, salt_problem
from memoket_kite.agent.storage.notes.codebook import read_legacy, to_bytes
from memoket_kite.agent.storage.notes.rows import render_codebook
from memoket_kite.errors import ConfigurationError, StorageError
from memoket_kite.governance.policy import kite_home

SNAPSHOTS = "snapshots"
_AUXILIARY = r"(?:-wal|-shm|-journal)?"
STAGED_FILES = re.compile(STAGED.pattern + _AUXILIARY)
RECOVERY_FILES = re.compile(
    r"(?:displaced-[a-z0-9_]{8}\.bak|(?:recovery|published)-[a-z0-9_]{8}\.json)"
)
KEEP_SNAPSHOTS = 3
DAMAGED = "damaged-"
REPLACED = "replaced-"
PENDING = "import.json"
# Only the recorded XML backup may be removed on forget.
MIGRATION_BACKUP = "migration_backup"
_BACKUP_NAME = re.compile(r"[^/\\\x00]+\.migrated-[0-9]{8}T[0-9]{6}Z(?:-[0-9]{1,4})?")
DATABASE_SUFFIX = ".sqlite3"
LEGACY_SUFFIX = ".xml"
SNAPSHOT_NAME = re.compile(r"[0-9]{6,18}\.(?:xml|sqlite3)")
SNAPSHOT_FILES = re.compile(SNAPSHOT_NAME.pattern + _AUXILIARY)
KEPT_COPY = re.compile(
    r"(?:damaged|replaced)-[0-9]{8}T[0-9]{6}Z(?:-[0-9]{1,4})?\.(?:xml|sqlite3|salt|tar\.gz)"
)
SIDECAR_FILE = re.compile(
    rf"lock|salt|pending-secrets\.json|{re.escape(PENDING)}|receipts(?:\.[0-9]{{1,3}}|\.rotating)?\.jsonl"
    rf"|account-[a-f0-9]{{64}}\.json|receipts\.jsonl\.lock|{KEPT_COPY.pattern}"
)
_PENDING_LIMIT = 1 << 16


def memory_location(
    memory: str | os.PathLike[str] | None = None,
    home: str | os.PathLike[str] | None = None,
    *,
    environ: Mapping[str, str] = os.environ,
) -> Path:
    """Resolve an explicit path, KITE_MEMORY or the default location."""
    if memory:
        return Path(memory).expanduser()
    configured = environ.get("KITE_MEMORY")
    if not configured:
        return kite_home(home, environ=environ) / "memory" / "agents.sqlite3"
    path = Path(configured).expanduser()
    if not path.is_absolute():
        raise ConfigurationError(
            f"KITE_MEMORY is the relative path {configured!r}. Use an absolute path."
        )
    return path


def locate(selected: Path) -> tuple[Path, Path | None]:
    """Resolve XML and SQLite aliases to one database and its legacy path."""
    for suffix in (LEGACY_SUFFIX, DATABASE_SUFFIX):
        if (stem := suffix_stem(selected, suffix)) is not None:
            return (
                selected.with_name(stem + DATABASE_SUFFIX),
                selected.with_name(stem + LEGACY_SUFFIX),
            )
    return selected, None


def free_backup(path: Path, at: str) -> Path:
    """Choose a backup name using the spelling on disk."""
    stamp = at.replace("-", "").replace(":", "")
    name = f"{stored_name(path)}.migrated-{stamp}"
    target, index = path.with_name(name), 1
    while os.path.lexists(target):
        index += 1
        target = path.with_name(f"{name}-{index}")
    return target


class MemorySidecar:
    """Manage private files and snapshots beside a memory database."""

    def __init__(
        self,
        path: str | os.PathLike[str],
        *,
        own_folder: bool = False,
        home: str | os.PathLike[str] | None = None,
    ) -> None:
        self.path, self.legacy = locate(Path(path).expanduser().absolute())
        self.directory = sidecar_folder(self.legacy or self.path)
        self.own_folder = own_folder
        self.home = kite_home(home).absolute()
        self._removed_links: Collection[str] = ()

    def migration_backup(self, db: sqlite3.Connection | None = None) -> Path | None:
        """Return only the XML backup named by this database."""
        if db is None:
            try:
                with sql.connection(self.path) as opened:
                    return self.migration_backup(opened)
            except (OSError, StorageError):
                return None
        row = db.execute(f"SELECT value FROM main.meta WHERE key='{MIGRATION_BACKUP}'").fetchone()
        name = row[0] if row else None
        if not isinstance(name, str) or not _BACKUP_NAME.fullmatch(name) or name in (".", ".."):
            return None
        # Windows treats colons as stream separators and strips trailing dots and spaces.
        if not _platform.valid_name(name):
            return None
        return self.path.parent / name

    @property
    def receipts(self) -> Path:
        return self.directory / "receipts.jsonl"

    @property
    def snapshots(self) -> Path:
        return self.directory / SNAPSHOTS

    def sidecar_files(self) -> list[Path]:
        """Managed files for permission checks, including fixed names as readers use them."""
        listed = [self.directory / name for name in list_managed(self.directory, SIDECAR_FILE)]
        if not _platform.windows():
            return listed
        fixed = [
            self.directory / "lock",
            self.directory / "salt",
            self.directory / PENDING,
            self.directory / "receipts.jsonl.lock",
            *receipt_log.managed_paths(self.receipts).logs,
        ]
        return list(dict.fromkeys([*fixed, *listed]))

    def snapshot_files(self) -> list[Path]:
        """All snapshots and the SQLite files beside them."""
        return [self.snapshots / name for name in list_managed(self.snapshots, SNAPSHOT_FILES)]

    def xml_bytes(self, version: Path | None = None) -> bytes:
        """A portable codebook from a verified database, or an old XML snapshot."""
        path = version or self.path
        if version and path.suffix == ".xml":
            return read_legacy(path)
        with sql.connection(path, snapshot=version is not None) as db:
            sql.integrity(db, path)
            return to_bytes(render_codebook(db, path))

    def has_legacy(self) -> bool:
        return self.legacy is not None and sql.regular(self.legacy)

    @property
    def repair_command(self) -> str:
        """The repair command for this memory and KITE folder."""
        return repair_command(self.path, self.home)

    def repair_hint(self) -> str:
        """What the person can run to replace a damaged memory file."""
        try:
            kept = bool(self.versions())
        except StorageError:
            kept = False
        if kept:
            return f"To restore its newest good snapshot, run: {self.repair_command}"
        return (
            "KITE has no snapshot of it; restore it from a backup, "
            "or from an export with kite memory import --replace"
        )

    def missing(self) -> None:
        """A missing file is an empty memory, unless KITE kept snapshots of it."""
        if self.versions():
            raise DamagedMemory(
                f"the memory file {self.path} is missing, but its snapshots remain. "
                f"To restore the newest, run: {self.repair_command}"
            )

    def kept_salt(self, root: ET.Element) -> Path | None:
        """Find a matching backup when the active salt is missing or wrong."""
        if not fingerprinted(root):
            return None
        kept = [name for name in list_managed(self.directory, KEPT_COPY) if name.endswith(".salt")]
        candidates = [self.directory / "salt", *(self.directory / name for name in reversed(kept))]
        for candidate in candidates:
            try:
                value = read_salt(candidate)
            except StorageError:
                continue
            if salt_problem(root, value, candidate) is None:
                return None if candidate == candidates[0] else candidate
        return None

    def pending_import(self) -> dict[str, object] | None:
        """Refuse writes if an interrupted import cannot be recovered safely."""
        path = self.directory / PENDING
        try:
            if _platform.windows():
                check_managed_folder(self.directory)
            status = os.lstat(path)
            if (
                _platform.is_link(status)
                or not stat.S_ISREG(status.st_mode)
                or status.st_nlink != 1
            ):
                raise StorageError(f"{path} is not a file KITE made; move it away")
            if status.st_size > _PENDING_LIMIT:
                raise ValueError("too large")
            record = json.loads(read_regular(path))
        except FileNotFoundError:
            return None
        except OSError as error:
            raise StorageError(f"cannot read the import record {path}: {error}") from error
        except (ValueError, RecursionError):
            record = None
        if not _pending_record(record):
            raise StorageError(
                f"the import record {path} is damaged, so KITE changes nothing in this memory. "
                f"Check {self.path} and the files beside {path}, then remove it"
            )
        return record

    def begin_import(self, record: dict[str, object]) -> None:
        """Keep the record of an import durably before it changes anything."""
        data = json.dumps(record, indent=2).encode("utf-8")
        try:
            place(self.stage(data), self.directory / PENDING)
        except OSError as error:
            raise StorageError(f"cannot record the import in {self.directory}: {error}") from error

    def end_import(self) -> None:
        """Remove the record of a finished or undone import."""
        remove_file(self.directory / PENDING)
        try:
            fsync_directory(self.directory)
        except OSError as error:
            raise StorageError(f"cannot flush the folder {self.directory}: {error}") from error

    def pending_message(self, record: Mapping[str, object]) -> str:
        """What to run to finish or undo an import that was cut short."""
        source = [str(record["source"])]
        options = ["--replace"] if record["replaces"] else []
        if record["accepted_policy"] is not None:
            options.append("--accept-policy")
        target = ["--memory", str(self.path), "--home", str(self.home)]
        finish = command_line(["kite", "memory", "import", *options, *source, *target])
        message = (
            f"an import into {self.path} was cut short, so KITE writes nothing to it until the "
            f"import is finished or undone. To finish it, run: {finish}"
        )
        if record["rollback"] is None:
            return f"{message}. To keep the memory as it is now, run: {self.repair_command}"
        rollback = str(self.directory / str(record["rollback"]))
        back = command_line(["kite", "memory", "import", "--replace", rollback, *target])
        return f"{message}. To go back to the memory it replaced, run: {back}"

    def versions(self) -> list[Path]:
        """The snapshots of the memory file, newest first."""
        if _platform.windows():
            try:
                check_managed_folder(self.directory)
            except FileNotFoundError:
                return []
            except OSError as error:
                raise StorageError(str(error)) from error
        found = list_managed(self.snapshots, SNAPSHOT_NAME)
        return [self.snapshots / name for name in sorted(found, key=_number, reverse=True)]

    def prepare(self) -> None:
        """Create the managed folders, or set their modes back to private."""
        try:
            if self.own_folder or (_platform.windows() and not os.path.lexists(self.path.parent)):
                private_directory(self.path.parent, follow=not _platform.windows())
            elif _platform.windows():
                sql.check_folder(self.path)
            sidecar = self.directory
            if not os.path.lexists(sidecar) and self.has_legacy():
                assert self.legacy is not None
                sidecar = sidecar_folder(self.legacy.with_name(stored_name(self.legacy)))
            private_directory(sidecar)
        except OSError as error:
            raise StorageError(f"cannot prepare the folder {self.directory}: {error}") from error

    def check_recovery(self) -> None:
        """Refuse to discard originals from an interrupted Windows publication."""
        if not _platform.windows():
            return
        pending = list_managed(self.directory, RECOVERY_FILES)
        if pending:
            raise StorageError(
                f"Interrupted publication in {self.directory}. Keep these files and check the "
                "recovery record before writing again. Restore displaced originals to their "
                "recorded paths only if publication failed. Move the recovery files aside "
                "after verifying the database. " + ", ".join(pending)
            )

    def remove_staged(self) -> list[str]:
        """Clear interrupted copies and any SQLite files belonging to them."""
        return remove_managed(self.directory, STAGED_FILES, reject_links=True)

    def stage(self, data: bytes) -> Path:
        """Write `data` durably to a private staged copy in the sidecar; the caller moves it."""
        return stage(self.directory, data)

    def keep_version(self, db: sqlite3.Connection) -> Path:
        """Use SQLite's online backup API and publish only the completed backup."""
        private_directory(self.snapshots)
        versions = self.versions()
        number = _number(versions[0].name) + 1 if versions else 1
        while (name := f"{number:06d}.sqlite3") in self._removed_links:
            number += 1
        target = self.snapshots / name
        if not SNAPSHOT_NAME.fullmatch(target.name):
            raise StorageError(f"the snapshots in {self.snapshots} cannot be numbered any higher")
        staged = self.stage(b"")
        try:
            sql.backup(db, staged)
            with sql.connection(staged, snapshot=True) as copy:
                sql.integrity(copy, staged)
            place(staged, target)
        finally:
            remove_file(staged)
        if len(versions) >= KEEP_SNAPSHOTS:
            # Removing a name never exposes a copy, so a name with another link goes too.
            remove_managed(
                self.snapshots,
                SNAPSHOT_NAME,
                keep=[p.name for p in [target, *versions][:KEEP_SNAPSHOTS]],
            )
        return target

    def linked_versions(self) -> list[Path]:
        """Snapshots that are links or have another hard link, which KITE never makes."""
        linked = []
        for version in self.versions():
            try:
                status = os.lstat(version)
            except FileNotFoundError:
                continue
            except OSError as error:
                raise StorageError(f"cannot check {version}: {error}") from error
            if _platform.is_link(status) or status.st_nlink != 1:
                linked.append(version)
        return linked

    def remove_linked_versions(self) -> int:
        """Remove the names of linked snapshots. Their contents are not KITE's to change."""
        names = [version.name for version in self.linked_versions()]
        if not names:
            return 0
        pattern = re.compile("|".join(map(re.escape, names)))
        self._removed_links = remove_managed(self.snapshots, pattern)
        return len(self._removed_links)

    def holds_current(self, data: bytes, versions: Sequence[Path] | None = None) -> bool:
        """Check the newest backup, which repair would restore first."""
        versions = self.versions() if versions is None else versions
        if not versions:
            return False
        version = versions[0]
        try:
            if version.suffix == ".xml":
                return not sql.exists(self.path) and self.xml_bytes(version) == data
            with sql.connection(self.path) as live, sql.connection(version, snapshot=True) as copy:
                sql.integrity(copy, version)
                return schema.same_contents(live, copy)
        except (OSError, StorageError):
            return False

    def check_copies(self, backup: Path | None, keep: Collection[str] = ()) -> None:
        """Refuse erasure if any managed copy cannot be removed safely."""
        held = self.snapshot_files()
        held += [
            self.directory / name
            for name in list_managed(self.directory, KEPT_COPY)
            if name not in keep
        ]
        for path in [*held, *([backup] if backup is not None else [])]:
            try:
                status = os.lstat(path)
            except FileNotFoundError:
                continue
            except OSError as error:
                raise StorageError(f"cannot check {path}: {error}") from error
            if _platform.is_link(status) or status.st_nlink != 1:
                raise StorageError(
                    f"cannot remove {path}: it is a link or has more than one hard link, so "
                    "removing it would leave a copy of the text"
                )
            if _platform.in_use(path):
                raise StorageError(
                    f"cannot remove {path}: another program has it open, so it could not be "
                    "removed. Close that program and try again"
                )

    def drop_versions(self, keep: Collection[str] = (), *, backup: Path | None = None) -> None:
        """Remove managed snapshots and recovery copies except those explicitly kept."""
        remove_managed(self.snapshots, SNAPSHOT_FILES, reject_links=True)
        if backup is not None:
            remove_file(backup, follow=True, reject_links=True)
        remove_managed(self.directory, KEPT_COPY, keep=keep, reject_links=True)
        try:
            if backup is not None:
                fsync_directory(backup.parent)
            if os.path.lexists(self.snapshots):
                fsync_directory(self.snapshots)
            fsync_directory(self.directory)
        except OSError as error:
            raise StorageError(f"cannot flush the folder {self.directory}: {error}") from error


def _number(name: str) -> int:
    return int(name.partition(".")[0])


def _pending_record(record: object) -> bool:
    """Whether `record` is an import record as `begin_import` writes it."""
    if not isinstance(record, dict) or record.get("kind") != "kite-memory-import":
        return False
    kept, rollback = record.get("kept"), record.get("rollback")
    accepted = record.get("accepted_policy", False)
    return (
        record.get("version") == 1
        and isinstance(record.get("source"), str)
        and receipts.valid_digest(record.get("archive"))
        and all(
            key not in record or valid_stamp(record[key])
            for key in ("receipt_at", "rollback_receipt_at")
        )
        and isinstance(record.get("replaces"), bool)
        and isinstance(kept, list)
        and all(isinstance(name, str) and KEPT_COPY.fullmatch(name) for name in kept)
        and (rollback is None or rollback in kept)
        and (record.get("rollback_archive") is None) == (rollback is None)
        and (rollback is None or receipts.valid_digest(record.get("rollback_archive")))
        and (
            accepted is None
            or (
                isinstance(accepted, dict)
                and set(accepted) == {"export", "here"}
                and all(
                    value is None or receipts.valid_digest(value) for value in accepted.values()
                )
            )
        )
    )
