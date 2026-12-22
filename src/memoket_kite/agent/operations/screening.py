"""Screen drafts and classify the fields that will be stored."""

from __future__ import annotations

from collections.abc import Collection, Iterator, Sequence
from dataclasses import dataclass, replace

from memoket_kite.agent.notes import (
    MAX_IDS,
    MAX_SENSITIVE,
    NOTE_KINDS,
    NOTE_SPEAKERS,
    NoteError,
    NoteInput,
)
from memoket_kite.agent.storage.dates import valid_day
from memoket_kite.agent.storage.notes.records import (
    MAX_TOPIC,
    MAX_TOPICS,
    SCOPES,
    Draft,
    valid_note_id,
    xml_text,
)
from memoket_kite.governance import Decision, NoteFacts, Policy, Request
from memoket_kite.governance._jstext import utf16_length, utf16_view
from memoket_kite.governance.policy import PolicyClass
from memoket_kite.governance.recognize import NOTE_FIELD_LIMIT, note_fields
from memoket_kite.governance.validate import CLASS_NAME

_WINDOW_OVERLAP = 200


def windows(value: str) -> Iterator[str]:
    """Cover long fields with overlapping windows within the note recognizer's limit."""
    if utf16_length(value) <= NOTE_FIELD_LIMIT:
        yield value
        return
    view = utf16_view(value)
    start = 0
    while True:
        yield view[start : start + NOTE_FIELD_LIMIT]
        if start + NOTE_FIELD_LIMIT >= len(view):
            return
        start += NOTE_FIELD_LIMIT - _WINDOW_OVERLAP


class InvalidField(Exception):
    """Invalid input in one draft of a batch."""


FieldClasses = list[tuple[str, frozenset[str]]]


@dataclass(frozen=True)
class ScreenedNote(Draft):
    """Keep each field's classes so a refusal can name its cause without echoing text."""

    speaker: str
    replaces: tuple[str, ...]
    supersedes: tuple[str, ...]
    fields: FieldClasses
    recognized: frozenset[str]
    declared_never: bool


def screen_batch(
    notes: Sequence[NoteInput], policy: Policy, *, keep_repeated_topics: bool = False
) -> tuple[list[tuple[int, ScreenedNote]], dict[int, str], list[str]]:
    """Keep rejected fields for detecting unmarked copies of secrets in other drafts."""
    checked = []
    invalid = {}
    rejected = []
    for index, note in enumerate(notes):
        try:
            draft = screen(note, policy, keep_repeated_topics=keep_repeated_topics)
        except InvalidField as error:
            invalid[index] = str(error)
            fields = [note.text, note.source]
            if isinstance(note.topics, Sequence) and not isinstance(note.topics, str):
                fields.extend(note.topics[:MAX_TOPICS])
            for value in fields:
                if isinstance(value, str):
                    rejected.append(xml_text(value[:NOTE_FIELD_LIMIT]).strip())
        else:
            checked.append((index, draft))
    return checked, invalid, rejected


def screen(note: NoteInput, policy: Policy, *, keep_repeated_topics: bool = False) -> ScreenedNote:
    """Recognize exactly the fields that will go into the database."""
    text = _clean(note.text, "text", NOTE_FIELD_LIMIT)
    if not text:
        raise InvalidField("text")
    source = None
    if note.source is not None:
        source = _clean(note.source, "source", NOTE_FIELD_LIMIT) or None
    topics = _topics(note.topics)
    if not keep_repeated_topics:
        topics = tuple(dict.fromkeys(topics))
    if note.kind not in NOTE_KINDS:
        raise InvalidField("kind")
    if note.scope not in SCOPES or (note.scope == "everywhere" and note.kind != "preference"):
        raise InvalidField("scope")
    if note.speaker not in NOTE_SPEAKERS:
        raise InvalidField("speaker")
    if note.valid_until is not None and not valid_day(note.valid_until):
        raise InvalidField("valid_until")
    try:
        replaces = _note_ids(note.replaces)
    except ValueError:
        raise InvalidField("replaces") from None
    try:
        supersedes = _note_ids(note.supersedes)
    except ValueError:
        raise InvalidField("supersedes") from None
    if replaces and supersedes:
        raise InvalidField("supersedes")
    names = note.sensitive
    if (
        isinstance(names, str)
        or not isinstance(names, Sequence)
        or len(names) > MAX_SENSITIVE
        or any(not isinstance(name, str) or name not in policy.classes for name in names)
    ):
        raise InvalidField("sensitive")
    sensitive = tuple(dict.fromkeys(names))
    recognized, fields = classify(text, source, topics, policy)
    if sensitive:
        fields.insert(0, ("sensitive", frozenset(sensitive)))
    return ScreenedNote(
        kind=note.kind,
        text=text,
        topics=topics,
        source=source,
        scope=note.scope,
        classes=recognized.union(sensitive),
        sensitive=sensitive,
        recognized=recognized,
        declared_never=any(policy.classes[name].tier == "never" for name in sensitive),
        speaker=note.speaker,
        replaces=replaces,
        supersedes=supersedes,
        valid_until=note.valid_until,
        fields=fields,
    )


def _clean(value: object, field: str, limit: int) -> str:
    """Check length after XML normalization and trimming."""
    if not isinstance(value, str):
        raise InvalidField(field)
    cleaned = xml_text(value).strip()
    if utf16_length(cleaned) > limit:
        raise InvalidField(field)
    return cleaned


def _topics(values: object) -> tuple[str, ...]:
    """Topics must be single labels without whitespace."""
    if isinstance(values, str) or not isinstance(values, Sequence) or len(values) > MAX_TOPICS:
        raise InvalidField("topics")
    topics = []
    for value in values:
        topic = _clean(value, "topics", MAX_TOPIC)
        if not topic or any(char.isspace() for char in topic):
            raise InvalidField("topics")
        topics.append(topic)
    return tuple(topics)


def _note_ids(values: object) -> tuple[str, ...]:
    """Validate and deduplicate note IDs without echoing them in errors."""
    if isinstance(values, str) or not isinstance(values, Sequence):
        raise ValueError("must be a list of note ids")
    if len(values) > MAX_IDS:
        raise ValueError(f"hold at most {MAX_IDS} note ids")
    for value in values:
        if not valid_note_id(value):
            raise ValueError("must contain valid note ids from recall or overview")
    return tuple(dict.fromkeys(values))


def required_ids(ids: Sequence[str]) -> tuple[str, ...]:
    try:
        wanted = _note_ids(ids)
    except ValueError as error:
        raise NoteError(f"ids {error}") from None
    if not wanted:
        raise NoteError("give at least one note id")
    return wanted


def classify(
    text: str, source: str | None, topics: Sequence[str], policy: Policy
) -> tuple[frozenset[str], FieldClasses]:
    """Text and source use note mode. Topics also use label boundaries."""
    fields = [
        (field, match.classes)
        for field, match in note_fields(text, policy, source=source, topics=topics)
    ]
    return frozenset().union(*(classes for _, classes in fields)), fields


def stored_policy(policy: Policy, classes: frozenset[str]) -> Policy:
    """Keep removed classes at ask without making them available to new drafts."""
    if classes <= policy.classes.keys():
        return policy
    missing = {name: PolicyClass("ask") for name in classes if name not in policy.classes}
    return replace(policy, classes={**policy.classes, **missing})


def class_sets(
    recognized: frozenset[str], sensitive: Collection[str]
) -> tuple[frozenset[str], ...]:
    """Evaluate the union first, retaining holds an ordered allow rule could mask."""
    if not sensitive:
        return (recognized,)
    effective = recognized.union(
        name if CLASS_NAME.fullmatch(name) else "personal" for name in sensitive
    )
    singles = (recognized | {name} for name in sorted(effective - recognized))
    return tuple(dict.fromkeys((effective, recognized, *singles)))


def write_decision(
    policy: Policy, facts: NoteFacts, request: Request, sensitive: Sequence[str]
) -> Decision:
    """A declaration cannot override a write refusal."""
    groups = class_sets(facts.classes, sensitive)
    policy = stored_policy(policy, groups[0])
    decisions = (policy.decide_write(replace(facts, classes=names), request) for names in groups)
    return max(decisions, key=lambda decision: decision.action == "refuse")
