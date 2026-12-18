"""Apply the read deadline to file lock waits."""

from __future__ import annotations

import time
from contextlib import AbstractContextManager
from pathlib import Path

from memoket_kite import _durable
from memoket_kite.agent.deadline import read_deadline


def exclusive_lock(
    path: Path, *, reentrant: bool = False, read_only: bool = False
) -> AbstractContextManager[None]:
    deadline = read_deadline.get()
    if deadline is None:
        return _durable.exclusive_lock(path, reentrant=reentrant, read_only=read_only)
    end = time.monotonic() + deadline.remaining()

    def wait() -> None:
        remaining = min(end - time.monotonic(), deadline.remaining())
        if remaining <= 0:
            raise deadline.timeout_error()
        time.sleep(min(0.01, remaining))
        deadline.check()

    return _durable.exclusive_lock(path, wait=wait, reentrant=reentrant, read_only=read_only)
