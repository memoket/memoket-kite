"""Apply the read deadline to file lock waits."""

from __future__ import annotations

import time
from contextlib import AbstractContextManager
from pathlib import Path

from memoket_kite import _durable
from memoket_kite.agent.notes import read_deadline


def exclusive_lock(path: Path) -> AbstractContextManager[None]:
    deadline = read_deadline.get()
    if deadline is None:
        return _durable.exclusive_lock(path)
    end = time.monotonic() + deadline.remaining()

    def wait() -> None:
        remaining = min(end - time.monotonic(), deadline.remaining())
        if remaining <= 0:
            raise deadline.timeout_error()
        time.sleep(min(0.01, remaining))
        deadline.check()

    return _durable.exclusive_lock(path, wait=wait)
