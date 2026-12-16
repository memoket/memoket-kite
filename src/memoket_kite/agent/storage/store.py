"""One governed XML codebook per memory file.

Each note is a KITE fact with its own session. Forgotten notes leave only
metadata and salted fingerprints. The sidecar folder uses the full filename
plus `.kite` so distinct memories never share a lock, salt, receipt log or
snapshots. Each commit keeps a copy of the file it wrote in `snapshots/`, and a
commit that erases text deletes every copy, damaged copy and replaced memory first.
"""

from __future__ import annotations

import codecs
import hashlib
import io
import json
import os
import re
import secrets
import shlex
import stat
import sys
import xml.etree.ElementTree as ET
from collections import Counter
from collections.abc import Callable, Collection, Iterator, Mapping, Sequence
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass
from pathlib import Path

from memoket_kite._durable import (
    FolderNotFlushed,
    change_mode,
    check_target,
    exclusive_lock,
    fsync_directory,
    is_link,
    list_managed,
    open_regular,
    place,
    private_directory,
    private_file,
    remove_file,
    remove_managed,
    remove_staged,
    replace_bytes,
    sidecar_folder,
    stage,
)
from memoket_kite.agent.hosts.project import Project
from memoket_kite.agent.storage.fingerprint import (
    VERSION,
    Fingerprint,
    note_fingerprints,
    same_text,
)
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
SNAPSHOTS = "snapshots"
# Three copies survive a damaged newest copy and bound the extra disk use to three times
# the file, the same count the receipt logs keep.
KEEP_SNAPSHOTS = 3
DAMAGED = "damaged-"
REPLACED = "replaced-"
PENDING = "import.json"

# Snapshots are numbered from 000001 up. The pattern also covers every longer number a
# counter could reach, and no snapshot is kept under a number it does not cover.
SNAPSHOT_NAME = re.compile(r"[0-9]{6,18}\.xml")
# A damaged file or salt a repair kept, and a memory an import replaced, with its salt.
KEPT_COPY = re.compile(
    r"(?:damaged|replaced)-[0-9]{8}T[0-9]{6}Z(?:-[0-9]{1,4})?\.(?:xml|salt|tar\.gz)"
)
# Every file KITE keeps in the sidecar folder, which repair makes private again.
SIDECAR_FILE = re.compile(
    rf"lock|salt|{re.escape(PENDING)}|receipts(?:\.[0-9]{{1,3}}|\.rotating)?\.jsonl"
    rf"|receipts\.jsonl\.lock|{KEPT_COPY.pattern}"
)

_NOT_XML = re.compile("[^\t\n\x20-\ud7ff\ue000-\ufffd\U00010000-\U0010ffff]")
_ID_LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789"
# What each governed element may hold: the structure every KITE write produces.
_PARTS = {
    "codebook": ("vocab", "timeline", "forgotten"),
    "vocab": ("topic",),
    "topic": ("use",),
    "timeline": ("session",),
    "session": ("line", "fact"),
    "forgotten": ("gone",),
}
_PENDING_LIMIT = 1 << 16
# The attributes of a forgotten note that only its memory's salt can match.
FINGERPRINTS = ("digest", "prints", "source-digest", "source-prints")
_SHA256 = re.compile(r"[0-9a-f]{64}")
_DECLARED = re.compile(rb"""\sencoding\s*=\s*(["'])(.*?)\1""", re.DOTALL)
# KITE writes a declaration of 38 bytes; any declaration is read only this far.
_DECLARATION_LIMIT = 256
# PowerShell reads these four characters as single quotes too.
_POWERSHELL_QUOTES = "'\u2018\u2019\u201a\u201b"
_POWERSHELL_PLAIN = re.compile(r"[A-Za-z0-9_.:/\\-]+")
_PLAIN_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_.-]{0,63}")


class DamagedMemory(StorageError):
    """The memory file cannot be read as a shared memory; a snapshot can replace it."""


def repair_command(
    path: str | os.PathLike[str],
    home: str | os.PathLike[str] | None = None,
    *,
    windows: bool | None = None,
) -> str:
    """The command that repairs the memory file at `path`, and `home`'s folder when given."""
    words = ["kite", "memory", "repair", "--memory", str(path)]
    if home is not None:
        words += ["--home", str(home)]
    return command_line(words, windows=windows)


def command_line(words: Sequence[str], *, windows: bool | None = None) -> str:
    """`words` quoted for PowerShell on Windows and for a POSIX shell elsewhere.

    `windows` picks the shell; by default it follows this platform.
    """
    if windows is None:
        windows = sys.platform == "win32"
    if windows:
        return " ".join(_powershell(word) for word in words)
    return shlex.join(words)


def _powershell(word: str) -> str:
    """`word` as PowerShell reads it: plain, or in single quotes, where only a quote is special."""
    if _POWERSHELL_PLAIN.fullmatch(word):
        return word
    for quote in _POWERSHELL_QUOTES:
        word = word.replace(quote, quote * 2)
    return f"'{word}'"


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


def open_file(
    memory: str | os.PathLike[str] | None = None, home: str | os.PathLike[str] | None = None
) -> MemoryFile:
    """The memory file as the memory commands find it, keeping KITE's own folder private."""
    path = memory_location(memory, home).expanduser().absolute()
    return MemoryFile(path, own_folder=path.parent == kite_home(home).absolute() / "memory")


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
    """Read without locking. Serialize writes under the sidecar lock.

    Receipts take their log's own lock, so a read never waits for the writer lock.
    """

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

    @property
    def snapshots(self) -> Path:
        return self.sidecar / SNAPSHOTS

    def snapshot(self) -> Snapshot:
        """Cache a single parsed snapshot until the open file changes."""
        try:
            with open(self.path, "rb") as handle:
                status = os.fstat(handle.fileno())
                stamp = (status.st_mtime_ns, status.st_size, status.st_ino)
                if stamp != self._stamp:
                    self._snapshot = _snapshot(self.parse(handle.read()))
                    self._stamp = stamp
        except FileNotFoundError:
            self.missing()
            self._stamp, self._snapshot = None, Snapshot()
        except OSError as error:
            raise StorageError(f"cannot read the memory file {self.path}: {error}") from error
        return self._snapshot

    def parse(self, data: bytes) -> ET.Element:
        """Parse the memory file's bytes; a damaged file's error names the repair command."""
        try:
            return _parse(data, self.path)
        except DamagedMemory as error:
            raise DamagedMemory(f"{error}. {self.repair_hint()}") from error

    @property
    def repair_command(self) -> str:
        """The exact repair command, naming the KITE folder when the memory lives in it."""
        return repair_command(self.path, self.path.parent.parent if self.own_folder else None)

    def repair_hint(self) -> str:
        """What the person can run to replace a damaged memory file."""
        try:
            kept = bool(self.versions())
        except StorageError:
            kept = False
        if kept:
            return f"To restore its newest good snapshot, run: {self.repair_command}"
        return (
            "KITE has no snapshot of it; restore it from a backup, "
            "or from an export with kite memory import --replace"
        )

    def missing(self) -> None:
        """A missing file is an empty memory, unless KITE kept snapshots of it."""
        if self.versions():
            raise DamagedMemory(
                f"the memory file {self.path} is missing, but its snapshots remain. "
                f"To restore the newest, run: {self.repair_command}"
            )

    def kept_salt(self, root: ET.Element) -> Path | None:
        """A salt kept in the sidecar folder that matches the forgotten notes of `root`,
        when the salt in use does not.

        An import keeps the salt of the memory it replaces, so a memory brought back from
        a backup without its salt can still be matched without dropping fingerprints.
        """
        if not fingerprinted(root):
            return None
        kept = [name for name in list_managed(self.sidecar, KEPT_COPY) if name.endswith(".salt")]
        candidates = [self.sidecar / "salt", *(self.sidecar / name for name in reversed(kept))]
        for candidate in candidates:
            try:
                value = read_salt(candidate)
            except StorageError:
                continue
            if salt_problem(root, value, candidate) is None:
                return None if candidate == candidates[0] else candidate
        return None

    def pending_import(self) -> dict[str, object] | None:
        """The record of an import that was cut short, or None when there is none.

        A record KITE cannot read stops writes and imports, since it may name the only
        copy of the memory the import replaced.
        """
        path = self.sidecar / PENDING
        try:
            status = os.lstat(path)
            if is_link(status) or not stat.S_ISREG(status.st_mode):
                raise StorageError(f"{path} is not a file KITE made; move it away")
            if status.st_size > _PENDING_LIMIT:
                raise ValueError("too large")
            record = json.loads(path.read_bytes())
        except FileNotFoundError:
            return None
        except OSError as error:
            raise StorageError(f"cannot read the import record {path}: {error}") from error
        except (ValueError, RecursionError):
            record = None
        if not _pending_record(record):
            raise StorageError(
                f"the import record {path} is damaged, so KITE changes nothing in this memory. "
                f"Check {self.path} and the files beside {path}, then remove it"
            )
        return record

    def begin_import(self, record: dict[str, object]) -> None:
        """Keep the record of an import durably before it changes anything."""
        data = json.dumps(record, indent=2).encode("utf-8")
        try:
            place(self.stage(data), self.sidecar / PENDING)
        except OSError as error:
            raise StorageError(f"cannot record the import in {self.sidecar}: {error}") from error

    def end_import(self) -> None:
        """Remove the record of a finished or undone import."""
        remove_file(self.sidecar / PENDING)
        try:
            fsync_directory(self.sidecar)
        except OSError as error:
            raise StorageError(f"cannot flush the folder {self.sidecar}: {error}") from error

    def pending_message(self, record: Mapping[str, object]) -> str:
        """What to run to finish or undo an import that was cut short."""
        source = [str(record["source"])]
        options = ["--replace"] if record["replaces"] else []
        if record["accepted_policy"] is not None:
            options.append("--accept-policy")
        target = ["--memory", str(self.path)]
        finish = command_line(["kite", "memory", "import", *options, *source, *target])
        message = (
            f"an import into {self.path} was cut short, so KITE writes nothing to it until the "
            f"import is finished or undone. To finish it, run: {finish}"
        )
        if record["rollback"] is None:
            return f"{message}. To keep the memory as it is now, run: {self.repair_command}"
        rollback = str(self.sidecar / str(record["rollback"]))
        back = command_line(["kite", "memory", "import", "--replace", rollback, *target])
        return f"{message}. To go back to the memory it replaced, run: {back}"

    def versions(self) -> list[Path]:
        """The snapshots of the memory file, newest first."""
        found = list_managed(self.snapshots, SNAPSHOT_NAME)
        return [self.snapshots / name for name in sorted(found, key=_number, reverse=True)]

    def prepare(self) -> None:
        """Create the managed folders, or set their modes back to private."""
        try:
            if self.own_folder:
                private_directory(self.path.parent, follow=True)
            private_directory(self.sidecar)
        except OSError as error:
            raise StorageError(f"cannot prepare the folder {self.sidecar}: {error}") from error

    def stage(self, data: bytes) -> Path:
        """Write `data` durably to a private staged copy in the sidecar; the caller moves it."""
        return stage(self.sidecar, data)

    def install(
        self,
        data: bytes,
        *,
        erased: bool = False,
        keep: bool = True,
        gone: Collection[str] = (),
        root: ET.Element | None = None,
    ) -> None:
        """Verify `data` with KITE, then replace the memory file. The caller holds the lock.

        When the change erases text, every kept copy goes first, so no copy of the erased
        text is left behind once the new file is in place, and no note of the ids in `gone`
        may remain in `data`. `root`, when given, is the tree `data` was written from, so
        its structure is checked without parsing `data` again. The write has happened once
        the file is replaced, so a snapshot that cannot be kept after it does not fail the
        write; `kite memory check` then reports that no snapshot holds the file.
        """
        path = self.path

        def verified(staged: Path) -> None:
            _loadable(staged)
            if erased:
                self.drop_versions()

        unchanged = f"could not write the memory file {path}"
        try:
            if root is None:
                root = _parse(data, path)
            left = set(gone) & {fact.get("id") for fact in root.iter("fact")}
            if left:
                raise StorageError(f"it would still hold {len(left)} of the notes being forgotten")
            if (problem := _structure_problem(root)) is not None:
                raise DamagedMemory(f"the shared memory file {path} {problem}")
            replace_bytes(path, data, staging=self.sidecar, check=verified)
        except FolderNotFlushed as error:
            raise StorageError(
                f"the memory file {path} was replaced, but its folder could not be flushed: {error}"
            ) from error
        except (ET.ParseError, ValueError, DamagedMemory) as error:
            raise StorageError(
                f"{unchanged} ({error}); the previous file is unchanged{self._invalid_hint()}"
            ) from error
        except (OSError, StorageError) as error:
            raise StorageError(f"{unchanged} ({error}); the previous file is unchanged") from error
        finally:
            # The cached snapshot may hold replaced text, including forgotten notes.
            self.forget_snapshot()
        if keep:
            try:
                self.keep_version(data)
            except (OSError, StorageError):
                pass  # a full disk, say; the next write tries again

    def _invalid_hint(self) -> str:
        """The repair hint when the current file fails KITE's validation itself."""
        try:
            loads(self.path.read_bytes(), self.path)
        except FileNotFoundError:
            return ""
        except (OSError, StorageError):
            return f". The current file fails validation too. {self.repair_hint()}"
        return ""

    def keep_version(self, data: bytes) -> Path:
        """Keep `data` as the newest snapshot and drop the oldest beyond the limit."""
        private_directory(self.snapshots)
        versions = self.versions()
        number = _number(versions[0].name) + 1 if versions else 1
        target = self.snapshots / f"{number:06d}.xml"
        if not SNAPSHOT_NAME.fullmatch(target.name):
            raise StorageError(
                f"the snapshots in {self.snapshots} are numbered as high as they go; the next "
                "forget or replace removes them and numbering starts again"
            )
        place(self.stage(data), target)
        for old in [target, *versions][KEEP_SNAPSHOTS:]:
            remove_file(old)
        fsync_directory(self.snapshots)
        return target

    def holds_current(self, data: bytes, versions: Sequence[Path] | None = None) -> bool:
        """Whether a snapshot, of `versions` when the caller listed them, holds exactly `data`."""
        for version in self.versions() if versions is None else versions:
            try:
                if version.stat().st_size == len(data) and version.read_bytes() == data:
                    return True
            except OSError:
                continue
        return False

    def drop_versions(self, keep: Collection[str] = ()) -> None:
        """Delete every snapshot, damaged copy and replaced memory kept beside the file.

        The copies named in `keep` stay. A folder that is a link or cannot be listed, or a
        copy that cannot be removed, raises `StorageError`, so a commit that erases text
        stops before it is made.
        """
        remove_managed(self.snapshots, SNAPSHOT_NAME)
        remove_managed(self.sidecar, KEPT_COPY, keep=keep)
        try:
            if os.path.lexists(self.snapshots):
                fsync_directory(self.snapshots)
            fsync_directory(self.sidecar)
        except OSError as error:
            raise StorageError(f"cannot flush the folder {self.sidecar}: {error}") from error

    @contextmanager
    def locked(self) -> Iterator[None]:
        """Repair managed directory permissions before taking the shared writer lock."""
        self.prepare()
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
            pending = self.pending_import()
            if pending is not None:
                raise StorageError(self.pending_message(pending))
            root = self._private_root()
            try:
                salt = _keyed_salt(root, self.sidecar / "salt", self.path)
            except StorageError as error:
                if self.kept_salt(root) is None:
                    raise
                raise StorageError(
                    f"{error}. KITE keeps the matching salt in {self.sidecar}; "
                    f"to put it back, run: {self.repair_command}"
                ) from error
            yield Edit(root, salt, self)

    def _check_writable(self) -> None:
        """Refuse a memory file this store cannot write, reading no more than its root tag.

        A damaged file's error names the repair command, or how to finish an import that
        was cut short, as a write under the lock would.
        """
        try:
            check_target(self.path)
            descriptor = open_regular(self.path)
        except FileNotFoundError:
            return
        except OSError as error:
            raise StorageError(f"cannot write the memory file {self.path}: {error}") from error
        try:
            with os.fdopen(descriptor, "rb") as handle:
                try:
                    _, root = next(ET.iterparse(handle, events=("start",)))
                except (ET.ParseError, LookupError, ValueError) as error:
                    # An encoding the parser cannot decode raises LookupError or ValueError.
                    raise DamagedMemory(
                        f"the memory file {self.path} is not valid XML: {printable(error)}"
                    ) from error
                except OSError as error:
                    raise StorageError(
                        f"cannot read the memory file {self.path}: {error}"
                    ) from error
            _check_root(root, self.path)
        except DamagedMemory as error:
            pending = self.pending_import()
            if pending is not None:
                raise StorageError(self.pending_message(pending)) from error
            raise DamagedMemory(f"{error}. {self.repair_hint()}") from error

    def _private_root(self) -> ET.Element:
        """The memory's root, from a file made private only once it parses as one.

        A missing file is an empty memory, unless KITE kept snapshots of it.
        """
        try:
            descriptor = open_regular(self.path)
        except FileNotFoundError:
            self.missing()
            return _empty_memory()
        except OSError as error:
            raise StorageError(f"cannot read the memory file {self.path}: {error}") from error
        with os.fdopen(descriptor, "rb") as handle:
            try:
                data = handle.read()
            except OSError as error:
                raise StorageError(f"cannot read the memory file {self.path}: {error}") from error
            root = self.parse(data)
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
        self.erased = False
        self.gone: set[str] = set()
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
        self.gone |= gone
        for session in self._timeline.findall("session"):
            for fact in session.findall("fact"):
                if fact.get("id") in gone:
                    session.remove(fact)
            # A line survives only while a note of its own session still cites it.
            cited = {line for fact in session.iter("fact") for line in _cited(fact)}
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
        self.changed = self.erased = True

    def commit(self) -> bool:
        """Verify a staged copy with KITE before replacing the memory file."""
        if not self.changed:
            return False
        data = to_bytes(self.root)
        self._memory.install(data, erased=self.erased, gone=self.gone, root=self.root)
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
        """A topic use belongs to a session and survives only while a fact there uses it.

        A topic no note uses any more goes, whatever its parents, and so does its code where
        another topic names it as a parent, since a topic can repeat the text of a note.
        """
        vocab = _child(self.root, "vocab")
        pairs = {
            (session.get("id"), code)
            for session in self._timeline.iter("session")
            for fact in session.findall("fact")
            for code in (fact.get("topics") or "").split()
        }
        used = {code for _, code in pairs}
        removed = set()
        for topic in vocab.findall("topic"):
            code = topic.get("code")
            if code != ROOT_TOPIC and code not in used:
                vocab.remove(topic)
                removed.add(code)
                continue
            for use in topic.findall("use"):
                if (use.get("unit"), code) not in pairs:
                    topic.remove(use)
        for topic in vocab.findall("topic"):
            parents = (topic.get("parents") or "").split()
            if removed.intersection(parents):
                left = [parent for parent in parents if parent not in removed]
                top = topic.get("code") == ROOT_TOPIC
                topic.set("parents", " ".join(left) if left or top else ROOT_TOPIC)


def to_bytes(root: ET.Element) -> bytes:
    """The memory file's bytes for `root`, indented, at the current format."""
    root.set("format", str(FORMAT))
    ET.indent(root, space="  ")
    return ET.tostring(root, encoding="utf-8", xml_declaration=True)


def _number(name: str) -> int:
    return int(name.partition(".")[0])


def _loadable(staged: Path) -> None:
    """Load the staged copy the way KITE will read it, before it replaces the memory."""
    Store.load([str(staged)], allow_governed=True)


def loads(
    data: bytes, label: object, check: Callable[[ET.Element], object] | None = None
) -> ET.Element:
    """The tree of a memory file's bytes that pass every check a write makes.

    The encoding, structure and format come first, then `check` on the tree, when given,
    and only then does KITE load and index the bytes the way it reads the file.
    `DamagedMemory` says what fails, and a file written by a newer KITE raises
    `StorageError`.
    """
    root = _parse(data, Path(str(label)))
    if check is not None:
        check(root)
    try:
        Store.load([io.BytesIO(data)], allow_governed=True)  # type: ignore[list-item]
    except (ET.ParseError, ValueError) as error:
        raise DamagedMemory(f"{label} fails validation: {printable(error)}") from error
    return root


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
    """Parse a memory file, refusing anything but the structure KITE writes.

    A newer format, or the marker of another KITE policy version, is no damage: it
    raises `StorageError`, so repair and import never replace such a file.
    """
    problem = encoding_problem(data)
    if problem is not None:
        raise DamagedMemory(f"the memory file {path} {problem}")
    try:
        root = ET.fromstring(data)
    except (ET.ParseError, LookupError, ValueError) as error:
        # An encoding the parser cannot decode raises LookupError or ValueError.
        raise DamagedMemory(
            f"the memory file {path} is not valid XML: {printable(error)}"
        ) from error
    _check_root(root, path)
    problem = _structure_problem(root)
    if problem is not None:
        raise DamagedMemory(f"the shared memory file {path} {problem}")
    return root


def _check_root(root: ET.Element, path: Path) -> None:
    """Refuse a root that is not a shared agent memory in a format this version reads.

    A newer format, or the marker of another KITE policy version, raises
    `StorageError`; a root without the marker, or with a format version that cannot
    be read, raises `DamagedMemory`.
    """
    written = root.get("format", "1")
    readable = written.isascii() and written.isdigit() and len(written) < 6
    if readable and int(written) > FORMAT:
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
    """Why `data` is not XML in UTF-8, the only encoding KITE writes, or None.

    Checked before anything else reads the markup, so a check of its bytes sees every
    character the parser will.
    """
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
    """How `root` departs from the structure KITE writes, or None.

    Readers, forget and KITE's loader each walk part of the tree, so a second timeline, a
    fact nested where one of them does not look, or a line that no note or two notes cite
    would keep text from forget. Each line of a session is the source of exactly one note
    there, so forget removes it with that note. A note that is also listed as forgotten
    would stay readable beside its own tombstone.
    """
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
        if element.tag == "session" and not _own_lines(element):
            return "holds a source line that is not the source of exactly one note there"
    live = {fact.get("id") for fact in root.iter("fact")}
    if live & {gone.get("id") for gone in root.iterfind("forgotten/gone")} - {None}:
        return "lists a note as forgotten that it still holds"
    return None


def _own_lines(session: ET.Element) -> bool:
    """Whether each line of `session` is the source of exactly one of its notes, and each
    of its notes cites at most one line, one of that session."""
    lines = [child.get("id") for child in session if child.tag == "line"]
    sources = [_cited(child) for child in session if child.tag == "fact"]
    if len(sources) == 1:  # the session KITE writes for each note
        return len(sources[0]) <= 1 and sources[0] == lines
    if None in lines or any(len(source) > 1 for source in sources):
        return False
    cites = sorted(source[0] for source in sources if source)
    return len(set(cites)) == len(cites) and cites == sorted(str(line) for line in lines)


def _cited(fact: ET.Element) -> list[str]:
    return (fact.get("src") or "").split()


def _tag(name: str) -> str:
    """An element name as an error shows it; a name from a crafted file is escaped."""
    return f"<{name}>" if _PLAIN_NAME.fullmatch(name) else repr(name)


def printable(text: object) -> str:
    """`text` with every character a terminal would not show as itself escaped."""
    return "".join(c if c.isprintable() else repr(c)[1:-1] for c in str(text))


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


def salt_problem(root: ET.Element, salt: bytes | None, where: object) -> str | None:
    """Why `salt`, read from `where`, cannot serve the forgotten notes of `root`, or None.

    The one check behind writes, export, import, the copy an import keeps and the
    snapshots repair and import choose from. Fingerprints of another version can never be
    matched. A salt that is present must be whole, since every write reads it. A missing
    salt serves only a memory without fingerprints.
    """
    gone = root.findall("forgotten/gone")
    if any(tombstone.get("v") != str(VERSION) for tombstone in gone):
        return (
            f"a forgotten note has fingerprints that are not version {VERSION}, "
            "which this version of KITE cannot match"
        )
    if salt is not None and len(salt) < SALT_BYTES:
        return f"the salt file {where} is damaged"
    if not fingerprinted(root):
        return None
    if salt is None:
        return (
            f"the salt file {where} is missing, and the forgotten notes hold fingerprints "
            "that only it can match"
        )
    key = root.find("forgotten").get("key")  # gone tombstones need their list
    if key is None:
        return "the memory lacks the salt id for its forgotten notes"
    if key != _key(salt):
        return f"the salt file {where} is not the one the forgotten notes were fingerprinted with"
    return None


def fingerprinted(root: ET.Element) -> bool:
    """Whether any forgotten note of `root` keeps a fingerprint, of its text or its source."""
    return any(
        name in gone.attrib for gone in root.iterfind("forgotten/gone") for name in FINGERPRINTS
    )


def read_salt(path: Path) -> bytes | None:
    """The salt at `path`, or None when there is none; a link there is refused."""
    try:
        if is_link(os.lstat(path)):
            raise StorageError(f"the salt file {path} is a link; KITE keeps it as a file")
        return path.read_bytes()
    except FileNotFoundError:
        return None
    except OSError as error:
        raise StorageError(f"cannot read the salt file {path}: {error}") from error


def _key(salt: bytes) -> str:
    return hashlib.sha256(salt).hexdigest()[:16]


def _keyed_salt(root: ET.Element, path: Path, memory: Path) -> bytes:
    """A lost or swapped salt cannot match a forgotten note, so it must stop writes."""
    forgotten = _child(root, "forgotten")
    salt = read_salt(path)
    problem = salt_problem(root, salt, path)
    if problem is not None:
        raise StorageError(
            f"{problem}. KITE writes nothing to {memory}; restore the memory file and its salt "
            "from one backup"
        )
    if salt is None:
        salt = _new_salt(path)
    else:
        try:
            private_file(path)
        except OSError as error:
            raise StorageError(f"cannot keep the salt file {path} private: {error}") from error
    forgotten.set("key", _key(salt))
    return salt


def _new_salt(path: Path) -> bytes:
    """Make the salt of a memory without fingerprints; a second writer reads the first's."""
    try:
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        salt = read_salt(path)
        if salt is None or len(salt) < SALT_BYTES:
            raise StorageError(f"the salt file {path} is damaged; restore it from a backup")
        return salt
    except OSError as error:
        raise StorageError(f"cannot make the salt file {path}: {error}") from error
    salt = os.urandom(SALT_BYTES)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(salt)
            handle.flush()
            os.fsync(handle.fileno())
        fsync_directory(path.parent)
    except OSError as error:
        raise StorageError(f"cannot make the salt file {path}: {error}") from error
    return salt


def _pending_record(record: object) -> bool:
    """Whether `record` is an import record as `begin_import` writes it."""
    if not isinstance(record, dict) or record.get("kind") != "kite-memory-import":
        return False
    kept, rollback = record.get("kept"), record.get("rollback")
    accepted = record.get("accepted_policy", False)
    return (
        record.get("version") == 1
        and isinstance(record.get("source"), str)
        and _digest(record.get("archive"))
        and isinstance(record.get("replaces"), bool)
        and isinstance(kept, list)
        and all(isinstance(name, str) and KEPT_COPY.fullmatch(name) for name in kept)
        and (rollback is None or rollback in kept)
        and (record.get("rollback_archive") is None) == (rollback is None)
        and (rollback is None or _digest(record.get("rollback_archive")))
        and (
            accepted is None
            or (
                isinstance(accepted, dict)
                and set(accepted) == {"export", "here"}
                and all(value is None or _digest(value) for value in accepted.values())
            )
        )
    )


def _digest(value: object) -> bool:
    return isinstance(value, str) and _SHA256.fullmatch(value) is not None
