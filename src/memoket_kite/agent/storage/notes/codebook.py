"""Read and validate portable, governed KITE XML."""

from __future__ import annotations

import codecs
import io
import os
import re
import xml.etree.ElementTree as ET
from collections import Counter
from collections.abc import Iterator
from itertools import chain
from pathlib import Path

from memoket_kite._durable import open_regular
from memoket_kite.agent.operations.screening import classify, windows, write_decision
from memoket_kite.agent.storage import DamagedMemory
from memoket_kite.agent.storage import database as sql
from memoket_kite.agent.storage.dates import valid_stamp
from memoket_kite.agent.storage.erasure.fingerprint import Fingerprint
from memoket_kite.agent.storage.notes.records import (
    NAME,
    SCOPES,
    Note,
    Snapshot,
    Source,
    Tombstone,
    note_problem,
    repeated_field,
)
from memoket_kite.agent.storage.notes.revisions import (
    decode_sources,
    migrated_ids,
    validate_links,
    validate_note,
)
from memoket_kite.core.algebra import Store
from memoket_kite.errors import StorageError
from memoket_kite.governance import Decision, NoteFacts, Policy, Request
from memoket_kite.governance.policy import place_of
from memoket_kite.storage import GOVERNED

GOVERNED_BY = "kite-policy/0.1"
FORMAT = 1
PORTABLE_FORMAT = 2
ROOT_TOPIC = "notes"
_PARTS = {
    "codebook": ("vocab", "timeline", "forgotten"),
    "vocab": ("topic",),
    "topic": ("use",),
    "timeline": ("session",),
    "session": ("line", "fact"),
    "forgotten": ("gone",),
}


_DECLARED = re.compile(rb"""\sencoding\s*=\s*(["'])(.*?)\1""", re.DOTALL)
_DECLARATION_LIMIT = 256
_PLAIN_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_.-]{0,63}")


def read_legacy(path: Path) -> bytes:
    try:
        sql.regular(path)
        with os.fdopen(open_regular(path), "rb") as handle:
            if os.fstat(handle.fileno()).st_nlink > 1:
                raise StorageError(f"{path} has more than one hard link")
            return handle.read()
    except FileNotFoundError:
        raise
    except OSError as error:
        raise StorageError(f"cannot read the memory file {path}: {error}") from error


def _portable_format(root: ET.Element) -> int:
    """Use the oldest format that preserves every declaration and history link."""
    notes = tuple(xml_notes(root))
    projects = {note.id: note.project for note in notes}
    for note in notes:
        crossing = note.superseded_by and projects.get(note.superseded_by) != note.project
        if crossing or any(item.sensitive for item in note.contributors):
            return PORTABLE_FORMAT
    return FORMAT


def to_bytes(root: ET.Element) -> bytes:
    """Serialize the portable memory with its format version."""
    root.set("format", str(_portable_format(root)))
    ET.indent(root, space="  ")
    return ET.tostring(root, encoding="utf-8", xml_declaration=True)


def validated(data: bytes, label: object) -> ET.Element:
    """Validate memory structure and note limits before indexing."""
    return loads(data, label, strict=True)


def _load_store(data: bytes, label: object) -> None:
    try:
        Store.load([io.BytesIO(data)], allow_governed=True)  # type: ignore[list-item]
    except (ET.ParseError, ValueError) as error:
        raise DamagedMemory(f"{label} fails validation: {printable(error)}") from error


def loads(data: bytes, label: object, *, strict: bool = False) -> ET.Element:
    """Validate a governed memory with the engine loader."""
    root = parse_memory(data, Path(str(label)))
    if strict:
        for note in xml_notes(root):
            if (problem := note_problem(note)) is not None:
                raise DamagedMemory(f"{label} holds the note {note.id!r} with {problem}")
    _load_store(data, label)
    return root


def check_tree(root: ET.Element, label: object) -> None:
    """Check the generated tree and load its serialized form with the engine."""
    path = Path(str(label))
    _check_structure(root, path)
    root.set("format", str(FORMAT))
    data = ET.tostring(root, encoding="utf-8", xml_declaration=True)
    problem = encoding_problem(data)
    if problem is not None:
        raise DamagedMemory(f"the memory file {path} {problem}")
    _load_store(data, label)


def empty_memory() -> ET.Element:
    root = ET.Element("codebook", {"id": "agents", GOVERNED: GOVERNED_BY, "format": str(FORMAT)})
    vocab = ET.SubElement(root, "vocab")
    ET.SubElement(vocab, "topic", code=ROOT_TOPIC, status="canonical", parents="", born="")
    ET.SubElement(root, "timeline")
    ET.SubElement(root, "forgotten")
    return root


def ensure_child(root: ET.Element, tag: str) -> ET.Element:
    found = root.find(tag)
    return found if found is not None else ET.SubElement(root, tag)


def parse_memory(data: bytes, path: Path) -> ET.Element:
    """Parse and validate governed memory XML."""
    problem = encoding_problem(data)
    if problem is not None:
        raise DamagedMemory(f"the memory file {path} {problem}")
    try:
        root = ET.fromstring(data)
    except (ET.ParseError, LookupError, ValueError) as error:
        raise DamagedMemory(
            f"the memory file {path} is not valid XML: {printable(error)}"
        ) from error
    _check_structure(root, path)
    items = [*root.iter("fact"), *root.iterfind("forgotten/gone")]
    renamed = migrated_ids(item.get("id", "") for item in items)
    if renamed:
        for item in items:
            for field in ("id", "superseded-by"):
                if (old := item.get(field)) in renamed:
                    item.set(field, renamed[old])
    return root


def _check_structure(root: ET.Element, path: Path) -> None:
    check_root(root, path, max_format=PORTABLE_FORMAT)
    problem = _structure_problem(root)
    if problem is not None:
        raise DamagedMemory(f"the shared memory file {path} {problem}")


def check_root(root: ET.Element, path: Path, *, max_format: int = FORMAT) -> None:
    """Raise StorageError for unsupported versions and DamagedMemory for malformed headers."""
    written = root.get("format", "1")
    readable = written.isascii() and written.isdigit() and len(written) < 6
    if readable and int(written) > max_format:
        raise StorageError(
            f"{path} was written by a newer version of KITE (format {written}); "
            "upgrade KITE to use it"
        )
    marker = root.get(GOVERNED)
    if marker != GOVERNED_BY and (marker or "").startswith("kite-policy/"):
        raise StorageError(
            f"{path} is governed by {marker}, which this version of KITE does not know; "
            "upgrade KITE to use it"
        )
    if marker != GOVERNED_BY:
        raise DamagedMemory(
            f"{path} is not a shared agent memory written by this version of KITE "
            f"(its root lacks {GOVERNED}={GOVERNED_BY!r})"
        )
    if not readable:
        raise DamagedMemory(f"{path} has an unreadable format version")


def encoding_problem(data: bytes) -> str | None:
    """Return the first UTF-8 problem before XML parsing, or None."""
    if b"\0" in data:
        return "is not UTF-8 text"
    decoder = codecs.getincrementaldecoder("utf-8")()
    view = memoryview(data)
    try:
        for start in range(0, len(view), 1 << 20):
            decoder.decode(view[start : start + (1 << 20)])
        decoder.decode(b"", final=True)
    except UnicodeDecodeError:
        return "is not UTF-8 text"
    body = data[len(codecs.BOM_UTF8) :] if data.startswith(codecs.BOM_UTF8) else data
    if body.startswith(b"<?xml"):
        end = body.find(b"?>", 0, _DECLARATION_LIMIT)
        if end < 0:
            return "has an XML declaration longer than KITE writes"
        declared = _DECLARED.search(body[:end])
        if declared is not None and declared[2].lower() not in (b"utf-8", b"utf8"):
            name = printable(declared[2].decode("utf-8"))
            return f"declares the encoding {name!r}, and KITE reads only UTF-8"
    return None


def _structure_problem(root: ET.Element) -> str | None:
    """Report structure that the governed memory writer cannot preserve."""

    if root.tag != "codebook":
        return f"has the root {_tag(root.tag)}, not <codebook>"
    parts = Counter(child.tag for child in root)
    if parts["timeline"] == 0:
        return "is missing its timeline"
    if any(count > 1 for count in parts.values()):
        return "holds a part more than once; it has one vocab, timeline and forgotten list"
    for element in root.iter():
        allowed = _PARTS.get(element.tag, ())
        for child in element:
            if child.tag not in allowed:
                return f"holds {_tag(child.tag)} inside {_tag(element.tag)}"
        if element.tag == "session":
            if not _own_lines(element):
                return "holds a source line that is not the source of exactly one note there"
            if "project" in element.attrib and not NAME.fullmatch(element.get("project")):
                return "holds an invalid project id"
        if element.tag == "fact":
            if element.get("scope", "project") not in SCOPES:
                return "holds an invalid note scope"
            if "at" in element.attrib and not valid_stamp(element.get("at")):
                return "holds an invalid note timestamp"
    live = [fact.get("id") for fact in root.iter("fact")]
    gone = [item.get("id") for item in root.iterfind("forgotten/gone")]
    if len(live) != len(set(live)):
        return "holds the same note id more than once"
    if not all(gone) or len(gone) != len(set(gone)):
        return "has a missing or duplicate forgotten note id"
    if set(live).intersection(gone):
        return "lists a note as forgotten that it still holds"
    if any(_EXTENSIONS.intersection(fact.attrib) for fact in root.iter("fact")):
        notes = tuple(xml_notes(root))
        for note in notes:
            validate_note(note)
        validate_links(notes)
    return None


def _own_lines(session: ET.Element) -> bool:
    """Whether each line of `session` is the source of exactly one of its notes, and each
    of its notes cites at most one line, one of that session."""
    lines = [child.get("id") for child in session if child.tag == "line"]
    sources = [citations(child) for child in session if child.tag == "fact"]
    if len(sources) == 1:  # the session KITE writes for each note
        return len(sources[0]) <= 1 and sources[0] == lines
    if None in lines or any(len(source) > 1 for source in sources):
        return False
    cites = sorted(source[0] for source in sources if source)
    return len(set(cites)) == len(cites) and cites == sorted(str(line) for line in lines)


def citations(fact: ET.Element) -> list[str]:
    return (fact.get("src") or "").split()


def _tag(name: str) -> str:
    """An element name as an error shows it; a name from a crafted file is escaped."""
    return f"<{name}>" if _PLAIN_NAME.fullmatch(name) else repr(name)


def printable(text: object) -> str:
    """`text` with every character a terminal would not show as itself escaped."""
    return "".join(c if c.isprintable() else repr(c)[1:-1] for c in str(text))


def xml_snapshot(root: ET.Element) -> Snapshot:
    return Snapshot(tuple(xml_notes(root)), tuple(xml_tombstones(root)))


def contribution_decision(note: Note, item: Source, policy: Policy, *, forgotten: bool) -> Decision:
    """Apply the current write rules to one stored contribution."""
    place = place_of(note.scope, note.project, note.project)
    text = item.text or note.text
    parts = windows(text)
    sources = windows(item.source) if item.source is not None else iter(())
    topics = tuple(chain.from_iterable(map(windows, item.topics)))
    classes, _ = classify(next(parts), next(sources, None), topics, policy)
    for part in chain(parts, sources):
        classes |= classify(part, None, (), policy)[0]
    facts = NoteFacts(classes, place, note.speaker, note.origin, item.trust, forgotten=forgotten)
    return write_decision(policy, facts, Request(item.by), item.sensitive)


def check_writes(snapshot: Snapshot, salt: bytes | None, current: tuple[str | None, Policy]) -> str:
    """Return the verified policy fingerprint or refuse the whole archive or migration."""
    digest, policy = current
    if digest is None:
        raise StorageError("The policy file has errors. Run kite policy check")
    for note in snapshot.notes:
        for item in note.contributors:
            text = item.text or note.text
            repeated = salt and repeated_field(text, item.source, snapshot.tombstones, salt)
            decision = contribution_decision(note, item, policy, forgotten=bool(repeated))
            if decision.action != "store":
                raise StorageError(f"The local write rule {decision.rule} refused note {note.id}.")
    return digest


def same_memory(first: ET.Element, second: ET.Element) -> bool:
    """Compare stored notes and tombstones, ignoring derived vocabulary and metadata."""
    return _content(first) == _content(second)


def _content(root: ET.Element) -> tuple[list[tuple[object, ...]], list[dict[str, str]]]:
    rows = list(iter_note_rows(root))
    return rows, [dict(gone.attrib) for gone in root.iterfind("forgotten/gone")]


_EXTENSIONS = {
    "valid-until",
    "superseded-by",
    "superseded-at",
    "superseded-by-agent",
    "sources",
    "sensitive",
}


def xml_notes(root: ET.Element) -> Iterator[Note]:
    for note, *_ in iter_note_rows(root):
        yield note


def iter_note_rows(
    root: ET.Element,
) -> Iterator[tuple[Note, str, str | None, str | None, str | None]]:
    """Missing provenance is treated as external, with an unknown speaker."""
    for session in root.iterfind("timeline/session"):
        lines = {line.get("id"): line.text or "" for line in session.findall("line")}
        for fact in session.findall("fact"):
            cited = citations(fact)
            sources, primary_id = decode_sources(fact.get("sources"))
            note = Note(
                id=fact.get("id") or "",
                kind=fact.get("note") or "fact",
                text=fact.text or "",
                topics=tuple((fact.get("topics") or "").split()),
                source=lines.get(cited[0]) if cited else None,
                scope=fact.get("scope", "project"),
                project=session.get("project") or None,
                project_name=session.get("title") or None,
                by=fact.get("by") or fact.get("who") or "",
                at=fact.get("at", session.get("date", "")),
                origin=fact.get("origin") or "agent",
                speaker=fact.get("speaker") or "other",
                trust=fact.get("trust") or "external",
                valid_until=fact.get("valid-until"),
                superseded_by=fact.get("superseded-by"),
                superseded_at=fact.get("superseded-at"),
                superseded_by_agent=fact.get("superseded-by-agent"),
                sources=sources,
                primary_id=primary_id,
                sensitive=tuple(fact.get("sensitive", "").split()),
            )
            yield (
                note,
                fact.get("classes", ""),
                session.get("id"),
                session.get("date"),
                cited[0] if cited else None,
            )


def xml_tombstones(root: ET.Element) -> Iterator[Tombstone]:
    for gone in root.iterfind("forgotten/gone"):
        yield Tombstone(
            id=gone.get("id") or "",
            fingerprints=tuple(
                Fingerprint(digest, frozenset(gone.get(f"{prefix}prints", "").split()))
                for prefix in ("", "source-")
                if (digest := gone.get(f"{prefix}digest"))
            ),
        )
