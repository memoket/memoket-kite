"""Screen dialogue locally before the engine sees it."""

from __future__ import annotations

import re
from bisect import bisect_right
from collections import defaultdict
from collections.abc import Callable, Iterable, Iterator, Sequence
from dataclasses import replace
from functools import cached_property
from heapq import merge
from itertools import accumulate
from operator import itemgetter
from uuid import uuid4

from memoket_kite.agent.memory import POLICY_BROKEN, PolicyFileError
from memoket_kite.agent.notes import Caller
from memoket_kite.agent.storage.notes.records import Tombstone, repeated_field
from memoket_kite.agent.storage.private import PrivateSentence
from memoket_kite.core.vocab import norm_code
from memoket_kite.governance import Decision, NoteFacts, Policy, Request, load_policy, values
from memoket_kite.governance._jstext import utf16_length
from memoket_kite.governance.recognize import conversation_values, conversation_words, recognize
from memoket_kite.governance.secrets import note_secret_spans, residual_values
from memoket_kite.governance.semantic import enabled as semantic_enabled

_STOPS = ".!?。！？；;"
_BREAKS = "\r\n\v\f\x85\u2028\u2029"
_CLAUSE = re.compile(rf"([^{_STOPS}{_BREAKS}]+)[{_STOPS}]*")
_BREAK = re.compile(rf"[{_BREAKS}]")
_WRAP = re.compile(rf"[{_BREAKS}]+[ \t]*")
_ABBREVIATION = re.compile(
    r"\b(?:[A-Z]|Dr|Mr|Ms|Mx|Mrs|Prof|Rev|Capt|Jr|Sr|St|Gen|Lt|Col|Sgt|Hon|Mme|Mlle)\.(?=\s+\S)"
    r"|\b(?:No|Nr|Num)\.(?=\s+\S{0,6}\d)",
    re.I,
)
_INTERNAL = re.compile(r"[.!?](?=[^\s.!?])")
_URL = re.compile(
    rf"(?:\b[a-z][a-z0-9+.-]{{0,20}}://|www\.)(?:\S+(?=[{_BREAKS}])|\S*[^\s{_STOPS}])", re.I
)
_ROLES = frozenset(("user", "assistant", "system", "developer", "tool"))
_KINDS = {
    "card": "card number",
    "iban": "IBAN",
    "routing": "routing number",
    "resident": "resident ID",
    "card-code": "card security code",
    "private-key": "private key",
    "seed-phrase": "seed phrase",
    "security-answer": "security answer",
    "password": "password",
    "pin": "PIN",
}
_MARKER = re.compile(
    r"\[((?:KITE(?: [0-9]+)?: )?)(?:held: |(?:held|secret|removed|"
    + "|".join(_KINDS.values())
    + r")\])",
    re.I,
)
_Span = tuple[int, int, str]


def _marker_prefix(fields: Sequence[str]) -> str:
    """Keep one unambiguous spelling for all generated markers in the dialogue."""
    prefixes = {hit[1].lower() for text in fields for hit in _MARKER.finditer(text)}
    prefix = ""
    number = 1
    while prefix.lower() in prefixes:
        prefix = "KITE: " if number == 1 else f"KITE {number}: "
        number += 1
    return prefix


def _sentences(text: str) -> Iterator[re.Match[str]]:
    """A single soft wrap, a title or a decimal can split one private sentence."""
    view = _URL.sub(lambda m: " " * len(m[0]), text)
    view = _ABBREVIATION.sub(lambda m: m[0][:-1] + " ", view)
    view = _INTERNAL.sub(" ", view)
    view = _BREAK.sub(" ", view)
    return _CLAUSE.finditer(view)


def _values(text: str) -> Iterator[_Span]:
    """Merge the ordered source offsets, including values that span several clauses."""
    view = text.translate(values.VALUE_CHARS)
    yield from merge(
        note_secret_spans(text),
        ((a, b, "card") for a, b in values.published_card_spans(view)),
        ((a, b, "iban") for a, b in values.iban_spans(view)),
        ((a, a + 9, "routing") for a in values.routing_numbers(view)),
        (
            (hit.start(), hit.end(), "resident")
            for hit in values.RESIDENT_ID.finditer(view)
            if values.resident_id(hit.group())
        ),
        key=itemgetter(0),
    )


def _clause_values(text: str) -> Iterator[_Span]:
    """Check values at clause edges even when two sentences share no space."""
    for clause in _CLAUSE.finditer(text):
        if clause.start() or clause.end(1) < len(text):
            for start, end, kind in _values(clause[1]):
                yield clause.start() + start, clause.start() + end, kind


def _wrapped_values(text: str) -> Iterator[_Span]:
    """Check both soft line breaks and values that continue on the next line."""
    if not _BREAK.search(text):
        return
    positions = []
    start = 0
    for line in text.splitlines(keepends=True):
        positions.extend(
            range(start + len(line) - len(line.lstrip()), start + len(line.rstrip(_BREAKS)))
        )
        start += len(line)
    joined = "".join(text[pos] for pos in positions)

    def wrapped() -> Iterator[_Span]:
        for left, right, kind in _values(joined):
            start = positions[left]
            end = positions[right - 1] + 1
            yield start, end, kind
            if kind in {"password", "token", "pin"} and right - left < end - start:
                for wrap in _WRAP.finditer(text, start, end):
                    if wrap.start() - start >= 4:
                        yield start, wrap.start(), kind

    yield from merge(_values(_BREAK.sub(" ", text)), wrapped(), key=itemgetter(0))


def _matches(text: str) -> Iterator[_Span]:
    seed_end = 0
    for start, stop, kind in merge(
        _values(text), _clause_values(text), _wrapped_values(text), key=itemgetter(0)
    ):
        if kind == "seed-phrase":
            if stop <= seed_end:
                continue
            seed_end = stop
        if (
            stop - start > 1
            and text[stop - 1] in _STOPS
            and (stop == len(text) or text[stop].isspace())
        ):
            stop -= 1
        yield start, stop, kind


def _code(text: str) -> str:
    return norm_code(text.translate(values.VALUE_CHARS))


class DialogueScreen:
    """One policy snapshot and one batch of private rows per write."""

    def __init__(
        self,
        session_id: str | None,
        fields: Sequence[str],
        policy: Policy | None = None,
        *,
        hidden: Iterable[str] = (),
        caller: Caller = Caller.agent("kite-mcp"),
        tombstones: Sequence[Tombstone] = (),
        salt: bytes = b"",
        forgotten: Callable[[str], bool] = lambda text: False,
    ) -> None:
        if policy is None:
            policy, errors = load_policy()
            if errors:
                raise PolicyFileError(POLICY_BROKEN)
        self.policy = policy
        self.caller = caller
        self.tombstones = tombstones
        self.salt = salt
        self.forgotten = forgotten
        self.private: list[PrivateSentence] = []
        self.values = 0
        self.removed = False
        self.recognition_status: set[str] = set()
        self._prefix = _marker_prefix(fields)
        texts = dict.fromkeys([*fields, session_id])
        self._spans = {text: list(_matches(text)) for text in texts if text is not None}
        self._known = {
            "".join(text[start:end].split()): kind
            for text, spans in self._spans.items()
            for start, end, kind in spans
        }
        self._labels: set[str] = set()
        self._widths: dict[str, set[int]] = defaultdict(set)
        self.protect_labels(hidden)
        self._held_text: list[str] = []
        self._numbers = set()
        for text in self._spans:
            if not any(c.isdigit() for c in text):
                continue
            candidates = set(conversation_values(text))
            if candidates and self.tier(text, conversation_words(text, policy).classes) in {
                "ask",
                "never",
            }:
                self._numbers.update(_code(number).replace("_", "") for number in candidates)
        self._number_widths = {len(number) for number in self._numbers if 0 < len(number) <= 32}
        self._long_numbers = {number for number in self._numbers if len(number) > 32}
        if session_id:
            self.values = sum(1 for _ in self._replacements(session_id))
            if self.values or self.restricted_label(session_id):
                self.removed = True
                session_id = None
        self.session_id = session_id or f"session-{uuid4().hex}"

    def decision(self, text: str, classes: frozenset[str]) -> Decision:
        forgotten = self._forgotten(text)
        writer = self.caller.writer
        facts = NoteFacts(classes, "same-project", "other", writer.origin, writer.trust, forgotten)
        return self.policy.decide_write(facts, Request(writer.by))

    def tier(self, text: str, classes: frozenset[str]) -> str:
        if self.decision(text, classes).action != "store":
            return "never"
        return self.policy.tier_of(classes, "same-project")

    def protect_labels(self, labels: Iterable[str]) -> None:
        for label in labels:
            key = _code(label).replace("_", "")
            if key:
                self._labels.add(key)
                self._widths[key[:4]].add(len(key))

    @cached_property
    def _held_codes(self) -> str:
        return "_" + "__".join(self._held_text) + "_"

    def held_label(self, label: str) -> bool:
        return f"_{_code(label)}_" in self._held_codes

    def _protected(self, text: str) -> bool:
        if not self._numbers and not self._labels:
            return False
        parts = _code(text).split("_")
        if not self._labels.isdisjoint(parts):
            return True
        compact = "".join(parts)
        if any(number in compact for number in self._long_numbers):
            return True
        if any(
            compact[start : start + width] in self._numbers
            for width in self._number_widths
            for start in range(len(compact) - width + 1)
        ):
            return True
        if not self._labels or len(parts) == 1:
            return False
        boundaries = set(accumulate(map(len, parts), initial=0))
        return any(
            start + width in boundaries and compact[start : start + width] in self._labels
            for start in boundaries
            for width in self._widths.get(compact[start : start + 4], ())
        )

    def finalize(self, dialogue: list[dict[str, str]]) -> None:
        """Check for copies after the held fields and their vocabulary aliases are known."""
        if self.contains_value(self.session_id):
            old = self.session_id
            self.session_id = f"session-{uuid4().hex}"
            self.removed = True
            self.private = [
                replace(
                    row,
                    session_id=self.session_id,
                    line_id=row.line_id.replace(old, self.session_id, 1)
                    if row.line_id != "title"
                    else row.line_id,
                )
                for row in self.private
            ]
        for message in dialogue:
            for field, text in message.items():
                if self.contains_value(text):
                    self.removed = True
                    message[field] = f"[{self._prefix}removed]"

    def restricted_label(self, text: str) -> bool:
        classes = conversation_words(text, self.policy).classes
        classes |= recognize(text, self.policy, "label", talk=True).classes
        return self.contains_value(text) or self.tier(text, classes) in {"ask", "never"}

    def contains_value(self, text: str) -> bool:
        """Detect residual values in extracted text and normalized vocabulary codes."""
        if self._protected(text):
            return True
        if not self._known:
            return False
        compact = "".join(text.split()).casefold()
        code = norm_code(compact).replace("_", "")
        for value in self._known:
            folded = value.casefold()
            if folded and folded in compact:
                return True
            key = norm_code(folded).replace("_", "")
            if key and key in code:
                return True
        return False

    def _forgotten(self, text: str) -> bool:
        return (
            self.forgotten(text)
            or repeated_field(text, None, self.tombstones, self.salt) is not None
        )

    def _copies(self, text: str) -> Iterator[_Span]:
        """Match known values inside punctuation, other words and soft wraps."""
        if not self._known:
            return
        positions = [i for i, c in enumerate(text) if not c.isspace()]
        compact = "".join(text.split())
        for start, end, kind in residual_values(compact, self._known):
            yield positions[start], positions[end - 1] + 1, kind

    def _crossing_values(self, contents: list[str]) -> None:
        if len(contents) < 2:
            return
        limits = list(accumulate(map(len, contents), initial=0))
        joined = "".join(contents)
        for start, end, kind in _values(joined):
            first = bisect_right(limits, start) - 1
            if end <= limits[first + 1]:
                continue
            if self._spans[contents[first + 1]] and any(
                stop == len(contents[first]) for _, stop, _ in self._spans[contents[first]]
            ):
                continue
            self._known["".join(joined[start:end].split())] = kind
        for start, end, kind in self._copies(joined):
            first = bisect_right(limits, start) - 1
            if end <= limits[first + 1]:
                continue
            for index in range(first, bisect_right(limits, end - 1)):
                left = max(start, limits[index]) - limits[index]
                right = min(end, limits[index + 1]) - limits[index]
                self._spans[contents[index]].append((left, right, kind))

    def _replacements(self, text: str) -> Iterator[_Span]:
        """Overlapping matches hide their entire union and count once."""
        pending = None
        for start, end, kind in sorted(
            [*self._spans[text], *self._copies(text)], key=itemgetter(0)
        ):
            if pending and start < pending[1]:
                pending = pending[0], max(pending[1], end), pending[2]
            else:
                if pending:
                    yield pending
                pending = start, end, kind
        if pending:
            yield pending

    def _hold(self, line_id: str, original: str, classes: frozenset[str], tier: str) -> str:
        self._held_text.append(_code(original))
        if tier == "never":
            self.removed = True
            return f"[{self._prefix}removed]"
        marker = f"[{self._prefix}held]"
        self.private.append(
            PrivateSentence(self.session_id, line_id, tuple(sorted(classes)), original, marker)
        )
        return marker

    def field(self, text: str, line_id: str, *, metadata: bool = False) -> str:
        """Classify the complete field before assigning sensitive spans to sentences."""
        if self._forgotten(text):
            return self._hold(line_id, text, frozenset(), "never")
        chars = list(text)
        plain = list(text)
        for start, end, kind in self._replacements(text):
            marker = f"[{self._prefix}{_KINDS.get(kind, 'secret')}]"
            chars[start:end] = [marker] + [""] * (end - start - 1)
            plain[start:end] = [" "] * (end - start)
            self.values += 1
        masked = "".join(chars)
        view = "".join(plain)
        spans: dict[str, list[tuple[int, int]]] = {}
        whole = conversation_words(text, self.policy, spans=spans)
        if view != text:
            whole = conversation_words(view, self.policy)
        tier = self.tier(masked, whole.classes)
        if self._forgotten(masked):
            return self._hold(line_id, masked, whole.classes, "never")
        if metadata and view.strip():
            return self._hold(line_id, masked, whole.classes or frozenset({"metadata"}), tier)

        hits = sorted((a, b, name) for name, ranges in spans.items() for a, b in ranges)
        pending = 0
        covered: set[str] = set()
        pieces = []
        offset = previous = 0
        for clause in _sentences(view):
            left, right = clause.span()
            offset += utf16_length(text[previous:left])
            sentence = view[left:right]
            limit = offset + utf16_length(text[left:right])
            classes = conversation_words(sentence, self.policy).classes
            has_text = bool(sentence.strip())
            while pending < len(hits) and hits[pending][0] < limit:
                a, b, name = hits[pending]
                if (a < offset or b > limit) and tier in {"ask", "never"}:
                    return self._hold(line_id, masked, whole.classes, tier)
                if has_text:
                    classes |= {name}
                pending += 1
            offset, previous = limit, right
            if _BREAK.search(sentence):
                for separator in ("", " "):
                    classes |= conversation_words(
                        _WRAP.sub(separator, sentence), self.policy
                    ).classes
            if semantic_enabled():
                remaining = _BREAK.sub(" ", view[left : clause.end(1)])
                found = recognize(remaining, self.policy, "note", talk=True)
                classes |= found.classes
                if found.semantic.status != "disabled":
                    self.recognition_status.add(found.semantic.status)
            body = text[left : clause.end(1)]
            start = left + len(body) - len(body.lstrip())
            end = left + len(body.rstrip())
            if not any(chars[start:end]):
                continue
            original = "".join(chars[start:right]).rstrip()
            covered.update(classes)
            local = self.tier(original, classes)
            if local in {"ask", "never"}:
                pieces.append((start, end, original, classes, local))
        if tier in {"ask", "never"} and not whole.classes <= covered:
            return self._hold(line_id, masked, whole.classes, tier)
        for start, end, *_ in pieces:
            chars[start:end] = [""] * (end - start)
        if self._protected("".join(chars)):
            return self._hold(line_id, masked, whole.classes, tier if tier == "ask" else "never")
        for start, _, original, classes, local in pieces:
            chars[start] = self._hold(line_id, original, classes, local)
        return "".join(chars)

    def dialogue(
        self, messages: Sequence[dict[str, str]], title: str | None
    ) -> tuple[list[dict[str, str]], str | None]:
        """Keep role labels and replace names with stable aliases within this session."""
        self._crossing_values([message["content"] for message in messages])
        aliases: dict[str, str] = {}
        dialogue = []
        for pos, message in enumerate(messages, 1):
            line_id = f"{self.session_id}L{pos}"
            role = message["role"]
            if role not in aliases:
                screened = self.field(role, line_id, metadata=bool(title) and role not in _ROLES)
                if role not in _ROLES:
                    screened = f"speaker_{len(aliases) + 1}"
                aliases[role] = screened
            dialogue.append(
                {
                    "role": aliases[role],
                    **{k: self.field(v, line_id) for k, v in message.items() if k != "role"},
                }
            )
        safe_title = self.field(title, "title", metadata=True) if title is not None else None
        return dialogue, safe_title
