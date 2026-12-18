"""Account IDs, local access tables, legacy indexes and recovery journals."""

from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import TYPE_CHECKING

from memoket_kite import _platform
from memoket_kite._durable import (
    FolderNotFlushed,
    UnsafeLocation,
    check_managed_folder,
    check_target,
    disk_spelling,
    fsync_directory,
    list_managed,
    open_regular,
    private_directory,
    replace_bytes,
    sidecar_folder,
)
from memoket_kite.agent.storage import database as sql
from memoket_kite.agent.storage import receipt_log, receipts, schema
from memoket_kite.agent.storage.accounts.rows import (
    INDEX_LIMIT,
    TABLES,
    DamagedAccess,
    MigrationError,
    check_rows,
    fields,
    read_groups,
)
from memoket_kite.agent.storage.dates import utc_stamp, valid_stamp
from memoket_kite.agent.storage.files import free_backup, locate
from memoket_kite.agent.storage.locks import exclusive_lock
from memoket_kite.errors import StorageError

if TYPE_CHECKING:
    from memoket_kite.agent.storage.store import MemoryFile


class IndexNotFlushed(StorageError):
    """The replacement is visible but its directory entry may not be durable."""


def _unique(pairs: list[tuple[str, object]]) -> dict:
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate field")
    return result


def _check_size(path: Path, size: int, limit: int) -> None:
    if size > limit:
        raise StorageError(f"{path} is damaged. It exceeds the limit of {limit:,} bytes.")


def read_pending(folder: Path, key: str, *, limit: int = INDEX_LIMIT) -> list[dict]:
    """Reject journals reached through a redirected folder."""
    try:
        check_managed_folder(folder)
    except FileNotFoundError:
        return []
    except OSError as error:
        raise StorageError(f"cannot check pending changes in {folder}") from error
    return read_index(folder, key, limit=limit)


def read_index(home: Path, key: str, *, limit: int = INDEX_LIMIT) -> list[dict]:
    """Read a complete index or return an empty list for a missing file."""
    path = home / f"{key}.json"
    try:
        for _ in range(3):
            check_target(path)
            with os.fdopen(open_regular(path), "rb") as handle:
                status = os.fstat(handle.fileno())
                if status.st_nlink == 0:
                    continue  # A concurrent replacement unlinked the open file.
                if status.st_nlink != 1:
                    raise ValueError
                _check_size(path, status.st_size, limit)
                data = handle.read(limit + 1)
                break
        else:
            raise ValueError
        _check_size(path, len(data), limit)
        doc = json.loads(data.decode("utf-8"), object_pairs_hook=_unique)
        if (
            not isinstance(doc, dict)
            or set(doc) != {"version", key}
            or type(doc["version"]) is not int
            or doc["version"] != 1
            or not isinstance(doc[key], list)
            or not all(isinstance(item, dict) for item in doc[key])
        ):
            raise ValueError
        return doc[key]
    except FileNotFoundError:
        return []
    except UnsafeLocation as error:
        raise StorageError(
            f"{path} must be a regular file. KITE cannot use links or directories."
        ) from error
    except PermissionError as error:
        raise StorageError(f"KITE lacks permission to read {path}.") from error
    except UnicodeDecodeError as error:
        raise StorageError(f"{path} is damaged. KITE requires UTF-8 text.") from error
    except (ValueError, RecursionError, OSError) as error:
        raise StorageError(f"{path} is damaged or cannot be read") from error


@contextmanager
def locked_index(home: Path, key: str, *, reentrant: bool = False) -> Iterator[None]:
    try:
        private_directory(home)
        with exclusive_lock(home / f"{key}.json.lock", reentrant=reentrant):
            yield
    except OSError as error:
        raise StorageError(f"cannot update {home / key}.json") from error


def write_index(
    home: Path, key: str, rows: list[dict], *, compact: bool = False, limit: int = INDEX_LIMIT
) -> None:
    """Replace the index while holding its lock."""
    path = home / f"{key}.json"
    doc = {"version": 1, key: rows}
    if compact:
        text = json.dumps(doc, ensure_ascii=False, separators=(",", ":"))
    else:
        text = json.dumps(doc, indent=2)
    data = (text + "\n").encode("utf-8", "backslashreplace")
    if len(data) > limit:
        raise StorageError(f"{path} would exceed {limit:,} bytes")
    try:
        replace_bytes(path, data, staging=home, check=lambda _: None)
    except FolderNotFlushed as error:
        raise IndexNotFlushed(f"replaced {path} but could not flush its folder") from error
    except OSError as error:
        raise StorageError(f"could not write {path}") from error


def managed_paths(file: MemoryFile) -> Iterator[tuple[Path, bool]]:
    """Yield access files and their folders without following directory links."""
    home = file.home
    if not os.path.lexists(home):
        return
    check_managed_folder(home)
    journal = sidecar_folder(home / "grants.json")
    locks = (home / f"{key}.json.lock" for key in TABLES)
    files = [path for path in locks if os.path.lexists(path)]
    if os.path.lexists(journal):
        check_managed_folder(journal)
        yield journal, True
        files += [journal / name for name in list_managed(journal)]
        if os.path.lexists(journal / "pending.json"):
            files.append(journal / "pending.json")
    if files:
        yield home, True
        for path in files:
            yield path, False


def scope_id(file: MemoryFile) -> str:
    return hashlib.sha256(os.fsencode(disk_spelling(file.home.resolve()))).hexdigest()[:24]


def memory_id(memory: Path) -> str:
    """Return a stable account prefix without exposing the memory path."""
    return memory_ids(memory)[0]


def memory_ids(memory: Path) -> tuple[str, str]:
    """Return account prefixes for the on-disk and supplied path spellings."""
    try:
        path = memory.resolve()
    except (OSError, RuntimeError):
        raise StorageError("cannot resolve the memory path for the system keychain") from None

    def prefix(path: Path) -> str:
        return hashlib.sha256(os.fsencode(path)).hexdigest()[:24]

    database, xml = locate(path)
    if xml is None or not database.exists():
        return prefix(disk_spelling(xml or path)), prefix(xml or path)
    canonical = disk_spelling(database)
    # Windows resolves the existing database's case, but the XML leaf may be absent.
    if memory.name != path.name and not memory.is_symlink():
        xml = xml.with_stem(memory.stem)
    return prefix(_xml_account(canonical)), prefix(xml)


def _xml_account(database: Path) -> Path:
    """Use only a migrated XML name that still resolves to this database."""

    if database.stat().st_size:
        with sql.connection(database) as db:
            row = db.execute("SELECT value FROM meta WHERE key='migration_xml'").fetchone()
        if row:
            try:
                original = database.with_name(row[0])
                target, xml = locate(original)
                if (
                    xml is not None
                    and original.suffix.lower() == ".xml"
                    and target.samefile(database)
                ):
                    return original
            except (TypeError, ValueError, OSError):
                pass
            raise StorageError("the original XML name does not match the memory database")
    return locate(database)[1]


def _replace(db: sqlite3.Connection, key: str, scope: str, rows: list[dict]) -> None:
    table, columns, names = fields(key)
    marks = ", ".join("?" for _ in names)
    db.execute(f"DELETE FROM main.{table} WHERE home=?", (scope,))
    db.executemany(
        f"INSERT INTO main.{table} (home, {columns}) VALUES (?, {marks})",
        (
            (scope, *(json.dumps(row[n]) if n == "classes" else row[n] for n in names))
            for row in rows
        ),
    )


def restore_tables(file: MemoryFile, version: Path) -> list[str]:
    """Restore only damaged access tables, retaining all live notes and metadata."""
    if version.suffix != ".sqlite3":
        raise StorageError("access records require a SQLite snapshot")
    restored = []
    with file.index_write() as db, sql.connection(version, snapshot=True) as source:
        if not schema.kite_schema(db):
            raise StorageError("cannot restore access records in a modified schema")
        identity = "SELECT value FROM meta WHERE key='memory_id'"
        if source.execute(identity).fetchone() != db.execute(identity).fetchone():
            raise StorageError("the snapshot belongs to a different memory")
        for key, (table, _) in TABLES.items():
            try:
                read_groups(db, key)
            except DamagedAccess:
                rows = read_groups(source, key)
                db.execute(f"DELETE FROM main.{table}")
                for scope, entries in rows.items():
                    _replace(db, key, scope, entries)
                restored.append(table)
    return restored


def legacy(file: MemoryFile) -> Iterator[tuple[str, Path]]:
    for key in TABLES:
        for parent in dict.fromkeys((file.home, file.path.parent)):
            path = parent / f"{key}.json"
            if os.path.lexists(path) and path != file.path:
                yield key, path


@dataclass(frozen=True)
class _Legacy:
    key: str
    path: Path
    scope: str
    rows: list[dict]
    remaining: list[dict]

    @property
    def marker(self) -> str:
        return f"migrated_{self.key}_{self.scope}"

    def check(self, db: sqlite3.Connection) -> str | None:
        """Return the original timestamp when resuming the same migration."""
        current = read_groups(db, self.key).get(self.scope, [])
        row = db.execute("SELECT value FROM meta WHERE key=?", (self.marker,)).fetchone()
        if (current or row) and current != self.rows:
            raise MigrationError(
                f"{self.path} conflicts with the local {self.key} table. Move the file aside."
            )
        if row and not valid_stamp(row[0]):
            raise MigrationError(f"the migration time for {self.path} is damaged")
        return row[0] if row else None

    def retire(self, backup: Path) -> None:
        if self.remaining:
            with os.fdopen(open_regular(self.path), "rb") as handle:
                original = handle.read(INDEX_LIMIT + 1)
            if len(original) > INDEX_LIMIT:
                raise StorageError(f"{self.path} changed during migration")
            replace_bytes(backup, original, staging=self.path.parent, check=lambda _: None)
            write_index(self.path.parent, self.key, self.remaining, compact=True)
        else:
            _platform.rename(self.path, backup)
            fsync_directory(self.path.parent)


def _source(file: MemoryFile, key: str, path: Path) -> _Legacy | None:
    rows = read_index(path.parent, key)
    check_rows(key, rows, path)
    remaining = []
    if key == "secrets" and rows:
        ids = memory_ids(file.path)
        remaining = [row for row in rows if row["memory"] not in ids]
        rows = [row for row in rows if row["memory"] in ids]
        if not rows:
            return None
    return _Legacy(key, path, scope_id(file), rows, remaining)


def needs_migration(file: MemoryFile) -> bool:
    """Readers can skip the writer lock when only other memories' names remain."""
    try:
        return any(
            key == "grants" or _source(file, key, path) is not None for key, path in legacy(file)
        )
    except StorageError:
        return True


def check_legacy(file: MemoryFile) -> None:
    """Check each source against the same rows and markers as migration."""
    sources = {}
    for key, path in legacy(file):
        source = _source(file, key, path)
        if source is None:
            continue
        if sql.exists(file.path):
            with sql.connection(file.path) as db:
                if db.execute("PRAGMA main.user_version").fetchone() != (1,):
                    source.check(db)
        if key in sources and sources[key].rows != source.rows:
            raise MigrationError(f"{path} conflicts with {sources[key].path}. Move one file aside.")
        sources[key] = source


def migrate(file: MemoryFile) -> None:
    """Serialize migrations of indexes shared by different memory files."""
    for key, path in legacy(file):
        try:
            with exclusive_lock(path.with_name(f"{key}.json.migration.lock")):
                source = _source(file, key, path)
                if sql.regular(path, private=True) and source is not None:
                    _migrate(file, source)
        except OSError as error:
            raise StorageError(f"cannot migrate the index {path}: {error}") from error


def _migrate(file: MemoryFile, source: _Legacy) -> None:
    origin = "home" if source.path.parent == file.home else "beside"
    with file.index_write() as db:
        at = source.check(db)
        if at is None:
            at = utc_stamp(datetime.now(timezone.utc))
            _replace(db, source.key, source.scope, source.rows)
            db.execute("INSERT INTO meta VALUES (?, ?)", (source.marker, at))
        backup = free_backup(source.path, at)
        db.execute(
            "INSERT OR REPLACE INTO meta VALUES (?, ?)",
            (source.marker + f"_{origin}_backup", backup.name),
        )
    receipt = receipts.Receipt("migrate", "user", None)
    receipt.decided(f"kite.migrate.{source.key}")
    receipt_log.append_record(file.sidecar.receipts, receipt.as_record(at), once=True)
    source.retire(backup)


def backups(file: MemoryFile) -> list[Path]:
    try:
        with sql.connection(file.path) as db:
            rows = db.execute(
                "SELECT key, value FROM meta WHERE key GLOB 'migrated_*_backup'"
            ).fetchall()
    except (StorageError, OSError):
        return []
    if not rows:
        return []
    scope = scope_id(file)
    records = dict(rows)
    paths = []
    for key in TABLES:
        for origin, parent in (("home", file.home), ("beside", file.path.parent)):
            name = records.get(f"migrated_{key}_{scope}_{origin}_backup")
            if isinstance(name, str) and re.fullmatch(
                rf"{key}\.json\.migrated-[0-9]{{8}}T[0-9]{{6}}Z(?:-[0-9]+)?", name, re.I
            ):
                paths.append(parent / name)
    return paths


def read_rows(file: MemoryFile, key: str, db: sqlite3.Connection | None) -> list[dict]:
    return _groups(file, key, db).get(scope_id(file), [])


def other_accounts(file: MemoryFile, db: sqlite3.Connection | None) -> set[tuple[str, str]]:
    """Keychain accounts are shared across homes using this database."""
    own = scope_id(file)
    return {
        (row["memory"], row["name"])
        for scope, rows in _groups(file, "secrets", db).items()
        if scope != own
        for row in rows
    }


def _groups(file: MemoryFile, key: str, db: sqlite3.Connection | None) -> dict[str, list[dict]]:
    if db is not None:
        return read_groups(db, key)
    if file.sidecar.has_legacy() or needs_migration(file):
        with file.locked():
            file.migrate()
    if not sql.exists(file.path):
        return {}
    with file.current_database() as db:
        return read_groups(db, key)


def save_rows(
    file: MemoryFile, key: str, rows: list[dict], db: sqlite3.Connection | None = None
) -> None:
    check_rows(key, rows, key)
    if len(json.dumps({key: rows, "version": 1}).encode()) > INDEX_LIMIT:
        raise StorageError(f"{key} would exceed {INDEX_LIMIT:,} bytes")
    scope = scope_id(file)
    if db is not None:
        _replace(db, key, scope, rows)
        return
    with file.locked():
        file.migrate()
        with file.index_write() as db:
            before = read_groups(db, key).get(scope, [])
            _replace(db, key, scope, rows)
            if key == "grants" and not {row["id"] for row in before} <= {row["id"] for row in rows}:
                file.invalidate_snapshots(db)
