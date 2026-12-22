"""Public note inputs, callers and request limits."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

from memoket_kite.agent.deadline import NO_DEADLINE as NO_DEADLINE
from memoket_kite.agent.deadline import Deadline as Deadline
from memoket_kite.agent.deadline import QueryTimeout as QueryTimeout
from memoket_kite.agent.deadline import read_deadline as read_deadline
from memoket_kite.agent.deadline import reading as reading
from memoket_kite.agent.storage.notes.records import KITE_KINDS, NAME, Writer
from memoket_kite.errors import ConfigurationError, KiteError

NOTE_KINDS = tuple(KITE_KINDS)

# Attribution to the person comes from the caller, never from the draft.
NOTE_SPEAKERS = ("self", "other")
FORGET_REASONS = ("wrong", "outdated", "private", "unspecified")
MAX_NOTES = 20
MAX_SENSITIVE = 8
MAX_IDS = 100
MAX_REASON = 300
MAX_QUERY = 2_000
QUERY_SECONDS = 10.0
MAX_LIMIT = 50
DEFAULT_LIMIT = 20
NEWEST = 8
NO_PROJECT = (
    "this memory is not bound to a project, so it keeps only preference notes with scope "
    "everywhere; start the agent inside a project folder to keep project notes"
)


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
    sensitive: Sequence[str] = ()
