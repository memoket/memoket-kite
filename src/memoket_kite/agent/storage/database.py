"""Open, check and back up SQLite databases."""

from __future__ import annotations

import codecs
import errno
import math
import os
import sqlite3
import stat
import sys
import time
from collections.abc import Callable, Iterator
from contextlib import closing, contextmanager, suppress
from pathlib import Path, PureWindowsPath
from urllib.parse import quote

from memoket_kite import _platform
from memoket_kite._durable import (
    open_regular,
    private_file,
    sidecar_folder,
    suffix_stem,
)
from memoket_kite.agent.deadline import read_deadline
from memoket_kite.agent.storage import DamagedMemory, schema
from memoket_kite.errors import StorageError

BUSY_MS = 5000
# Python 3.10 does not export SQLite result codes.
_BUSY = getattr(sqlite3, "SQLITE_BUSY", 5)
_LOCKED = getattr(sqlite3, "SQLITE_LOCKED", 6)


AUXILIARY = ("-wal", "-shm", "-journal")
_HEADER = b"SQLite format 3\x00"
# The shared memory index starts with a native-endian version or zeros.
_STARTS = {
    "-wal": (bytes.fromhex("377f0682"), bytes.fromhex("377f0683")),
    "-shm": ((3007000).to_bytes(4, sys.byteorder), bytes(4)),
    "-journal": (bytes.fromhex("d9d505f920a163d7"),),
}


def files(path: Path) -> tuple[Path, ...]:
    return (path, *(Path(str(path) + suffix) for suffix in AUXILIARY))


def _sqlite_made(path: Path, suffix: str) -> bool | None:
    """Identify SQLite auxiliary files, allowing short headers during creation."""
    try:
        start = _start(path, 8)
    except FileNotFoundError:
        return None
    except OSError as error:
        raise StorageError(f"cannot check {path}: {error}") from error
    if not start:
        return False
    if any(start.startswith(sign) or sign.startswith(start) for sign in _STARTS[suffix]):
        return True
    database = Path(str(path)[: -len(suffix)])
    raise StorageError(
        f"{path} is not a file SQLite made for the database {database}, and SQLite would "
        "overwrite or remove it. KITE leaves it as it is: move it away, or give the memory "
        "another name"
    )


def _start(path: Path, size: int) -> bytes:
    """Limit Windows reads to the header to avoid locked SQLite index bytes."""
    if not _platform.windows():
        with os.fdopen(open_regular(path), "rb") as handle:
            return handle.read(size)
    descriptor = _platform.retry(lambda: open_regular(path), path)
    try:
        chunks = b""
        while len(chunks) < size and (chunk := os.read(descriptor, size - len(chunks))):
            chunks += chunk
        return chunks
    finally:
        os.close(descriptor)


def stale(path: Path) -> list[Path]:
    """Identify nonempty SQLite files that could replay changes into a replacement."""
    found = []
    for other, suffix in zip(files(path)[1:], AUXILIARY):
        if not regular(other):
            continue
        made = _sqlite_made(other, suffix)
        if made:
            found.append(other)
        elif made is False and _platform.windows():
            # Empty siblings survive publication and must already be writable.
            descriptor = _platform.retry(lambda p=other: open_regular(p), other)
            try:
                if _platform.read_only(os.fstat(descriptor)):
                    raise StorageError(f"{other} is read-only. Clear the attribute before writing")
                if not _platform.owned(descriptor):
                    raise StorageError(f"{other} belongs to another account")
            finally:
                os.close(descriptor)
    return found


def regular(path: Path, *, private: bool = False) -> bool:
    """Check the database and its auxiliary files before SQLite can open them."""
    try:
        status = path.lstat()
        if _platform.is_link(status) or status.st_nlink > 1:
            raise StorageError(f"{path} is a link or has more than one hard link")
        if not stat.S_ISREG(status.st_mode):
            raise StorageError(f"{path} is not a regular file")
        if private and (_platform.windows() or stat.S_IMODE(status.st_mode) != 0o600):
            private_file(path)
        return True
    except FileNotFoundError:
        return False
    except OSError as error:
        raise StorageError(f"cannot check {path}: {error}") from error


def exists(path: Path, *, private: bool = False) -> bool:
    """Check for the database and validate its auxiliary files before changing modes."""
    if not _platform.valid_name(path.name):
        raise StorageError(f"{path} is not an unambiguous Windows file name")
    main, *rest = files(path)
    found = regular(main)
    present = []
    for other, suffix in zip(rest, AUXILIARY):
        if regular(other):
            _sqlite_made(other, suffix)
            present.append(other)
    if private:
        check_folder(path)
        for other in [main, *present] if found else present:
            if regular(other, private=True) and _platform.windows():
                try:
                    if _platform.read_only(other.lstat()):
                        raise StorageError(
                            f"{other} is read-only. Clear the attribute before writing"
                        )
                except FileNotFoundError:
                    pass
    return found


def folder_problem(path: Path) -> str | None:
    """Check permissions inherited by SQLite journals and indexes on Windows."""
    problem = _platform.access_problem(path.parent, folder=True)
    if problem is None:
        return None
    return (
        f"{problem}, and SQLite keeps note text in files it makes there. Keep the memory in "
        "a private folder. For the default folder run kite memory repair"
    )


def check_folder(path: Path) -> None:
    """Require a private Windows database folder."""
    if (problem := folder_problem(path)) is not None:
        raise StorageError(problem)


def readable_by_others(path: Path) -> str | None:
    """Report unsafe Windows access to the database or its auxiliary files."""
    if (problem := folder_problem(path)) is not None:
        return problem
    for each in files(path):
        if (problem := _platform.access_problem(each)) is not None:
            return f"{problem}. Run kite memory repair"
    return None


def preflight(path: Path) -> None:
    """Refuse unsafe paths, misplaced XML and newer databases before any changes."""
    if _platform.windows():
        _uri(path)  # Refuse UNC storage before making a sidecar or changing access.
    if (taken := _taken(path)) is not None:
        raise taken
    if not exists(path):
        return
    if (legacy := _legacy_xml(path)) is not None:
        raise legacy
    try:
        with os.fdopen(open_regular(path), "rb") as handle:
            header = handle.read(100)
    except FileNotFoundError:
        return
    except OSError as error:
        raise StorageError(f"cannot check {path}: {error}") from error
    if header.startswith(_HEADER) and len(header) == 100:
        # The WAL can contain a later version. Check again on opening the connection.
        version = int.from_bytes(header[60:64], "big")
        if version > schema.SCHEMA_VERSION:
            raise _newer(path, version)


def _legacy_xml(path: Path) -> StorageError | None:
    """Suggest a rename for XML that repair could mistake for a damaged database."""
    try:
        if _platform.windows():
            start = _start(path, 512)
        else:
            with path.open("rb") as handle:
                start = handle.read(512)
    except OSError:
        return None
    body = start.removeprefix(codecs.BOM_UTF8).lstrip()
    if not body.startswith((b"<?xml", b"<codebook")) or b'"kite-policy/' not in body:
        return None
    renamed = (
        path.with_suffix(".xml")
        if path.suffix.lower() == ".xml"
        else path.with_name(f"{path.name}.xml")
    )
    folder, moved = sidecar_folder(path), sidecar_folder(renamed)
    also = f", and its folder {folder} to {moved}" if os.path.lexists(folder) else ""
    return StorageError(
        f"{path} holds a shared memory in the XML format of KITE 0.2. KITE moves such a "
        f"memory into a database only from a path that ends in .xml. Rename it to "
        f"{renamed}{also}, then give the new path to --memory or KITE_MEMORY"
    )


def is_sqlite(path: Path) -> bool:
    """Check the database signature without opening a SQLite connection."""
    return _start(path, len(_HEADER)) == _HEADER


def _taken(path: Path) -> StorageError | None:
    """Reject a name reserved by a neighboring SQLite database."""
    for suffix in AUXILIARY:
        if (stem := suffix_stem(path, suffix)) is None:
            continue
        owner = path.with_name(stem)
        try:
            if not is_sqlite(owner):
                continue
        except OSError:
            continue
        return StorageError(
            f"{path} is the name SQLite gives a file of the database {owner}, so SQLite would "
            "overwrite or remove it. Give the memory another name"
        )
    return None


def _busy_ms() -> int:
    deadline = read_deadline.get()
    if deadline is None:
        return BUSY_MS
    deadline.check()
    return min(BUSY_MS, math.ceil(1000 * deadline.remaining()))


def _configure(db: sqlite3.Connection, *, new: bool) -> None:
    # SQLite can silently ignore unsupported pragmas.
    for setting, value in (
        ("busy_timeout", _busy_ms()),
        ("foreign_keys", 1),
        ("secure_delete", 1),
        ("synchronous", 2),  # FULL
    ):
        db.execute(f"PRAGMA {setting}={value}")
        if db.execute(f"PRAGMA {setting}").fetchone() != (value,):
            raise StorageError(f"SQLite does not support the required {setting}={value}")
    if new and db.execute("PRAGMA journal_mode=WAL").fetchone() != ("wal",):
        raise StorageError("SQLite does not support WAL for this memory")


def _newer(path: Path, version: int) -> StorageError:
    return StorageError(
        f"{path} uses newer KITE schema version {version}. Upgrade KITE to open it."
    )


def _version(db: sqlite3.Connection, path: Path) -> int:
    header = db.execute("PRAGMA user_version").fetchone()[0]
    # Check the header first. A future version may also change the meta table.
    if header > schema.SCHEMA_VERSION:
        raise _newer(path, header)
    row = db.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()
    try:
        version = int(row[0]) if row else 0
    except (TypeError, ValueError):
        version = 0
    if version > schema.SCHEMA_VERSION:
        raise _newer(path, version)
    if version <= 0 or header != version:
        raise DamagedMemory(f"the memory file {path} has an unreadable schema version")
    return version


def invalid_data(error: sqlite3.OperationalError) -> bool:
    """Distinguish malformed fields or tables from temporary failures to read them."""
    return str(error).startswith(("no such table:", "no such column:", "Could not decode"))


def checked_row(cursor: sqlite3.Cursor | None, row: tuple) -> tuple:
    # SQLite permits blobs in TEXT columns even when integrity_check passes.
    if bytes in map(type, row):
        raise DamagedMemory("the memory database has binary data in a text field")
    return row


@contextmanager
def connection(
    path: Path,
    *,
    write: bool = False,
    new: bool = False,
    snapshot: bool = False,
    validate: Callable[[sqlite3.Connection, Path], None] | None = None,
) -> Iterator[sqlite3.Connection]:
    """Inspect a live WAL or immutable snapshot. Only a validator can authorize upgrades."""
    if sqlite3.sqlite_version_info < (3, 22, 0) or not hasattr(sqlite3.Connection, "backup"):
        raise StorageError("KITE needs SQLite 3.22 or newer with the backup API and read-only WAL")
    if not exists(path):
        raise FileNotFoundError(path)
    if not new:
        status = path.lstat()
        if (refusal := _taken(path) or _legacy_xml(path)) is not None:
            raise refusal
        if status.st_size < 100:  # SQLite's fixed database header
            raise DamagedMemory(f"the memory file {path} is not a database")
        if not write and not snapshot and os.name == "posix" and status.st_mode & 0o077:
            raise StorageError(f"{path} can be read by other users. Run kite memory repair")
        if not write and not snapshot and (problem := readable_by_others(path)) is not None:
            raise StorageError(problem)
    if write:
        exists(path, private=True)
    options = "mode=rw" if write else "mode=ro"
    if snapshot:
        options += "&immutable=1"
    try:
        with closing(
            sqlite3.connect(_uri(path) + "?" + options, uri=True, isolation_level=None)
        ) as db:
            db.row_factory = checked_row
            _configure(db, new=new)
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            version = 0 if new else _version(db, path)
            # WAL persists across connections. Never set the mode from a reader.
            # Immutable backups do not open journals.
            if not snapshot and db.execute("PRAGMA journal_mode").fetchone() != ("wal",):
                raise DamagedMemory(f"the memory file {path} is not in WAL mode")
            if new:
                schema.migrate(db, 0)
            elif not snapshot and (
                version < schema.SCHEMA_VERSION
                or (validate is not None and schema.has_dotted_ids(db))
            ):
                if validate is None:
                    if write:
                        raise StorageError(f"the memory file {path} requires a schema upgrade")
                elif write:
                    schema.migrate(db, version)
                    schema.migrate_note_ids(db)
                    validate(db, path)
                else:
                    db.close()
                    with connection(path, write=True, validate=validate) as upgrade:
                        upgrade.execute("COMMIT")
                    with connection(path) as upgraded:
                        yield upgraded
                    return
            try:
                yield db
            except BaseException:
                if write and _platform.windows():
                    # A traceback retaining a cursor can delay sqlite3_close_v2.
                    with suppress(sqlite3.Error):
                        db.rollback()
                raise
    except sqlite3.IntegrityError as error:
        raise StorageError(f"cannot update the memory file {path}: {error}") from error
    except sqlite3.OperationalError as error:
        if deadline := read_deadline.get():
            deadline.check()
        # Repair must never overwrite an inaccessible database.
        if not invalid_data(error):
            raise StorageError(f"cannot access the memory file {path}: {error}") from error
        raise DamagedMemory(f"the memory file {path} fails validation") from error
    except sqlite3.DatabaseError as error:
        raise DamagedMemory(f"the memory file {path} fails validation: {error}") from error
    except UnicodeDecodeError as error:
        # A damaged schema can make SQLite return a non-UTF-8 error message.
        raise DamagedMemory(
            f"the memory file {path} fails validation: its schema is not UTF-8 text"
        ) from error


def _uri(path: Path) -> str:
    try:
        if not _platform.windows():
            return path.as_uri()
        text = str(path)
        if text.startswith("\\\\?\\") and not text[4:].upper().startswith("UNC\\"):
            text = text[4:]
        if text.startswith(("\\\\", "//")):
            raise OSError(
                errno.EINVAL,
                "SQLite WAL cannot use a network share. Keep the memory on a local drive",
                text,
            )
        drive = PureWindowsPath(text).drive
        if not drive:
            return path.as_uri()
        return f"file:///{drive}" + quote(text[len(drive) :].replace("\\", "/"), safe="/")
    except OSError as error:
        raise StorageError(str(error)) from error


def integrity(db: sqlite3.Connection, path: Path) -> None:
    if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
        raise DamagedMemory(f"the memory file {path} failed SQLite integrity checks")
    if db.execute("PRAGMA foreign_key_check").fetchone():
        raise DamagedMemory(f"the memory file {path} has a broken reference")


def truncate(db: sqlite3.Connection, *, wait: bool = True) -> bool:
    """Return whether the WAL was truncated. A reader can delay the checkpoint."""
    if not wait:
        db.execute("PRAGMA busy_timeout=0")
    try:
        return db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone() == (0, 0, 0)
    finally:
        if not wait:
            db.execute(f"PRAGMA busy_timeout={_busy_ms()}")


def checkpoint(db: sqlite3.Connection) -> None:
    if not truncate(db):
        raise StorageError(
            "the memory was changed, but SQLite could not truncate its write-ahead log. "
            "Close other readers and run kite memory repair"
        )


def backup(db: sqlite3.Connection, staged: Path) -> None:
    """Back up a committed database into an empty private staging file."""
    if not exists(staged):
        raise StorageError(f"the staged file {staged} is missing")
    with closing(sqlite3.connect(staged, isolation_level=None)) as target:
        _configure(target, new=True)
        # SQLite backup retries BUSY and LOCKED beyond its own busy timeout.
        end = time.monotonic() + BUSY_MS / 1000

        def progress(status: int, remaining: int, total: int) -> None:
            if deadline := read_deadline.get():
                deadline.check()
            if (status & 0xFF) in (_BUSY, _LOCKED) and time.monotonic() >= end:
                raise StorageError(f"timed out waiting for the SQLite backup to {staged}")

        db.backup(target, progress=progress, sleep=0.01)
        checkpoint(target)
