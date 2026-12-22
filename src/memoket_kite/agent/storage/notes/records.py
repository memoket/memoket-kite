"""Note fields, validation and snapshots shared by SQLite and XML."""

from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass, field

from memoket_kite.agent.storage.erasure.fingerprint import Fingerprint, note_fingerprints, same_text
from memoket_kite.governance._jstext import utf16_length
from memoket_kite.governance.recognize import NOTE_FIELD_LIMIT

NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
ATTACHED_NAME = re.compile(r"[a-z0-9][a-z0-9-]{0,23}")
ATTACHED_ID = re.compile(rf"{ATTACHED_NAME.pattern}\.~[0-9a-f]{{16}}")
SCOPES = ("project", "everywhere")
KITE_KINDS = {
    "decision": "plan",
    "todo": "plan",
    "preference": "preference",
    "fact": "other",
    "lesson": "opinion",
}

ORIGINS = ("agent", "user")
TRUSTS = ("user", "external")

MAX_TOPICS = 8
MAX_TOPIC = 64
_NOT_XML = re.compile("[^\t\n\x20-\ud7ff\ue000-\ufffd\U00010000-\U0010ffff]")


@dataclass(frozen=True)
class Source:
    """A contribution inherits the primary wording unless it has its own spelling."""

    by: str
    at: str
    source: str | None
    trust: str
    topics: tuple[str, ...]
    kind: str
    text: str | None = None
    id: str | None = None
    sensitive: tuple[str, ...] = ()


@dataclass(frozen=True)
class Note:
    id_pattern = NAME

    id: str
    kind: str
    text: str
    topics: tuple[str, ...]
    source: str | None
    scope: str
    project: str | None
    project_name: str | None
    by: str
    at: str
    origin: str
    speaker: str
    trust: str
    valid_until: str | None = None
    superseded_by: str | None = None
    superseded_at: str | None = None
    superseded_by_agent: str | None = None
    sources: tuple[Source, ...] | None = None
    primary_id: str | None = None
    sensitive: tuple[str, ...] = ()

    @property
    def contributors(self) -> tuple[Source, ...]:
        primary = Source(
            self.by,
            self.at,
            self.source,
            self.trust,
            self.topics,
            self.kind,
            id=self.primary_id,
            sensitive=self.sensitive,
        )
        return (primary, *(self.sources or ()))


@dataclass(frozen=True)
class Draft:
    """A note and its effective classes."""

    kind: str
    text: str
    topics: tuple[str, ...]
    source: str | None
    scope: str
    classes: frozenset[str]
    valid_until: str | None = field(default=None, kw_only=True)
    sensitive: tuple[str, ...] = field(default=(), kw_only=True)


@dataclass(frozen=True)
class Writer:
    by: str
    origin: str
    speaker: str
    trust: str


@dataclass(frozen=True)
class Tombstone:
    id: str
    fingerprints: tuple[Fingerprint, ...]

    def repeated_in(self, fields: dict[str, Fingerprint]) -> str | None:
        """The first new field that repeats either forgotten field, or None."""
        for name, new in fields.items():
            if any(same_text(new, previous) for previous in self.fingerprints):
                return name
        return None


def repeated_field(
    text: str, source: str | None, tombstones: Sequence[Tombstone], salt: bytes
) -> str | None:
    if tombstones:
        prints = note_fingerprints(text, source, salt)
        for tombstone in tombstones:
            if repeated := tombstone.repeated_in(prints):
                return repeated
    return None


@dataclass(frozen=True)
class Snapshot:
    """The notes and tombstones from one read, in commit order."""

    notes: tuple[Note, ...] = ()
    tombstones: tuple[Tombstone, ...] = ()
    # Decoded rows share note strings and must be discarded on erasure.
    _read_rows: tuple[tuple, ...] = field(default=(), repr=False, compare=False)


def xml_text(text: str) -> str:
    """Clean XML characters before screening so the policy sees exactly what is stored."""
    return _NOT_XML.sub("", text.replace("\r\n", "\n").replace("\r", "\n"))


def valid_attached_name(value: object) -> bool:
    return (
        isinstance(value, str)
        and value not in ("notes", "user")
        and ATTACHED_NAME.fullmatch(value) is not None
    )


def is_attached_id(note_id: str) -> bool:
    """Every dotted reference belongs to the read-only namespace."""
    return "." in note_id


def valid_note_id(value: object) -> bool:
    """Accept both stored note names and read-only ids from attached memory."""
    return isinstance(value, str) and bool(NAME.fullmatch(value) or ATTACHED_ID.fullmatch(value))


def note_problem(note: Note) -> str | None:
    """Describe invalid stored fields before bounded recognition can miss protected text."""
    if not note.id_pattern.fullmatch(note.id) or not NAME.fullmatch(note.by):
        return "an id or writer that is not a name"
    if note.kind not in KITE_KINDS:
        return f"the kind {note.kind!r}"
    if not note.text or utf16_length(note.text) > NOTE_FIELD_LIMIT:
        return f"text that is empty or longer than {NOTE_FIELD_LIMIT:,} UTF-16 units"
    if note.source is not None and utf16_length(note.source) > NOTE_FIELD_LIMIT:
        return f"a source longer than {NOTE_FIELD_LIMIT:,} UTF-16 units"
    if len(note.topics) > MAX_TOPICS or any(
        utf16_length(topic) > MAX_TOPIC for topic in note.topics
    ):
        return f"more than {MAX_TOPICS} topics, or a topic longer than {MAX_TOPIC} units"
    if note.scope == "everywhere" and note.kind != "preference":
        return "scope everywhere on a note that is not a preference"
    if (
        note.origin not in ORIGINS
        or note.trust not in TRUSTS
        or note.speaker not in (*ORIGINS, "other")
    ):
        return "an unknown origin, speaker or trust"
    return None


def expired(note: Note | Draft, today: str) -> bool:
    """End dates include the entire UTC day."""
    return note.valid_until is not None and note.valid_until < today
