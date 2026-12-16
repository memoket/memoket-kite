"""One governed XML codebook per memory file.

Each note is a KITE fact with its own session. Forgotten notes leave only
metadata and salted fingerprints. The sidecar folder uses the full filename
plus `.kite` so distinct memories never share a lock, salt, or receipt log.
"""

from __future__ import annotations

import hashlib
import os
import re
import secrets
import xml.etree.ElementTree as ET
from collections.abc import Iterator, Mapping, Sequence
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass
from pathlib import Path

from memoket_kite._durable import (
    FolderNotFlushed,
    change_mode,
    check_target,
    exclusive_lock,
    fsync_directory,
    open_regular,
    private_directory,
    remove_staged,
    replace_durably,
    sidecar_folder,
)
from memoket_kite.agent.fingerprint import VERSION, Fingerprint, note_fingerprints, same_text
from memoket_kite.agent.project import Project
from memoket_kite.core.algebra import Store
from memoket_kite.errors import ConfigurationError, StorageError
from memoket_kite.governance.policy import kite_home
from memoket_kite.storage import GOVERNED

GOVERNED_BY = "kite-policy/0.1"
FORMAT = 1
ROOT_TOPIC = "notes"

KITE_KINDS = {
    "decision": "plan",
    "todo": "plan",
    "preference": "preference",
    "fact": "other",
    "lesson": "opinion",
}

SALT_BYTES = 32

_NOT_XML = re.compile("[^\t\n\x20-\ud7ff\ue000-\ufffd\U00010000-\U0010ffff]")
_ID_LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789"


def xml_text(text: str) -> str:
    """Clean XML characters before screening so the policy sees exactly what is stored."""
    return _NOT_XML.sub("", text.replace("\r\n", "\n").replace("\r", "\n"))


def memory_location(
    memory: str | os.PathLike[str] | None = None,
    home: str | os.PathLike[str] | None = None,
    *,
    environ: Mapping[str, str] = os.environ,
) -> Path:
    """`memory`, else `$KITE_MEMORY`, else the default file under the KITE folder.

    A relative `$KITE_MEMORY` is refused: each launch folder would get its own file.
    """
    if memory:
        return Path(memory).expanduser()
    configured = environ.get("KITE_MEMORY")
    if not configured:
        return kite_home(home, environ=environ) / "memory" / "agents.xml"
    path = Path(configured).expanduser()
    if not path.is_absolute():
        raise ConfigurationError(
            f"KITE_MEMORY is the relative path {configured!r}. Use an absolute path."
        )
    return path


@dataclass(frozen=True)
class Note:
    id: str
    kind: str
    text: str
    topics: tuple[str, ...]
    source: str | None
    scope: str
    project: str | None
    project_name: str | None
    by: str
    at: str
    origin: str
    speaker: str
    trust: str


@dataclass(frozen=True)
class Draft:
    """A note and the classes recognized in its fields."""

    kind: str
    text: str
    topics: tuple[str, ...]
    source: str | None
    scope: str
    classes: frozenset[str]


@dataclass(frozen=True)
class Writer:
    by: str
    origin: str
    speaker: str
    trust: str


@dataclass(frozen=True)
class Tombstone:
    id: str
    fingerprints: tuple[Fingerprint, ...]

    def repeated_in(self, fields: dict[str, Fingerprint]) -> str | None:
        """The first new field that repeats either forgotten field, or None."""
        for name, new in fields.items():
            if any(same_text(new, previous) for previous in self.fingerprints):
                return name
        return None


@dataclass(frozen=True)
class Snapshot:
    """The notes and tombstones from one parse, in commit order."""

    notes: tuple[Note, ...] = ()
    tombstones: tuple[Tombstone, ...] = ()


class MemoryFile:
    """Read without locking. Serialize writes and receipts under one sidecar lock."""

    def __init__(self, path: str | os.PathLike[str], *, own_folder: bool = False) -> None:
        self.path = Path(path).expanduser().absolute()
        self.sidecar = sidecar_folder(self.path)
        self.own_folder = own_folder
        self._stamp: tuple[int, int, int] | None = None
        self._snapshot = Snapshot()

    def forget_snapshot(self) -> None:
        self._stamp, self._snapshot = None, Snapshot()

    @property
    def receipts(self) -> Path:
        return self.sidecar / "receipts.jsonl"

    def snapshot(self) -> Snapshot:
        """Cache a single parsed snapshot until the open file changes."""
        try:
            with open(self.path, "rb") as handle:
                status = os.fstat(handle.fileno())
                stamp = (status.st_mtime_ns, status.st_size, status.st_ino)
                if stamp != self._stamp:
                    self._snapshot = _snapshot(_parse(handle.read(), self.path))
                    self._stamp = stamp
        except FileNotFoundError:
            self._stamp, self._snapshot = None, Snapshot()
        except OSError as error:
            raise StorageError(f"cannot read the memory file {self.path}: {error}") from error
        return self._snapshot

    @contextmanager
    def locked(self) -> Iterator[None]:
        """Repair managed directory permissions before taking the shared writer lock."""
        try:
            if self.own_folder:
                private_directory(self.path.parent, follow=True)
            private_directory(self.sidecar)
        except OSError as error:
            raise StorageError(f"cannot prepare the folder {self.sidecar}: {error}") from error
        path = self.sidecar / "lock"
        with ExitStack() as held:
            try:
                held.enter_context(exclusive_lock(path))
            except OSError as error:
                raise StorageError(f"could not lock the memory ({path}): {error}") from error
            yield

    @contextmanager
    def edit(self) -> Iterator[Edit]:
        """Keep the lock through the commit and its receipt, even on a deduplicated write.

        A memory file that is a link, not a regular file, or not a shared
        agent memory this version can write is refused before any folder is
        made or changed, any leftover removed or any salt made, and so on an
        edit that changes nothing too. Under the lock the file is read and
        made private through one descriptor that does not follow a link, so a
        link put in its place cannot pass the change on.
        """
        self._check_writable()
        with self.locked():
            remove_staged(self.sidecar)
            root = self._private_root()
            salt = _keyed_salt(root, self.sidecar / "salt", self.path)
            yield Edit(root, salt, self)

    def _check_writable(self) -> None:
        """Refuse a memory file this store cannot write, reading no more than its root tag."""
        try:
            check_target(self.path)
            descriptor = open_regular(self.path)
        except FileNotFoundError:
            return
        except OSError as error:
            raise StorageError(f"cannot write the memory file {self.path}: {error}") from error
        with os.fdopen(descriptor, "rb") as handle:
            try:
                _, root = next(ET.iterparse(handle, events=("start",)))
            except (ET.ParseError, LookupError, ValueError) as error:
                # An encoding the parser cannot decode raises LookupError or ValueError.
                raise StorageError(
                    f"the memory file {self.path} is not valid XML: {error}"
                ) from error
            except OSError as error:
                raise StorageError(f"cannot read the memory file {self.path}: {error}") from error
        _check_root(root, self.path)

    def _private_root(self) -> ET.Element:
        """The memory's root, from a file made private only once it parses as one."""
        try:
            descriptor = open_regular(self.path)
        except FileNotFoundError:
            return _empty_memory()
        except OSError as error:
            raise StorageError(f"cannot read the memory file {self.path}: {error}") from error
        with os.fdopen(descriptor, "rb") as handle:
            try:
                data = handle.read()
            except OSError as error:
                raise StorageError(f"cannot read the memory file {self.path}: {error}") from error
            root = _parse(data, self.path)
            try:
                change_mode(handle.fileno(), self.path, 0o600)
            except OSError as error:
                raise StorageError(f"cannot keep {self.path} private: {error}") from error
        return root


class Edit:
    """A writable XML tree and its original snapshot, valid while the caller holds the lock."""

    def __init__(self, root: ET.Element, salt: bytes, memory: MemoryFile) -> None:
        self.root = root
        self.salt = salt
        self.snapshot = _snapshot(root)
        self.changed = False
        self._memory = memory
        self._timeline = root.find("timeline")  # required by _parse and _empty_memory
        self._taken = {session.get("id") for session in self._timeline.iter("session")}
        self._taken |= {tombstone.id.rpartition("F")[0] for tombstone in self.snapshot.tombstones}

    def add(self, draft: Draft, *, writer: Writer, project: Project | None, at: str) -> str:
        """One session per note keeps the id independent of the batch size."""
        session_id = self._new_session_id(at)
        attributes = {"id": session_id, "date": at[:10], "t": at[11:16], "agent": writer.by}
        if project is not None:
            attributes |= {"title": xml_text(project.name), "project": project.id}
        session = ET.SubElement(self._timeline, "session", attributes)
        fact = {
            "id": f"{session_id}F1",
            "kind": KITE_KINDS[draft.kind],
            "who": writer.by,
            "topics": " ".join(draft.topics),
            "note": draft.kind,
            "scope": draft.scope,
            "origin": writer.origin,
            "speaker": writer.speaker,
            "trust": writer.trust,
            "classes": " ".join(sorted(draft.classes)),
            "at": at,
            "by": writer.by,
        }
        if draft.source is not None:
            fact["src"] = f"{session_id}L1"
            ET.SubElement(session, "line", id=fact["src"], who=writer.by).text = draft.source
        ET.SubElement(session, "fact", fact).text = draft.text
        self._use_topics(session_id, at[:7], set(draft.topics))
        self.changed = True
        return fact["id"]

    def rebind(self, notes: Sequence[Note], project: Project) -> None:
        """Move the notes' sessions to `project`, as after its folder moved."""
        moving = {note.id for note in notes}
        for session in self._timeline.findall("session"):
            if any(fact.get("id") in moving for fact in session.findall("fact")):
                session.set("project", project.id)
                session.set("title", xml_text(project.name))
                self.changed = True

    def forget(self, notes: Sequence[Note], *, by: str, at: str, reason: str) -> None:
        """Remove the notes and prune references before recording their tombstones."""
        gone = {note.id for note in notes}
        for session in self._timeline.findall("session"):
            for fact in session.findall("fact"):
                if fact.get("id") in gone:
                    session.remove(fact)
        cited = {
            line for fact in self.root.iter("fact") for line in (fact.get("src") or "").split()
        }
        for session in self._timeline.findall("session"):
            for line in session.findall("line"):
                if line.get("id") not in cited:
                    session.remove(line)
            if session.find("fact") is None:
                self._timeline.remove(session)
        self._prune_topics()
        forgotten = _child(self.root, "forgotten")
        for note in notes:
            attributes = {"id": note.id, "at": at, "by": by, "reason": reason, "v": str(VERSION)}
            if reason != "replaced":
                for field, made in note_fingerprints(note.text, note.source, self.salt).items():
                    prefix = "" if field == "text" else "source-"
                    attributes[f"{prefix}digest"] = made.digest
                    attributes[f"{prefix}prints"] = " ".join(sorted(made.prints))
            ET.SubElement(forgotten, "gone", attributes)
        self.changed = True

    def commit(self) -> bool:
        """Verify a staged copy with KITE before replacing the memory file."""
        if not self.changed:
            return False
        path = self._memory.path
        self.root.set("format", str(FORMAT))
        tree = ET.ElementTree(self.root)
        ET.indent(tree, space="  ")
        try:
            replace_durably(path, tree, staging=self._memory.sidecar, check=_loadable)
        except FolderNotFlushed as error:
            raise StorageError(
                f"the memory file {path} was replaced, but its folder could not be flushed: {error}"
            ) from error
        except (OSError, ET.ParseError, ValueError) as error:
            raise StorageError(
                f"could not write the memory file {path} ({error}); the previous file is unchanged"
            ) from error
        finally:
            # The cached snapshot may hold replaced text, including forgotten notes.
            self._memory.forget_snapshot()
        return True

    def _new_session_id(self, at: str) -> str:
        while True:
            suffix = "".join(secrets.choice(_ID_LETTERS) for _ in range(6))
            candidate = f"m{at[:10].replace('-', '')}{suffix}"
            if candidate not in self._taken:
                self._taken.add(candidate)
                return candidate

    def _use_topics(self, session_id: str, bucket: str, codes: set[str]) -> None:
        vocab = _child(self.root, "vocab")
        topics = {topic.get("code"): topic for topic in vocab.findall("topic")}
        for code in sorted(codes):
            topic = topics.get(code)
            if topic is None:
                topic = ET.SubElement(
                    vocab,
                    "topic",
                    code=code,
                    status="canonical",
                    parents=ROOT_TOPIC,
                    born=session_id,
                )
            ET.SubElement(topic, "use", unit=session_id, bucket=bucket)

    def _prune_topics(self) -> None:
        """A topic use belongs to a session and survives only while a fact there uses it."""
        vocab = _child(self.root, "vocab")
        pairs = {
            (session.get("id"), code)
            for session in self._timeline.iter("session")
            for fact in session.findall("fact")
            for code in (fact.get("topics") or "").split()
        }
        used = {code for _, code in pairs}
        for topic in vocab.findall("topic"):
            code = topic.get("code")
            if ROOT_TOPIC in (topic.get("parents") or "").split() and code not in used:
                vocab.remove(topic)
                continue
            for use in topic.findall("use"):
                if (use.get("unit"), code) not in pairs:
                    topic.remove(use)


def _loadable(staged: Path) -> None:
    """Load the staged copy the way KITE will read it, before it replaces the memory."""
    Store.load([str(staged)], allow_governed=True)


def _empty_memory() -> ET.Element:
    root = ET.Element("codebook", {"id": "agents", GOVERNED: GOVERNED_BY, "format": str(FORMAT)})
    vocab = ET.SubElement(root, "vocab")
    ET.SubElement(vocab, "topic", code=ROOT_TOPIC, status="canonical", parents="", born="")
    ET.SubElement(root, "timeline")
    ET.SubElement(root, "forgotten")
    return root


def _child(root: ET.Element, tag: str) -> ET.Element:
    found = root.find(tag)
    return found if found is not None else ET.SubElement(root, tag)


def _parse(data: bytes, path: Path) -> ET.Element:
    try:
        root = ET.fromstring(data)
    except (ET.ParseError, LookupError, ValueError) as error:
        # An encoding the parser cannot decode raises LookupError or ValueError.
        raise StorageError(f"the memory file {path} is not valid XML: {error}") from error
    _check_root(root, path)
    if root.find("timeline") is None:
        raise StorageError(f"the shared memory file {path} is missing its timeline")
    return root


def _check_root(root: ET.Element, path: Path) -> None:
    """Refuse a root that is not a shared agent memory in a format this version reads."""
    if root.get(GOVERNED) != GOVERNED_BY:
        raise StorageError(
            f"{path} is not a shared agent memory written by this version of KITE "
            f"(its root lacks {GOVERNED}={GOVERNED_BY!r})"
        )
    written = root.get("format", "1")
    if not (written.isascii() and written.isdigit() and len(written) < 6):
        raise StorageError(f"{path} has an unreadable format version")
    if int(written) > FORMAT:
        raise StorageError(
            f"{path} was written by a newer version of KITE (format {written}); "
            "upgrade KITE to use it"
        )


def _snapshot(root: ET.Element) -> Snapshot:
    return Snapshot(tuple(_notes(root)), tuple(_tombstones(root)))


def _notes(root: ET.Element) -> Iterator[Note]:
    """Missing provenance is treated as external, with an unknown speaker."""
    for session in root.iterfind("timeline/session"):
        lines = {line.get("id"): line.text or "" for line in session.findall("line")}
        for fact in session.findall("fact"):
            cited = (fact.get("src") or "").split()
            yield Note(
                id=fact.get("id") or "",
                kind=fact.get("note") or "fact",
                text=fact.text or "",
                topics=tuple((fact.get("topics") or "").split()),
                source=lines.get(cited[0]) if cited else None,
                scope="everywhere" if fact.get("scope") == "everywhere" else "project",
                project=session.get("project") or None,
                project_name=session.get("title") or None,
                by=fact.get("by") or fact.get("who") or "",
                at=fact.get("at") or session.get("date") or "",
                origin=fact.get("origin") or "agent",
                speaker=fact.get("speaker") or "other",
                trust=fact.get("trust") or "external",
            )


def _tombstones(root: ET.Element) -> Iterator[Tombstone]:
    for gone in root.iterfind("forgotten/gone"):
        yield Tombstone(
            id=gone.get("id") or "",
            fingerprints=tuple(
                Fingerprint(digest, frozenset(gone.get(f"{prefix}prints", "").split()))
                for prefix in ("", "source-")
                if (digest := gone.get(f"{prefix}digest"))
            ),
        )


def _keyed_salt(root: ET.Element, path: Path, memory: Path) -> bytes:
    """A lost or swapped salt cannot match a forgotten note, so it must stop writes."""
    forgotten = _child(root, "forgotten")
    if any(gone.get("v") != str(VERSION) for gone in root.iterfind("forgotten/gone")):
        raise StorageError(
            f"{memory} holds a forgotten note whose fingerprints are not version {VERSION}, "
            "which this version of KITE cannot match; it writes nothing to this memory"
        )
    fingerprinted = any(gone.get("digest") for gone in forgotten.iter("gone"))
    if fingerprinted and not path.exists():
        raise StorageError(
            f"the salt file {path} is missing, and {memory} holds fingerprints of forgotten "
            "notes that only it can match; restore the salt file from a backup"
        )
    try:
        salt = _salt(path)
    except OSError as error:
        raise StorageError(f"cannot read the salt file {path}: {error}") from error
    key = hashlib.sha256(salt).hexdigest()[:16]
    if fingerprinted and "key" not in forgotten.attrib:
        raise StorageError(
            f"{memory} lacks the salt id for its forgotten notes. "
            "Restore the XML and salt from a matching backup."
        )
    if fingerprinted and forgotten.get("key") != key:
        raise StorageError(
            f"the salt file {path} is not the one the forgotten notes of {memory} were "
            "fingerprinted with; restore the matching salt file from a backup"
        )
    forgotten.set("key", key)
    return salt


def _salt(path: Path) -> bytes:
    try:
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        os.chmod(path, 0o600)
        salt = path.read_bytes()
        if len(salt) < SALT_BYTES:
            raise StorageError(
                f"the salt file {path} is damaged; restore it from a backup "
                "(removing it is safe only while nothing has been forgotten)"
            ) from None
        return salt
    salt = os.urandom(SALT_BYTES)
    with os.fdopen(descriptor, "wb") as handle:
        handle.write(salt)
        handle.flush()
        os.fsync(handle.fileno())
    fsync_directory(path.parent)
    return salt
