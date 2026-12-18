"""Writer locks, private staging and durable replacement for both memory stores."""

from __future__ import annotations

import errno
import json
import os
import re
import stat
import string
import sys
import threading
import unicodedata
import xml.etree.ElementTree as ET
from collections.abc import Callable, Collection, Container, Iterator
from contextlib import ExitStack, contextmanager, suppress
from pathlib import Path
from typing import BinaryIO

from memoket_kite import _platform
from memoket_kite.errors import StorageError

STAGING = "staging-"
STAGED = re.compile(r"staging-[a-z0-9_]{8}\.xml")

_LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789_"
_NO_FOLLOW = getattr(os, "O_NOFOLLOW", 0)
_FOLDER = getattr(os, "O_DIRECTORY", 0)
_NO_WAIT = getattr(os, "O_NONBLOCK", 0)  # opening a pipe in a file's place returns at once


class FolderNotFlushed(OSError):
    """The file was replaced, but the folder holding it could not be flushed to disk."""


class UnsafeLocation(OSError):
    """A managed folder or file is a link, a junction, or not the kind of entry KITE made."""


def sidecar_folder(path: Path) -> Path:
    """The folder beside `path` that holds its lock and staged writes."""
    return path.with_name(f"{path.name}.kite")


_PC_CASE_SENSITIVE = 11  # macOS pathconf constant
_ASCII_CASE = str.maketrans(string.ascii_letters, string.ascii_letters.swapcase())


def folds_case(folder: Path) -> bool:
    """Check whether the filesystem ignores case, assuming it matters if the probe fails."""
    folder = Path(os.path.abspath(folder))
    while not os.path.lexists(folder) and folder.parent != folder:
        folder = folder.parent
    if sys.platform == "darwin":
        with suppress(OSError, ValueError, OverflowError):
            return os.pathconf(folder, _PC_CASE_SENSITIVE) == 0
    names: list[str] = []
    with suppress(OSError):
        with os.scandir(folder) as entries:
            names = [entry.name for entry in entries]
    candidates = [folder / name for name in names]
    if folder.parent != folder:
        candidates.append(folder)
    for path in candidates:
        other = path.name.translate(_ASCII_CASE)
        if other == path.name:
            continue
        try:
            return os.path.samestat(os.lstat(path), os.lstat(path.with_name(other)))
        except FileNotFoundError:
            return False
        except OSError:
            continue
    return False


def _folded(name: str) -> str:
    return unicodedata.normalize("NFD", name).casefold()


def same_entry(left: Path, right: Path) -> bool:
    """Accept case and Unicode aliases only for the same directory entry."""
    if str(left) == str(right):
        return True
    if _folded(left.name) != _folded(right.name):
        return False
    try:
        return os.path.samestat(left.lstat(), right.lstat())
    except OSError:
        return False


def stored_name(path: Path) -> str:
    """Preserve an exact match even when other names link to the same file."""
    try:
        names = os.listdir(path.parent)
    except OSError:
        return path.name
    if path.name not in names:
        folded = _folded(path.name)
        for name in names:
            if _folded(name) == folded and same_entry(path, path.with_name(name)):
                return name
    return path.name


def disk_spelling(path: Path) -> Path:
    """Use the spelling on disk for each accessible path component."""
    result = Path(path.anchor)
    for part in path.parts[1:] if path.anchor else path.parts:
        result /= stored_name(result / part)
    return result


def same_folder(first: Path, second: Path, *, resolve_missing: bool = False) -> bool:
    """Compare directories, optionally resolving missing host paths through parent links."""
    try:
        if resolve_missing:
            if os.path.realpath(first) == os.path.realpath(second):
                return True
        elif first == second:
            return True
        return os.path.samefile(first, second)
    except (OSError, ValueError):
        return False


def suffix_stem(path: Path, suffix: str) -> str | None:
    """Strip a matching suffix using the directory's case rules. Reject empty stems."""
    stem, tail = path.name[: -len(suffix)], path.name[-len(suffix) :]
    if not stem or _folded(tail) != suffix:
        return None
    return stem if tail == suffix or folds_case(path.parent) else None


def writable_target(path: Path) -> Path:
    """Resolve links before replacement so all aliases share one writer lock."""
    try:
        os.lstat(path)
    except FileNotFoundError:
        return Path(os.path.realpath(path))
    return Path(os.path.realpath(path, strict=True))


def check_target(path: Path) -> None:
    """Accept only missing paths or regular files without links."""
    try:
        status = os.lstat(path)
    except FileNotFoundError:
        return
    if _platform.is_link(status):
        raise UnsafeLocation(errno.ELOOP, "is a link; write the file it leads to", str(path))
    if not stat.S_ISREG(status.st_mode):
        raise UnsafeLocation(errno.EINVAL, "is not a regular file", str(path))


def open_regular(path: Path, *, repair: bool = False, share_delete: bool = False) -> int:
    """Open a regular file for reading without following a symlink or junction."""
    descriptor = _platform.open_file(
        path,
        os.O_RDONLY | _NO_FOLLOW | _NO_WAIT | _platform.BINARY,
        repair=repair,
        share_delete=share_delete,
    )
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
    if _platform.is_link(status) or _platform.junction(path):
        raise UnsafeLocation(
            errno.ELOOP, "is a link or junction, not a folder KITE made", str(path)
        )
    if not stat.S_ISDIR(status.st_mode):
        raise UnsafeLocation(errno.ENOTDIR, "is not a folder", str(path))
    return status


def fsync_directory(path: Path) -> None:
    """Flush new directory entries on platforms with directory descriptors."""
    if _platform.windows():
        return
    descriptor = os.open(path, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def private_directory(path: Path, *, follow: bool = False) -> None:
    """Create or repair a private directory, flushing new entries to disk."""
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
    """Create and flush missing directories, enforcing ownership and group access."""
    missing = []
    directory = path
    while not os.path.lexists(directory):
        if directory.parent == directory:
            raise FileNotFoundError(errno.ENOENT, "the drive or share is not available", str(path))
        missing.append(directory)
        directory = directory.parent
    for directory in reversed(missing):
        try:
            _platform.mkdir(directory, mode & 0o700 if directory == path else mode)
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
    if _platform.windows():
        _set_windows_folder(path, mode, follow=follow)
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


def _set_windows_folder(path: Path, mode: int, *, follow: bool) -> None:
    """Apply inheritable owner-only access for private folders."""
    if mode & 0o077:
        return
    descriptor = _platform.open_folder(path, follow=follow, repair=True)
    try:
        if not stat.S_ISDIR(os.fstat(descriptor).st_mode):
            raise UnsafeLocation(errno.ENOTDIR, "is not a folder", str(path))
        if not _platform.owned(descriptor):
            raise UnsafeLocation(errno.EPERM, "belongs to another account", str(path))
        _platform.protect(descriptor, folder=True)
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
    """Verify POSIX mode and group. Windows checks the original handle in protect()."""
    if _platform.windows():
        return
    status = os.fstat(descriptor)
    if stat.S_IMODE(status.st_mode) & 0o777 != mode & 0o777:
        raise PermissionError(errno.EPERM, f"did not take the mode {mode & 0o777:o}", str(path))
    if group is not None and status.st_gid != group:
        raise PermissionError(errno.EPERM, f"did not take the group {group}", str(path))


_locks = threading.local()


@contextmanager
def exclusive_lock(
    path: Path,
    mode: int = 0o600,
    *,
    repair: bool = True,
    group: int | None = None,
    owners: Container[int] = (),
    wait: Callable[[], None] | None = None,
    reentrant: bool = False,
    read_only: bool = False,
) -> Iterator[None]:
    """A read-only lock requires an existing regular file and preserves its permissions."""
    with suppress(FileNotFoundError):
        if _platform.is_link(os.lstat(path)):
            raise UnsafeLocation(
                errno.ELOOP, "is a link or junction, not a lock KITE made", str(path)
            )
    if read_only:
        descriptor, writable = open_regular(path), False
    else:
        descriptor, writable = _platform.open_lock(path, mode, _NO_FOLLOW | _platform.BINARY)
    with os.fdopen(descriptor, "r+b" if writable else "rb") as lock:
        status = os.fstat(lock.fileno())
        if not stat.S_ISREG(status.st_mode):
            raise UnsafeLocation(errno.EINVAL, "is not a regular file", str(path))
        _check_owner(status, owners, path)
        if _platform.windows() and not mode & 0o077:
            # A hard link could make the writer block on its own receipt lock.
            if status.st_nlink != 1:
                raise UnsafeLocation(errno.EINVAL, "lock has another hard link", str(path))
            if not _platform.owned(lock.fileno()):
                raise UnsafeLocation(errno.EPERM, "belongs to another account", str(path))
        if not read_only and status.st_nlink == 1 and (repair or _owns(status)):
            shared = group if mode & 0o070 else None
            if shared is not None:
                _require_group(lock.fileno(), status, shared, path)
            change_mode(lock.fileno(), path, mode)
            _check_access(lock.fileno(), mode, shared, path)
        held = vars(_locks).setdefault("held", set())
        key = os.getpid(), status.st_dev, status.st_ino
        if key in held:
            yield
            return
        _platform.lock(lock.fileno(), wait=wait)
        if reentrant:
            held.add(key)
        try:
            yield
        finally:
            if reentrant:
                held.remove(key)
            _platform.unlock(lock.fileno())


def change_mode(descriptor: int, path: Path, mode: int) -> None:
    """Set permissions by descriptor, using the owner-only rule on Windows."""
    if not _platform.windows():
        os.fchmod(descriptor, mode)
    elif not mode & 0o077:
        _platform.protect(descriptor)


def _folder_status(folder: Path, follow: bool) -> os.stat_result:
    """Only user-selected directories may be symlinks."""
    if not follow:
        return check_managed_folder(folder)
    status = os.stat(folder)
    if not stat.S_ISDIR(status.st_mode):
        raise UnsafeLocation(errno.ENOTDIR, "is not a folder", str(folder))
    return status


@contextmanager
def _open_folder(
    folder: Path, expected: os.stat_result, *, follow: bool = False
) -> Iterator[int | None]:
    """Hold the expected folder open throughout cleanup."""
    if _platform.windows():
        pinned = _platform.open_folder(folder, follow=follow, pin=True)
        try:
            if not os.path.samestat(expected, os.fstat(pinned)):
                raise UnsafeLocation(errno.EINVAL, "folder changed during cleanup", str(folder))
            _same_folder(folder, expected, follow)
            yield None
        finally:
            os.close(pinned)
        return
    descriptor = os.open(folder, os.O_RDONLY | _FOLDER | (0 if follow else _NO_FOLLOW))
    try:
        if not os.path.samestat(expected, os.fstat(descriptor)):
            raise UnsafeLocation(errno.EINVAL, "folder changed during cleanup", str(folder))
        yield descriptor
    finally:
        os.close(descriptor)


def _same_folder(folder: Path, expected: os.stat_result, follow: bool) -> None:
    if not os.path.samestat(expected, _folder_status(folder, follow)):
        raise UnsafeLocation(errno.EINVAL, "folder changed during cleanup", str(folder))


def _windows_names(folder: Path, names: set[str], pattern: re.Pattern[str]) -> Iterator[str]:
    """Yield canonical names only if they refer to the same entries."""
    for name in names:
        if pattern.fullmatch(name):
            yield name
            continue
        # KITE writes lowercase names except for T and Z in UTC timestamps.
        canonical = re.sub(r"([0-9]{8})t([0-9]{6})z", r"\1T\2Z", _folded(name))
        if canonical in names or not pattern.fullmatch(canonical):
            continue
        # A Windows folder may be case-sensitive.
        with suppress(FileNotFoundError):
            if os.path.samestat(os.lstat(folder / name), os.lstat(folder / canonical)):
                yield canonical


@contextmanager
def _entries(
    folder: Path, pattern: re.Pattern[str], *, follow: bool = False
) -> Iterator[tuple[int | None, list[str], Callable[[], None] | None]]:
    """Yield the open folder, matching names and Windows identity check."""
    try:
        status = _folder_status(folder, follow)
    except FileNotFoundError:
        yield None, [], None
        return
    except OSError as error:
        raise StorageError(f"cannot list the folder {folder}: {error}") from error
    with ExitStack() as stack:
        try:
            descriptor = stack.enter_context(_open_folder(folder, status, follow=follow))
            with os.scandir(folder if descriptor is None else descriptor) as entries:
                if descriptor is None:
                    names = sorted(_windows_names(folder, {item.name for item in entries}, pattern))
                else:
                    names = sorted(item.name for item in entries if pattern.fullmatch(item.name))
        except OSError as error:
            raise StorageError(f"cannot list the folder {folder}: {error}") from error
        same = (lambda: _same_folder(folder, status, follow)) if _platform.windows() else None
        yield descriptor, names, same


def list_managed(
    folder: Path, pattern: re.Pattern[str] = STAGED, *, follow: bool = False
) -> list[str]:
    """List matching names in order. Only a missing directory counts as empty."""
    with _entries(folder, pattern, follow=follow) as (_, names, _):
        return names


def remove_managed(
    folder: Path,
    pattern: re.Pattern[str] = STAGED,
    *,
    keep: Collection[str] = (),
    reject_links: bool = False,
    follow: bool = False,
) -> list[str]:
    """Remove matching files except those in keep, flush the folder and return removed names."""
    with _entries(folder, pattern, follow=follow) as (descriptor, names, same):
        removed = [name for name in names if name not in keep]
        for name in removed:
            try:
                _remove_at(folder / name, descriptor, reject_links=reject_links, same=same)
            except OSError as error:
                raise StorageError(f"cannot remove {folder / name}: {error}") from error
        if removed and descriptor is not None:
            try:
                os.fsync(descriptor)
            except OSError as error:
                raise StorageError(f"cannot flush the folder {folder}: {error}") from error
        return removed


def remove_file(path: Path, *, follow: bool = False, reject_links: bool = False) -> None:
    """Remove one managed file without following links to its target."""
    try:
        _remove_file(path, follow=follow, reject_links=reject_links)
    except OSError as error:
        raise StorageError(f"cannot remove {path}: {error}") from error


def remove_staged(folder: Path) -> None:
    """Remove staged copies left in `folder` by a writer that was killed."""
    remove_managed(folder, STAGED)


def _remove_file(
    path: Path,
    folder: os.stat_result | None = None,
    *,
    follow: bool = False,
    reject_links: bool = False,
) -> None:
    with suppress(FileNotFoundError):
        expected = folder or _folder_status(path.parent, follow)
        with _open_folder(path.parent, expected, follow=follow) as descriptor:
            same = (
                (lambda: _same_folder(path.parent, expected, follow))
                if _platform.windows()
                else None
            )
            _remove_at(path, descriptor, reject_links=reject_links, same=same)


def _remove_at(
    path: Path,
    descriptor: int | None,
    *,
    reject_links: bool = False,
    same: Callable[[], None] | None = None,
) -> None:
    """Remove a file or link without following it."""
    try:
        status = os.lstat(path) if descriptor is None else os.lstat(path.name, dir_fd=descriptor)
    except FileNotFoundError:
        return
    link = _platform.is_link(status)
    if stat.S_ISDIR(status.st_mode) and not link:
        return  # KITE stages files, never folders
    if reject_links and (link or status.st_nlink != 1):
        raise UnsafeLocation(errno.EINVAL, "is a link or has more than one hard link", str(path))
    if same is not None:
        same()
    try:
        _unlink(path, status, descriptor)
    except FileNotFoundError:
        return
    except PermissionError:
        if _platform.windows() or link or status.st_nlink != 1 or not _platform.read_only(status):
            raise
        os.chmod(path, stat.S_IREAD | stat.S_IWRITE)
        _unlink(path, status, descriptor)


def _unlink(path: Path, status: os.stat_result, descriptor: int | None) -> None:
    if descriptor is not None:
        os.unlink(path.name, dir_fd=descriptor)
    else:
        _platform.unlink(path, status, ours=True)


def stage(folder: Path, data: bytes) -> Path:
    """A new copy of `data` in the managed `folder` that only this account can read, flushed.

    Its name matches `STAGED`, so if the caller is killed before it moves the
    copy into place, `remove_staged` removes it. Any error removes the copy.
    """
    status = check_managed_folder(folder)
    descriptor, staged = _new_staged(folder, private=True)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
    except BaseException:
        with suppress(OSError):
            _remove_file(staged, status)
        raise
    return staged


def place(staged: Path, target: Path, *, keep: bool = False) -> None:
    """Publish a staged copy atomically and flush its parent directory."""
    status = check_managed_folder(staged.parent)
    try:
        with suppress(FileNotFoundError):
            if _platform.is_link(os.lstat(target)):
                raise UnsafeLocation(errno.ELOOP, "is a link or junction", str(target))
        replace_file(staged, target, ours=True)
    finally:
        if not keep:
            with suppress(OSError):
                _remove_file(staged, status)
    fsync_directory(target.parent)


def private_file(path: Path, mode: int = 0o600, *, expected: os.stat_result | None = None) -> bool:
    """Protect the open file and report whether its permissions changed."""
    status = os.lstat(path)
    if _platform.is_link(status) or not stat.S_ISREG(status.st_mode) or status.st_nlink != 1:
        raise UnsafeLocation(errno.EINVAL, "is not a file KITE made", str(path))
    if expected is not None and not os.path.samestat(expected, status):
        raise UnsafeLocation(errno.EINVAL, "file changed during publication", str(path))
    if not _platform.windows() and stat.S_IMODE(status.st_mode) == mode:
        return False
    descriptor = open_regular(path, repair=True)
    try:
        opened = os.fstat(descriptor)
        if opened.st_nlink != 1 or not os.path.samestat(status, opened):
            raise UnsafeLocation(errno.EINVAL, "is not a file KITE made", str(path))
        if _platform.windows():
            return _platform.protect(descriptor)
        change_mode(descriptor, path, mode)
    finally:
        os.close(descriptor)
    return True


def read_regular(path: Path) -> bytes:
    """Read a checked file, rejecting swapped links on Windows."""
    if not _platform.windows():
        return path.read_bytes()
    with os.fdopen(open_regular(path), "rb") as handle:
        return handle.read()


def check_files(expected: dict[Path, os.stat_result | None]) -> None:
    """Verify each file or absence against the publication plan."""
    for path, before in expected.items():
        current = _platform.file_status(path)
        if before is current:
            continue
        if (
            before is None
            or current is None
            or not _platform.same_file(before, current)
            or _platform.is_link(current)
            or before.st_size != current.st_size
            or before.st_mtime_ns != current.st_mtime_ns
        ):
            raise StorageError(f"{path} changed during publication. Try again")


def _recovery_name(sidecar: Path, prefix: str, suffix: str) -> Path:
    letters = "".join(_LETTERS[b % len(_LETTERS)] for b in os.urandom(8))
    return sidecar / f"{prefix}-{letters}.{suffix}"


@contextmanager
def retire_for_replace(
    paths: Collection[Path],
    sidecar: Path,
    expected: dict[Path, os.stat_result | None],
    target: Path,
    replacement: Path,
) -> Iterator[None]:
    """Record displaced originals before publication and restore them on failure."""
    if not paths:
        yield
        return

    plan = {path: _recovery_name(sidecar, "displaced", "bak") for path in paths}
    record = _recovery_name(sidecar, "recovery", "json")
    new = expected[replacement]
    assert new is not None
    data = json.dumps(
        {
            "database": str(target),
            "replacement": {"volume": new.st_dev, "file_id": new.st_ino},
            "originals": {temporary.name: str(path) for path, temporary in plan.items()},
        }
    )
    staged = stage(sidecar, data.encode("utf-8"))
    try:
        _platform.rename(staged, record)
    finally:
        remove_file(staged)
    moved = {}
    try:
        for path, temporary in plan.items():
            check_files(expected)
            original = expected[path]
            if original is None:
                raise StorageError(f"{path} went away during publication")
            private_file(path, expected=original)
            _platform.rename(path, temporary, before_attempt=lambda: check_files(expected))
            moved[path] = (temporary, original)
            expected[path] = None
        yield
    except BaseException:
        failures = []
        for path, (temporary, original) in reversed(moved.items()):
            try:
                _platform.rename(
                    temporary,
                    path,
                    before_attempt=lambda t=temporary, o=original: check_files({t: o}),
                )
            except (OSError, StorageError) as error:
                failures.append(f"restore {temporary} to {path} ({error})")
        if failures:
            raise StorageError("Before running KITE again, " + ", ".join(failures)) from None
        remove_file(record, reject_links=True)
        raise

    # Leave the record for inspection if post-commit cleanup fails.
    published = record.with_name(record.name.replace("recovery-", "published-"))
    with suppress(OSError, StorageError):
        _platform.rename(record, published)
        for temporary, original in moved.values():
            check_files({temporary: original})
            remove_file(temporary, reject_links=True)
        remove_file(published, reject_links=True)


def _new_staged(folder: Path, *, private: bool = False) -> tuple[int, Path]:
    """Create an empty staging file with optional private Windows permissions."""
    flags = os.O_RDWR | os.O_CREAT | os.O_EXCL | _NO_FOLLOW | _platform.BINARY
    opener = _platform.open_file if private else os.open
    for _ in range(100):
        letters = "".join(_LETTERS[byte % len(_LETTERS)] for byte in os.urandom(8))
        path = folder / f"{STAGING}{letters}.xml"
        try:
            return opener(path, flags, 0o600), path
        except FileExistsError:
            continue
    raise FileExistsError(errno.EEXIST, "found no free name for a staged copy", str(folder))


def replace_bytes(
    target: Path,
    data: bytes,
    *,
    staging: Path,
    check: Callable[[Path], object],
    mode: int = 0o600,
    group: int | None = None,
) -> None:
    """Publish bytes with private permissions unless restoring the original mode."""
    _replace_staged(target, lambda handle: handle.write(data), staging, check, mode, group)


def replace_durably(
    target: Path,
    tree: ET.ElementTree,
    *,
    staging: Path,
    check: Callable[[Path], object],
    mode: int | None = None,
    group: int | None = None,
) -> None:
    """Validate and flush staged XML with the target permissions before replacement.

    FolderNotFlushed means the replacement succeeded but the directory flush failed.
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
        if _platform.windows() and _platform.read_only(os.lstat(target)):
            raise PermissionError(errno.EACCES, "is read-only", str(target))
    status = check_managed_folder(staging)
    descriptor, temporary = _new_staged(
        staging, private=_platform.windows() and mode is not None and not mode & 0o077
    )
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
        _platform.replace(temporary, target)
    finally:
        with suppress(OSError):
            _remove_file(temporary, status)
    try:
        fsync_directory(target.parent)
    except OSError as error:
        raise FolderNotFlushed(str(error)) from error


def replace_file(
    source: Path,
    target: Path,
    *,
    ours: bool = False,
    before_attempt: Callable[[], None] | None = None,
) -> None:
    """Replace a staged file. Only KITE's own targets may lose read-only."""
    with _platform.removing(target, ours=ours):
        if before_attempt is None:
            _platform.replace(source, target)
        else:
            _platform.replace(source, target, before_attempt=before_attempt)


def remove_own_file(path: Path) -> None:
    """Remove a verified KITE file outside the sidecar, such as an unedited skill."""
    if _platform.windows():
        _remove_at(path, None, reject_links=True)
    else:
        os.unlink(path)
