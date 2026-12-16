"""Apply a batch of governed notes under one writer lock."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import replace
from typing import TYPE_CHECKING

from memoket_kite.agent.access import keychain, secret_names, secret_offers
from memoket_kite.agent.access.reader import Reader, SessionScopes
from memoket_kite.agent.notes import (
    MAX_NOTES,
    NO_PROJECT,
    NoteError,
    NoteInput,
)
from memoket_kite.agent.operations import recall
from memoket_kite.agent.operations.screening import FieldClasses, ScreenedNote, screen_batch
from memoket_kite.agent.storage.accounts import index as access_index
from memoket_kite.agent.storage.erasure.fingerprint import canonical, note_fingerprints
from memoket_kite.agent.storage.notes.edit import Edit
from memoket_kite.agent.storage.notes.records import Draft, Note, Writer
from memoket_kite.agent.storage.receipts import Receipt
from memoket_kite.errors import StorageError
from memoket_kite.governance import Decision, NoteFacts, Policy, Request
from memoket_kite.governance.policy import FORGOTTEN, place_of

if TYPE_CHECKING:
    from memoket_kite.agent.memory import AgentMemory

FORGOTTEN_RULE = "kite.write.forgotten"
INVALID = "kite.write.invalid"
REPLACES = "kite.write.replaces"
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


def _protect_retries(
    removable: dict[str, Note],
    checked: Sequence[tuple[int, ScreenedNote]],
    known: dict[tuple[str, ...], str],
    skipped: set[int],
) -> None:
    for index, note in checked:
        if index in skipped:
            continue
        if existing := _existing_id(known, match_key(note)):
            removable.pop(existing, None)


def _existing_id(known: dict[tuple[str, ...], str], key: tuple[str, ...]) -> str | None:
    return known.get(key[:3]) or known.get(key)


def match_key(note: Note | ScreenedNote) -> tuple[str, ...]:
    """Match retries by speaker, scope and text. Other writers must also match the source."""
    whose = "other" if note.speaker == "other" else "self"
    return (whose, note.scope, canonical(note.text), note.source or "")


def remember(
    memory: AgentMemory,
    notes: Sequence[NoteInput],
    values: dict[int, dict[str, str]],
    backend: keychain.Keychain | None,
    before: list[secret_names.SecretName],
    copies: dict[int, str] | None = None,
    *,
    once: SessionScopes | None = None,
) -> dict[str, list[object]]:
    """Commit accepted notes, replacements and any approved placeholders together."""
    if not notes:
        raise NoteError("give at least one note")
    if len(notes) > MAX_NOTES:
        raise NoteError(f"give at most {MAX_NOTES} notes per call")
    policy = memory._policy()
    receipt = Receipt("remember", memory.caller.name, memory._project_id)
    refused: list[dict[str, object]] = []
    checked, invalid, rejected = screen_batch(notes, policy)
    for index, invalid_field in invalid.items():
        receipt.decided(INVALID)
        refused.append(_refused(index, invalid_field, "invalid", INVALID))
    if memory.project is None and any(note.scope == "project" for _, note in checked):
        raise NoteError(NO_PROJECT)
    if copies is None:
        copies = secret_offers.detect(checked, rejected).copies
    at = memory._now()
    stored: list[dict[str, object]] = []
    replaces: set[str] = set()
    missing: dict[str, None] = {}
    items = []
    with memory._file.edit(policy=policy) as edit:
        reader = Reader(memory, policy, receipt, once)
        readable = reader.readable(memory._fresh(edit.snapshot).notes)
        known = _known(memory, edit, [note for note, _ in readable])
        targets = {key for _, note in checked for key in note.replaces}
        removable = memory._removable(edit, targets, reader)
        if removable:
            _protect_retries(removable, checked, known, values.keys() | copies.keys())
        batch: list[tuple[str, Draft]] = []
        for index, note in checked:
            if index in copies:
                receipt.decided("kite.write.secret")
                refused.append(
                    _refused(index, copies[index], "secret", "kite.write.secret")
                    | {"notice": SECRET_NOTICE}
                )
                continue
            decision, repeated = decide_write(memory, note, edit, policy)
            key = match_key(note)
            found = None if index in values else _existing_id(known, key)
            # A retry of a live note is answered even when a forgotten note resembles it.
            if decision.action != "store" and not (found and decision.rule == FORGOTTEN_RULE):
                receipt.decided(decision.rule)
                refused.append(_policy_refusal(index, note.fields, decision, repeated))
                continue
            unavailable = [
                target for target in note.replaces if target != found and target not in removable
            ]
            if unavailable:
                missing.update(dict.fromkeys(unavailable))
                receipt.decided(REPLACES)
                refused.append(_refused(index, "replaces", "policy", REPLACES))
                continue
            receipt.decided(decision.rule)
            replaces.update(note.replaces)
            if found:
                stored.append({"index": index, "id": found, "existing": True})
                receipt.disclosed(found, "existing", decision.rule)
                continue
            note_id = edit.add(note, writer=_writer(memory, note), project=memory.project, at=at)
            for name, value in values.get(index, {}).items():
                item = secret_names.SecretName(
                    access_index.memory_id(memory.path), name, note_id, at
                )
                items.append((item, value))
            if memory.caller.origin == "agent":
                known[key[:3]] = note_id
            entry: dict[str, object] = {"index": index, "id": note_id}
            similar = recall.similar(memory._print, note, readable, batch, set(note.replaces))
            if similar:
                entry["similar"] = [similar_id for similar_id, _ in similar]
                for similar_id, rule in similar:
                    if rule is not None:
                        receipt.disclosed(similar_id, "share", rule)
            stored.append(entry)
            if _reads_in_full(memory, note, reader):
                batch.append((note_id, note))
            receipt.disclosed(note_id, "store", decision.rule)
        gone = [note for key, note in removable.items() if key in replaces]
        receipt.forgot = memory._remove(edit, gone, "replaced", at)
        memory._drop(set(receipt.forgot))
        refused.sort(key=lambda entry: entry["index"])
        receipt.refused = len(refused)
        commit_batch(memory, edit, receipt, at, backend, before, items)
    return {
        "stored": stored,
        "refused": refused,
        "forgot": receipt.forgot,
        "not_found": list(missing),
    }


def _known(memory: AgentMemory, edit: Edit, readable: Sequence[Note]) -> dict[tuple[str, ...], str]:
    """Match private retries by text and shared notes by both text and source."""
    if memory.caller.origin != "agent":
        return {}
    own = (
        note
        for note in memory._candidates(edit.snapshot.notes, False)
        if note.project == memory._project_id
        and note.by == memory.caller.name
        and note.origin == "agent"
    )
    known = {memory._key(note): note.id for note in readable}
    known |= {memory._key(note)[:3]: note.id for note in own}
    return known


def decide_write(
    memory: AgentMemory, note: ScreenedNote, edit: Edit, policy: Policy
) -> tuple[Decision, str | None]:
    repeated = None
    if edit.snapshot.tombstones:
        prints = note_fingerprints(note.text, note.source, edit.salt)
        for tombstone in edit.snapshot.tombstones:
            repeated = tombstone.repeated_in(prints)
            if repeated:
                break
    facts = _draft_facts(memory, note, forgotten=repeated is not None)
    return policy.decide_write(facts, Request(memory.caller.name)), repeated


def _writer(memory: AgentMemory, note: ScreenedNote) -> Writer:
    """Keep the caller as writer when quoting another speaker."""
    writer = memory.caller.writer
    return replace(writer, speaker="other") if note.speaker == "other" else writer


def _draft_facts(
    memory: AgentMemory, note: ScreenedNote, *, forgotten: bool = False, by: str | None = None
) -> NoteFacts:
    writer = _writer(memory, note)
    return NoteFacts(
        classes=note.classes,
        place=place_of(note.scope, memory._project_id, memory._project_id),
        speaker=writer.speaker,
        origin=writer.origin,
        trust=writer.trust,
        forgotten=forgotten,
        by=by,
    )


def _reads_in_full(memory: AgentMemory, note: ScreenedNote, reader: Reader) -> bool:
    """Check read access for a draft before using it in similarity results."""
    facts = _draft_facts(memory, note, by=memory.caller.name)
    return reader.decide(facts).action == "share"


def commit_batch(
    memory: AgentMemory,
    edit: Edit,
    receipt: Receipt,
    at: str,
    backend: keychain.Keychain | None,
    before: list[secret_names.SecretName],
    items: list[tuple[secret_names.SecretName, str]],
) -> None:
    """Commit keychain items, placeholders and the receipt under the writer locks."""
    failure = None
    if backend is not None and items:
        failure = secret_offers.commit(edit, backend, before, items)
        changed = True
    else:
        changed = edit.commit()
    try:
        memory._account(receipt, at, changed=changed)
    except StorageError as error:
        if not changed:
            raise
        raise secret_offers.CommittedError(str(error)) from error
    if failure is not None:
        raise secret_offers.CommittedError(str(failure)) from failure
