"""Read permissions and visible fields for a single request."""

from __future__ import annotations

import hashlib
from collections.abc import Callable, Iterator, Sequence
from dataclasses import dataclass, field, replace
from datetime import datetime
from functools import cached_property
from typing import Any

from memoket_kite.agent.access import grants
from memoket_kite.agent.attached_rows import AttachedNote
from memoket_kite.agent.hosts.project import Project
from memoket_kite.agent.notes import NO_DEADLINE, PERSON, Caller, Deadline, QueryTimeout
from memoket_kite.agent.operations.screening import class_sets, classify, stored_policy
from memoket_kite.agent.storage.dates import utc_stamp
from memoket_kite.agent.storage.notes.records import Note, expired, note_problem
from memoket_kite.agent.storage.receipts import Receipt
from memoket_kite.governance import Decision, Policy, Request
from memoket_kite.governance import NoteFacts as PolicyInputs
from memoket_kite.governance.policy import place_of

# Treat oversized notes as secrets because recognition reads only a bounded prefix.
OUTSIDE_LIMITS = frozenset({"secret"})


@dataclass(frozen=True)
class AccessRequest:
    """Bind an access question to specific notes and decisions without retaining their text."""

    eligible: tuple[str, ...]
    excluded: tuple[str, ...]
    card_classes: tuple[tuple[str, tuple[str, ...]], ...] = ()
    classes: tuple[str, ...] = ()
    specific_digests: tuple[bytes, ...] = ()
    class_scope: tuple[str, ...] = ()
    other_classes: tuple[str, ...] = ()
    writers: tuple[str, ...] = ()
    snapshot: bytes = b""
    wanted: tuple[str, ...] = ()
    covered: tuple[tuple[str, str, str | None], ...] = ()


@dataclass(frozen=True)
class _Hold:
    classes: frozenset[str]
    specific: bool
    digest: bytes


@dataclass
class SessionScopes:
    """Keep approvals separate so their union cannot authorize a combined hold."""

    classes: set[frozenset[str]] = field(default_factory=set)
    specific_digests: set[bytes] = field(default_factory=set)

    def covers(self, hold: _Hold) -> bool:
        if hold.specific:
            return hold.digest in self.specific_digests
        return any(hold.classes <= scope for scope in self.classes)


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
        if note.sources is not None:
            row["sources"] = [
                {"by": item.by, "at": item.at}
                | ({"source": item.source} if item.source is not None else {})
                for item in note.contributors
            ]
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
    if note.valid_until is not None:
        row["valid_until"] = note.valid_until
    return row | {"by": note.by, "at": note.at, "action": decision.action, "rule": decision.rule}


ReadGroups = tuple[tuple[frozenset[str], str, str], ...]
PartialReads = dict[AttachedNote, tuple[Iterator[frozenset[str]], set[str]]]


def _read_classes(
    note: Note, policy: Policy, deadline: Deadline, partial: PartialReads
) -> ReadGroups:
    """Check both the union and each contribution with its own writer and trust."""
    if note_problem(note) is not None:
        return ((OUTSIDE_LIMITS, note.trust, note.by),)
    if isinstance(note, AttachedNote):
        windows, found = partial.pop(note, None) or (note.classifications(policy), set())
        try:
            while True:
                deadline.check()
                classes = next(windows, None)
                if classes is None:
                    return ((frozenset(found), note.trust, note.by),)
                found.update(classes)
        except QueryTimeout:
            partial[note] = windows, found
            raise
    contributors = note.contributors
    groups = []
    recognized = frozenset()
    sensitive = set()
    for item in contributors:
        classes, _ = classify(item.text or note.text, item.source, item.topics, policy)
        groups.extend((names, item.trust, item.by) for names in class_sets(classes, item.sensitive))
        recognized |= classes
        sensitive.update(item.sensitive)
    unions = [
        (names, item.trust, item.by)
        for names in class_sets(recognized, sensitive)
        for item in contributors
    ]
    return tuple(dict.fromkeys(unions + groups))


class Reader:
    """Apply policy and load grants only for held notes."""

    def __init__(
        self,
        caller: Caller,
        project: Project | None,
        interactive: bool,
        clock: Callable[[], datetime],
        load_grants: Callable[[datetime], Sequence[grants.Grant]],
        recognized: dict[Note, ReadGroups] | None,
        policy: Policy,
        receipt: Receipt,
        once: SessionScopes | None = None,
        deadline: Deadline = NO_DEADLINE,
        partial: PartialReads | None = None,
    ) -> None:
        self.once = once
        self.deadline = deadline
        self.covered: dict[str, tuple[str, str | None]] = {}
        self.requestable: set[str] = set()
        self.holds: dict[str, _Hold] = {}
        self.caller = caller
        self.project = project
        self.project_id = project.id if project else None
        self.interactive = interactive
        self._clock = clock
        self._load_grants = load_grants
        self._recognized = recognized
        self._partial = partial if partial is not None else {}
        self.policy = policy
        self.receipt = receipt
        self.person = caller == PERSON
        agent = "cli" if self.person and not interactive else caller.name
        self.request = Request(agent, crossing=receipt.crossing)
        self._grants: list[grants.Grant] | None = None

    def _policy_result(
        self, facts: PolicyInputs, groups: ReadGroups, request: Request
    ) -> tuple[Decision, tuple[Decision, ...]]:
        policy = stored_policy(self.policy, facts.classes)
        first = policy.decide_read(facts, request)
        if len(groups) <= 1:
            return first, (first,)
        results = [first]
        for classes, trust, by in groups[1:]:
            source = replace(facts, classes=classes, trust=trust, by=by)
            results.append(policy.decide_read(source, request))
        for action in ("withhold", "summary"):
            for result in results:
                if result.action == action and not result.asked:
                    return result, ()
        asks = [result for result in results if result.asked]
        if not asks:
            return first, ()
        classes = frozenset().union(*(r.decided_by for r in asks))
        return replace(asks[0], decided_by=classes), tuple(results)

    def decide(
        self, facts: PolicyInputs, note: Note | None = None, groups: ReadGroups = ()
    ) -> Decision:
        decision, results = self._policy_result(facts, groups, self.request)
        if self.person:
            if self.interactive and decision.action == "summary":
                return Decision("share", "kite.read.person")
            return decision
        if not decision.asked or facts.place != "same-project" or self.project is None:
            return decision
        # Access requests always use the local rules, even for an all-projects search.
        if note is not None and (
            not self.request.crossing
            or self._policy_result(facts, groups, Request(self.request.agent))[0].asked
        ):
            self.requestable.add(note.id)
        specific = any(result.asked and not result.decided_by for result in results)
        checking = self.receipt.op == "request_access"
        digest = b""
        if checking or (specific and self.once is not None):
            digest = approval_digest(self.request.agent, note, groups, results)
        hold = _Hold(decision.decided_by, specific, digest)
        if checking and note is not None:
            self.holds[note.id] = hold
        grant = None if specific else self._matching_grant(hold.classes)
        if grant is not None:
            if note is not None:
                self.receipt.authorized(note.id, grant.id)
                self.covered[note.id] = ("kite.read.granted", grant.id)
            return Decision("share", "kite.read.granted")
        if self.once is None or not self.once.covers(hold):
            return decision
        if note is not None:
            self.covered[note.id] = ("kite.read.once", None)
        return Decision("share", "kite.read.once")

    def _matching_grant(self, classes: frozenset[str]) -> grants.Grant | None:
        assert self.project is not None
        if self._grants is None:
            self._grants = [
                grant
                for grant in self._load_grants(self._clock())
                if grant.agent == self.request.agent and grant.project in self.project.ids
            ]
        return next((grant for grant in self._grants if classes.issubset(grant.classes)), None)

    @cached_property
    def _today(self) -> str:
        return utc_stamp(self._clock())[:10]

    def _current(self, note: Note) -> bool:
        return note.superseded_at is None and (
            note.valid_until is None or not expired(note, self._today)
        )

    def fields(self, note: Note, decision: Decision, classes: frozenset[str]) -> dict[str, Any]:
        requestable = note.id in self.requestable and self._current(note)
        return visible_fields(note, decision, classes, requestable=requestable)

    def decisions(
        self, notes: Iterator[Note] | Sequence[Note]
    ) -> list[tuple[Note, Decision, frozenset[str]]]:
        """Return read decisions and recognized classes for each note."""
        policy = self.policy
        recognized = self._recognized
        decisions = {}
        decided = []
        for note in notes:
            self.deadline.tick()
            if self.receipt.op == "request_access" and not self._current(note):
                continue
            groups = recognized.get(note) if recognized is not None else None
            if groups is None:
                groups = _read_classes(note, policy, self.deadline, self._partial)
                if recognized is not None:
                    recognized[note] = groups
            place = place_of(note.scope, note.project, self.project_id)
            inputs = (groups, place, note.speaker, note.origin)
            decision = decisions.get(inputs)
            if decision is None:
                classes, trust, by = groups[0]
                facts = PolicyInputs(classes, place, note.speaker, note.origin, trust, by=by)
                decision = self.decide(facts, note, groups)
                if not decision.asked and note.id not in self.covered:
                    decisions[inputs] = decision
            decided.append((note, decision, groups[0][0]))
        return decided

    def readable(self, notes: Sequence[Note]) -> list[tuple[Note, str]]:
        """Return fully readable local notes with their deciding rules."""
        decided = self.decisions(notes)
        return [
            (note, decision.rule) for note, decision, _ in decided if decision.action == "share"
        ]

    def current(self, candidates: Iterator[Note]) -> list[tuple[Note, Decision, frozenset[str]]]:
        """Count visible expirations without reviving superseded notes."""
        receipt = self.receipt
        heads = (note for note in candidates if note.superseded_at is None)
        decided = self.decisions(heads)
        if not any(note.valid_until for note, _, _ in decided):
            return decided
        current = []
        for item in decided:
            note, decision, _ = item
            if decision.action != "withhold" and not self._current(note):
                receipt.decided(decision.rule)
                receipt.expired += 1
            else:
                current.append(item)
        return current

    def visible(
        self, decided: Sequence[tuple[Note, Decision, frozenset[str]]]
    ) -> list[dict[str, Any]]:
        rows = []
        for note, decision, classes in decided:
            self.deadline.tick()
            self.receipt.decided(decision.rule)
            if decision.action == "withhold":
                self.receipt.withheld += 1
            else:
                rows.append(self.fields(note, decision, classes))
        return rows
