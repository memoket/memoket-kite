"""Recognize the same classes as the Console using label, content and note boundaries."""

from __future__ import annotations

import functools
import re
from collections.abc import Iterable, Iterator
from dataclasses import dataclass
from typing import TYPE_CHECKING, Literal

from memoket_kite.governance._jstext import (
    SPACE,
    SPACE_CHARS,
    from_utf16_view,
    js_trim,
    utf16_view,
)
from memoket_kite.governance.secrets import holds_note_secret, holds_secret

if TYPE_CHECKING:
    from memoket_kite.governance.policy import Policy

Mode = Literal["content", "label", "note"]

LABEL_CAP = 2_000
CONTENT_CAP = 20_000
NOTE_FIELD_LIMIT = 2_000
SHORT_CONTENT = 600

# Counting stops early for speed; the cap never changes which classes are found.
_HIT_CAP = 50

# Case-sensitive terms a word list cannot express: `Dr Chen` is a doctor, `DR plan`
# is not. `Dr. Chen` matches the word `dr.` instead.
_TITLE_PATTERNS = {"health": re.compile(r"(?<![A-Za-z0-9])Dr[ \t]+[A-Z][a-z]+")}

_PRINTABLE_ASCII = re.compile(r"[\x20-\x7e]+")
# The ASCII words of a text, cut where the term regexes' edges cut them.
_TOKEN = re.compile(r"[A-Za-z0-9]+")
_LETTERS_AND_DIGITS = frozenset("abcdefghijklmnopqrstuvwxyz0123456789")
_SPACE_RUN = re.compile(f"{SPACE}+")
_CURLY_APOSTROPHES = str.maketrans({"\u2018": "'", "\u2019": "'"})


@dataclass(frozen=True)
class Recognition:
    """Classes found in the text and the matching terms. Secret values are never included."""

    classes: frozenset[str]
    matched: dict[str, tuple[str, ...]]


@dataclass(frozen=True)
class _Matcher:
    """One class list compiled: its ASCII terms as one regex, the others as substrings.

    `anchors` holds the first word of every ASCII term. A term can match only where its
    first word stands as a whole word, so a text without any of them skips the regex.
    None means some term starts with punctuation and the regex always runs.
    """

    ascii: re.Pattern[str] | None
    others: tuple[str, ...]
    anchors: frozenset[str] | None = None


@functools.lru_cache(maxsize=256)
def _matcher(terms: tuple[str, ...], label: bool) -> _Matcher:
    """Compile a word list. List order decides between overlapping ASCII words."""
    edge = "a-z0-9" if label else "a-z0-9_-"
    space = f"[{SPACE_CHARS}-]+" if label else f"{SPACE}+"
    alternatives: list[str] = []
    others: list[str] = []
    anchors: set[str] | None = set()
    for raw in terms:
        term = js_trim(raw).lower().translate(_CURLY_APOSTROPHES)
        if not term:
            continue
        if not _PRINTABLE_ASCII.fullmatch(term):
            others.append(utf16_view(term))
            continue
        if anchors is not None and term[0] in _LETTERS_AND_DIGITS:
            anchors.add(_TOKEN.match(term).group())
        else:
            anchors = None
        head = f"(?<![{edge}])" if term[0] in _LETTERS_AND_DIGITS else ""
        tail = f"(?![{edge}])" if term[-1] in _LETTERS_AND_DIGITS else ""
        body = "".join(space if char == " " else re.escape(char) for char in term)
        alternatives.append(head + body + tail)
    pattern = re.compile("|".join(alternatives), re.IGNORECASE | re.ASCII) if alternatives else None
    return _Matcher(pattern, tuple(others), None if anchors is None else frozenset(anchors))


def _without_exceptions(text: str, exceptions: tuple[str, ...], label: bool) -> str:
    """Blank each exception with equal-length spaces to preserve surrounding word edges."""
    if not exceptions or not text:
        return text
    matcher = _matcher(exceptions, label)
    if matcher.ascii is not None:
        text = matcher.ascii.sub(lambda hit: " " * len(hit.group()), text)
    for term in matcher.others:
        text = text.replace(term, " " * len(term))
    return text


def _hits(
    text: str,
    matcher: _Matcher,
    title: re.Pattern[str] | None,
    *,
    whole: bool,
    words: frozenset[str],
) -> tuple[int, list[str]]:
    """How many hits a class has in `text`, and its distinct strings in the order found.

    `words` are the lowercased ASCII words of `text`, which let a class skip its regex.
    """
    count = 0
    keys: dict[str, None] = {}
    ascii = matcher.ascii
    if ascii is not None and matcher.anchors is not None and not matcher.anchors & words:
        ascii = None
    for pattern in (title, ascii):
        if pattern is None:
            continue
        for hit in pattern.finditer(text):
            keys[_SPACE_RUN.sub(" ", hit.group().lower())] = None
            count += 1
            if not whole and count > _HIT_CAP:
                break
    for term in matcher.others:
        hits = text.count(term)
        if hits:
            keys[term] = None
            count += hits
    return count, list(keys)


def recognize(text: str, policy: Policy, mode: Mode = "content", talk: bool = False) -> Recognition:
    """Return matching classes and terms in label, content or note mode. Set talk for dialogue."""
    found = _words(text, policy, mode, talk)
    if (holds_note_secret if mode == "note" else holds_secret)(text):
        return Recognition(found.classes | {"secret"}, found.matched)
    return found


def conversation_words(text: str, policy: Policy) -> Recognition:
    """Match a complete masked handoff field using the note boundaries and dialogue classes."""
    return _words(text, policy, "note", True, whole=True)


def _words(
    text: str, policy: Policy, mode: Mode, talk: bool, *, whole: bool = False
) -> Recognition:
    """The classes of `policy` that the words of `text` touch, read in `mode`; never `secret`."""
    caps = {"label": LABEL_CAP, "content": CONTENT_CAP, "note": NOTE_FIELD_LIMIT}
    if mode not in caps:
        raise ValueError(f"unknown recognition mode {mode!r}")
    view = utf16_view(text)
    if not whole:
        view = view[: caps[mode]]
    view = view.translate(_CURLY_APOSTROPHES)
    label = mode == "label"
    if label:
        view = view.replace("_", " ")
    needs_more = mode == "content" and len(view) > SHORT_CONTENT

    matched: dict[str, tuple[str, ...]] = {}
    words = _words_of(view)
    for name, policy_class in policy.classes.items():
        if policy_class.talk_only and not talk:
            continue
        own = _without_exceptions(view, policy_class.exceptions, label)
        count, keys = _hits(
            own,
            _matcher(policy_class.words, label),
            _TITLE_PATTERNS.get(name),
            whole=whole,
            words=words if own is view else _words_of(own),
        )
        if count and (not needs_more or count >= 3 or len(keys) >= 2):
            matched[name] = tuple(from_utf16_view(key) for key in keys)
    return Recognition(frozenset(matched), matched)


def _words_of(text: str) -> frozenset[str]:
    return frozenset(word.lower() for word in _TOKEN.findall(text))


def _united(found: Iterable[Recognition]) -> Recognition:
    """Several readings as one: every class any of them found, each with all its strings."""
    classes: set[str] = set()
    matched: dict[str, dict[str, None]] = {}
    for one in found:
        classes |= one.classes
        for name, keys in one.matched.items():
            matched.setdefault(name, {}).update(dict.fromkeys(keys))
    return Recognition(frozenset(classes), {name: tuple(keys) for name, keys in matched.items()})


def recognize_topic(topic: str, policy: Policy) -> Recognition:
    """A topic uses both word boundaries, with the secret predicate for note fields."""
    return _united([_words(topic, policy, "label", False), recognize(topic, policy, "note")])


def note_fields(
    text: str, policy: Policy, *, source: str | None = None, topics: Iterable[str] = ()
) -> Iterator[tuple[str, Recognition]]:
    """Keep the field with each match so a refusal can identify its cause."""
    yield "text", recognize(text, policy, "note")
    if source is not None:
        yield "source", recognize(source, policy, "note")
    for topic in topics:
        yield "topics", recognize_topic(topic, policy)


def recognize_note(
    text: str, policy: Policy, *, source: str | None = None, topics: Iterable[str] = ()
) -> Recognition:
    """Each caller-controlled field is recognized separately; a hit in any field counts."""
    return _united(match for _, match in note_fields(text, policy, source=source, topics=topics))
