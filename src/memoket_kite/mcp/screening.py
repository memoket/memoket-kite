"""Screen dialogue locally before the engine sees it."""

from __future__ import annotations

import re
from collections.abc import Callable, Iterator, Sequence
from heapq import merge
from operator import itemgetter
from uuid import uuid4

from memoket_kite.agent.memory import POLICY_BROKEN, PolicyFileError
from memoket_kite.agent.notes import Caller
from memoket_kite.agent.storage.notes.records import Tombstone, repeated_field
from memoket_kite.agent.storage.private import PrivateSentence
from memoket_kite.core.vocab import norm_code
from memoket_kite.governance import Decision, NoteFacts, Policy, Request, load_policy, values
from memoket_kite.governance.recognize import conversation_words
from memoket_kite.governance.secrets import note_secret_spans

_STOPS = ".!?。！？；;"
_BREAKS = "\r\n\v\f\x85\u2028\u2029"
_CLAUSE = re.compile(rf"([^{_STOPS}{_BREAKS}]+)[{_STOPS}]*")
_BREAK = re.compile(rf"[{_BREAKS}]")
_WRAP = re.compile(rf"(?<![{_BREAKS}])(?:\r\n|[{_BREAKS}])(?![{_BREAKS}])")
_INNER_DOT = re.compile(r"(?<=\b[Dd][Rr])\.|(?<=[0-9])\.(?=[0-9])")
_DOTTED = re.compile(r"(?<=\w)\.(?=\w)")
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
    view = _INNER_DOT.sub(" ", text)
    if _BREAK.search(view):
        indented = sum(text[m.end() : m.end() + 1] in (" ", "\t") for m in _WRAP.finditer(view))

        def join(hit: re.Match[str]) -> str:
            if indented > 1 and text[hit.end() : hit.end() + 1] in (" ", "\t"):
                return hit[0]
            return " " * len(hit[0])

        view = _WRAP.sub(join, view)
    if "@" in text or "＠" in text:
        view = _DOTTED.sub(" ", view)
    return _CLAUSE.finditer(view)


def _values(text: str) -> Iterator[_Span]:
    """Merge the ordered source offsets, including values that span several clauses."""
    view = text.translate(values.VALUE_CHARS)
    yield from merge(
        note_secret_spans(text),
        ((a, b, "card") for a, b in values.published_card_spans(view)),
        ((a, b, "iban") for a, b in values._iban_spans(view)),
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


def _matches(text: str) -> Iterator[_Span]:
    flat = _BREAK.sub(" ", text)
    wrapped = _values(flat) if flat != text else ()
    seed_end = 0
    for start, stop, kind in merge(_values(text), _clause_values(text), wrapped, key=itemgetter(0)):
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


class DialogueScreen:
    """One policy snapshot and one batch of private rows per write."""

    def __init__(
        self,
        session_id: str | None,
        fields: Sequence[str],
        policy: Policy | None = None,
        *,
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
        self._prefix = _marker_prefix(fields)
        texts = dict.fromkeys([*fields, session_id])
        self._spans = {text: list(_matches(text)) for text in texts if text is not None}
        self._known = {
            text[start:end]: kind
            for text, spans in self._spans.items()
            for start, end, kind in spans
        }
        if session_id:
            self.values = sum(1 for _ in self._replacements(session_id))
            classes = conversation_words(session_id, self.policy).classes
            if self.values or self.tier(session_id, classes) in {"ask", "never"}:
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

    def contains_value(self, text: str) -> bool:
        """Detect residual values in extracted text and normalized vocabulary codes."""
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
        """Protect an exact word repeated without its credential label in another field."""
        if self._known:
            for word in re.finditer(r"\S+", text):
                value = word[0].rstrip(_STOPS + ",")
                start = word.start()
                if value not in self._known:
                    inner = value.lstrip("(\"'[{`“‘")
                    start += len(value) - len(inner)
                    value = inner.rstrip(")\"']}`”’" + _STOPS + ",")
                if kind := self._known.get(value):
                    yield start, start + len(value), kind

    def _replacements(self, text: str) -> Iterator[_Span]:
        """Overlapping matches hide their entire union and count once."""
        pending = None
        for start, end, kind in merge(self._spans[text], self._copies(text), key=itemgetter(0)):
            if pending and start < pending[1]:
                pending = pending[0], max(pending[1], end), pending[2]
            else:
                if pending:
                    yield pending
                pending = start, end, kind
        if pending:
            yield pending

    def _hold(self, line_id: str, original: str, classes: frozenset[str], tier: str) -> str:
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
        if metadata and not any(a == 0 and b == len(text) for a, b, _ in self._replacements(text)):
            chars = list(text)
            for start, end, kind in self._replacements(text):
                marker = f"[{self._prefix}{_KINDS.get(kind, 'secret')}]"
                chars[start:end] = [marker] + [""] * (end - start - 1)
                self.values += 1
            masked = "".join(chars)
            classes = conversation_words(masked, self.policy).classes
            tier = self.tier(masked, classes)
            return self._hold(line_id, masked, classes or frozenset({"metadata"}), tier)
        chars = list(text)
        plain = list(text)
        for start, end, kind in self._replacements(text):
            marker = f"[{self._prefix}{_KINDS.get(kind, 'secret')}]"
            chars[start:end] = [marker] + [""] * (end - start - 1)
            plain[start:end] = [" "] * (end - start)
            self.values += 1
        for clause in _sentences(text):
            body = text[clause.start() : clause.end(1)]
            sentence = "".join(plain[clause.start() : clause.end()])
            classes = conversation_words(sentence, self.policy).classes
            if not chars[clause.start()]:
                classes |= conversation_words(clause[0], self.policy).classes
            if _BREAK.search(sentence):
                for separator in ("", " "):
                    classes |= conversation_words(
                        _BREAK.sub(separator, sentence), self.policy
                    ).classes
            start = clause.start() + len(body) - len(body.lstrip())
            end = clause.start() + len(body.rstrip())
            if not any(chars[start:end]):
                continue
            original = "".join(chars[start : clause.end()]).rstrip()
            tier = self.tier(original, classes)
            if tier not in {"ask", "never"}:
                continue
            if tier == "ask":
                held = tuple(sorted(classes))
                marker = f"[{self._prefix}held]"
                self.private.append(
                    PrivateSentence(self.session_id, line_id, held, original, marker)
                )
            else:
                self.removed = True
                marker = f"[{self._prefix}removed]"
            chars[start:end] = [marker] + [""] * (end - start - 1)
        return "".join(chars)

    def dialogue(
        self, messages: Sequence[dict[str, str]], title: str | None
    ) -> tuple[list[dict[str, str]], str | None]:
        """Keep role labels and replace names with stable aliases within this session."""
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
