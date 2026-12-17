"""Commit keychain items and their governed placeholders under the same locks."""

from __future__ import annotations

from collections.abc import Callable
from typing import Protocol

from memoket_kite.agent.access import keychain, secret_names, secret_offers
from memoket_kite.agent.hosts.project import Project
from memoket_kite.agent.notes import NO_PROJECT, PERSON, NoteError, NoteInput
from memoket_kite.agent.operations import writes
from memoket_kite.agent.operations.screening import InvalidField, classify, screen
from memoket_kite.agent.storage.accounts import index as access_index
from memoket_kite.agent.storage.notes.edit import Edit
from memoket_kite.agent.storage.notes.records import Snapshot, xml_text
from memoket_kite.agent.storage.receipts import Receipt
from memoket_kite.agent.storage.store import MemoryFile
from memoket_kite.errors import StorageError
from memoket_kite.governance import Policy


class Account(Protocol):
    def __call__(self, receipt: Receipt, at: str, *, changed: bool) -> None: ...


def add(
    file: MemoryFile,
    project: Project | None,
    load_policy: Callable[[], Policy],
    now: Callable[[], str],
    account: Account,
    name: str,
    value: str,
    note: str,
    backend: keychain.Keychain,
) -> str:
    keychain.validate_name(name)
    if project is None:
        raise NoteError(NO_PROJECT)
    if not value or value in name or value in xml_text(note):
        raise NoteError("give a nonempty secret and keep it out of the name and note")
    policy = load_policy()
    text = f"A secret named {name} is kept in the system keychain."
    if note.strip():
        text += " " + note.strip()
    try:
        draft = screen(NoteInput(text, source=f"keychain:{name}"), policy)
    except InvalidField:
        raise NoteError("invalid secret placeholder. Check its length") from None
    if "secret" in classify(xml_text(note), None, (), policy)[0]:
        raise NoteError("the optional note holds a secret")
    memory = access_index.memory_id(file.path)
    with secret_names.locked(file), file.edit(policy=policy) as edit:
        entries = secret_names.committed(edit)
        if secret_names.find(entries, file.path, name) is not None:
            raise NoteError("that secret name is already in use")
        _check_unindexed(name, edit.snapshot)
        decision, _ = writes.decide_write(PERSON, project.id, draft, edit, policy)
        if decision.action != "store":
            raise NoteError(f"the policy refused the placeholder ({decision.rule})")
        at = now()
        note_id = edit.add(draft, writer=PERSON.writer, project=project, at=at)
        entry = secret_names.SecretName(memory, name, note_id, at)
        receipt = Receipt("remember", PERSON.name, project.id)
        receipt.decided(decision.rule)
        receipt.disclosed(note_id, "store", decision.rule)
        commit_batch(account, edit, receipt, at, backend, entries, [(entry, value)])
    return note_id


def _check_unindexed(name: str, snapshot: Snapshot) -> None:
    for saved, note_id in secret_names.placeholders(snapshot.notes):
        if saved == name:
            raise NoteError(
                f"that name is in use by unindexed placeholder {note_id}. Check whether "
                "another KITE folder manages it. To reuse the name on a new machine, run "
                f"kite forget {note_id} --reason private in its project first"
            )


def remove(
    file: MemoryFile,
    now: Callable[[], str],
    account: Account,
    drop: Callable[[set[str]], None],
    name: str,
    backend: keychain.Keychain | None,
    confirm_missing: bool,
) -> None:
    keychain.validate_name(name)
    if secret_names.resume(file, name, backend, confirm_missing):
        return
    with secret_names.locked(file):
        entries = secret_names.committed(file)
        entry = secret_names.find(entries, file.path, name)
        if entry is None:
            _check_unindexed(name, file.snapshot())
            raise NoteError("no secret with that name in this memory")
        if confirm_missing:
            backend = None
        elif backend is None:
            backend = secret_names.backend_for(file.path, entry)
        with file.edit() as edit:
            request = secret_names.stage_removal(edit, entry, backend)
            matches = [note for note in edit.snapshot.notes if entry.matches(note)]
            if matches:
                at = now()
                edit.forget(matches, by=PERSON.name, at=at, reason="private")
                receipt = Receipt("forget", PERSON.name, matches[0].project)
                receipt.forgot = [entry.note]
                drop({entry.note})
                account(receipt, at, changed=edit.commit())
            else:
                edit.commit()
            if request:
                secret_names.finish_removal(file, request, backend)


def commit_batch(
    account: Account,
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
        account(receipt, at, changed=changed)
    except StorageError as error:
        if not changed:
            raise
        raise secret_offers.CommittedError(str(error)) from error
    if failure is not None:
        raise secret_offers.CommittedError(str(failure)) from failure
