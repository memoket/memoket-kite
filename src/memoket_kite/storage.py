"""Load and safely update conversation memory files."""

from __future__ import annotations

import copy
import os
import xml.etree.ElementTree as ET
from collections.abc import Iterator
from contextlib import contextmanager, nullcontext
from dataclasses import replace
from pathlib import Path
from typing import Iterable

from memoket_kite import _platform
from memoket_kite._durable import (
    FolderNotFlushed,
    check_managed_folder,
    exclusive_lock,
    managed_directory,
    remove_staged,
    replace_durably,
    sidecar_folder,
    writable_target,
)
from memoket_kite.core.algebra import (
    CODEBOOK_FORMAT,
    FORMAT,
    GOVERNED,
    GovernedCodebookError,
    Store,
    codebook_format,
)
from memoket_kite.core.vocab import Vocab
from memoket_kite.defaults import DEFAULT_MEMORY_PROFILE
from memoket_kite.errors import StorageError
from memoket_kite.pipeline.extract import append_session_to_xml

PathInput = str | os.PathLike[str]
PENDING_CONVERSATION = "conversation.pending"


class GovernedMemoryError(StorageError):
    """The file is a shared agent memory, read and written only through its policy.

    Only `kite` and `kite mcp` open such a file, because they apply the policy
    to every read and write; the loaders and writers here refuse it.
    """


class VocabularyConflict(StorageError):
    """Another writer changed the vocabulary after this one loaded it; nothing was written.

    Load the memory again and retry. `Memory.remember` reloads it before
    raising, so calling it again retries against the current file.
    """


def governed_write_error(path: Path) -> GovernedMemoryError:
    return GovernedMemoryError(
        f"{path} is a shared agent memory governed by a KITE policy. "
        "Write notes with kite remember or the kite_memory tools."
    )


def governed_read_error(error: GovernedCodebookError) -> GovernedMemoryError:
    return GovernedMemoryError(str(error))


def is_governed(path: PathInput) -> bool:
    """Whether the memory file at `path` is governed by a KITE policy.

    Reads only the root tag. A file that does not parse, including one that
    declares an encoding the parser cannot read, is left for the loader to report.
    """
    with open(path, "rb") as handle:
        try:
            for _, root in ET.iterparse(handle, events=("start",)):
                return root.get(GOVERNED) is not None
        except (ET.ParseError, LookupError, ValueError):
            pass
    return False


def _verify_loadable(path: Path) -> None:
    """Refuse to publish an artifact the loader would reject."""
    try:
        Store.load([str(path)])
    except (ET.ParseError, ValueError) as exc:
        raise StorageError(
            f"could not update memory file: the session was encoded into a memory that "
            f"cannot be read back ({exc}); the existing memory is unchanged"
        ) from exc


def source_paths(source: PathInput | Iterable[PathInput]) -> tuple[Path, ...]:
    """The memory files `source` names, each as its canonical path.

    Every link and `..` is resolved once, here, in the order the file system
    reads them, so loading, locking, writing and reloading all name the file
    that was opened.
    """
    values = (source,) if isinstance(source, (str, os.PathLike)) else tuple(source)
    if not values:
        raise StorageError("at least one XML memory file is required")
    paths = tuple(Path(value).expanduser() for value in values)
    canonical = []
    for path in paths:
        if not path.exists() or not path.is_file():
            raise StorageError(f"memory file does not exist: {path}")
        try:
            canonical.append(Path(os.path.realpath(path, strict=True)))
        except OSError as error:
            raise StorageError(f"cannot resolve the memory file {path}: {error}") from error
    return tuple(canonical)


def _symbol_codes(vocab_element) -> set[str]:
    return {
        f"{child.tag}:{child.get('code') or ''}"
        for child in vocab_element
        if child.tag in ("topic", "entity")
    }


def _refuse_stale_vocab(prior, incoming, path: Path) -> None:
    """Refuse a write whose vocabulary is older than the one on disk."""
    dropped = _symbol_codes(prior) - _symbol_codes(incoming)
    if dropped:
        raise VocabularyConflict(
            f"{path} changed since it was loaded: writing would drop "
            f"{len(dropped)} vocabulary symbol(s) another writer added "
            f"(e.g. {sorted(dropped)[:3]}); reload the memory and retry"
        )


def _symbols(vocabulary: Vocab) -> dict[str, tuple]:
    """Every topic and entity with its definition, leaving out topic uses.

    Each appended session adds uses, so two writers that only appended
    sessions hold the same symbols.
    """
    symbols: dict[str, tuple] = {}
    for code, topic in vocabulary.topics.items():
        symbols[f"topic:{code}"] = (
            topic.status,
            frozenset(topic.parents),
            topic.born,
            frozenset(topic.aliases),
        )
    for code, entity in vocabulary.entities.items():
        symbols[f"entity:{code}"] = (
            entity.etype,
            entity.name,
            frozenset(entity.aliases),
            frozenset(entity.rels),
        )
    return symbols


def _refuse_changed_vocab(current: Vocab, loaded: Vocab, path: Path) -> None:
    """Refuse a write when another writer changed the symbols since `loaded` was read."""
    theirs, mine = _symbols(current), _symbols(loaded)
    changed = sorted(
        code for code in theirs.keys() | mine.keys() if theirs.get(code) != mine.get(code)
    )
    if changed:
        raise VocabularyConflict(
            f"{path} changed since it was loaded: another writer changed "
            f"{len(changed)} vocabulary symbol(s) (e.g. {changed[:3]}), so nothing was "
            "written; load the memory again and retry"
        )


def _with_uses_of(vocabulary: Vocab, current: Vocab) -> Vocab:
    """`vocabulary` plus the topic uses that sessions appended by other writers added."""
    merged = copy.copy(vocabulary)
    merged.topics = {
        code: (
            replace(topic, usage={**current.topics[code].usage, **topic.usage})
            if code in current.topics
            else topic
        )
        for code, topic in vocabulary.topics.items()
    }
    return merged


def _access(path: Path) -> tuple[int, int, int]:
    """The permission bits, group and owner of `path`; `OSError` if they cannot be read.

    A write keeps them, so one that cannot read them stops rather than
    publishing a file with other permissions.
    """
    status = os.stat(path)
    return status.st_mode & 0o7777, status.st_gid, status.st_uid


class _Writers:
    """The accounts that can change a memory file without KITE, whose sidecar a write may use.

    They are the file's owner, the owner of the folder holding it, which can
    replace the file and the sidecar, every member of the file's group when
    the group may write the file, and every account when others may.
    """

    def __init__(self, mode: int, group: int, owners: set[int]) -> None:
        self._mode, self._group, self._owners = mode, group, owners

    def __contains__(self, account: object) -> bool:
        if account in self._owners or self._mode & 0o002:
            return True
        return (
            bool(self._mode & 0o020)
            and isinstance(account, int)
            and _in_group(account, self._group)
        )


def _in_group(account: int, group: int) -> bool:
    """Whether `account` belongs to `group`; false when that cannot be told."""
    try:
        import pwd

        entry = pwd.getpwuid(account)
        return entry.pw_gid == group or group in os.getgrouplist(entry.pw_name, entry.pw_gid)
    except (ImportError, AttributeError, KeyError, OSError):
        return False


def _sidecar_modes(mode: int) -> tuple[int, int]:
    """Folder and lock modes that let every account that can write the file take the lock."""
    folder, lock = 0o700, 0o600
    if mode & 0o020:
        folder, lock = folder | 0o070, lock | 0o060
    if mode & 0o002:
        folder, lock = folder | 0o007, lock | 0o006
    return folder, lock


@contextmanager
def book_lock(path: Path, *, read_only: bool = False) -> Iterator[Path]:
    """Serialize readers and writers of a conversation and its sidecar."""
    path = writable_target(path)
    if is_governed(path):
        raise governed_write_error(path)
    sidecar = sidecar_folder(path)
    mode, group, owner = _access(path)
    folder_mode, lock_mode = _sidecar_modes(mode)
    trusted = _Writers(mode, group, {owner, _access(path.parent)[2]})
    lock = sidecar / "lock"
    if read_only:
        if _platform.file_status(sidecar) is not None:
            check_managed_folder(sidecar)
    else:
        managed_directory(sidecar, folder_mode, repair=False, group=group, owners=trusted)
    unlocked = read_only and _platform.file_status(lock) is None
    with (
        nullcontext()
        if unlocked
        else exclusive_lock(
            lock,
            lock_mode,
            repair=False,
            group=group,
            owners=trusted,
            reentrant=True,
            read_only=read_only,
        )
    ):
        if _platform.file_status(sidecar / PENDING_CONVERSATION) is not None:
            if read_only:
                raise StorageError("A pending conversation requires recovery with write access.")
            from memoket_kite.agent.storage.publication import recover_locked

            recover_locked(path)
        if not read_only:
            remove_staged(sidecar)
        yield path
        if unlocked and _platform.file_status(lock) is not None:
            raise StorageError("A writer opened the memory during loading. Try again.")


def append_session(
    path: Path,
    session: dict,
    facts: list[dict],
    vocabulary: Vocab,
    *,
    loaded: Vocab | None = None,
) -> None:
    """Append one encoded session to a conversation memory file.

    The writer holds an exclusive lock in the file's sidecar folder, named
    after the full filename plus `.kite`, from the read to the replace, and
    reads the file again under it, so concurrent writers each add their
    session and none overwrites another. The new file is staged in that
    folder and flushed, loaded back the way a reader will, then atomically
    replaces the old one, and the folder holding it is flushed. A staged copy
    left by a writer that was killed is removed by the next write, and the
    folder is flushed; nothing else in the folder is touched. The folder and
    lock take the group and other write permission of the file, so every
    account that can write the file can take the lock, and only the account
    that owns the folder changes its mode. A folder or lock is refused when
    it belongs to an account that could not change the file anyway: one
    other than the writer, the file's owner, the owner of the folder holding
    it, and the accounts the file's group or other write permission lets
    write it. A folder another account keeps is also refused when it lets
    more accounts change it than the file does, or a group other than the
    file's. The new file keeps the mode and group of the old one, and a
    write that cannot give it them, or the folder and lock theirs, stops
    with the file unchanged. A `path` is written at the file it names once every link and
    `..` in it is resolved, with the folder beside that file, so every name
    for one file shares its lock. Hard links to one file are not supported:
    each name gets its own lock, and a write replaces only the name it uses.

    `vocabulary` replaces the file's vocabulary, keeping the topic uses of
    sessions other writers appended. `loaded` is the vocabulary `vocabulary`
    was extended from: if the file's topics or entities no longer match it,
    another writer changed them, and `VocabularyConflict` is raised with the
    file unchanged. Without `loaded`, the write is refused only when it would
    drop a symbol the file holds.

    The root's `format` attribute records the codebook format; a file written
    by a newer KITE is refused.
    """
    path = Path(path)
    try:
        with book_lock(path) as path:
            sidecar = sidecar_folder(path)
            append_locked(path, sidecar, session, facts, vocabulary, loaded)
    except StorageError:
        raise
    except FolderNotFlushed as exc:
        raise StorageError(
            f"session {session['id']!r} was written to {path}, but the folder holding it "
            f"could not be flushed to disk: {exc}"
        ) from exc
    except (OSError, ET.ParseError, TypeError, ValueError) as exc:
        raise StorageError(f"could not update memory file: {exc}") from exc


def append_locked(
    path: Path,
    sidecar: Path,
    session: dict,
    facts: list[dict],
    vocabulary: Vocab,
    loaded: Vocab | None,
) -> None:
    tree = ET.parse(path)
    root = tree.getroot()
    if root.get(GOVERNED) is not None:
        raise governed_write_error(path)
    codebook_format(root, path)
    timeline = root.find("timeline")
    if timeline is None:
        raise StorageError(f"memory file has no timeline: {path}")
    store, current = Store.load([str(path)])
    if session["id"] in store.units:
        raise StorageError(f"session_id already exists: {session['id']}")
    prior_vocab = root.find("vocab")
    # Fail closed on a stale writer. Writing an older vocabulary back wholesale
    # would delete symbols another writer added while keeping the facts that
    # reference them.
    if loaded is not None:
        _refuse_changed_vocab(current, loaded, path)
    elif prior_vocab is not None:
        _refuse_stale_vocab(prior_vocab, vocabulary.to_xml(), path)
    append_session_to_xml(timeline, DEFAULT_MEMORY_PROFILE, session, facts)
    speakers = set((root.get("speakers") or "").split())
    speakers.update(session["speakers"])
    root.set("speakers", " ".join(sorted(speakers)))
    new_vocab = _with_uses_of(vocabulary, current).to_xml()
    if prior_vocab is None:
        root.insert(0, new_vocab)
    else:
        root.insert(list(root).index(prior_vocab), new_vocab)
        root.remove(prior_vocab)
    root.set(FORMAT, str(CODEBOOK_FORMAT))
    ET.indent(tree, space="  ")
    # The staged copy is loaded the way a reader will before it replaces the
    # user's only durable copy. Parsing alone accepts a file the loader then
    # refuses: a symbol the writer allowed but the reader rejects produces
    # valid XML that can never be opened again. The original mode and group
    # are carried over, because the staged copy is created 0600 by this account.
    mode, group, _ = _access(path)
    replace_durably(path, tree, staging=sidecar, check=_verify_loadable, mode=mode, group=group)
