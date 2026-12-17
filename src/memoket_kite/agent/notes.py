"""Public note inputs, callers and request limits."""

from __future__ import annotations

import time
from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass

from memoket_kite.agent.storage.notes.records import KITE_KINDS, NAME, Writer
from memoket_kite.errors import ConfigurationError, KiteError

NOTE_KINDS = tuple(KITE_KINDS)

# Attribution to the person comes from the caller, never from the draft.
NOTE_SPEAKERS = ("self", "other")
FORGET_REASONS = ("wrong", "outdated", "private", "unspecified")
MAX_NOTES = 20
MAX_IDS = 100
MAX_REASON = 300
MAX_QUERY = 2_000
QUERY_SECONDS = 10.0
MAX_LIMIT = 50
DEFAULT_LIMIT = 8
NO_PROJECT = (
    "this memory is not bound to a project, so it keeps only preference notes with scope "
    "everywhere; start the agent inside a project folder to keep project notes"
)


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


class NoteError(KiteError):
    """The call has invalid arguments or needs a project folder."""


@dataclass(frozen=True)
class Caller:
    """Use Caller.agent(name) for an agent or PERSON for the CLI."""

    name: str
    origin: str

    @classmethod
    def agent(cls, name: str) -> Caller:
        """Reserve user for the person at the terminal."""
        if not NAME.fullmatch(name) or name == PERSON.name:
            raise ConfigurationError(
                "an agent name is 1 to 64 letters, digits, '.', '_' or '-', starts with a letter "
                "or digit, and is not 'user'"
            )
        return cls(name, "agent")

    @property
    def writer(self) -> Writer:
        """Return the attribution stored with this caller's notes."""
        trust = "user" if self.origin == "user" else "external"
        return Writer(by=self.name, origin=self.origin, speaker=self.origin, trust=trust)


PERSON = Caller("user", "user")


@dataclass(frozen=True)
class NoteInput:
    """A note with its speaker, provenance, end date and links to earlier notes."""

    text: str
    kind: str = "fact"
    topics: Sequence[str] = ()
    source: str | None = None
    scope: str = "project"
    speaker: str = "self"
    replaces: Sequence[str] = ()
    supersedes: Sequence[str] = ()
    valid_until: str | None = None
