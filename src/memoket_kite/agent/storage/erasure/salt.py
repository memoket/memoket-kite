"""Create and verify the salt for forgotten notes."""

from __future__ import annotations

import hashlib
import os
import stat
import xml.etree.ElementTree as ET
from pathlib import Path

from memoket_kite import _platform
from memoket_kite._durable import (
    check_managed_folder,
    fsync_directory,
    private_file,
    read_regular,
)
from memoket_kite.agent.storage.erasure.fingerprint import VERSION
from memoket_kite.agent.storage.notes.codebook import ensure_child
from memoket_kite.errors import StorageError

SALT_BYTES = 32
FINGERPRINTS = ("digest", "prints", "source-digest", "source-prints")


def salt_problem(root: ET.Element, salt: bytes | None, where: object) -> str | None:
    """Check that the salt matches the retained forget fingerprints."""
    gone = root.findall("forgotten/gone")
    if any(tombstone.get("v") != str(VERSION) for tombstone in gone):
        return (
            f"a forgotten note has fingerprints that are not version {VERSION}, "
            "which this version of KITE cannot match"
        )
    if salt is not None and len(salt) < SALT_BYTES:
        return f"the salt file {where} is damaged"
    if not fingerprinted(root):
        return None
    if salt is None:
        return (
            f"the salt file {where} is missing, and the forgotten notes hold fingerprints "
            "that only it can match"
        )
    key = root.find("forgotten").get("key")
    if key is None:
        return "the memory lacks the salt id for its forgotten notes"
    if key != salt_key(salt):
        return f"the salt file {where} is not the one the forgotten notes were fingerprinted with"
    return None


def fingerprinted(root: ET.Element) -> bool:
    """Whether any forgotten note of `root` keeps a fingerprint, of its text or its source."""
    return any(
        name in gone.attrib for gone in root.iterfind("forgotten/gone") for name in FINGERPRINTS
    )


def read_salt(path: Path) -> bytes | None:
    """The salt at `path`, or None when there is none; a link there is refused."""
    try:
        if _platform.windows():
            check_managed_folder(path.parent)
        status = os.lstat(path)
        if _platform.is_link(status) or status.st_nlink != 1 or not stat.S_ISREG(status.st_mode):
            raise StorageError(f"the salt file {path} is a link or not a regular file")
        return read_regular(path)
    except FileNotFoundError:
        return None
    except OSError as error:
        raise StorageError(f"cannot read the salt file {path}: {error}") from error


def salt_key(salt: bytes) -> str:
    return hashlib.sha256(salt).hexdigest()[:16]


def ensure_salt(root: ET.Element, path: Path, memory: Path) -> bytes:
    """A lost or swapped salt cannot match a forgotten note, so it must stop writes."""
    forgotten = ensure_child(root, "forgotten")
    salt = read_salt(path)
    problem = salt_problem(root, salt, path)
    if problem is not None:
        raise StorageError(
            f"{problem}. KITE writes nothing to {memory}; restore the memory file and its salt "
            "from one backup"
        )
    if salt is None:
        salt = _new_salt(path)
    else:
        try:
            private_file(path)
        except OSError as error:
            raise StorageError(f"cannot keep the salt file {path} private: {error}") from error
    forgotten.set("key", salt_key(salt))
    return salt


def _new_salt(path: Path) -> bytes:
    """Make the salt of a memory without fingerprints; a second writer reads the first's."""
    try:
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | _platform.BINARY
        descriptor = _platform.open_file(path, flags, 0o600)
    except FileExistsError:
        salt = read_salt(path)
        if salt is None or len(salt) < SALT_BYTES:
            raise StorageError(f"the salt file {path} is damaged; restore it from a backup")
        return salt
    except OSError as error:
        raise StorageError(f"cannot make the salt file {path}: {error}") from error
    salt = os.urandom(SALT_BYTES)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(salt)
            handle.flush()
            os.fsync(handle.fileno())
        fsync_directory(path.parent)
    except OSError as error:
        raise StorageError(f"cannot make the salt file {path}: {error}") from error
    return salt
