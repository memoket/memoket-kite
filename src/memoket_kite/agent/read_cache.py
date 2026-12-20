"""Keep derived fields only while their notes and policy inputs remain current."""

from __future__ import annotations

from collections import Counter
from typing import Any

from memoket_kite.agent.access.reader import PartialReads, ReadGroups
from memoket_kite.agent.operations import recall, writes
from memoket_kite.agent.storage import receipt_log, receipts
from memoket_kite.agent.storage.erasure.fingerprint import Fingerprint
from memoket_kite.agent.storage.notes.records import Note, Snapshot
from memoket_kite.agent.storage.store import MemoryFile
from memoket_kite.errors import StorageError
from memoket_kite.governance import Policy
from memoket_kite.governance.semantic import enabled as semantic_enabled


class ReadCache:
    def __init__(self, file: MemoryFile) -> None:
        self._file = file
        # Caches are keyed by the whole note, so a note edited by hand is judged afresh.
        self.recognized: dict[Note, ReadGroups] = {}
        self.partial: PartialReads = {}
        self._recognized_by: Policy | None = None
        self._fingerprints: dict[Note, Fingerprint] = {}
        self._keys: dict[Note, tuple[str, ...]] = {}
        self._bags: dict[tuple[object, ...], Counter[str]] = {}
        self._seen: Snapshot | None = None
        self.live: dict[str, Note] = {}
        self._usage: tuple[object, dict[str, str], str | None] = (None, {}, None)

    def use_policy(self, policy: Policy) -> dict[Note, ReadGroups]:
        if policy is not self._recognized_by:
            self.recognized.clear()
            self.partial.clear()
            self._recognized_by = policy
        # Recognition can change independently of the policy when a model is configured.
        return {} if semantic_enabled() else self.recognized

    def snapshot(self) -> Snapshot:
        return self.refresh(self._file.snapshot(self._seen))

    def refresh(self, snapshot: Snapshot) -> Snapshot:
        """Drop cached details of notes no longer in the file, such as forgotten ones."""
        if snapshot is not self._seen:
            live = {note.id: note for note in snapshot.notes}
            changed = {
                key
                for key, old in self.live.items()
                if (current := live.get(key)) is not old and current != old
            }
            self.drop(changed)
            self.live, self._seen = live, snapshot
        return snapshot

    def drop(self, ids: set[str]) -> None:
        """Discard cached fields for deleted or changed notes."""
        if not ids:
            return
        for note_id in ids:
            self.live.pop(note_id, None)
        self._seen = None
        self.evict(ids)

    def evict(self, ids: set[str]) -> None:
        if not ids:
            return
        for cache in (self.recognized, self.partial, self._fingerprints, self._keys):
            for note in [note for note in cache if note.id in ids]:
                del cache[note]
        for key in [key for key in self._bags if key[0] in ids]:
            del self._bags[key]

    def match_key(self, note: Note) -> tuple[str, ...]:
        key = self._keys.get(note)
        if key is None:
            self._keys[note] = key = writes.match_key(note)
        return key

    def bag(self, row: dict[str, Any]) -> Counter[str]:
        """A row's searchable words, cached by the fields they come from."""
        key = recall.search_key(row)
        bag = self._bags.get(key)
        if bag is None:
            self._bags[key] = bag = recall.terms_for(row)
        return bag

    def comparison_fingerprint(self, note: Note) -> Fingerprint:
        made = self._fingerprints.get(note)
        if made is None:
            self._fingerprints[note] = made = recall.comparison_print(note.text)
        return made

    def usage_snapshot(self) -> tuple[dict[str, str], str | None]:
        """Cache last reads and coverage until the receipt logs change."""
        stamp = receipt_log.stamp(self._file.sidecar.receipts)
        if stamp != self._usage[0]:
            try:
                records, _ = receipt_log.read(self._file.sidecar.receipts)
            except StorageError:
                records = []
            self._usage = (stamp, *receipts.usage(records))
        return self._usage[1:]
