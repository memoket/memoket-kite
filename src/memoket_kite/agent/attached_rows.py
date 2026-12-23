"""Project engine Facts into KITE notes and query metadata without opening files."""

from __future__ import annotations

import hmac
from collections.abc import Iterable, Iterator
from dataclasses import dataclass
from itertools import chain

from memoket_kite.agent.operations.screening import windows
from memoket_kite.agent.storage.notes.records import ATTACHED_ID
from memoket_kite.agent.storage.notes.records import Note as StoredNote
from memoket_kite.core.algebra import FactRecord, Store
from memoket_kite.core.vocab import Vocab
from memoket_kite.governance import Policy
from memoket_kite.governance._jstext import from_utf16_view, utf16_length
from memoket_kite.governance.recognize import NOTE_FIELD_LIMIT, recognize


@dataclass(frozen=True)
class AttachedMetadata:
    session: str
    session_date: str
    event_time: str
    who: str
    entity_codes: tuple[str, ...]


@dataclass(frozen=True, kw_only=True)
class AttachedNote(StoredNote):
    """Keep private recognition inputs in the identity used for caching and consent."""

    id_pattern = ATTACHED_ID

    lines: tuple[str, ...]
    speakers: tuple[str, ...]
    entity_labels: tuple[str, ...]
    topic_labels: tuple[str, ...]
    who: str

    def classifications(self, policy: Policy) -> Iterator[frozenset[str]]:
        """Yield one bounded recognition result at a time."""
        text = filter(None, chain((self.text, self.source, self.who), self.lines, self.speakers))
        labels = chain(self.topic_labels, self.entity_labels)
        yield from fact_classes(policy, text, labels)


def fact_classes(
    policy: Policy, text: Iterable[str], labels: Iterable[str]
) -> Iterator[frozenset[str]]:
    for values, is_label in ((text, False), (labels, True)):
        for window in chain.from_iterable(map(windows, values)):
            yield recognize(
                from_utf16_view(window), policy, "note", talk=True, use_semantic=not is_label
            ).classes
            if is_label:
                yield recognize(window, policy, "label", talk=True).classes


def _provenance(fact: FactRecord) -> str:
    source = f"{fact.unit} on {fact.unit_date}"
    if fact.who:
        source += f"; subject {fact.who}"
    if fact.t:
        source += f"; about {fact.t}"
    for index, code in enumerate(fact.entities):
        candidate = source + (" " if index else "; entities ") + code
        if utf16_length(candidate) > NOTE_FIELD_LIMIT:
            break
        source = candidate
    return source


def topic_branch(codes: Iterable[str], vocab: Vocab) -> set[str]:
    """Resolve topics and their ancestors, including those hidden during extraction."""
    branch = set(codes)
    aliases = set()
    pending = list(branch)
    while pending:
        code = pending.pop()
        topic = vocab.topics.get(code) or vocab.topics.get(vocab.resolve_topic(code) or "")
        if topic:
            branch.add(topic.code)
            aliases.update(topic.aliases)
            for parent in topic.parents - branch:
                pending.append(parent)
                branch.add(parent)
    return branch | aliases


def entity_labels(codes: Iterable[str], vocab: Vocab) -> Iterator[str]:
    for code in codes:
        yield code
        entity = vocab.entities.get(code) or vocab.entities.get(vocab.resolve_entity(code) or "")
        if entity:
            if entity.code != code:
                yield entity.code
            if entity.name:
                yield entity.name
            if entity.etype:
                yield entity.etype
            yield from sorted(entity.aliases)


def attached_id(row: dict, fact_id: str) -> str:
    digest = hmac.digest(bytes.fromhex(row["key"]), fact_id.encode(), "sha256").hex()
    return f"{row['name']}.~{digest[:16]}"


def attached_rows(
    row: dict, store: Store, vocab: Vocab
) -> tuple[dict[str, AttachedNote], dict[str, AttachedMetadata]]:
    notes: dict[str, AttachedNote] = {}
    metadata: dict[str, AttachedMetadata] = {}
    name = row["name"]
    for fact in store.facts.values():
        note_id = attached_id(row, fact.id)
        if note_id in notes:
            raise ValueError("two notes from attached memory have the same id")
        notes[note_id] = AttachedNote(
            id=note_id,
            kind="preference" if fact.kind == "preference" else "fact",
            text=fact.text,
            topics=fact.topics,
            topic_labels=tuple(sorted(topic_branch(fact.topics, vocab))),
            source=_provenance(fact),
            scope="project",
            project=row["project"],
            project_name=row["projectName"],
            by=name,
            at=f"{fact.unit_date}T00:00:00Z",
            origin="user",
            speaker="other",
            trust="external",
            lines=tuple(store.lines[line].text for line in fact.src),
            speakers=tuple(dict.fromkeys(store.lines[line].who for line in fact.src)),
            entity_labels=tuple(
                dict.fromkeys(
                    chain(entity_labels(fact.entities, vocab), fact.obj, fact.place, fact.event)
                )
            ),
            who=fact.who,
        )
        metadata[note_id] = AttachedMetadata(
            session=fact.unit,
            session_date=fact.unit_date,
            event_time=fact.t,
            who=fact.who,
            entity_codes=fact.entities,
        )
    return notes, metadata
