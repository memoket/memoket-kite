"""One time budget shared by a read and the resources it waits for."""

from __future__ import annotations

import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar

from memoket_kite.errors import KiteError


class QueryTimeout(KiteError):
    """A local read reached its time limit before disclosing any results."""


class Deadline:
    def __init__(self, seconds: float, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._seconds = seconds
        self._end = clock() + seconds
        self._ticks = 0

    def remaining(self) -> float:
        return max(0.0, self._end - self._clock())

    def timeout_error(self) -> QueryTimeout:
        return QueryTimeout(
            f"KITE stopped this query after {self._seconds:g} seconds. Narrow it: fewer words, "
            "a shorter pattern, a time range or one part, then call again. "
            "Classification done so far is kept."
        )

    def check(self) -> None:
        if self._clock() >= self._end:
            raise self.timeout_error()

    def tick(self) -> None:
        self._ticks += 1
        if self._ticks == 64:
            self._ticks = 0
            self.check()


class _Unlimited(Deadline):
    def check(self) -> None:
        pass

    tick = check


NO_DEADLINE = _Unlimited(0)
read_deadline: ContextVar[Deadline | None] = ContextVar("read_deadline", default=None)


@contextmanager
def reading(deadline: Deadline) -> Iterator[None]:
    """Share the read budget with workers, storage and receipt publication."""
    if deadline is NO_DEADLINE or deadline is read_deadline.get():
        yield
        return
    token = read_deadline.set(deadline)
    try:
        yield
    finally:
        read_deadline.reset(token)
