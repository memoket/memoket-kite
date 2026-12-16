"""Read permissions and visible fields for a single request."""

from __future__ import annotations

import hashlib
from collections.abc import Iterator, Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from memoket_kite.agent.access import grants
from memoket_kite.agent.notes import PERSON
from memoket_kite.agent.operations.screening import classify
from memoket_kite.agent.storage.notes.records import Note, note_problem
from memoket_kite.agent.storage.receipts import Receipt
from memoket_kite.governance import Decision, NoteFacts, Policy, Request
from memoket_kite.governance.policy import place_of

if TYPE_CHECKING:
    from memoket_kite.agent.memory import AgentMemory


# Treat oversized notes as secrets because recognition reads only a bounded prefix.
OUTSIDE_LIMITS = frozenset({"secret"})


@dataclass(frozen=True)
class AccessRequest:
    """Bind an access question to specific notes and decisions without retaining their text."""

    eligible: tuple[str, ...]
    excluded: tuple[str, ...]
    classes: tuple[str, ...] = ()
    classless: tuple[bytes, ...] = ()
    snapshot: bytes = b""
    wanted: tuple[str, ...] = ()
    covered: tuple[tuple[str, str, str | None], ...] = ()


@dataclass
class SessionScopes:
    """Keep approvals separate so their union cannot authorize a combined hold."""

    classes: set[frozenset[str]] = field(default_factory=set)
    classless: set[bytes] = field(default_factory=set)

    def covers(self, note: Note | None, decision: Decision) -> bool:
        if decision.decided_by:
            return any(decision.decided_by <= scope for scope in self.classes)
        return note is not None and approval_digest(note, decision.rule) in self.classless


def approval_digest(*parts: object) -> bytes:
    """Bind consent to the original inputs without retaining their contents."""
    return hashlib.sha256(repr(parts).encode()).digest()


def visible_fields(
    note: Note, decision: Decision, classes: frozenset[str], *, requestable: bool = False
) -> dict[str, Any]:
    """Discard protected fields before ranking, counting or budgeting a read."""
    row: dict[str, Any] = {"id": note.id, "kind": note.kind}
    if decision.action == "share":
        row.update(text=note.text, topics=list(note.topics))
        if note.source is not None:
            row["source"] = note.source
    else:
        row["classes"] = sorted(classes)
        if decision.asked:
            row["held"] = "ask"
            row["requestable"] = requestable
    if note.project_name:
        row["project"] = note.project_name
    if decision.action == "share":
        row["scope"] = note.scope
    if note.speaker == "other":
        row["speaker"] = "other"
    return row | {"by": note.by, "at": note.at, "action": decision.action, "rule": decision.rule}


class Reader:
    """Apply policy and load grants only for held notes."""

    def __init__(
        self,
        memory: AgentMemory,
        policy: Policy,
        receipt: Receipt,
        once: SessionScopes | None = None,
    ) -> None:
        self.once = once
        self.covered: dict[str, tuple[str, str | None]] = {}
        self.requestable: set[str] = set()
        self.memory = memory
        self.policy = policy
        self.receipt = receipt
        self.person = memory.caller == PERSON
        agent = "cli" if self.person and not memory.interactive else memory.caller.name
        self.request = Request(agent, crossing=receipt.crossing)
        self._grants: list[grants.Grant] | None = None

    def decide(self, facts: NoteFacts, note: Note | None = None) -> Decision:
        decision = self.policy.decide_read(facts, self.request)
        if self.person:
            if self.memory.interactive and decision.action == "summary":
                return Decision("share", "kite.read.person")
            return decision
        if not decision.asked or facts.place != "same-project" or self.memory.project is None:
            return decision
        # Access requests always use the local rules, even for an all-projects search.
        if note is not None and (
            not self.request.crossing
            or self.policy.decide_read(facts, Request(self.request.agent)).asked
        ):
            self.requestable.add(note.id)
        grant = self._matching_grant(decision.decided_by) if decision.decided_by else None
        if grant is not None:
            if note is not None:
                self.receipt.authorized(note.id, grant.id)
                self.covered[note.id] = ("kite.read.granted", grant.id)
            return Decision("share", "kite.read.granted")
        if self.once is None or not self.once.covers(note, decision):
            return decision
        if note is not None:
            self.covered[note.id] = ("kite.read.once", None)
        return Decision("share", "kite.read.once")

    def _matching_grant(self, classes: frozenset[str]) -> grants.Grant | None:
        assert self.memory.project is not None
        if self._grants is None:
            self._grants = [
                grant
                for grant in grants.list_grants(self.memory._file, self.memory._clock())
                if grant.agent == self.request.agent and grant.project in self.memory.project.ids
            ]
        return next((grant for grant in self._grants if classes.issubset(grant.classes)), None)

    def fields(self, note: Note, decision: Decision, classes: frozenset[str]) -> dict[str, Any]:
        return visible_fields(note, decision, classes, requestable=note.id in self.requestable)

    def decisions(
        self, notes: Iterator[Note] | Sequence[Note]
    ) -> list[tuple[Note, Decision, frozenset[str]]]:
        """Return read decisions and recognized classes for each note."""
        policy = self.policy
        recognized = self.memory._recognized
        if policy is not self.memory._recognized_by:
            recognized.clear()
            self.memory._recognized_by = policy
        decisions = {}
        decided = []
        for note in notes:
            classes = recognized.get(note)
            if classes is None:
                if note_problem(note) is None:
                    classes, _ = classify(note.text, note.source, note.topics, policy)
                else:
                    classes = OUTSIDE_LIMITS
                recognized[note] = classes
            place = place_of(note.scope, note.project, self.memory._project_id)
            inputs = (classes, place, note.speaker, note.origin, note.trust, note.by)
            decision = decisions.get(inputs)
            if decision is None:
                facts = NoteFacts(*inputs[:5], by=note.by)
                decision = self.decide(facts, note)
                if not decision.asked and decision.rule not in (
                    "kite.read.granted",
                    "kite.read.once",
                ):
                    decisions[inputs] = decision
            decided.append((note, decision, classes))
        return decided

    def readable(self, notes: Sequence[Note]) -> list[tuple[Note, str]]:
        """Return fully readable local notes with their deciding rules."""
        decided = self.decisions(self.memory._candidates(notes, False))
        return [
            (note, decision.rule) for note, decision, _ in decided if decision.action == "share"
        ]

    def visible(
        self, decided: Sequence[tuple[Note, Decision, frozenset[str]]]
    ) -> list[dict[str, Any]]:
        rows = []
        for note, decision, classes in decided:
            self.receipt.decided(decision.rule)
            if decision.action == "withhold":
                self.receipt.withheld += 1
            else:
                rows.append(self.fields(note, decision, classes))
        return rows
