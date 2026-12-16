"""Writer locks and durable replacement shared by KITE's two memory stores.

The conversation memory (`memoket_kite.storage`) and the shared agent memory
(`memoket_kite.agent.storage.store`) keep a sidecar folder beside each memory file,
named after the full filename plus `.kite`. It holds the writer lock and the
staged copy of each write, so a writer that is killed leaves its copy there,
where the next write removes it, rather than beside the user's file.

Everything here is checked before it is used. A managed folder or lock that
is a symbolic link or a junction is refused, and so is one that belongs to an
account other than this one or one the caller trusts, since that account could
change what the folder holds. A folder that another account keeps is used
only when it lets no more accounts change it than the caller asks for, and
one open to a group only when that is the caller's group. Folder and lock
permissions change through an open descriptor, so a link put in their place
cannot pass a change on to another file, and every change of mode or group is
checked before the write goes on.
Cleanup lists a folder with `os.scandir`, removes only entries whose whole name
matches a pattern KITE creates, flushes the folder after removing any, and
raises `StorageError` when the folder cannot be listed or flushed or an entry
cannot be removed.
"""

from __future__ import annotations

import errno
import os
import re
import stat
import sys
import time
import xml.etree.ElementTree as ET
from collections.abc import Callable, Collection, Container, Iterator
from contextlib import contextmanager, suppress
from pathlib import Path
from typing import BinaryIO

from memoket_kite.errors import StorageError

STAGING = "staging-"
STAGED = re.compile(r"staging-[a-z0-9_]{8}\.xml")
"""The whole name of a staged copy, as this module and earlier versions create it."""

_LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789_"
_NO_FOLLOW = getattr(os, "O_NOFOLLOW", 0)
_FOLDER = getattr(os, "O_DIRECTORY", 0)
_BINARY = getattr(os, "O_BINARY", 0) | getattr(os, "O_NOINHERIT", 0)
_NO_WAIT = getattr(os, "O_NONBLOCK", 0)  # opening a pipe in a file's place returns at once
_NAME_SURROGATE = 0x20000000  # Windows reparse tags that redirect a name: links and junctions
_SHARING = (5, 32)  # ERROR_ACCESS_DENIED and ERROR_SHARING_VIOLATION
_REPLACE_PAUSES = (0.01, 0.02, 0.05, 0.1, 0.2, 0.4)  # seconds, about 0.8 in all


class FolderNotFlushed(OSError):
    """The file was replaced, but the folder holding it could not be flushed to disk."""


class UnsafeLocation(OSError):
    """A managed folder or file is a link, a junction, or not the kind of entry KITE made."""


def _windows() -> bool:
    return sys.platform == "win32"


def sidecar_folder(path: Path) -> Path:
    """The folder beside `path` that holds its lock and staged writes."""
    return path.with_name(f"{path.name}.kite")


def is_link(status: os.stat_result) -> bool:
    """Whether an `os.lstat` result is a symbolic link or a Windows junction."""
    return stat.S_ISLNK(status.st_mode) or bool(
        getattr(status, "st_reparse_tag", 0) & _NAME_SURROGATE
    )


def writable_target(path: Path) -> Path:
    """The file a write to `path` replaces, with every link and `..` in `path` resolved.

    Replacing a link itself would leave the file it leads to behind, so each
    name would grow its own memory. A `..` is resolved after the folder before
    it, as the file system does, so a path through a folder link names the file
    that was read. Resolved, every name for one file shares one sidecar folder
    and one lock. A link that leads nowhere raises `OSError`.
    """
    try:
        os.lstat(path)
    except FileNotFoundError:
        return Path(os.path.realpath(path))
    return Path(os.path.realpath(path, strict=True))


def check_target(path: Path) -> None:
    """Refuse a file to be replaced that is a link, a junction or not a regular file.

    A missing `path` passes. Raises `UnsafeLocation`; a link is written at the
    file it leads to, found with `writable_target`.
    """
    try:
        status = os.lstat(path)
    except FileNotFoundError:
        return
    if is_link(status):
        raise UnsafeLocation(errno.ELOOP, "is a link; write the file it leads to", str(path))
    if not stat.S_ISREG(status.st_mode):
        raise UnsafeLocation(errno.EINVAL, "is not a regular file", str(path))


def open_regular(path: Path) -> int:
    """A descriptor for reading the regular file `path`, opened without following a link.

    Raises `FileNotFoundError` when there is no such file, `UnsafeLocation`
    when it is not a regular file, and `OSError` when it is a link or cannot
    be opened. Where links cannot be refused on open, check `path` with
    `check_target` first.
    """
    descriptor = os.open(path, os.O_RDONLY | _NO_FOLLOW | _NO_WAIT | _BINARY)
    try:
        if not stat.S_ISREG(os.fstat(descriptor).st_mode):
            raise UnsafeLocation(errno.EINVAL, "is not a regular file", str(path))
    except BaseException:
        os.close(descriptor)
        raise
    return descriptor


def check_managed_folder(path: Path) -> os.stat_result:
    """The `os.lstat` status of the managed folder `path`.

    Raises `UnsafeLocation` if `path` is a link, a junction or not a folder,
    and `OSError` if it cannot be read.
    """
    status = os.lstat(path)
    if is_link(status):
        raise UnsafeLocation(
            errno.ELOOP, "is a link or junction, not a folder KITE made", str(path)
        )
    if not stat.S_ISDIR(status.st_mode):
        raise UnsafeLocation(errno.ENOTDIR, "is not a folder", str(path))
    return status


def fsync_directory(path: Path) -> None:
    """Flush new directory entries on platforms with directory descriptors."""
    if _windows():
        return
    descriptor = os.open(path, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def private_directory(path: Path, *, follow: bool = False) -> None:
    """Set the managed directory to 0700 and flush new directories into their parents.

    `follow` lets `path` be a link to a folder, whose target is set instead,
    as for a folder of the person's that KITE keeps files in.
    """
    managed_directory(path, 0o700, repair=True, follow=follow)


def managed_directory(
    path: Path,
    mode: int,
    *,
    repair: bool,
    group: int | None = None,
    follow: bool = False,
    owners: Container[int] = (),
) -> None:
    """Create `path` and its missing parents with `mode`, flushing each into its parent.

    `path` itself must be a real folder, not a link or a junction, unless
    `follow` is set, and must belong to this account or one of `owners`.
    `repair` also sets `mode` on an existing `path`, which fails on a folder
    another account owns. Without it, an existing folder keeps its mode unless
    this account owns it, and one another account keeps is refused with
    `UnsafeLocation` if it lets accounts that `mode` leaves out change it, or
    a group other than `group`. A folder that `mode` opens to its group keeps the
    set-group-ID bit it inherited and takes `group`; if this account cannot
    give it `group`, `PermissionError` is raised and the folder stays closed
    to its group. A new `path` is made open to this account only until then,
    so the lock and staged copies made in it belong to `group`.
    """
    missing = []
    directory = path
    while not os.path.lexists(directory):
        missing.append(directory)
        directory = directory.parent
    for directory in reversed(missing):
        try:
            directory.mkdir(mode=mode & 0o700 if directory == path else mode)
        except FileExistsError:
            continue
        fsync_directory(directory.parent)
    _set_folder(path, mode, repair=repair, group=group, follow=follow, owners=owners)


def _set_folder(
    path: Path,
    mode: int,
    *,
    repair: bool,
    group: int | None,
    follow: bool,
    owners: Container[int],
) -> None:
    if not follow:
        check_managed_folder(path)
    if _windows():  # no folder descriptors; chmod sets only the read-only flag there
        os.chmod(path, mode)
        return
    descriptor = os.open(path, os.O_RDONLY | _FOLDER | (0 if follow else _NO_FOLLOW))
    try:
        status = os.fstat(descriptor)
        if not stat.S_ISDIR(status.st_mode):
            raise UnsafeLocation(errno.ENOTDIR, "is not a folder", str(path))
        _check_owner(status, owners, path)
        if not (repair or _owns(status)):
            _check_not_wider(status, mode, group, path)
            return
        shared = group if mode & 0o070 else None
        if mode & 0o070:
            _require_group(descriptor, status, shared, path)
            mode |= os.fstat(descriptor).st_mode & stat.S_ISGID
        if repair or stat.S_IMODE(status.st_mode) != mode:
            os.fchmod(descriptor, mode)  # mkdir's mode passes through the umask
        _check_access(descriptor, mode, shared, path)
    finally:
        os.close(descriptor)


def _owns(status: os.stat_result) -> bool:
    """Whether this account owns the entry; true where accounts have no numeric id."""
    getuid = getattr(os, "getuid", None)
    return getuid is None or status.st_uid == getuid()


def _check_owner(status: os.stat_result, owners: Container[int], path: Path) -> None:
    """Refuse an entry that belongs to neither this account nor one of `owners`."""
    if not (_owns(status) or status.st_uid in owners):
        raise UnsafeLocation(
            errno.EPERM, f"belongs to another account (user {status.st_uid})", str(path)
        )


def _check_not_wider(status: os.stat_result, mode: int, group: int | None, path: Path) -> None:
    """Refuse a folder another account keeps that lets more accounts change it than `mode`.

    Write permission on a folder lets an account replace what it holds, so a
    folder that gives it to accounts `mode` leaves out, or to a group other
    than `group`, could have its lock or staged copies swapped.
    """
    granted = stat.S_IMODE(status.st_mode)
    other_group = group is not None and granted & 0o020 and status.st_gid != group
    if granted & 0o022 & ~mode or other_group:
        raise UnsafeLocation(
            errno.EPERM,
            f"lets more accounts change it (mode {granted & 0o777:o}, group {status.st_gid}) "
            "than the memory file does",
            str(path),
        )


def _give_group(descriptor: int, status: os.stat_result, group: int | None) -> bool:
    """Give an open entry `group` if it has another; whether it ends up with `group`."""
    fchown = getattr(os, "fchown", None)
    if group is None or status.st_gid == group or fchown is None:
        return True
    try:
        fchown(descriptor, -1, group)
    except OSError:
        return False
    return True


def _require_group(descriptor: int, status: os.stat_result, group: int | None, path: Path) -> None:
    """Give an open entry `group`, raising `PermissionError` if this account cannot."""
    if not _give_group(descriptor, status, group):
        raise PermissionError(errno.EPERM, f"cannot be given the group {group}", str(path))


def _check_access(descriptor: int, mode: int, group: int | None, path: Path) -> None:
    """Raise `PermissionError` unless an open entry has the permissions of `mode` and `group`.

    Windows keeps no such permissions, so nothing is checked there.
    """
    if _windows():
        return
    status = os.fstat(descriptor)
    if stat.S_IMODE(status.st_mode) & 0o777 != mode & 0o777:
        raise PermissionError(errno.EPERM, f"did not take the mode {mode & 0o777:o}", str(path))
    if group is not None and status.st_gid != group:
        raise PermissionError(errno.EPERM, f"did not take the group {group}", str(path))


def set_lock(descriptor: int, *, acquire: bool) -> None:
    """Take or release the exclusive lock on an open lock file."""
    if _windows():
        import msvcrt

        # LK_LOCK retries for up to 10 seconds. Both operations target byte zero.
        os.lseek(descriptor, 0, os.SEEK_SET)
        msvcrt.locking(descriptor, msvcrt.LK_LOCK if acquire else msvcrt.LK_UNLCK, 1)
    else:
        import fcntl

        fcntl.flock(descriptor, fcntl.LOCK_EX if acquire else fcntl.LOCK_UN)


@contextmanager
def exclusive_lock(
    path: Path,
    mode: int = 0o600,
    *,
    repair: bool = True,
    group: int | None = None,
    owners: Container[int] = (),
) -> Iterator[None]:
    """Hold the exclusive lock on the lock file `path`, created with `mode` if missing.

    A lock that is a link, a junction or not a regular file, or that belongs
    to neither this account nor one of `owners`, is refused with
    `UnsafeLocation`. `repair` sets `mode` on an existing lock file too;
    without it, only a lock file this account owns is set. A lock with more
    than one name keeps its mode, since another name may be someone's file.
    When `mode` opens the lock to its group, it is given `group`, and
    `PermissionError` is raised if this account cannot give it. Opening,
    setting or locking the file raises `OSError` before the body runs.
    """
    with suppress(FileNotFoundError):
        if is_link(os.lstat(path)):
            raise UnsafeLocation(
                errno.ELOOP, "is a link or junction, not a lock KITE made", str(path)
            )
    descriptor = os.open(path, os.O_RDWR | os.O_CREAT | _NO_FOLLOW | _BINARY, mode & 0o600)
    with os.fdopen(descriptor, "r+b") as lock:
        status = os.fstat(lock.fileno())
        if not stat.S_ISREG(status.st_mode):
            raise UnsafeLocation(errno.EINVAL, "is not a regular file", str(path))
        _check_owner(status, owners, path)
        if status.st_nlink == 1 and (repair or _owns(status)):
            shared = group if mode & 0o070 else None
            if shared is not None:
                _require_group(lock.fileno(), status, shared, path)
            change_mode(lock.fileno(), path, mode)
            _check_access(lock.fileno(), mode, shared, path)
        set_lock(lock.fileno(), acquire=True)
        try:
            yield
        finally:
            set_lock(lock.fileno(), acquire=False)


def change_mode(descriptor: int, path: Path, mode: int) -> None:
    """Set `mode` on the open file `path` through its descriptor where the platform allows."""
    if _windows():  # the path was checked; chmod sets only the read-only flag there
        os.chmod(path, mode)
    else:
        os.fchmod(descriptor, mode)


def list_managed(folder: Path, pattern: re.Pattern[str] = STAGED) -> list[str]:
    """The names in the managed `folder` that `pattern` matches in full, sorted.

    A folder that does not exist holds nothing. One that is a link or cannot
    be listed raises `StorageError`, a listing that fails because the folder
    went away included, so a caller never takes a failed listing for an
    empty folder.
    """
    try:
        check_managed_folder(folder)
    except FileNotFoundError:
        return []
    except OSError as error:
        raise StorageError(f"cannot list the folder {folder}: {error}") from error
    try:
        with os.scandir(folder) as entries:
            return sorted(entry.name for entry in entries if pattern.fullmatch(entry.name))
    except OSError as error:
        raise StorageError(f"cannot list the folder {folder}: {error}") from error


def remove_managed(
    folder: Path, pattern: re.Pattern[str] = STAGED, *, keep: Collection[str] = ()
) -> list[str]:
    """Remove the files in the managed `folder` whose whole name `pattern` matches.

    Names in `keep` stay, and so does anything else in the folder, including a
    folder with such a name. On Windows, a read-only file is made writable
    before it is removed. After a removal the folder is flushed, so the removal
    lasts through a crash. A failure raises `StorageError`, so a caller stops
    before it commits. Returns the names removed.
    """
    removed = [name for name in list_managed(folder, pattern) if name not in keep]
    for name in removed:
        remove_file(folder / name)
    if removed:
        try:
            fsync_directory(folder)
        except OSError as error:
            raise StorageError(f"cannot flush the folder {folder}: {error}") from error
    return removed


def remove_file(path: Path) -> None:
    """Remove the file KITE made at `path`, if any; a folder there is left alone.

    A link at `path` is removed itself, never the file it leads to. A failure
    raises `StorageError`.
    """
    try:
        _remove_file(path)
    except OSError as error:
        raise StorageError(f"cannot remove {path}: {error}") from error


def remove_staged(folder: Path) -> None:
    """Remove staged copies left in `folder` by a writer that was killed."""
    remove_managed(folder, STAGED)


def _remove_file(path: Path) -> None:
    try:
        status = os.lstat(path)
    except FileNotFoundError:
        return
    if stat.S_ISDIR(status.st_mode):
        return  # KITE stages files, never folders
    try:
        _unlink(path, status)
    except FileNotFoundError:
        return
    except PermissionError:
        if is_link(status) or not _read_only(status):
            raise
        os.chmod(path, stat.S_IREAD | stat.S_IWRITE)
        _unlink(path, status)


def _unlink(path: Path, status: os.stat_result) -> None:
    """`os.unlink`, retried on Windows while another process holds `path` open.

    Backup and indexing tools open files briefly without sharing their removal.
    A read-only file is refused at once, so the caller can make it writable.
    """
    for pause in (*_REPLACE_PAUSES, None):
        try:
            os.unlink(path)
            return
        except PermissionError as error:
            code = getattr(error, "winerror", None)
            held = code == _SHARING[1] or (code == _SHARING[0] and not _read_only(status))
            if pause is None or not _windows() or not held:
                raise
        time.sleep(pause)


def _read_only(status: os.stat_result) -> bool:
    """Whether Windows marks the entry read-only, which blocks removing or replacing it."""
    return bool(getattr(status, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_READONLY)


def stage(folder: Path, data: bytes) -> Path:
    """A new copy of `data` in the managed `folder` that only this account can read, flushed.

    Its name matches `STAGED`, so if the caller is killed before it moves the
    copy into place, `remove_staged` removes it. Any error removes the copy.
    """
    check_managed_folder(folder)
    descriptor, staged = _new_staged(folder)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
    except BaseException:
        with suppress(OSError):
            _remove_file(staged)
        raise
    return staged


def place(staged: Path, target: Path, *, keep: bool = False) -> None:
    """Move the copy `staged` to `target` in one step, then flush the folder holding `target`.

    A `target` that is a link or a junction is refused. On Windows, a replace
    that another process's open handle blocks is retried for about a second.
    The staged copy is removed in every case, unless `keep` is set: then a copy
    that could not be moved stays where it is, for the caller to move again.
    """
    try:
        with suppress(FileNotFoundError):
            if is_link(os.lstat(target)):
                raise UnsafeLocation(errno.ELOOP, "is a link or junction", str(target))
        _replace(staged, target)
    finally:
        if not keep:
            with suppress(OSError):
                _remove_file(staged)  # gone already after a successful replace
    fsync_directory(target.parent)


def private_file(path: Path, mode: int = 0o600) -> bool:
    """Set `mode` on the file KITE made at `path`; whether it changed anything.

    A link, a junction or anything but a regular file is refused with
    `UnsafeLocation`, and the mode changes through an open descriptor, so a
    link put in its place cannot pass the change on to another file. On
    Windows, where modes set only the read-only flag, nothing changes.
    """
    status = os.lstat(path)
    if is_link(status) or not stat.S_ISREG(status.st_mode):
        raise UnsafeLocation(errno.EINVAL, "is not a file KITE made", str(path))
    if _windows() or stat.S_IMODE(status.st_mode) == mode:
        return False
    descriptor = open_regular(path)
    try:
        change_mode(descriptor, path, mode)
    finally:
        os.close(descriptor)
    return True


def _new_staged(folder: Path) -> tuple[int, Path]:
    """Create an empty staged copy in `folder` that only this account can read."""
    flags = os.O_RDWR | os.O_CREAT | os.O_EXCL | _NO_FOLLOW | _BINARY
    for _ in range(100):
        letters = "".join(_LETTERS[byte % len(_LETTERS)] for byte in os.urandom(8))
        path = folder / f"{STAGING}{letters}.xml"
        try:
            return os.open(path, flags, 0o600), path
        except FileExistsError:
            continue
    raise FileExistsError(errno.EEXIST, "found no free name for a staged copy", str(folder))


def replace_bytes(
    target: Path, data: bytes, *, staging: Path, check: Callable[[Path], object]
) -> None:
    """`replace_durably` for a file whose bytes the caller already holds."""
    _replace_staged(target, lambda handle: handle.write(data), staging, check, None, None)


def replace_durably(
    target: Path,
    tree: ET.ElementTree,
    *,
    staging: Path,
    check: Callable[[Path], object],
    mode: int | None = None,
    group: int | None = None,
) -> None:
    """Replace `target` with `tree`, written and flushed in `staging` and passed by `check`.

    Until the replace, `target` is unchanged and any error propagates: `OSError`
    from the file system or whatever `check` raises. A `target` that is a link
    or not a regular file is refused; pass a link through `writable_target`
    first. `mode`, when given, is set on the staged copy before it is flushed.
    When `mode` gives the group other access than everyone else, the staged
    copy is also given `group`. Both changes must succeed and are checked
    before the replace, so a failure raises `PermissionError` with `target`
    unchanged. On Windows, a read-only `target` is refused before anything is
    staged, and a replace that another process's open handle blocks is retried
    for about a second. The staged copy is removed in every case.
    `FolderNotFlushed` means `target` was replaced but the folder holding it
    could not be flushed.
    """

    def write(handle: BinaryIO) -> None:
        tree.write(handle, encoding="utf-8", xml_declaration=True)

    _replace_staged(target, write, staging, check, mode, group)


def _replace_staged(
    target: Path,
    write: Callable[[BinaryIO], object],
    staging: Path,
    check: Callable[[Path], object],
    mode: int | None,
    group: int | None,
) -> None:
    check_target(target)
    with suppress(FileNotFoundError):
        if _windows() and _read_only(os.lstat(target)):
            raise PermissionError(errno.EACCES, "is read-only", str(target))
    check_managed_folder(staging)
    descriptor, temporary = _new_staged(staging)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            shared = group if mode is not None and (mode >> 3) & 0o7 != mode & 0o7 else None
            if shared is not None:
                _require_group(handle.fileno(), os.fstat(handle.fileno()), shared, temporary)
            write(handle)
            handle.flush()
            if mode is not None:
                change_mode(handle.fileno(), temporary, mode)
            os.fsync(handle.fileno())
            if mode is not None:
                _check_access(handle.fileno(), mode, shared, temporary)
        check(temporary)
        _replace(temporary, target)
    finally:
        with suppress(OSError):
            _remove_file(temporary)  # gone already after a successful replace
    try:
        fsync_directory(target.parent)
    except OSError as error:
        raise FolderNotFlushed(str(error)) from error


def _replace(source: Path, target: Path) -> None:
    """`os.replace`, retried on Windows while another process holds `target` open."""
    for pause in (*_REPLACE_PAUSES, None):
        try:
            os.replace(source, target)
            return
        except PermissionError as error:
            if pause is None or not _windows() or getattr(error, "winerror", None) not in _SHARING:
                raise
        time.sleep(pause)
