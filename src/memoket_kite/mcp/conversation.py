"""Screen a session, extract facts and publish the accepted changes together."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from copy import copy
from pathlib import Path

from memoket_kite._durable import sidecar_folder
from memoket_kite.agent.attached import MAX_ATTACHED_BYTES
from memoket_kite.agent.attached_rows import attached_id, entity_labels, fact_classes, topic_branch
from memoket_kite.agent.notes import Caller
from memoket_kite.agent.storage import private, receipt_log
from memoket_kite.agent.storage.notes.records import Tombstone, xml_text
from memoket_kite.agent.storage.private import write_private
from memoket_kite.agent.storage.publication import PRIVATE_DATABASE, Publication
from memoket_kite.agent.storage.receipts import Receipt
from memoket_kite.core.vocab import Vocab
from memoket_kite.errors import KiteError, StorageError
from memoket_kite.governance import Policy
from memoket_kite.mcp.screening import DialogueScreen
from memoket_kite.memory import Memory
from memoket_kite.remember import build_session
from memoket_kite.storage import append_locked


def _held_labels(memory: Memory, policy: Policy) -> set[str]:
    """Apply the dialogue policy to facts in a standalone evaluation file."""
    store, vocab = memory._book._store, memory._book._vocab
    hidden = set()
    for fact in store.facts.values():
        labels = topic_branch(fact.topics, vocab)
        labels.update(entity_labels(fact.entities, vocab))
        labels.update(fact.obj, fact.place, fact.event)
        if not labels:
            continue
        text = [fact.text, fact.who, fact.unit, fact.unit_date, fact.t]
        for key in fact.src:
            line = store.lines[key]
            text.extend((line.text, line.who))
        classes = frozenset().union(*fact_classes(policy, text, labels))
        if policy.tier_of(classes, "same-project") in {"ask", "never"}:
            hidden.update(labels)
    return hidden


def _screen_labels(screen: DialogueScreen, vocab: Vocab, hidden: set[str]) -> None:
    """Hold every name of a symbol if any of its labels is private."""
    for symbols in (vocab.topics, vocab.entities):
        for code in symbols:
            if symbols is vocab.entities:
                labels = set(entity_labels([code], vocab))
            else:
                labels = {code, *vocab.topics[code].aliases}
            classes = frozenset().union(*fact_classes(screen.policy, (), labels))
            if screen.tier(code, classes) in {"ask", "never"} or any(
                screen.contains_value(label) or screen.held_label(label) for label in labels
            ):
                screen.protect_labels(labels)
                hidden.add(code)


def _public_vocabulary(vocab: Vocab, hidden: set[str]) -> None:
    """Keep the full taxonomy for local proposal validation, render only public codes."""
    public = copy(vocab)
    public.topics = {
        code: topic
        for code, topic in vocab.topics.items()
        if topic_branch([code], vocab).isdisjoint(hidden)
    }
    vocab.render_tree = public.render_tree
    vocab.entities = {code: entity for code, entity in vocab.entities.items() if code not in hidden}


def _accepted(
    screen: DialogueScreen,
    facts: list[dict],
    loaded: Vocab,
    staged: Vocab,
    hidden: set[str],
    receipt: Receipt,
    attachment: dict | None,
) -> list[dict]:
    kept = []
    topics = set()
    entities = set()
    for fact in facts:
        text = xml_text(fact["content"])
        fact["content"] = text
        branch = topic_branch(fact["topics"], staged)
        labels = [code for key in ("obj", "place", "event") for code in fact.get(key, ())]
        labels.extend(entity_labels(fact["entities"], staged))
        labels.extend(entity_labels(hidden.intersection(fact["entities"]), loaded))
        fields = [text, fact["who"], fact.get("t", ""), fact.get("dur", "")]
        classes = frozenset().union(*fact_classes(screen.policy, fields, [*labels, *branch]))
        labels.extend(fact["topics"])
        for code in branch - loaded.topics.keys():
            if code in staged.topics:
                labels.append(code)
                labels.extend(staged.topics[code].parents)
        if any(screen.contains_value(value) for value in (*fields, *labels)) or any(
            screen.held_label(label) for label in labels
        ):
            classes |= {"secret"}
        decision = screen.decision(text, classes)
        receipt.decided(decision.rule)
        if decision.action != "store":
            receipt.refused += 1
            continue
        kept.append(fact)
        topics.update(branch)
        entities.update(fact["entities"])
        if attachment:
            key = attached_id(attachment, f"{screen.session_id}F{len(kept)}")
            receipt.disclosed(key, "store", decision.rule)

    # Extraction registers symbols even for rejected facts and unused proposals.
    staged.entities = loaded.entities | {
        code: staged.entities[code]
        for code in entities
        if code in staged.entities and (code not in hidden or code not in loaded.entities)
    }
    staged.topics = loaded.topics | {
        code: staged.topics[code]
        for code in topics
        if code in staged.topics and (code not in hidden or code not in loaded.topics)
    }
    return kept


def remember_dialogue(
    memory: Memory,
    path: Path,
    messages: Sequence[dict[str, str]],
    *,
    title: str | None,
    receipt: Receipt,
    record: Callable[[Receipt], None],
    session_id: str | None = None,
    date: str | None = None,
    attachment: dict | None = None,
    validate: Callable[[], None],
    log: Path,
    available: int | None = None,
    hidden: set[str] | None = None,
    policy: Policy,
    tombstones: Sequence[Tombstone] = (),
    salt: bytes = b"",
) -> dict[str, object]:
    if hidden is None:
        hidden = _held_labels(memory, policy)
    messages = [
        {**message, "time": xml_text(message["time"])} if "time" in message else message
        for message in messages
    ]
    fields = [value for message in messages for value in message.values()]
    if title is not None:
        fields.append(title)
        hidden.add(title)
    with private.transaction(path) as db:
        screen = DialogueScreen(
            session_id,
            fields,
            policy,
            hidden=hidden,
            caller=Caller.agent(receipt.agent),
            tombstones=tombstones,
            salt=salt,
            forgotten=private.forgotten(db),
        )
        dialogue, safe_title = screen.dialogue(messages, title)
        _screen_labels(screen, memory._book._vocab, hidden)
        screen.finalize(dialogue)
        if date and screen.restricted_label(date):
            raise KiteError("Cannot use the supplied date under the memory policy.")
        receipt.private_sentences = len(screen.private)
        previous = memory._book
        try:
            session = build_session(
                dialogue, session_id=screen.session_id, session_date=date, title=safe_title
            )
            session["utterances"] = [
                (line, role, message.get("time", ""), content)
                for (line, role, _, content), message in zip(session["utterances"], dialogue)
            ]
            validate()
            loaded, staged, facts = memory._extract_session(
                session, True, lambda vocab: _public_vocabulary(vocab, hidden)
            )
            kept = _accepted(screen, facts, loaded, staged, hidden, receipt, attachment)
            if available is not None and len(kept) > available:
                raise StorageError("too many attached notes")
            validate()
            folder = sidecar_folder(path)
            operation = Publication.new(folder / PRIVATE_DATABASE)
            receipt.run = operation.run
            with operation.protect(path):
                append_locked(path, folder, session, kept, staged, loaded)
                if attachment and path.stat().st_size > MAX_ATTACHED_BYTES:
                    raise StorageError("attached memory would exceed 16 MiB")
                memory._reload()
                write_private(path, screen.private, db=db)
                db.execute("INSERT INTO publication(run) VALUES (?)", (operation.run,))
                with receipt_log.pending(log, operation):
                    record(receipt)
                    validate()
                    db.commit()
        except BaseException as error:
            memory._book = previous
            if isinstance(error, Exception) and (
                attachment or screen.private or screen.values or screen.removed
            ):
                raise KiteError("Could not remember the screened dialogue.") from None
            raise
    result: dict[str, object] = {
        "status": "remembered",
        "session_id": screen.session_id,
        "screened": {"values": screen.values, "private_sentences": len(screen.private)},
    }
    if screen.recognition_status:
        result["semantic_recognition"] = sorted(screen.recognition_status)
    return result
