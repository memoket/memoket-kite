"""Replace approved secrets with inline placeholders and store the values in the keychain."""

from __future__ import annotations

import secrets
import sqlite3
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING

from memoket_kite.agent.access import keychain, secret_names
from memoket_kite.agent.storage.accounts.rows import placeholder
from memoket_kite.agent.storage.notes.edit import Edit
from memoket_kite.agent.storage.notes.records import Draft
from memoket_kite.errors import ConfigurationError, KiteError, StorageError
from memoket_kite.governance.secrets import note_secret_spans, residual_values

if TYPE_CHECKING:
    from memoket_kite.agent.operations.screening import ScreenedNote

UNAVAILABLE_NOTICE = "The system keychain is unavailable."


class CommittedError(StorageError):
    """The write may have reached disk and cannot be reported as a refusal."""


@dataclass(frozen=True)
class Span:
    index: int
    position: int
    start: int
    end: int
    kind: str


def _new_name(agent: str, kind: str, taken: set[str]) -> str:
    for _ in range(32):
        name = f"{agent}-{kind}-{secrets.token_hex(2)}"
        if name not in taken:
            taken.add(name)
            return name
    raise StorageError("cannot allocate a new keychain name")


@dataclass
class Offer:
    """Expose only secret kinds in the approval prompt."""

    spans: list[Span]
    drafts: dict[int, Draft] = field(repr=False)
    copies: dict[int, str]

    @property
    def kinds(self) -> str:
        return ", ".join(dict.fromkeys(span.kind for span in self.spans))

    def redact(
        self, agent: str, taken: set[str]
    ) -> tuple[dict[int, Draft], dict[int, dict[str, str]]]:
        public = {}
        values: dict[int, dict[str, str]] = {}
        for index, draft in self.drafts.items():
            parts = [draft.text, draft.source or "", *draft.topics]
            items = values[index] = {}
            moved = set()
            # Work backwards so earlier offsets still index the original field.
            for span in reversed(self.spans):
                if span.index != index:
                    continue
                name = _new_name(agent, span.kind, taken)
                value = parts[span.position]
                items[name] = value[span.start : span.end]
                marker = placeholder(name)
                parts[span.position] = value[: span.start] + marker + value[span.end :]
                if span.position >= 2:
                    moved.add(span.position)
            # A topic cannot contain spaces. Preserve its redacted label in the text.
            text = " ".join([parts[0], *(parts[i] for i in sorted(moved))])
            topics = tuple(part for i, part in enumerate(parts[2:], 2) if i not in moved)
            public[index] = Draft(
                draft.kind, text, topics, parts[1] or None, draft.scope, frozenset()
            )
        return public, values


def detect(checked: Sequence[tuple[int, ScreenedNote]], rejected: Sequence[str]) -> Offer:
    """Find secrets and flag drafts that repeat a value outside a recognized span."""
    values = {
        text[start:end]: kind for text in rejected for start, end, kind in note_secret_spans(text)
    }
    if not values and not any("secret" in draft.classes for _, draft in checked):
        return Offer([], {}, {})
    spans: list[Span] = []
    residual: dict[int, list[tuple[str, str]]] = {}
    overlap = False
    for index, draft in checked:
        parts = residual[index] = []
        for position, text in enumerate((draft.text, draft.source or "", *draft.topics)):
            name = ("text", "source", "topics")[min(position, 2)]
            previous = 0
            matches = note_secret_spans(text) if "secret" in draft.classes else ()
            for start, end, kind in matches:
                overlap |= start < previous
                parts.append((name, text[previous:start]))
                values[text[start:end]] = kind
                spans.append(Span(index, position, start, end, kind))
                previous = max(previous, end)
            parts.append((name, text[previous:]))
        parts.extend(("replaces", note_id) for note_id in draft.replaces)
        parts.extend(("supersedes", note_id) for note_id in draft.supersedes)
        if draft.valid_until:
            parts.append(("valid_until", draft.valid_until))

    copies = {}
    for index, parts in residual.items():
        for name, part in parts:
            if part and any(residual_values(part, values)):
                copies[index] = name
                break
    # A batch that cannot be offered still needs protection against plaintext copies.
    if overlap or len(spans) > secret_names.MAX_ITEMS:
        return Offer([], {}, copies)
    blocked = {index for index, draft in checked if draft.declared_never}
    spans = [span for span in spans if span.index not in copies and span.index not in blocked]
    offered = {span.index for span in spans}
    return Offer(spans, {i: draft for i, draft in checked if i in offered}, copies)


class StoreFailed(KiteError):
    """The keychain write failed and all changes were rolled back."""


def commit(
    edit: Edit,
    backend: keychain.Keychain,
    before: list[secret_names.SecretName],
    items: list[tuple[secret_names.SecretName, str]],
) -> Exception | None:
    """Commit names with their placeholders. Return any error that followed the commit."""
    file = edit.memory
    secret_names.check_pending(file)
    entries = [entry for entry, _ in items]
    secret_names.check_accounts(edit, entries)
    secret_names.save(edit, [*before, *entries])
    accounts = [secret_names.Account.create(entry, value) for entry, value in items]
    for account in accounts:
        try:
            secret_names.read_value(backend, account.target)
        except keychain.ItemNotFound:
            continue
        except (KiteError, OSError):
            raise StoreFailed(UNAVAILABLE_NOTICE) from None
        raise StoreFailed("The keychain account is already in use.")
    secret_names.reserve(edit, accounts)
    attempted = []
    try:
        for account, (_, value) in zip(accounts, items):
            attempted.append(account)
            backend.put(account.target, value)
    except ConfigurationError:
        secret_names.cleanup(file, attempted[:-1], backend)
        raise StoreFailed(
            "A secret has an unsupported format or length for the system keychain."
        ) from None
    except (KiteError, OSError):
        secret_names.cleanup(file, attempted, backend)
        raise StoreFailed(UNAVAILABLE_NOTICE) from None

    failure = None
    try:
        edit.commit()
    except (StorageError, OSError, sqlite3.Error) as error:
        failure = error

    try:
        recorded = set(secret_names.committed(file))
    except (StorageError, OSError):
        raise CommittedError(
            f"Could not verify the keychain write. Run {file.sidecar.repair_command}"
        ) from None
    missing = [item for item in accounts if item.entry not in recorded]
    if missing:
        if failure is None:
            raise CommittedError(
                f"Missing keychain names after commit. Run {file.sidecar.repair_command}"
            )
        secret_names.cleanup(file, missing, backend)
        raise failure
    try:
        secret_names.publish(file, accounts)
        secret_names.record_pending(file, [])
    except StorageError as error:
        return error
    return failure
