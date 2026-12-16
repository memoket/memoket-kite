"""Replace approved secrets with inline placeholders and store the values in the keychain."""

from __future__ import annotations

import secrets
from collections.abc import Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING

from memoket_kite.agent.access import keychain, secret_names
from memoket_kite.agent.storage.store import Draft, MemoryFile
from memoket_kite.errors import ConfigurationError, KiteError, StorageError
from memoket_kite.governance.secrets import note_secret_spans

if TYPE_CHECKING:
    from memoket_kite.agent.memory import _ScreenedNote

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
                marker = secret_names.placeholder(name)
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


def detect(checked: Sequence[tuple[int, _ScreenedNote]], rejected: Sequence[str]) -> Offer:
    """Find secrets and flag drafts that repeat a value outside a recognized span."""
    values = {text[start:end] for text in rejected for start, end, _ in note_secret_spans(text)}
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
                values.add(text[start:end])
                spans.append(Span(index, position, start, end, kind))
                previous = max(previous, end)
            parts.append((name, text[previous:]))
        parts.extend(("replaces", note_id) for note_id in draft.replaces)

    copies = {}
    for index, parts in residual.items():
        for name, part in parts:
            if part and any(value in part for value in values):
                copies[index] = name
                break
    # A batch that cannot be offered still needs protection against plaintext copies.
    if overlap or len(spans) > 3:
        return Offer([], {}, copies)
    spans = [span for span in spans if span.index not in copies]
    offered = {span.index for span in spans}
    return Offer(spans, {i: draft for i, draft in checked if i in offered}, copies)


class StoreFailed(KiteError):
    """The keychain write failed and all changes were rolled back."""


def _remove(
    backend: keychain.Keychain, entries: list[secret_names.SecretName]
) -> list[secret_names.SecretName]:
    """Return the names whose removal could not be confirmed."""
    remaining = []
    for entry in entries:
        try:
            backend.delete(entry.name)
        except keychain.ItemNotFound:
            pass
        except (KiteError, OSError):
            remaining.append(entry)
    return remaining


def _recovery(entries: list[secret_names.SecretName]) -> str:
    names = ", ".join(entry.name for entry in entries)
    return f"Check kite secret list and the system keychain for {names}."


def store(
    home: Path,
    backend: keychain.Keychain,
    before: list[secret_names.SecretName],
    items: list[tuple[secret_names.SecretName, str]],
) -> None:
    """Keep an index entry for each value that survives a failed write."""
    if not items:
        return
    saved = []
    with secret_names.changing(home, before, [*before, *(entry for entry, _ in items)]):
        try:
            for entry, value in items:
                backend.put(entry.name, value)
                saved.append(entry)
        except (KiteError, OSError) as error:
            remaining = _remove(backend, saved)
            if not remaining:
                if isinstance(error, ConfigurationError):
                    raise StoreFailed(
                        "A secret has an unsupported format or length for the system keychain."
                    ) from None
                raise StoreFailed(UNAVAILABLE_NOTICE) from None
        else:
            return
    # If this save fails, the full index still identifies every attempted item.
    try:
        secret_names.save(home, [*before, *remaining])
    except (StorageError, OSError):
        raise StorageError(f"Could not restore the names index. {_recovery(remaining)}") from None
    raise StorageError(f"A keychain write could not be rolled back. {_recovery(remaining)}")


def reconcile(
    home: Path,
    file: MemoryFile,
    backend: keychain.Keychain,
    before: list[secret_names.SecretName],
    items: list[tuple[secret_names.SecretName, str]],
) -> bool:
    """Remove items whose placeholders did not survive a failed replacement."""
    entries = [entry for entry, _ in items]
    try:
        presence = secret_names.check_placeholders(file, entries)
    except (StorageError, OSError):
        raise CommittedError(f"Could not verify the placeholders. {_recovery(entries)}") from None
    kept = []
    missing = []
    for entry, present in presence:
        (kept if present else missing).append(entry)
    if not missing:
        return True
    remaining = _remove(backend, missing)
    try:
        secret_names.save(home, [*before, *kept, *remaining])
    except (StorageError, OSError):
        raise CommittedError(f"Could not restore the names index. {_recovery(entries)}") from None
    if kept:
        raise CommittedError(f"Only some placeholders were found. {_recovery(entries)}")
    if remaining:
        raise StorageError(f"Could not remove every keychain item. {_recovery(remaining)}")
    return False
