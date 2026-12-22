"""Apply a batch of governed notes under one writer lock."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import TYPE_CHECKING, Protocol

from memoket_kite.agent.access import keychain, secret_names, secret_offers
from memoket_kite.agent.access.reader import Reader, visible_fields
from memoket_kite.agent.hosts.project import Project
from memoket_kite.agent.notes import (
    NO_PROJECT,
    PERSON,
    Caller,
    NoteError,
    NoteInput,
)
from memoket_kite.agent.operations import recall
from memoket_kite.agent.operations.screening import (
    FieldClasses,
    ScreenedNote,
    class_sets,
    screen_batch,
    write_decision,
)
from memoket_kite.agent.storage.accounts import index as access_index
from memoket_kite.agent.storage.accounts.rows import placeholder
from memoket_kite.agent.storage.erasure.fingerprint import canonical
from memoket_kite.agent.storage.notes.codebook import contribution_decision
from memoket_kite.agent.storage.notes.edit import Edit
from memoket_kite.agent.storage.notes.records import (
    Draft,
    Source,
    Writer,
    expired,
    is_attached_id,
    repeated_field,
)
from memoket_kite.agent.storage.notes.records import (
    Note as StoredNote,
)
from memoket_kite.agent.storage.notes.revisions import linked_notes
from memoket_kite.agent.storage.receipts import Receipt
from memoket_kite.core.algebra import tokenize
from memoket_kite.errors import StorageError
from memoket_kite.governance import Decision, Policy, Request
from memoket_kite.governance import NoteFacts as PolicyInputs
from memoket_kite.governance.policy import FORGOTTEN, place_of

if TYPE_CHECKING:
    from memoket_kite.agent.read_cache import ReadCache

FORGOTTEN_RULE = "kite.write.forgotten"
INVALID = "kite.write.invalid"
REPLACES = "kite.write.replaces"
SUPERSEDES = "kite.write.supersedes"
READ_ONLY = "kite.write.read-only"
SECRET_NOTICE = (
    "KITE did not store a secret. The person can keep it in the system keychain with: "
    "kite secret add NAME"
)


def _policy_refusal(
    index: int, fields: FieldClasses, decision: Decision, repeated: str | None
) -> dict[str, object]:
    if FORGOTTEN in decision.decided_by and repeated is not None:
        field = repeated
    else:
        field = next((name for name, classes in fields if classes & decision.decided_by), "note")
    if decision.rule == "kite.write.secret":
        secret = any(name == field and "secret" in classes for name, classes in fields)
        code = "secret" if secret else "never"
    elif decision.rule == FORGOTTEN_RULE:
        code = "forgotten"
    else:
        code = "policy"
    refused = _refused(index, field, code, decision.rule)
    if "secret" in decision.decided_by:
        refused["notice"] = SECRET_NOTICE
    return refused


def _refused(index: int, field: str, code: str, rule: str) -> dict[str, object]:
    return {"index": index, "field": field, "code": code, "rule": rule}


Key = tuple[str, ...]


def match_key(note: StoredNote | ScreenedNote) -> Key:
    """Keep the writer's words distinct from quotations."""
    whose = "other" if note.speaker == "other" else "self"
    return (whose, note.scope, canonical(note.text))


@dataclass
class _Matches:
    own: dict[Key, str] = field(default_factory=dict)
    shared: dict[Key, StoredNote] = field(default_factory=dict)
    session: dict[tuple[Key, str | None], str] = field(default_factory=dict)

    def resolve_match(
        self, draft: ScreenedNote, receipt: Receipt
    ) -> tuple[str | None, StoredNote | None]:
        """Return an existing ID and the note that needs a new contribution, if any."""
        key = match_key(draft)
        found = self.own.get(key)
        if found is None and not draft.supersedes and not draft.replaces and not draft.sensitive:
            found = self.session.get((key, draft.source))
        if found is not None:
            return (found, None) if found not in receipt.superseded else (None, None)
        shared = self.shared.get(key)
        if shared is None or shared.id in receipt.superseded:
            return None, None
        return shared.id, None if shared.id in receipt.merged else shared


def _known(
    reader: Reader,
    current: Sequence[StoredNote],
    readable: Sequence[tuple[StoredNote, str]],
    key: Callable[[StoredNote], Key],
) -> _Matches:
    known = _Matches()
    if reader.caller.origin != "agent":
        return known
    shared = {note.id: rule for note, rule in readable}
    for note in current:
        if note.origin != "agent" or note.project != reader.project_id:
            continue
        if _owns(reader.caller, note):
            known.own[key(note)] = note.id
        elif reader.project and note.id in shared:
            match = key(note)
            if shared[note.id] == "kite.read.once":
                for source in note.contributors:
                    known.session.setdefault((match, source.source), note.id)
            else:
                known.shared.setdefault(match, note)
    return known


@dataclass(frozen=True)
class _WriteContext:
    edit: Edit
    at: str
    known: _Matches
    readable: Sequence[tuple[StoredNote, str]]
    conflicts: set[str]
    removable: dict[str, StoredNote]
    reserved: set[str]
    predecessors: dict[str, StoredNote]


@dataclass(frozen=True)
class _Stored:
    index: int
    draft: ScreenedNote
    id: str
    rule: str
    existing: bool
    merged: bool
    superseded: int
    placeholders: tuple[str, ...]
    readable: bool
    suggest_predecessors: bool


def _cut(text: str, limit: int) -> str:
    return text if len(text) <= limit else text[: limit - 1] + "…"


def _title(item: _Stored) -> str:
    text = item.draft.text.splitlines()[0]
    for name in item.placeholders:
        text = text.replace(placeholder(name), "[secret]")
    return _cut(" ".join(text.split()), 80)


def _suggestions(
    stored: Sequence[_Stored],
    receipt: Receipt,
    readable: Sequence[tuple[StoredNote, str]],
    cache: ReadCache,
    retired: set[str],
) -> list[dict[str, object]]:
    """Compare each new note only to live notes and earlier readable drafts."""
    pools = {item.draft.scope: [] for item in stored if item.suggest_predecessors}
    if pools:
        excluded = retired.union(item.id for item in stored)
        for note, rule in readable:
            if (
                note.scope in pools
                and note.origin == "agent"
                and note.id not in excluded
                and rule != "kite.read.once"
            ):
                pools[note.scope].append(visible_fields(note, Decision("share", rule), frozenset()))
    rows = []
    batch: list[tuple[str, Draft]] = []
    for item in stored:
        row: dict[str, object] = {"index": item.index, "id": item.id}
        if item.merged:
            row["merged"] = True
        if item.superseded:
            row["superseded"] = item.superseded
        if item.placeholders:
            row["placeholders"] = list(item.placeholders)
        rows.append(row)
        if item.existing:
            row["existing"] = True
            receipt.disclosed(item.id, "existing", item.rule)
            continue
        hints = recall.similar(cache.comparison_fingerprint, item.draft, readable, batch, retired)
        shared = {note_id: rule for note_id, rule in hints if rule is not None}
        if hints:
            row["similar"] = [note_id for note_id, _ in hints]
        matches = []
        if item.suggest_predecessors:
            draft = item.draft
            terms = frozenset(tokenize(" ".join((draft.text, *draft.topics))))
            matches = recall.ranked(pools[draft.scope], terms, cache.bag)[: recall.SIMILAR_LIMIT]
            if matches:
                row["may_supersede"] = [
                    {"id": match["id"], "text": _cut(match["text"], 160)} for match in matches
                ]
        recall.disclose(receipt, matches, shared)
        if item.readable:
            batch.append((item.id, item.draft))
        receipt.disclosed(item.id, "store", item.rule)
    return rows


class Batch:
    """One request, screened before the transaction and applied to its original snapshot."""

    def __init__(
        self,
        reader: Reader,
        notes: Sequence[NoteInput],
        path: Path,
        values: dict[int, dict[str, str]],
        copies: dict[int, str] | None,
    ) -> None:
        self.reader = reader
        self.receipt = reader.receipt
        self.path = path
        self.values = values
        self.items: list[tuple[secret_names.SecretName, str]] = []
        self.refused: list[dict[str, object]] = []
        self.missing: dict[str, None] = {}
        checked, invalid, rejected = screen_batch(notes, reader.policy)
        for index, invalid_field in invalid.items():
            self.receipt.decided(INVALID)
            refusal = _refused(index, invalid_field, "invalid", INVALID)
            if invalid_field == "sensitive":
                refusal["notice"] = "Valid sensitive classes: " + ", ".join(
                    sorted(reader.policy.classes)
                )
            self.refused.append(refusal)
        self.copies = secret_offers.detect(checked, rejected).copies if copies is None else copies
        self.checked = []
        for index, draft in checked:
            if any(map(is_attached_id, draft.replaces or draft.supersedes)):
                field = "replaces" if draft.replaces else "supersedes"
                self.receipt.decided(READ_ONLY)
                self.refused.append(_refused(index, field, "read_only", READ_ONLY))
            else:
                self.checked.append((index, draft))
        if self.reader.project is None and any(note.scope == "project" for _, note in self.checked):
            raise NoteError(NO_PROJECT)

    def _protect_retries(self, known: _Matches, today: str) -> set[str]:
        reserved = set()
        for index, note in self.checked:
            if index in self.values or index in self.copies or expired(note, today):
                continue
            found, _ = known.resolve_match(note, self.receipt)
            if found is not None:
                reserved.add(found)
        return reserved

    def _check_targets(
        self,
        index: int,
        note: ScreenedNote,
        retry: str | None,
        context: _WriteContext,
    ) -> bool:
        unavailable = [
            old
            for old in note.replaces
            if old not in context.removable or (old in context.reserved and old != retry)
        ]
        if unavailable:
            self.missing.update(dict.fromkeys(unavailable))
            self.receipt.decided(REPLACES)
            self.refused.append(_refused(index, "replaces", "policy", REPLACES))
            return False
        if note.supersedes:
            targets = _predecessors(context.predecessors, note, self.reader)
            missing = [
                old
                for old in note.supersedes
                if old not in targets or old in self.receipt.superseded
            ]
            if missing:
                self.missing.update(dict.fromkeys(missing))
                self.receipt.decided(SUPERSEDES)
                refusal = _refused(index, "supersedes", "not_found", SUPERSEDES)
                refusal["notice"] = (
                    "Draft not stored. Resend without the missing id or use a current id."
                )
                self.refused.append(refusal)
                return False
        return True

    def _apply_draft(
        self,
        index: int,
        note: ScreenedNote,
        rule: str,
        context: _WriteContext,
        found: str | None,
        existing: StoredNote | None,
    ) -> _Stored:
        edit, at = context.edit, context.at
        caller = self.reader.caller
        readable = False
        suggest_predecessors = False
        if found is not None:
            note_id = found
            if existing is not None:
                source = Source(
                    caller.name,
                    at,
                    note.source,
                    caller.writer.trust,
                    note.topics,
                    note.kind,
                    text=note.text if note.text != existing.text else None,
                    sensitive=note.sensitive,
                )
                edit.merge(existing, source)
                self.receipt.merged.append(found)
        else:
            note_id = edit.add(
                note, writer=_writer(caller, note), project=self.reader.project, at=at
            )
            for name, value in self.values.get(index, {}).items():
                item = secret_names.SecretName(access_index.memory_id(self.path), name, note_id, at)
                self.items.append((item, value))
            if not expired(note, at[:10]):
                if caller.origin == "agent":
                    suggest_predecessors = (
                        self.reader.project is not None
                        and index not in self.values
                        and not note.replaces
                        and not note.supersedes
                    )
                    context.known.own[match_key(note)] = note_id
                facts = _draft_facts(
                    caller, self.reader.project_id, note, note.classes, by=caller.name
                )
                groups = tuple(
                    (classes, facts.trust, caller.name)
                    for classes in class_sets(note.recognized, note.sensitive)
                )
                readable = self.reader.decide(facts, groups=groups).action == "share"
        superseded = 0
        for old in note.supersedes:
            if old != note_id:
                edit.supersede(context.predecessors[old], note_id, by=caller.name, at=at)
                self.receipt.superseded.append(old)
                superseded += 1
        return _Stored(
            index,
            note,
            note_id,
            rule,
            existing=found is not None,
            merged=existing is not None,
            superseded=superseded,
            placeholders=tuple(self.values.get(index, {})),
            readable=readable,
            suggest_predecessors=suggest_predecessors,
        )

    def _context(
        self,
        edit: Edit,
        candidates: Sequence[StoredNote],
        at: str,
        key: Callable[[StoredNote], Key],
    ) -> _WriteContext:
        today = at[:10]
        reader = self.reader
        replacements = {old for _, note in self.checked for old in note.replaces}
        predecessors = {old for _, note in self.checked for old in note.supersedes}
        current = [
            note for note in candidates if note.superseded_at is None and not expired(note, today)
        ]
        readable = reader.readable(current)
        known = _known(reader, current, readable, key)
        eligible = removable(candidates, replacements, reader.caller, reader)
        return _WriteContext(
            edit=edit,
            at=at,
            known=known,
            readable=readable,
            conflicts=replacements & predecessors,
            removable=eligible,
            reserved=self._protect_retries(known, today) if eligible else set(),
            predecessors={n.id: n for n in candidates if n.id in predecessors}
            if predecessors
            else {},
        )

    def apply(
        self,
        edit: Edit,
        candidates: Sequence[StoredNote],
        at: str,
        cache: ReadCache,
        *,
        include_titles: bool,
    ) -> dict[str, list[object]]:
        today = at[:10]
        reader, receipt = self.reader, self.receipt
        context = self._context(edit, candidates, at, cache.match_key)
        stored = []
        for index, note in self.checked:
            if index in self.copies and not note.declared_never:
                receipt.decided("kite.write.secret")
                self.refused.append(
                    _refused(index, self.copies[index], "secret", "kite.write.secret")
                    | {"notice": SECRET_NOTICE}
                )
                continue
            if context.conflicts.intersection(note.replaces or note.supersedes):
                field = "replaces" if note.replaces else "supersedes"
                receipt.decided(INVALID)
                self.refused.append(_refused(index, field, "invalid", INVALID))
                continue
            decision, repeated = decide_write(
                reader.caller, reader.project_id, note, edit, reader.policy
            )
            found, existing = (None, None)
            if not expired(note, today) and index not in self.values:
                found, existing = context.known.resolve_match(note, receipt)
            retry = found if existing is None else None
            if decision.action != "store" and not (retry and decision.rule == FORGOTTEN_RULE):
                receipt.decided(decision.rule)
                self.refused.append(_policy_refusal(index, note.fields, decision, repeated))
                continue
            if not self._check_targets(index, note, retry, context):
                continue
            if retry and note.sensitive:
                current, item = edit.contribution(retry, reader.caller.name)
                merged = tuple(dict.fromkeys(item.sensitive + note.sensitive))
                if merged != item.sensitive:
                    item = replace(item, sensitive=merged)
                    # A similar forgotten note cannot block a stricter label.
                    decision = contribution_decision(current, item, reader.policy, forgotten=False)
                    if decision.action != "store":
                        receipt.decided(decision.rule)
                        self.refused.append(_policy_refusal(index, note.fields, decision, None))
                        continue
                    edit.tighten(current, item)
            receipt.decided(decision.rule)
            stored.append(self._apply_draft(index, note, decision.rule, context, found, existing))
        _rebind_links(edit, reader.project, stored)
        kept = {item.id for item in stored}
        replaced = {old for item in stored for old in item.draft.replaces} - kept
        gone = [n for ident, n in context.removable.items() if ident in replaced]
        retired = remove(edit, gone, reader.caller, "replaced", at, receipt)
        retired.update(receipt.superseded)
        rows = _suggestions(stored, receipt, context.readable, cache, retired)
        if include_titles:
            for row, item in zip(rows, stored, strict=True):
                row["title"] = _title(item)
        return self.result(rows)

    def result(self, stored: list[dict[str, object]]) -> dict[str, list[object]]:
        receipt = self.receipt
        self.refused.sort(key=lambda entry: entry["index"])
        receipt.refused = len(self.refused)
        result = {
            "stored": stored,
            "refused": self.refused,
            "forgot": receipt.forgot,
            "not_found": list(self.missing),
        }
        if receipt.superseded:
            result["superseded"] = receipt.superseded
        if receipt.withdrawn:
            result["withdrawn"] = receipt.withdrawn
        return result


class RecordReceipt(Protocol):
    def __call__(self, receipt: Receipt, at: str, *, changed: bool) -> None: ...


def commit_batch(
    account: RecordReceipt,
    edit: Edit,
    receipt: Receipt,
    at: str,
    backend: keychain.Keychain | None,
    before: list[secret_names.SecretName],
    items: list[tuple[secret_names.SecretName, str]],
) -> None:
    """Commit the edit before recording its receipt, under the same writer locks."""
    failure = None
    if backend is not None and items:
        failure = secret_offers.commit(edit, backend, before, items)
        changed = True
    else:
        changed = edit.commit()
    try:
        account(receipt, at, changed=changed)
    except StorageError as error:
        if not changed:
            raise
        raise secret_offers.CommittedError(str(error)) from error
    if failure is not None:
        raise secret_offers.CommittedError(str(failure)) from failure


def _rebind_links(edit: Edit, project: Project | None, stored: Sequence[_Stored]) -> None:
    if not project or len(project.ids) <= 1:
        return
    linked = set()
    for item in stored:
        for old in item.draft.supersedes:
            if old != item.id:
                linked.update((old, item.id))
    if linked:
        alias_ids = project.ids - {project.id}
        aliases = [n for n in linked_notes(edit.snapshot.notes, linked) if n.project in alias_ids]
        if aliases:
            edit.rebind(aliases, project)


def _owns(caller: Caller, note: StoredNote) -> bool:
    return note.origin == "agent" and (
        note.by == caller.name
        or bool(note.sources and any(item.by == caller.name for item in note.sources))
    )


def _writable_ids(notes: Sequence[StoredNote], caller: Caller, reader: Reader | None) -> set[str]:
    """Owners can write their own notes. Session approvals only permit reading."""
    if caller == PERSON:
        return {note.id for note in notes}
    writable = {note.id for note in notes if _owns(caller, note)}
    if reader is not None:
        writable.update(n.id for n, rule in reader.readable(notes) if rule != "kite.read.once")
    return writable


def _predecessors(
    candidates: dict[str, StoredNote], draft: ScreenedNote, reader: Reader
) -> set[str]:
    """Find eligible predecessors in the draft's scope, including expired notes."""
    possible = [
        note
        for old in draft.supersedes
        if (note := candidates.get(old)) is not None
        and note.scope == draft.scope
        and (reader.project is not None or note.project is None)
        and note.superseded_at is None
    ]
    return _writable_ids(possible, reader.caller, reader if reader.project else None)


def removable(
    candidates: Sequence[StoredNote],
    ids: set[str],
    caller: Caller,
    reader: Reader | None,
    *,
    chain: bool = False,
) -> dict[str, StoredNote]:
    """A readable shared note can link revisions even if it cannot be erased."""
    if not ids:
        return {}
    possible = [note for note in candidates if chain or note.id in ids]
    protected: set[str] = set()
    if caller.origin == "agent":
        writable = _writable_ids(possible, caller, reader)
        possible = [note for note in possible if note.id in writable]
        protected = {
            note.id for note in possible if note.sources is not None and not _owns(caller, note)
        }
    if chain:
        possible = linked_notes(possible, ids - protected)
    return {note.id: note for note in possible if note.id not in protected}


def remove(
    edit: Edit,
    targets: Sequence[StoredNote],
    caller: Caller,
    reason: str,
    at: str,
    receipt: Receipt,
) -> set[str]:
    gone = []
    for note in targets:
        if note.sources and caller.origin == "agent":
            edit.withdraw(note, by=caller.name, at=at, reason=reason)
            receipt.withdrawn.append(note.id)
        else:
            gone.append(note)
            receipt.forgot.append(note.id)
    if gone:
        edit.forget(gone, by=caller.name, at=at, reason=reason)
    return set(receipt.forgot) | set(receipt.withdrawn)


def decide_write(
    caller: Caller, project_id: str | None, note: ScreenedNote, edit: Edit, policy: Policy
) -> tuple[Decision, str | None]:
    repeated = repeated_field(note.text, note.source, edit.snapshot.tombstones, edit.salt)
    facts = _draft_facts(caller, project_id, note, note.recognized, forgotten=repeated is not None)
    return write_decision(policy, facts, Request(caller.name), note.sensitive), repeated


def _writer(caller: Caller, note: ScreenedNote) -> Writer:
    """Keep the caller as writer when quoting another speaker."""
    writer = caller.writer
    return replace(writer, speaker="other") if note.speaker == "other" else writer


def _draft_facts(
    caller: Caller,
    project_id: str | None,
    note: ScreenedNote,
    classes: frozenset[str],
    *,
    forgotten: bool = False,
    by: str | None = None,
) -> PolicyInputs:
    writer = _writer(caller, note)
    return PolicyInputs(
        classes=classes,
        place=place_of(note.scope, project_id, project_id),
        speaker=writer.speaker,
        origin=writer.origin,
        trust=writer.trust,
        forgotten=forgotten,
        by=by,
    )
