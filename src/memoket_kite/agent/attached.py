"""Project attachments and the notes exposed by their codebooks."""

from __future__ import annotations

import hashlib
import hmac
import io
import json
import os
import re
import secrets
import xml.etree.ElementTree as ET
from collections.abc import Callable, Iterable, Iterator
from contextlib import AbstractContextManager, contextmanager, nullcontext
from dataclasses import dataclass, field
from itertools import chain
from pathlib import Path

from memoket_kite import _platform, storage
from memoket_kite._durable import (
    check_managed_folder,
    fsync_directory,
    list_managed,
    open_regular,
    private_directory,
    remove_file,
    sidecar_folder,
)
from memoket_kite.agent.hosts.project import Project
from memoket_kite.agent.notes import NO_DEADLINE, PERSON, Deadline, NoteError, reading
from memoket_kite.agent.operations.screening import windows
from memoket_kite.agent.storage import publication, receipt_log
from memoket_kite.agent.storage.accounts.index import locked_index, read_index, write_index
from memoket_kite.agent.storage.dates import valid_stamp
from memoket_kite.agent.storage.locks import exclusive_lock
from memoket_kite.agent.storage.notes.codebook import printable
from memoket_kite.agent.storage.notes.records import ATTACHED_ID, Note, valid_attached_name
from memoket_kite.agent.storage.receipts import Receipt, well_formed
from memoket_kite.core.algebra import FactRecord, Store
from memoket_kite.core.vocab import Vocab
from memoket_kite.errors import StorageError
from memoket_kite.governance import Policy
from memoket_kite.governance._jstext import utf16_length
from memoket_kite.governance.recognize import NOTE_FIELD_LIMIT, recognize

MAX_ATTACHED_BYTES = 16 << 20
MAX_ATTACHED_NOTES = 20_000
MAX_ATTACHMENTS = 16
_INDEX = "attached"
_PENDING = "attached.pending"
_CHANGE_MARKER = re.compile(r"attachment-[a-f0-9]{32}")
_FIELDS = {"name", "path", "project", "projectName", "added", "key"}


def _valid_path(value: str) -> bool:
    path = Path(value)
    return path.is_absolute() and bool(path.name) and not re.search(r"[\0\ud800-\udfff]", value)


def _valid_rows(rows: list[dict]) -> bool:
    if len(rows) > MAX_ATTACHMENTS:
        return False
    paths = set()
    names = set()
    for row in rows:
        if (
            row.keys() not in (_FIELDS, _FIELDS | {"memory"})
            or not all(isinstance(value, str) for value in row.values())
            or ("memory" in row and not _valid_path(row["memory"]))
            or not valid_attached_name(row["name"])
            or row["name"] in names
            or not _valid_path(row["path"])
            or os.path.normcase(row["path"]) in paths
            or not re.fullmatch(r"[a-f0-9]{12}", row["project"])
            or not row["projectName"]
            or not valid_stamp(row["added"])
            or not re.fullmatch(r"[a-f0-9]{32}", row["key"])
            or re.search(r"[\ud800-\udfff]", row["projectName"])
        ):
            return False
        names.add(row["name"])
        paths.add(os.path.normcase(row["path"]))
    return True


def _registry_snapshot(home: Path) -> list[dict]:
    try:
        if _platform.file_status(home / "attached.json") is None and not _pending(home):
            return []
    except OSError as error:
        raise StorageError(f"cannot check {home / 'attached.json'}") from error
    with locked_index(home, _INDEX):
        return _read_registry_locked(home)


def _read_registry_locked(home: Path) -> list[dict]:
    rows = read_index(home, _INDEX)
    if not _valid_rows(rows):
        raise StorageError(f"{home / 'attached.json'} is damaged")
    if _pending(home):
        change = _Change.load(home)
        rows = change.finish(home, rows, committed=change.committed(rows))
    return rows


def _pending(home: Path) -> bool:
    return _platform.file_status(home / f"{_PENDING}.json") is not None


def _registered(path: Path, rows: list[dict]) -> dict | None:
    for row in rows:
        if path == Path(row["path"]) or path == Path(os.path.realpath(row["path"])):
            return row
        try:
            if os.path.samefile(path, row["path"]):
                return row
        except OSError:
            continue
    return None


def attachment_memory(path: Path, home: Path) -> Path | None:
    row = _registered(Path(os.path.realpath(path.expanduser())), _registry_snapshot(home))
    return Path(row["memory"]) if row and "memory" in row else None


def _attached(path: Path, rows: list[dict]) -> str | None:
    if row := _registered(path, rows):
        return row["name"]
    folder = sidecar_folder(path)
    try:
        check_managed_folder(folder)
        lock = folder / "attachment.lock"
        with exclusive_lock(lock, read_only=True) if _platform.file_status(lock) else nullcontext():
            return _marker_name(folder)
    except FileNotFoundError:
        pass
    except OSError as error:
        raise StorageError(f"cannot check {folder / 'attached'}") from error
    return None


def _marker_name(folder: Path, *, key: str | None = None) -> str | None:
    for filename in ("attached", *list_managed(folder, _CHANGE_MARKER)):
        try:
            with os.fdopen(open_regular(folder / filename), "rb") as handle:
                marker = json.loads(handle.read(256))
        except FileNotFoundError:
            continue
        except ValueError:
            return "<unknown>"
        if (
            isinstance(marker, dict)
            and marker.keys() in ({"name"}, {"name", "key"})
            and valid_attached_name(marker["name"])
            and (key is None or marker.get("key") == key)
        ):
            return marker["name"]
        return "<unknown>"
    return None


def attached_name(path: Path, *, home: Path) -> str | None:
    """A marker also protects a codebook used with another KITE_HOME."""
    return _attached(Path(os.path.realpath(path)), _registry_snapshot(home))


def _folder(path: Path) -> Path:
    folder = sidecar_folder(path)
    try:
        check_managed_folder(folder)
    except FileNotFoundError:
        private_directory(folder)
    return folder


@contextmanager
def unattached(path: Path, home: Path) -> Iterator[None]:
    """Exclude attachment changes while publishing an evaluation session."""
    path = Path(os.path.realpath(path))
    with (
        locked_index(home, _INDEX, reentrant=True),
        exclusive_lock(_folder(path) / "attachment.lock", reentrant=True),
    ):
        if _registered(path, _read_registry_locked(home)) or _marker_name(sidecar_folder(path)):
            raise NoteError("This file is attached to agent memory. Use kite mcp --agent NAME.")
        yield


def _mark(marker: Path, name: str, key: str | None = None) -> None:
    try:
        check_managed_folder(marker.parent)
    except FileNotFoundError:
        private_directory(marker.parent)
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | _platform.BINARY
    descriptor = _platform.open_file(marker, flags, 0o600)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            data = {"name": name}
            if key is not None:
                data["key"] = key
            handle.write(json.dumps(data).encode())
            handle.flush()
            os.fsync(descriptor)
        fsync_directory(marker.parent)
    except BaseException:
        remove_file(marker)
        raise


@dataclass(frozen=True)
class _Change:
    """The registry stays at its previous generation until the receipt commits."""

    op: str
    row: dict
    log: Path
    run: str = field(default_factory=lambda: secrets.token_hex(16))

    @classmethod
    def load(cls, home: Path) -> _Change:
        pending = read_index(home, _PENDING)
        if len(pending) == 1:
            entry = pending[0]
            if (
                entry.keys() == {"op", "row", "log", "run"}
                and entry["op"] in ("attach", "detach")
                and isinstance(entry["row"], dict)
                and _valid_rows([entry["row"]])
                and isinstance(entry["log"], str)
                and Path(entry["log"]).is_absolute()
                and Path(entry["log"]).name == "receipts.jsonl"
                and isinstance(entry["run"], str)
                and re.fullmatch("[a-f0-9]{32}", entry["run"])
            ):
                return cls(entry["op"], entry["row"], Path(entry["log"]), entry["run"])
        raise StorageError(f"{home / f'{_PENDING}.json'} is damaged")

    @contextmanager
    def markers(self) -> Iterator[tuple[Path, Path]]:
        path = Path(self.row["path"])
        if Path(os.path.realpath(path.parent)) != path.parent:
            raise StorageError(f"the folder containing {path} has been redirected")
        folder = sidecar_folder(path)
        pair = folder / "attached", folder / f"attachment-{self.run}"
        try:
            check_managed_folder(folder)
        except FileNotFoundError:
            if self.op == "detach":
                yield pair
                return
            private_directory(folder)
        with exclusive_lock(folder / "attachment.lock"):
            yield pair

    def committed(self, rows: list[dict]) -> bool:
        if (self.row in rows) == (self.op == "attach"):
            return True
        records, _ = receipt_log.read(self.log, strict=True)
        return any(
            well_formed(event)
            and event.get("run") == self.run
            and event["op"] == self.op
            and event["project"] == self.row["project"]
            and event["attached"] == self.row["name"]
            for event in records
        )

    def finish(self, home: Path, rows: list[dict], *, committed: bool) -> list[dict]:
        attached = committed == (self.op == "attach")
        if attached != (self.row in rows):
            rows = [*rows, self.row] if attached else [row for row in rows if row != self.row]
            if not _valid_rows(rows):
                raise StorageError("pending change conflicts with the attachment registry")
            write_index(home, _INDEX, rows)
        with self.markers() as (marker, guard):
            if attached and not os.path.lexists(marker):
                if os.path.lexists(guard):
                    _platform.replace(guard, marker)
                else:
                    _mark(marker, self.row["name"])
            else:
                remove_file(guard)
            if marker.parent.exists():
                fsync_directory(marker.parent)
            remove_file(home / f"{_PENDING}.json")
            fsync_directory(home)
        return rows

    def prepare(self, home: Path) -> None:
        with self.markers() as (marker, guard):
            if self.op == "attach" and _marker_name(marker.parent):
                raise NoteError(f"{self.row['path']} is already attached")
            entry = {"op": self.op, "row": self.row, "log": str(self.log), "run": self.run}
            write_index(home, _PENDING, [entry])
            # A retry can retire only its own marker, even after another home attaches.
            if self.op == "attach" or os.path.lexists(marker):
                key = self.row["key"]
                if self.op == "detach" and _marker_name(marker.parent, key=key) != self.row["name"]:
                    key = None
                _mark(guard, self.row["name"], key)
            if self.op == "detach" and os.path.lexists(marker):
                remove_file(marker)
                fsync_directory(marker.parent)

    def publish(self, home: Path, rows: list[dict], record: Callable[[Receipt], None]) -> None:
        name = self.row["name"]
        try:
            self.prepare(home)
            record(Receipt(self.op, PERSON.name, self.row["project"], attached=name, run=self.run))
        except BaseException:
            if _pending(home):
                self.finish(home, rows, committed=self.committed(rows))
            raise
        self.finish(home, rows, committed=True)


def _candidate(
    path: str | Path,
    name: str | None,
    project: Project,
    at: str,
    rows: list[dict],
    memory: Path | None,
) -> dict:
    path = Path(path).expanduser()
    if name is None:
        name = re.sub("[^a-z0-9-]+", "-", path.stem.lower())[:24]
    if not valid_attached_name(name):
        raise NoteError(
            "choose 1 to 24 lowercase letters, digits or hyphens, starting with a "
            "letter or digit. The names notes and user are reserved"
        )
    path = Path(os.path.realpath(path))
    if not path.name:
        raise NoteError("choose a regular codebook file")
    if len(rows) >= MAX_ATTACHMENTS:
        raise NoteError(f"attach at most {MAX_ATTACHMENTS} memories")
    if any(row["name"] == name for row in rows):
        raise NoteError(f"the attachment name {name} is already in use")
    if _attached(path, rows):
        raise NoteError(f"{path} is already attached")
    row = {
        "name": name,
        "path": str(path),
        "project": project.id,
        "projectName": project.name,
        "added": at,
        "key": secrets.token_hex(16),
    }
    if memory is not None:
        row["memory"] = str(memory)
    if not _valid_rows([*rows, row]):
        raise NoteError("cannot save this path or project in the attachment registry")
    return row


@dataclass(frozen=True)
class AttachedMetadata:
    session: str
    session_date: str
    event_time: str
    who: str
    entity_codes: tuple[str, ...]


@dataclass(frozen=True, kw_only=True)
class AttachedNote(Note):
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
            yield recognize(window, policy, "note", talk=True).classes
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


@dataclass
class _Book:
    row: dict
    stamp: tuple[int, ...] | None
    status: str
    detail: str = ""
    digest: bytes = b""
    omitted_notes: int = 0
    notes: dict[str, AttachedNote] = field(default_factory=dict)
    metadata: dict[str, AttachedMetadata] = field(default_factory=dict)

    def summary(self) -> dict:
        return {"name": self.row["name"], "notes": len(self.notes), "status": self.status}

    def reusable(self, available: int) -> bool:
        if self.status == "ok":
            return len(self.notes) <= available
        return self.omitted_notes > available

    def populate(self, store: Store, vocab: Vocab) -> None:
        row = self.row
        name = row["name"]
        for fact in store.facts.values():
            note_id = attached_id(row, fact.id)
            if note_id in self.notes:
                raise ValueError("two notes from attached memory have the same id")
            self.notes[note_id] = AttachedNote(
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
            self.metadata[note_id] = AttachedMetadata(
                session=fact.unit,
                session_date=fact.unit_date,
                event_time=fact.t,
                who=fact.who,
                entity_codes=fact.entities,
            )


def _stamp(path: Path) -> tuple[int, ...] | None:
    status = _platform.file_status(path)
    if status is None:
        return None
    return (status.st_dev, status.st_ino, status.st_size, status.st_mtime_ns, status.st_ctime_ns)


def _read_book(path: Path) -> bytes | None:
    with exclusive_lock(_folder(path) / "lock"):
        publication.recover_locked(path)
        with os.fdopen(open_regular(path, share_delete=True), "rb") as handle:
            if os.fstat(handle.fileno()).st_size > MAX_ATTACHED_BYTES:
                return None
            return handle.read(MAX_ATTACHED_BYTES + 1)


def _load(row: dict, available: int, previous: _Book | None = None) -> _Book:
    path = Path(row["path"])
    stamp = None
    try:
        stamp = _stamp(path)
        if stamp is None:
            return _Book(row, None, "missing", "file not found")
        if previous and (previous.stamp != stamp or not previous.reusable(available)):
            previous = None
        # Windows ctime can be the creation time, unchanged by an in-place sync.
        verify_content = _platform.windows()
        if previous and not verify_content:
            return previous
        data = _read_book(path)
        if data is None or len(data) > MAX_ATTACHED_BYTES:
            return _Book(row, stamp, "too-large", "file exceeds 16 MiB")
        digest = hashlib.sha256(data).digest() if verify_content else b""
        if previous and previous.digest == digest:
            return previous
        declarations = data.replace(b"\0", b"")
        if b"<!DOCTYPE" in declarations or b"<!ENTITY" in declarations:
            raise ValueError("XML document types and entities are not supported")
        store, vocab = Store.load([io.BytesIO(data)])  # type: ignore[list-item]
        if len(store.facts) > available:
            return _Book(
                row,
                stamp,
                "too-large",
                f"more than {MAX_ATTACHED_NOTES:,} notes",
                digest=digest,
                omitted_notes=len(store.facts),
            )
        book = _Book(row, stamp, "ok", digest=digest)
        book.populate(store, vocab)
        return book
    except FileNotFoundError:
        return _Book(row, None, "missing", "file not found")
    except (OSError, ValueError, AttributeError, LookupError, TypeError, ET.ParseError) as error:
        return _Book(row, stamp, "unreadable", printable(error))


class AttachedSources:
    """Load attached memory for policy decisions, listings and previews."""

    def __init__(self, home: Path, log: Path | None = None, *, memory: Path | None = None) -> None:
        self.home = home
        self._log = log
        self._memory = memory
        self._stamp: tuple[int, ...] | None = None
        self._rows: list[dict] = []
        # Completed parses survive interrupted reads across projects. Lookups
        # use only the last complete view published by a refresh.
        self._parsed: dict[str, _Book] = {}
        self._books: dict[str, _Book] = {}
        self._changed: set[str] = set()
        self._damaged = False

    def _discard(self, name: str) -> None:
        self._books.pop(name, None)
        old = self._parsed.pop(name, None)
        if old:
            self._changed.update(old.notes)

    def _refresh(
        self, rows: list[dict], deadline: Deadline = NO_DEADLINE, *, end: int | None = None
    ) -> int:
        registered = {row["name"]: row for row in rows}
        for name, old in list(self._parsed.items()):
            if old.row != registered.get(name):
                self._discard(name)
        books = {}
        available = MAX_ATTACHED_NOTES
        for row in rows[:end]:
            deadline.check()
            name = row["name"]
            old = self._parsed.get(name)
            book = _load(row, available, old)
            if old is not None and book is not old:
                self._changed.update(
                    key for key, note in old.notes.items() if book.notes.get(key) != note
                )
            self._parsed[name] = books[name] = book
            available -= len(book.notes)
        self._books = books
        return available

    def notes(
        self, project: Project | None, crossing: bool, deadline: Deadline = NO_DEADLINE
    ) -> tuple[AttachedNote, ...]:
        with reading(deadline):
            try:
                stamp = _stamp(self.home / "attached.json")
                if _platform.windows() or stamp != self._stamp or _pending(self.home):
                    self._rows = _registry_snapshot(self.home)
                    self._stamp = stamp
                self._damaged = False
            except (StorageError, OSError):
                self._rows = []
                self._stamp = None
                self._damaged = True
            # Earlier files count toward the home limit even when they belong to another project.
            end = len(self._rows) if project else 0
            if project and not crossing:
                while end and self._rows[end - 1]["project"] not in project.ids:
                    end -= 1
            self._refresh(self._rows, deadline, end=end)
        books = self._books.values() if crossing else self._local(project)
        return tuple(note for book in books for note in book.notes.values())

    def note(self, note_id: str) -> AttachedNote | None:
        book = self._books.get(note_id.partition(".")[0])
        return book.notes.get(note_id) if book else None

    def metadata(self, note_id: str) -> AttachedMetadata | None:
        book = self._books.get(note_id.partition(".")[0])
        return book.metadata.get(note_id) if book else None

    def changed_ids(self) -> set[str]:
        changed, self._changed = self._changed, set()
        return changed

    def _local(self, project: Project | None) -> Iterator[_Book]:
        for book in self._books.values():
            if project and book.row["project"] in project.ids:
                yield book

    def statuses(self, project: Project | None) -> dict:
        if self._damaged:
            return {"status": "unreadable"}
        return {"status": "ok", "attached": [book.summary() for book in self._local(project)]}

    def revision(self, project: Project | None) -> tuple:
        return tuple(
            (book.row["name"], book.row["added"], book.stamp, book.digest, book.status)
            for book in self._local(project)
        )

    def target(self, project: Project, name: str | None) -> dict:
        rows = _registry_snapshot(self.home)
        local = [row for row in rows if row["project"] in project.ids]
        if not local:
            raise NoteError("attach a memory to this project with kite memory attach PATH")
        if name is None and len(local) > 1:
            raise NoteError("give the memory name from overview for this project")
        row = next((row for row in local if name is None or row["name"] == name), None)
        if row is None:
            raise NoteError("no attached memory with that name in this project")
        return row

    def validate_target(self, row: dict) -> list[dict]:
        rows = _read_registry_locked(self.home)
        path = Path(row["path"])
        folder = sidecar_folder(path)
        if (
            row not in rows
            or not os.path.lexists(folder / "attached")
            or _marker_name(folder, key=row["key"]) != row["name"]
            or list_managed(folder, _CHANGE_MARKER)
        ):
            raise NoteError(
                "This attachment has no matching append approval. "
                "The person can detach it and attach it again at a terminal."
            )
        if not (
            path.stat().st_mode & 0o222
            and os.access(path, os.R_OK | os.W_OK)
            and path.parent.stat().st_mode & 0o222
            and os.access(path.parent, os.W_OK | os.X_OK)
        ):
            raise NoteError("The attached memory and its directory must be writable.")
        return rows

    @contextmanager
    def writing(self, row: dict) -> Iterator[tuple[tuple[AttachedNote, ...], int]]:
        """Pin the destination and its vocabulary for screening and publication."""
        path = Path(row["path"])
        folder = sidecar_folder(path)
        with locked_index(self.home, _INDEX, reentrant=True):
            check_managed_folder(folder)
            with exclusive_lock(folder / "attachment.lock", reentrant=True):
                rows = self.validate_target(row)
                with storage.book_lock(path):
                    available = self._refresh(rows)
                    book = self._books[row["name"]]
                    if book.status != "ok":
                        raise NoteError("the attached memory is unavailable")
                    yield tuple(book.notes.values()), available

    def listing(self) -> list[dict]:
        self._refresh(_registry_snapshot(self.home))
        return [
            book.summary()
            | {"project": book.row["projectName"], "path": book.row["path"], "detail": book.detail}
            for book in self._books.values()
        ]

    def add(
        self,
        path: str | Path,
        name: str | None,
        project: Project,
        at: str,
        preview: Callable[[str, tuple[AttachedNote, ...]], AbstractContextManager[None] | None],
        record: Callable[[Receipt], None],
    ) -> str:
        rows = _registry_snapshot(self.home)
        row = _candidate(path, name, project, at, rows, self._memory)
        name = row["name"]
        book = _load(row, self._refresh(rows))
        if book.status != "ok":
            raise NoteError(f"{printable(row['path'])} is {book.status}: {book.detail}")
        access = preview(name, tuple(book.notes.values()))
        with (
            access or nullcontext(),
            locked_index(self.home, _INDEX),
            exclusive_lock(_folder(Path(row["path"])) / "attachment.lock", reentrant=True),
        ):
            if rows != _read_registry_locked(self.home):
                raise NoteError("the attachments changed during the preview. Try again")
            if _load(row, self._refresh(rows), book) is not book:
                raise NoteError("the codebook changed during the preview. Try again")
            assert self._log is not None
            _Change("attach", row, self._log).publish(self.home, rows, record)
        return name

    def remove(self, name: str, record: Callable[[Receipt], None]) -> None:
        with locked_index(self.home, _INDEX):
            rows = _read_registry_locked(self.home)
            row = next((item for item in rows if item["name"] == name), None)
            if row is None:
                raise NoteError("no attached memory with that name")
            assert self._log is not None
            _Change("detach", row, self._log).publish(self.home, rows, record)
            self._discard(name)
