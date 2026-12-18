"""Recover the file paired with a committed SQLite transaction."""

from __future__ import annotations

import json
import os
import re
import secrets
import sqlite3
from collections.abc import Iterator
from contextlib import closing, contextmanager, suppress
from dataclasses import asdict, dataclass
from pathlib import Path

from memoket_kite._durable import (
    check_target,
    fsync_directory,
    open_regular,
    place,
    remove_file,
    replace_bytes,
    replace_file,
    sidecar_folder,
    stage,
)
from memoket_kite.agent.storage import database
from memoket_kite.errors import StorageError
from memoket_kite.storage import PENDING_CONVERSATION

PRIVATE_DATABASE = "private.sqlite3"
PREVIOUS_CONVERSATION = "conversation.previous"


@dataclass(frozen=True)
class Publication:
    """A single commit decides which XML, private rows and receipt are visible."""

    run: str
    database: str
    forget: bool

    @classmethod
    def new(cls, database: Path, *, forget: bool = False) -> Publication:
        return cls(secrets.token_hex(16), str(database.absolute()), forget)

    @classmethod
    def parse(cls, data: dict) -> Publication:
        try:
            operation = cls(**data)
            if (
                re.fullmatch("[a-f0-9]{32}", operation.run)
                and Path(operation.database).is_absolute()
                and type(operation.forget) is bool
            ):
                return operation
        except (TypeError, ValueError):
            pass
        raise StorageError("Invalid pending conversation operation.")

    def committed(self) -> bool:
        path = Path(self.database)
        try:
            if not database.regular(path):
                if self.forget:
                    return False
                raise StorageError("Missing private database for a pending conversation.")
            for extra in database.files(path)[1:]:
                database.regular(extra)
            mode = "ro" if self.forget else "rw"
            with closing(sqlite3.connect(path.as_uri() + "?mode=" + mode, uri=True)) as db:
                if self.forget:
                    return (
                        db.execute(
                            "SELECT 1 FROM tombstones WHERE id=?", ("private-" + self.run,)
                        ).fetchone()
                        is not None
                    )
                return (
                    db.execute("SELECT 1 FROM publication WHERE run=?", (self.run,)).fetchone()
                    is not None
                )
        except (OSError, sqlite3.Error) as error:
            raise StorageError("Cannot check the pending conversation commit.") from error

    def _target(self, path: Path) -> Path:
        return sidecar_folder(path) / PRIVATE_DATABASE if self.forget else path

    def finish(self, path: Path, *, committed: bool) -> None:
        folder = sidecar_folder(path)
        previous = folder / PREVIOUS_CONVERSATION
        if not committed and os.path.lexists(previous):
            target = self._target(path)
            check_target(previous)
            check_target(target)
            if self.forget:
                with closing(sqlite3.connect(target.as_uri() + "?mode=rw", uri=True)) as db:
                    db.execute("SELECT 1 FROM sentences LIMIT 0")
            replace_file(previous, target)
            fsync_directory(target.parent)
        remove_file(previous)
        remove_file(folder / PENDING_CONVERSATION)
        fsync_directory(folder)

    @contextmanager
    def protect(self, path: Path) -> Iterator[None]:
        folder = sidecar_folder(path)
        target = self._target(path)
        previous = folder / PREVIOUS_CONVERSATION
        with os.fdopen(open_regular(target), "rb") as handle:
            status = os.fstat(handle.fileno())
            replace_bytes(
                previous,
                handle.read(),
                staging=folder,
                check=lambda _: None,
                mode=status.st_mode & 0o7777,
                group=status.st_gid,
            )
        try:
            place(stage(folder, json.dumps(asdict(self)).encode()), folder / PENDING_CONVERSATION)
            yield
        except BaseException as error:
            committed = self.committed()
            if not committed or not isinstance(error, Exception):
                self.finish(path, committed=committed)
                raise
        with suppress(OSError, StorageError):
            self.finish(path, committed=True)


def recover_locked(path: Path) -> None:
    """Resolve a pending generation under the codebook lock before reading it."""
    pending = sidecar_folder(path) / PENDING_CONVERSATION
    try:
        with os.fdopen(open_regular(pending), "rb") as handle:
            operation = Publication.parse(json.load(handle))
    except FileNotFoundError:
        return
    except (ValueError, RecursionError) as error:
        raise StorageError("Invalid pending conversation operation.") from error
    committed = operation.committed()
    if not committed:
        journal = pending.with_name(PRIVATE_DATABASE + "-journal")
        if database.regular(journal):
            with os.fdopen(open_regular(journal), "rb") as handle:
                unflushed = handle.read(8) == bytes(8)
            if unflushed:
                remove_file(journal, reject_links=True)
    operation.finish(path, committed=committed)
