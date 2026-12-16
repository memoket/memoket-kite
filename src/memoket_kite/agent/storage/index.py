"""Read and replace private JSON indexes under a per-file writer lock."""

from __future__ import annotations

import json
import os
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from memoket_kite._durable import (
    FolderNotFlushed,
    UnsafeLocation,
    check_target,
    exclusive_lock,
    open_regular,
    private_directory,
    replace_bytes,
)
from memoket_kite.errors import StorageError

_LIMIT = 4 << 20


class IndexNotFlushed(StorageError):
    """The replacement is visible but its directory entry may not be durable."""


def _unique(pairs: list[tuple[str, object]]) -> dict:
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate field")
    return result


def _check_size(path: Path, size: int) -> None:
    if size > _LIMIT:
        raise StorageError(f"{path} is damaged. It exceeds the limit of {_LIMIT:,} bytes.")


def read_index(home: Path, key: str) -> list[dict]:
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
                _check_size(path, status.st_size)
                data = handle.read(_LIMIT + 1)
                break
        else:
            raise ValueError
        _check_size(path, len(data))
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
def locked_index(home: Path, key: str) -> Iterator[None]:
    try:
        private_directory(home)
        with exclusive_lock(home / f"{key}.json.lock"):
            yield
    except OSError as error:
        raise StorageError(f"cannot update {home / key}.json") from error


def write_index(home: Path, key: str, rows: list[dict], *, compact: bool = False) -> None:
    """Replace the index while holding its lock."""
    path = home / f"{key}.json"
    data = (json.dumps({"version": 1, key: rows}, indent=None if compact else 2) + "\n").encode()
    if len(data) > _LIMIT:
        raise StorageError(f"{path} would exceed {_LIMIT:,} bytes")
    try:
        replace_bytes(path, data, staging=home, check=lambda _: None)
    except FolderNotFlushed as error:
        raise IndexNotFlushed(f"replaced {path} but could not flush its folder") from error
    except OSError as error:
        raise StorageError(f"could not write {path}") from error
