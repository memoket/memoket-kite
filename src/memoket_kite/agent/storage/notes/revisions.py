"""Validate and traverse revision links and track note contributions."""

from __future__ import annotations

import hashlib
import json
import re
from collections import Counter
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import asdict, replace
from heapq import heappop, heappush

from memoket_kite.agent.storage import DamagedMemory
from memoket_kite.agent.storage.dates import valid_day, valid_stamp
from memoket_kite.agent.storage.erasure.fingerprint import canonical
from memoket_kite.agent.storage.notes.records import (
    KITE_KINDS,
    MAX_TOPIC,
    MAX_TOPICS,
    NAME,
    Note,
    Source,
    is_attached_id,
    xml_text,
)
from memoket_kite.governance._jstext import utf16_length
from memoket_kite.governance.recognize import NOTE_FIELD_LIMIT

_SOURCE_ID = re.compile(r"s[0-9a-f]{40}")


def migrated_ids(ids: Iterable[str]) -> dict[str, str]:
    """Assign the same writable names to a memory and its portable snapshots."""
    renamed = {}
    occupied = set(ids)
    for old in sorted(filter(is_attached_id, occupied)):
        seed = old.encode()
        while True:
            candidate = "m" + hashlib.sha256(seed).hexdigest()[:32]
            if candidate not in occupied:
                break
            seed += b"\0"
        occupied.add(candidate)
        renamed[old] = candidate
    return renamed


def contribution_id(note_id: str, source: Source) -> str:
    """Original contributions and legacy archives use the note, writer and time."""
    if source.id is not None:
        return source.id
    identity = json.dumps([note_id, source.by, source.at]).encode()
    return "s" + hashlib.sha256(identity).hexdigest()[:40]


def encode_sources(sources: Sequence[Source] | None, primary_id: str | None) -> str | None:
    if sources is None:
        return None
    entries = [asdict(item) for item in sources]
    for entry in entries:
        if not entry["sensitive"]:
            del entry["sensitive"]
    data = entries if primary_id is None else {"primary_id": primary_id, "sources": entries}
    return json.dumps(data, separators=(",", ":"), ensure_ascii=False)


def decode_sources(data: str | None) -> tuple[tuple[Source, ...] | None, str | None]:
    if data is None:
        return None, None

    try:
        entries = json.loads(data)
        primary_id = None
        if isinstance(entries, dict) and entries.keys() == {"primary_id", "sources"}:
            primary_id, entries = entries["primary_id"], entries["sources"]
            if not _SOURCE_ID.fullmatch(primary_id):
                raise ValueError
        if not isinstance(entries, list):
            raise ValueError
        result = []
        for entry in entries:
            item = Source(**entry)
            if (
                not NAME.fullmatch(item.by)
                or item.by == "user"
                or (item.id is not None and not _SOURCE_ID.fullmatch(item.id))
                or not valid_stamp(item.at)
                or item.trust not in ("user", "external")
                or item.kind not in KITE_KINDS
                or not isinstance(item.sensitive, (list, tuple))
                or not all(isinstance(name, str) for name in item.sensitive)
                or not isinstance(item.topics, list)
                or len(item.topics) > MAX_TOPICS
                or any(
                    not isinstance(topic, str)
                    or not topic
                    or utf16_length(topic) > MAX_TOPIC
                    or topic.split() != [topic]
                    or xml_text(topic) != topic
                    for topic in item.topics
                )
                or any(
                    field is not None
                    and (
                        not isinstance(field, str)
                        or not field.strip()
                        or utf16_length(field) > NOTE_FIELD_LIMIT
                        or xml_text(field) != field
                    )
                    for field in (item.source, item.text)
                )
            ):
                raise ValueError
            result.append(replace(item, topics=tuple(item.topics), sensitive=tuple(item.sensitive)))
        return tuple(result), primary_id
    except (TypeError, ValueError, RecursionError) as error:
        raise DamagedMemory("the memory holds invalid source provenance") from error


def validate_note(note: Note) -> None:
    if note.valid_until is not None and not valid_day(note.valid_until):
        raise DamagedMemory("the memory holds an invalid expiry date")
    if note.sources is not None:
        contributors = note.contributors
        key = canonical(note.text)
        if (
            note.origin != "agent"
            or note.by == "user"
            or len({s.by for s in contributors}) != len(contributors)
            or len({contribution_id(note.id, s) for s in contributors}) != len(contributors)
            or any(s.text is not None and canonical(s.text) != key for s in note.sources)
            or (note.scope == "everywhere" and any(s.kind != "preference" for s in note.sources))
        ):
            raise DamagedMemory("the memory holds inconsistent source provenance")
    if (
        note.superseded_at is not None
        or note.superseded_by_agent is not None
        or note.superseded_by is not None
    ):
        if (
            not valid_stamp(note.superseded_at)
            or not NAME.fullmatch(note.superseded_by_agent or "")
            or (note.superseded_by is not None and not NAME.fullmatch(note.superseded_by))
        ):
            raise DamagedMemory("the memory holds invalid supersession metadata")


def validate_links(notes: Sequence[Note]) -> None:
    """Follow each edge at most once, including in long or converging chains."""
    index = {note.id: note for note in notes}
    checked = set()
    for start in notes:
        visiting = set()
        current = start
        while current.superseded_by is not None and current.id not in checked:
            if current.id in visiting:
                raise DamagedMemory("the memory holds a cycle in note history")
            visiting.add(current.id)
            successor = index.get(current.superseded_by)
            if (
                successor is None
                or successor.scope != current.scope
                or (
                    current.scope == "project"
                    and (not current.project or successor.project != current.project)
                )
            ):
                raise DamagedMemory("the memory holds an invalid successor in note history")
            current = successor
        checked.update(visiting)


def linked_notes(notes: Sequence[Note], ids: set[str]) -> list[Note]:
    """Return linked notes in commit order, following links both ways."""
    adjacent: dict[str, list[str]] = {note.id: [] for note in notes}
    for note in notes:
        if note.superseded_by in adjacent:
            adjacent[note.id].append(note.superseded_by)
            adjacent[note.superseded_by].append(note.id)
    pending = list(ids.intersection(adjacent))
    visited = set()
    while pending:
        current = pending.pop()
        if current not in visited:
            visited.add(current)
            pending.extend(adjacent[current])
    return [note for note in notes if note.id in visited]


def history_order(notes: Sequence[Note]) -> Iterator[Note]:
    """Order predecessors before successors, breaking ties by commit order."""
    positions = {note.id: index for index, note in enumerate(notes)}
    waiting = Counter(note.superseded_by for note in notes if note.superseded_by)
    ready = [index for key, index in positions.items() if key not in waiting]
    while ready:
        note = notes[heappop(ready)]
        yield note
        if successor := note.superseded_by:
            waiting[successor] -= 1
            if not waiting[successor]:
                heappush(ready, positions[successor])
