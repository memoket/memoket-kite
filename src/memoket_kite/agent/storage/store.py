"""Manage transactions and XML migration for one agent memory."""

from __future__ import annotations

import hashlib
import os
import sqlite3
import xml.etree.ElementTree as ET
from collections.abc import Iterator, Sequence
from contextlib import ExitStack, contextmanager, suppress
from datetime import datetime, timezone
from pathlib import Path

from memoket_kite import _platform
from memoket_kite._durable import (
    check_files,
    fsync_directory,
    place,
    remove_file,
    remove_managed,
    retire_for_replace,
    same_folder,
    stored_name,
)
from memoket_kite.agent.storage import DamagedMemory, receipt_log, receipts, schema
from memoket_kite.agent.storage import database as sql
from memoket_kite.agent.storage.accounts import index as access_index
from memoket_kite.agent.storage.accounts.rows import DamagedAccess
from memoket_kite.agent.storage.dates import utc_stamp, valid_stamp
from memoket_kite.agent.storage.erasure.fingerprint import VERSION
from memoket_kite.agent.storage.erasure.salt import ensure_salt, read_salt, salt_problem
from memoket_kite.agent.storage.files import (
    DATABASE_SUFFIX,
    LEGACY_SUFFIX,
    MIGRATION_BACKUP,
    SNAPSHOT_FILES,
    MemorySidecar,
    free_backup,
    memory_location,
)
from memoket_kite.agent.storage.locks import exclusive_lock
from memoket_kite.agent.storage.notes.codebook import (
    check_tree,
    check_writes,
    empty_memory,
    loads,
    parse_memory,
    read_legacy,
    to_bytes,
    validated,
    xml_snapshot,
)
from memoket_kite.agent.storage.notes.edit import Edit, populate
from memoket_kite.agent.storage.notes.records import Snapshot
from memoket_kite.agent.storage.notes.rows import (
    read_header,
    read_meta,
    read_snapshot,
    render_codebook,
)
from memoket_kite.agent.storage.notes.write_check import WriteCheck
from memoket_kite.errors import StorageError
from memoket_kite.governance.policy import Policy, current_policy, kite_home, policy_fingerprint

# A reader can delay the checkpoint. Keep a retry marker until the WAL is empty.
ERASE_PENDING = "erase_pending"
ERASE_LOG = "log"


class LegacySaltError(DamagedMemory):
    """An intact codebook whose salt cannot verify its forgotten notes."""

    def __init__(self, problem: str, data: bytes, root: ET.Element) -> None:
        super().__init__(problem)
        self.data, self.root = data, root


def _validate_upgrade(db: sqlite3.Connection, path: Path) -> None:
    sql.integrity(db, path)
    check_tree(render_codebook(db, path), path)


def open_file(
    memory: str | os.PathLike[str] | None = None, home: str | os.PathLike[str] | None = None
) -> MemoryFile:
    """Open the selected memory and protect its default directory."""
    path = memory_location(memory, home).expanduser().absolute()
    return MemoryFile(
        path, home=home, own_folder=same_folder(path.parent, kite_home(home).absolute() / "memory")
    )


class MemoryFile:
    """Serialize writes under the sidecar lock and read committed snapshots."""

    def __init__(
        self,
        path: str | os.PathLike[str],
        *,
        own_folder: bool = False,
        home: str | os.PathLike[str] | None = None,
    ) -> None:
        self.sidecar = MemorySidecar(path, own_folder=own_folder, home=home)
        self.path = self.sidecar.path
        self.home = self.sidecar.home
        self.legacy = self.sidecar.legacy

    def current_database(self, *, write: bool = False):
        """Open a live database with all migrations required by the current reader."""
        return sql.connection(self.path, write=write, validate=_validate_upgrade)

    def legacy_conflict(self) -> str | None:
        """Allow a leftover XML file only when its migration can be resumed."""
        if not self.sidecar.has_legacy() or not sql.exists(self.path):
            return None
        assert self.legacy is not None
        try:
            digest = hashlib.sha256(read_legacy(self.legacy)).hexdigest()
        except FileNotFoundError:
            return None
        with sql.connection(self.path) as db:
            meta = read_meta(db)
        if meta.get("migration_digest") == digest and valid_stamp(meta.get("migration_time")):
            return None
        return f"both {self.path} and {self.legacy} exist. Move the XML file aside"

    def snapshot(self, previous: Snapshot | None = None) -> Snapshot:
        """Read one consistent version. Do not hold a read transaction while ranking."""
        if self.sidecar.has_legacy() or access_index.needs_migration(self):
            with self.locked():
                self._migrate_xml()
                # Invalid access data cannot grant permission or hide ordinary notes.
                try:
                    access_index.migrate(self)
                except StorageError:
                    pass
        if not sql.exists(self.path):
            self.sidecar.missing()
            return Snapshot()
        try:
            with self.current_database() as db:
                root = read_header(db, self.path)
                return read_snapshot(db, root, previous)
        except DamagedMemory as error:
            raise DamagedMemory(f"{error}. {self.sidecar.repair_hint()}") from error

    @contextmanager
    def index_write(self) -> Iterator[sqlite3.Connection]:
        """Update local access records while holding the memory lock."""
        if (pending := self.sidecar.pending_import()) is not None:
            raise StorageError(self.sidecar.pending_message(pending))
        if sql.exists(self.path):
            with self.current_database(write=True) as db:
                yield db
                self.commit_edit(db, staged=None)
        else:
            self.sidecar.missing()
            with self._new_database() as (db, staged):
                populate(db, empty_memory(), current_policy(self.home)[0], {})
                yield db
                self.commit_edit(db, staged=staged)

    def invalidate_snapshots(self, db: sqlite3.Connection) -> None:
        """Retire snapshots carrying permissions that are about to be revoked."""
        self._validate(db)
        remove_managed(self.sidecar.snapshots, SNAPSHOT_FILES, reject_links=True)
        if os.path.lexists(self.sidecar.snapshots):
            fsync_directory(self.sidecar.snapshots)

    def migrate(self, *, drop_fingerprints: bool = False) -> None:
        self._migrate_xml(drop_fingerprints=drop_fingerprints)
        access_index.migrate(self)

    def _migrate_xml(self, *, drop_fingerprints: bool = False) -> None:
        """Publish the database before retiring the XML. Resume by digest and time."""
        if not self.sidecar.has_legacy():
            return
        path = self.legacy
        assert path is not None
        data = read_legacy(path)
        digest = hashlib.sha256(data).hexdigest()
        if sql.exists(self.path):
            problem = self.legacy_conflict()
            if problem is not None:
                raise StorageError(problem)
            if not self.sidecar.has_legacy():
                return
            with sql.connection(self.path) as db:
                at = str(read_meta(db)["migration_time"])
                backup = self.sidecar.migration_backup(db)
        else:
            try:
                # Over-limit notes remain eligible for forgetting after migration.
                root = loads(data, path)
            except DamagedMemory as error:
                raise DamagedMemory(f"{error}. {self.sidecar.repair_hint()}") from error
            salt_path = self.sidecar.directory / "salt"
            salt = read_salt(salt_path)
            problem = salt_problem(root, salt, salt_path)
            if problem and not drop_fingerprints:
                raise LegacySaltError(
                    f"{problem}. To recover the salt, run: {self.sidecar.repair_command}",
                    data,
                    root,
                )
            policy = check_writes(xml_snapshot(root), salt, current_policy(self.home))
            at = utc_stamp(datetime.now(timezone.utc))
            backup = free_backup(path, at)
            extra = {
                "migration_digest": digest,
                "migration_time": at,
                "migration_xml": stored_name(path),
            }
            try:
                self._create(root, extra | {MIGRATION_BACKUP: backup.name}, policy=policy)
            except OSError as error:
                raise StorageError(f"cannot migrate the memory file {path}: {error}") from error
        record = receipts.Receipt("migrate", "user", None).as_record(at)
        receipt_log.append_record(self.sidecar.receipts, record, once=True)
        try:
            if backup is None or os.path.lexists(backup):
                backup = free_backup(path, at)
                with self.current_database(write=True) as db:
                    db.execute(
                        "INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)",
                        (MIGRATION_BACKUP, backup.name),
                    )
                    self._validate(db)
                    db.execute("COMMIT")
            sql.regular(path, private=True)
            _platform.rename(path, backup)
            fsync_directory(path.parent)
        except OSError as error:
            raise StorageError(f"cannot keep the migrated memory {path}: {error}") from error

    @contextmanager
    def _new_database(self) -> Iterator[tuple[sqlite3.Connection, Path]]:
        """Build privately. No reader can observe an empty file or half a schema."""
        staged = self.sidecar.stage(b"")
        try:
            with sql.connection(staged, write=True, new=True) as db:
                yield db, staged
        finally:
            remove_file(staged)

    def _publish(self, staged: Path, *, existing: bool, retire_legacy: bool = False) -> None:
        """Publish a complete database after checking the target and stale journals."""
        expected = {}
        if _platform.windows():
            expected = {p: _platform.file_status(p) for p in sql.files(self.path)}
            if retire_legacy and self.legacy is not None:
                expected[self.legacy] = _platform.file_status(self.legacy)
            expected[staged] = staged.lstat()
        if sql.exists(self.path) != existing:
            what = "went away" if existing else "appeared"
            raise StorageError(
                f"the memory file {self.path} {what} while KITE was writing it, so nothing "
                "was replaced. Try again"
            )
        sql.check_folder(self.path)
        stale = sql.stale(self.path)
        if _platform.windows():
            check_files(expected)
            if retire_legacy and self.sidecar.has_legacy():
                assert self.legacy is not None
                stale.append(self.legacy)
            for path in expected:
                if path == staged:
                    continue
                if _platform.in_use(path):
                    raise StorageError(
                        f"{path} is open in another program or access was denied. Close other "
                        "programs that use the memory and try again"
                    )
        else:
            for path in stale:
                remove_file(path, follow=True)
        target = self.path
        if not existing and self.sidecar.has_legacy():
            assert self.legacy is not None
            stem = stored_name(self.legacy)[: -len(LEGACY_SUFFIX)]
            target = self.path.with_name(stem + DATABASE_SUFFIX)
        if not _platform.windows():
            place(staged, target)
            return

        def unchanged():
            check_files(expected)

        unchanged()
        with retire_for_replace(stale, self.sidecar.directory, expected, target, staged):
            unchanged()
            if existing:
                with _platform.removing(target, ours=True, expected=expected[self.path]):
                    _platform.replace(staged, target, before_attempt=unchanged)
            else:
                _platform.rename(staged, target, before_attempt=unchanged)

    def _validate(
        self, db: sqlite3.Connection, rows: WriteCheck | None = None, added: Sequence[int] = ()
    ) -> None:
        """Check integrity and loadability, falling back to a full load when needed."""
        # A caller may have installed custom decoders on this connection.
        factories = db.text_factory, db.row_factory
        try:
            db.text_factory, db.row_factory = str, sql.checked_row
            sql.integrity(db, self.path)
            if rows is not None and rows.loadable_after(db, self.path, added):
                return
            check_tree(render_codebook(db, self.path), self.path)
        except DamagedAccess:
            raise
        except DamagedMemory as error:
            raise DamagedMemory(
                f"could not write the memory file {self.path} ({error}); the previous file "
                "is unchanged"
            ) from error
        finally:
            db.text_factory, db.row_factory = factories

    def require_policy(self, fingerprint: str) -> None:
        if current_policy(self.home)[0] != fingerprint:
            raise StorageError("the local policy changed during validation. Check it and try again")

    def commit_edit(
        self,
        db: sqlite3.Connection,
        *,
        staged: Path | None,
        erase: bool = False,
        copies: bool = False,
        keep: bool = True,
        existing: bool = False,
        retire_legacy: bool = False,
        rows: WriteCheck | None = None,
        added: Sequence[int] = (),
        policy: str | None = None,
    ) -> str | None:
        """Validate, retire erased copies, commit and snapshot the new memory."""
        self._validate(db, rows, added)
        version = None
        if (erase or copies) and staged is None:
            if copies:
                backup = self.sidecar.migration_backup(db)
                db.execute(f"DELETE FROM main.meta WHERE key='{MIGRATION_BACKUP}'")
            db.execute(
                "INSERT OR REPLACE INTO main.meta(key, value) "
                f"VALUES ('{ERASE_PENDING}', '{ERASE_LOG}')"
            )
            # Custom triggers can make marker changes affect the codebook.
            if (
                schema.kite_schema(db)
                and not db.execute("SELECT 1 FROM sqlite_temp_master").fetchone()
            ):
                version = db.execute("PRAGMA main.data_version").fetchone()
            else:
                self._validate(db)
                # Test marker deletion before giving up the rollback copies.
                db.execute("SAVEPOINT preview_clear")
                _clear_erase(db)
                self._validate(db)
                db.execute("ROLLBACK TO preview_clear")
                db.execute("RELEASE preview_clear")
            if copies:
                self.sidecar.check_copies(backup)
                try:
                    self.sidecar.drop_versions(backup=backup)
                except StorageError as error:
                    raise StorageError(
                        f"KITE could not remove an older copy of the forgotten text ({error}), "
                        "so the memory is unchanged; the older copies removed before it stay "
                        "removed. Try again once that copy can be removed"
                    ) from error
        if policy is not None and staged is None:
            self.require_policy(policy)
        db.execute("COMMIT")
        problem = None
        if staged:
            sql.checkpoint(db)
            db.close()
            if policy is not None:
                self.require_policy(policy)
            self._publish(staged, existing=existing, retire_legacy=retire_legacy)
        elif erase or copies:
            problem = self._finish(db, wait=True, version=version)
        if keep:
            try:
                if staged:
                    with sql.connection(self.path) as source:
                        self.sidecar.keep_version(source)
                else:
                    self.sidecar.keep_version(db)
            except (OSError, StorageError, sqlite3.Error):
                pass  # The change committed. Check reports a missing current snapshot.
        return problem

    def _finish(
        self, db: sqlite3.Connection, *, wait: bool, version: tuple | None = None
    ) -> str | None:
        """Truncate the WAL and clear the erase marker once readers release it."""
        if not _erase_pending(db):
            return None
        try:
            if not sql.truncate(db, wait=wait):
                return self.unerased_message("")
            db.execute("BEGIN IMMEDIATE")
            _clear_erase(db)
            # A data version only identifies changes relative to this connection.
            if version is None or db.execute("PRAGMA main.data_version").fetchone() != version:
                self._validate(db)
            db.execute("COMMIT")
        except StorageError:
            db.execute("ROLLBACK")
            return (
                f"KITE could not safely clear the erase record. Run: {self.sidecar.repair_command}"
            )
        except sqlite3.Error:
            if db.in_transaction:
                db.execute("ROLLBACK")
            return self.unerased_message("")
        with suppress(sqlite3.Error):
            sql.truncate(db, wait=False)
        return None

    def finish_erase(self) -> bool:
        """Complete a pending erase under the writer lock."""
        with self.current_database(write=True) as db:
            pending = _erase_pending(db)
            db.execute("COMMIT")
            if pending:
                problem = self._finish(db, wait=True)
                if problem is not None:
                    raise StorageError(problem)
            else:
                with suppress(sqlite3.Error):
                    sql.truncate(db, wait=False)
        return pending

    def unerased(self) -> bool:
        """Check for a committed erase that still needs a checkpoint."""
        with sql.connection(self.path) as db:
            if not _erase_pending(db):
                return False
        try:
            return os.lstat(f"{self.path}-wal").st_size > 0
        except FileNotFoundError:
            return False
        except OSError as error:
            raise StorageError(f"cannot check {self.path}-wal: {error}") from error

    def unerased_message(self, start: str = "the memory was changed, but ") -> str:
        """What to do when another program's open read keeps forgotten text in the files."""
        return (
            f"{start}another program reading {self.path} keeps SQLite from erasing the "
            "forgotten text from its files. The first write after that program closes the "
            f"memory erases it; to erase it now, close that program and run: "
            f"{self.sidecar.repair_command}"
        )

    def _create(
        self,
        root: ET.Element,
        extra: dict[str, str],
        *,
        policy: str | None,
        keep: bool = True,
        existing: bool = False,
        retire_legacy: bool = False,
    ) -> None:
        with self._new_database() as (db, staged):
            populate(db, root, policy, extra)
            self.commit_edit(
                db,
                staged=staged,
                keep=keep,
                existing=existing,
                retire_legacy=retire_legacy,
                policy=policy,
            )

    def _remove_legacy(self) -> None:
        if not _platform.windows() and self.sidecar.has_legacy():
            remove_file(self.legacy, follow=True)
            fsync_directory(self.path.parent)

    def restore(self, version: Path, data: bytes) -> None:
        """Restore the complete validated snapshot, including its original memory id."""
        if version.suffix == ".xml":
            self.install(data, policy=current_policy(self.home)[0], keep=False)
            return
        try:
            existing = sql.exists(self.path)
            staged = self.sidecar.stage(b"")
            try:
                with sql.connection(version, snapshot=True) as source:
                    sql.backup(source, staged)
                with sql.connection(staged, snapshot=True) as copy:
                    sql.integrity(copy, staged)
                    if to_bytes(render_codebook(copy, staged)) != data:
                        raise StorageError(f"the snapshot {version} changed while restoring it")
                self._publish(staged, existing=existing, retire_legacy=True)
            finally:
                remove_file(staged)
            self._remove_legacy()
        except (OSError, sqlite3.Error) as error:
            raise StorageError(f"could not restore {version}: {error}") from error

    def readable_database(self) -> bool:
        """Whether replacement can keep this database and its local access records."""
        try:
            with sql.connection(self.path) as db:
                sql.integrity(db, self.path)
        except (FileNotFoundError, DamagedMemory):
            return False
        return True

    def install(self, data: bytes, *, policy: str | None, keep: bool = True) -> str | None:
        """Install validated XML under the writer lock and report any pending erase."""
        root = validated(data, self.path)
        try:
            existing = sql.exists(self.path)
            if existing and self.readable_database():
                with self.current_database(write=True) as db:
                    read_header(db, self.path)
                    populate(db, root, policy, {})
                    return self.commit_edit(db, staged=None, erase=True, keep=keep, policy=policy)
            self._create(root, {}, policy=policy, keep=keep, existing=existing, retire_legacy=True)
            self._remove_legacy()
        except OSError as error:
            raise StorageError(f"could not write the memory file {self.path}: {error}") from error
        return None

    def drop_fingerprints(self) -> int:
        """Repair broken fingerprints without rebuilding any live notes or changing identity."""
        with self.current_database(write=True) as db:
            changed = db.execute(
                """UPDATE tombstones SET digest=NULL, prints=NULL, source_digest=NULL,
                   source_prints=NULL, v=? WHERE v IS NOT ? OR digest IS NOT NULL OR
                   prints IS NOT NULL OR source_digest IS NOT NULL OR source_prints IS NOT NULL""",
                (str(VERSION), str(VERSION)),
            ).rowcount
            if changed:
                db.execute("UPDATE meta SET value=NULL WHERE key='salt_key'")
                self.commit_edit(db, staged=None, erase=True)
            return changed

    @contextmanager
    def locked(self) -> Iterator[None]:
        """Verify paths and acquire the shared writer lock."""
        sql.preflight(self.path)
        if self.sidecar.has_legacy() and _platform.windows() and os.path.lexists(self.path):
            # A conflict check can open SQLite if both files remain.
            self.sidecar.check_recovery()
        try:
            conflict = self.legacy_conflict()
        except StorageError:
            # Repair may need to restore permissions before the migration check.
            conflict = None
        if conflict is not None:
            raise StorageError(conflict)
        self.sidecar.prepare()
        path = self.sidecar.directory / "lock"
        with ExitStack() as held:
            try:
                held.enter_context(exclusive_lock(path))
            except OSError as error:
                raise StorageError(f"could not lock the memory ({path}): {error}") from error
            self.sidecar.check_recovery()
            yield

    @contextmanager
    def edit(self, *, policy: Policy | None = None) -> Iterator[Edit]:
        """Hold the writer lock through the commit, backup and receipt."""
        if self.sidecar.has_legacy() and not sql.exists(self.path):
            # Reject another application's XML before creating or tidying any sidecar.
            try:
                parse_memory(read_legacy(self.legacy), self.legacy)
            except FileNotFoundError:
                pass
            except DamagedMemory as error:
                raise DamagedMemory(f"{error}. {self.sidecar.repair_hint()}") from error
        with self.locked(), ExitStack() as stack:
            pending = self.sidecar.pending_import()
            if pending is not None:
                raise StorageError(self.sidecar.pending_message(pending))
            self.sidecar.remove_staged()
            self.migrate()
            existing = sql.exists(self.path)
            if not existing:
                self.sidecar.missing()
            try:
                staged = None
                if existing:
                    db = stack.enter_context(self.current_database(write=True))
                    if _erase_pending(db):
                        db.execute("COMMIT")
                        self._finish(db, wait=False)
                        db.execute("BEGIN IMMEDIATE")
                    root = read_header(db, self.path)
                else:
                    db, staged = stack.enter_context(self._new_database())
                    root = empty_memory()
                    populate(db, root, None, {})
                try:
                    salt = ensure_salt(root, self.sidecar.directory / "salt", self.path)
                except StorageError as error:
                    if self.sidecar.kept_salt(root) is None:
                        raise
                    raise StorageError(
                        f"{error}. KITE keeps the matching salt in {self.sidecar.directory}; "
                        f"to put it back, run: {self.sidecar.repair_command}"
                    ) from error
                digest = (
                    policy_fingerprint(policy)
                    if policy is not None
                    else current_policy(self.home)[0]
                )
                edit = Edit(db, root, salt, self, staged, digest, _owned=True)
                yield edit
                if edit.problem is not None:
                    raise StorageError(f"the memory was changed, but {edit.problem}")
            except DamagedMemory as error:
                raise DamagedMemory(f"{error}. {self.sidecar.repair_hint()}") from error
            except OSError as error:
                raise StorageError(
                    f"could not write the memory file {self.path}: {error}"
                ) from error


def _erase_pending(db: sqlite3.Connection) -> bool:
    """Whether a commit recorded an erase that SQLite has not finished in its files."""
    return db.execute(f"SELECT 1 FROM main.meta WHERE key='{ERASE_PENDING}'").fetchone() is not None


def _clear_erase(db: sqlite3.Connection) -> None:
    """Clear the record in the caller's transaction."""
    db.execute(f"DELETE FROM main.meta WHERE key='{ERASE_PENDING}'")
