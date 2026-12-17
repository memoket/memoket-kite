"""Index keychain names and placeholder ids without storing secret values."""

from __future__ import annotations

import hashlib
import json
import re
import secrets
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from dataclasses import asdict, dataclass, replace
from pathlib import Path

from memoket_kite._durable import fsync_directory, remove_file
from memoket_kite.agent.access import keychain
from memoket_kite.agent.storage import database as sql
from memoket_kite.agent.storage.accounts import index as access_index
from memoket_kite.agent.storage.accounts import location as locations
from memoket_kite.agent.storage.accounts.location import Location
from memoket_kite.agent.storage.accounts.rows import (
    SECRET_NAME,
    SecretName,
    decode_secret_names,
)
from memoket_kite.agent.storage.notes.edit import Edit
from memoket_kite.agent.storage.notes.records import Note
from memoket_kite.agent.storage.store import MemoryFile, open_file
from memoket_kite.errors import ConfigurationError, KiteError, StorageError

MAX_ITEMS = 3
_JOURNAL = "pending-secrets"
_INLINE = re.compile(rf"\[secret ({SECRET_NAME.pattern}) in the system keychain\]")


@dataclass(frozen=True)
class Account:
    entry: SecretName
    token: str
    proof: str

    @property
    def target(self) -> str:
        return f"@{self.token}.{self.entry.name}" if self.token else self.entry.name

    def fingerprint(self, value: str) -> str:
        salt = json.dumps([self.token, asdict(self.entry)], sort_keys=True).encode()
        return hashlib.scrypt(value.encode(), salt=salt, n=16384, r=8, p=1).hex()

    @classmethod
    def create(cls, entry: SecretName, value: str, *, legacy: bool = False) -> Account:
        account = cls(entry, "" if legacy else secrets.token_hex(16), "")
        try:
            return replace(account, proof=account.fingerprint(value))
        except UnicodeError:
            raise ConfigurationError("a secret must be valid UTF-8 text") from None

    @classmethod
    def parse(cls, row: dict, *, removing: bool = False) -> Account:
        (entry,) = decode_secret_names([row["entry"]])
        account = cls(**(row | {"entry": entry}))
        if not (removing and account.token == "") and not re.fullmatch(
            r"[a-f0-9]{32}", account.token
        ):
            raise ValueError
        if not (removing and account.proof == "") and not re.fullmatch(
            r"[a-f0-9]{128}", account.proof
        ):
            raise ValueError
        return account


def _binding(file: MemoryFile, memory: str, name: str) -> str:
    identity = f"{access_index.scope_id(file)}/{memory}/{name}"
    return "account-" + hashlib.sha256(identity.encode()).hexdigest()


def _bound(file: MemoryFile, memory: str, name: str) -> Account | None:
    rows = access_index.read_pending(file.sidecar.directory, _binding(file, memory, name))
    if not rows:
        return None
    try:
        (row,) = rows
        account = Account.parse(row)
        if (account.entry.memory, account.entry.name) == (memory, name):
            return account
    except (ConfigurationError, ValueError, TypeError, KeyError, OverflowError):
        pass
    raise StorageError(f"the keychain account record for {name} is damaged")


def reserve(edit: Edit, accounts: Sequence[Account]) -> None:
    """Bind each new name to its own account in the placeholder transaction."""
    for item in accounts:
        key = _binding(edit.memory, item.entry.memory, item.entry.name)
        edit.db.execute("INSERT INTO meta VALUES (?, ?)", (key, item.token))
    record_pending(edit.memory, accounts)


def _verify(file: MemoryFile, entry: SecretName, account: Account | None) -> None:
    key = _binding(file, entry.memory, entry.name)
    with sql.connection(file.path) as db:
        row = db.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
    expected = row[0] if row else ""
    if (account and account.entry != entry) or expected != (account.token if account else ""):
        raise StorageError(f"the keychain account does not match the saved name {entry.name}")


def publish(file: MemoryFile, accounts: Sequence[Account]) -> None:
    for account in accounts:
        entry = account.entry
        access_index.write_index(
            file.sidecar.directory, _binding(file, entry.memory, entry.name), [asdict(account)]
        )


def show(file: MemoryFile, name: str) -> str:
    """Resolve a local account even if a restored snapshot predates its name."""
    entry = find(committed(file), file.path, name)
    ids = (entry.memory,) if entry else access_index.memory_ids(file.path)
    account = next((item for mid in ids if (item := _bound(file, mid, name))), None)
    if entry and not account:
        account = next((item for item in _writes(file) if item.entry == entry), None)
    if entry:
        _verify(file, entry, account)
    backend = backend_for(file.path, account.entry if account else entry)
    try:
        return read_value(backend, account.target if account else name)
    except (KiteError, OSError):
        raise StorageError("could not read the secret. Check the system keychain.") from None


def _writes(file: MemoryFile) -> list[Account]:
    rows = access_index.read_pending(file.sidecar.directory, _JOURNAL)
    if not rows:
        return []
    if rows[0] != {"home": access_index.scope_id(file)}:
        raise StorageError("pending keychain write belongs to another KITE home")
    try:
        accounts = [Account.parse(row) for row in rows[1:]]
        ids = access_index.memory_ids(file.path)
        if (
            not 1 <= len(accounts) <= MAX_ITEMS
            or len({item.entry.name for item in accounts}) != len(accounts)
            or any(item.entry.memory not in ids for item in accounts)
        ):
            raise ValueError
    except (ConfigurationError, ValueError, TypeError, KeyError, OverflowError):
        raise StorageError(
            "the pending keychain record is damaged or belongs to another memory"
        ) from None
    return accounts


_DELETE = "pending_secret_delete"


def removal(file: MemoryFile) -> Account | None:
    if not sql.exists(file.path):
        return None
    with sql.connection(file.path) as db:
        row = db.execute("SELECT value FROM meta WHERE key=?", (_DELETE,)).fetchone()
    if not row:
        return None
    try:
        scope, data = json.loads(row[0])
        account = Account.parse(data, removing=True)
        if scope == access_index.scope_id(file) and account.entry.memory in access_index.memory_ids(
            file.path
        ):
            return account
    except (ConfigurationError, ValueError, TypeError, KeyError, OverflowError, RecursionError):
        pass
    raise StorageError("pending keychain removal is damaged or belongs to another home or memory")


def pending(file: MemoryFile) -> list[SecretName]:
    if account := removal(file):
        return [account.entry]
    return [item.entry for item in _writes(file)]


def check_pending(file: MemoryFile) -> None:
    if entries := pending(file):
        names = ", ".join(entry.name for entry in entries)
        raise StorageError(
            f"pending keychain change for {names}. Run {file.sidecar.repair_command}"
        )


@contextmanager
def locked(file: MemoryFile) -> Iterator[None]:
    with access_index.locked_index(locations.folder(file), "secrets"):
        check_pending(file)
        yield


def _unlink(file: MemoryFile, key: str) -> None:
    remove_file(file.sidecar.directory / f"{key}.json", reject_links=True)
    try:
        fsync_directory(file.sidecar.directory)
    except OSError as error:
        raise StorageError(f"cannot flush the folder {file.sidecar.directory}") from error


def record_pending(file: MemoryFile, entries: Sequence[Account]) -> None:
    """Persist the intent even when the first database is still staged."""
    if entries:
        rows = [{"home": access_index.scope_id(file)}, *(asdict(entry) for entry in entries)]
        access_index.write_index(file.sidecar.directory, _JOURNAL, rows)
    else:
        _unlink(file, _JOURNAL)


def read_value(backend: keychain.Keychain, target: str) -> str:
    if not callable(getattr(backend, "get", None)):
        raise StorageError("cannot verify the keychain item")
    return backend.get(target)


def _delete(backend: keychain.Keychain, account: Account) -> None:
    try:
        value = read_value(backend, account.target)
        if not secrets.compare_digest(account.proof, account.fingerprint(value)):
            raise StorageError("the keychain item has changed")
        backend.delete(account.target)
    except keychain.ItemNotFound:
        pass


def _retry(file: MemoryFile, names: str) -> StorageError:
    return StorageError(
        f"Could not remove keychain items for {names}. Check kite secret list and retry "
        f"{file.sidecar.repair_command}. Only after verifying absence, use "
        "kite secret remove NAME --confirm-missing."
    )


def cleanup(
    file: MemoryFile, entries: Sequence[Account], backend: keychain.Keychain | None = None
) -> None:
    """Retain each name until deletion or confirmed absence."""
    remaining = []
    for item in entries:
        try:
            store = backend if backend is not None else backend_for(file.path, item.entry)
            _delete(store, item)
        except (KiteError, OSError):
            remaining.append(item)
    record_pending(file, remaining)
    if remaining:
        raise _retry(file, ", ".join(item.entry.name for item in remaining)) from None


def check_accounts(location: Location, entries: Sequence[SecretName]) -> None:
    taken = locations.other_accounts(location)
    if any((entry.memory, entry.name) in taken for entry in entries):
        raise StorageError("that secret name is already in use by another KITE home")


def stage_removal(
    edit: Edit, entry: SecretName, backend: keychain.Keychain | None
) -> Account | None:
    """Commit the exact deletion request in the placeholder transaction."""
    file = edit.memory
    check_pending(file)
    check_accounts(edit, [entry])
    account = _bound(file, entry.memory, entry.name)
    _verify(file, entry, account)
    if entry not in committed(edit):
        raise StorageError("the saved name has changed")
    if not account and backend is not None:
        try:
            account = Account.create(entry, read_value(backend, entry.name), legacy=True)
        except keychain.ItemNotFound:
            pass
        except (KiteError, OSError):
            raise _retry(file, entry.name) from None
    if account is None:
        save(edit, [other for other in committed(edit) if other != entry])
        return None
    if backend is None:
        account = replace(account, proof="")
    request = json.dumps([access_index.scope_id(file), asdict(account)])
    edit.db.execute("INSERT INTO meta VALUES (?, ?)", (_DELETE, request))
    edit.changed = True
    return account


def finish_removal(file: MemoryFile, account: Account, backend: keychain.Keychain | None) -> None:
    """Finish under the memory lock. Clear the request and name together."""
    entry = account.entry
    if removal(file) != account or entry not in committed(file):
        raise StorageError(
            f"pending keychain removal for {entry.name} conflicts with the saved index"
        )
    check_accounts(file, [entry])
    _verify(file, entry, account)
    binding = _bound(file, entry.memory, entry.name)
    if binding and (binding.token != account.token or binding.entry != entry):
        raise StorageError(f"the keychain account for {entry.name} has changed")
    if backend is not None and account.proof:
        try:
            _delete(backend, account)
        except (KiteError, OSError):
            raise _retry(file, entry.name) from None
    if account.token:
        _unlink(file, _binding(file, entry.memory, entry.name))
    with file.index_write() as db:
        db.execute(
            "DELETE FROM secret_names WHERE home=? AND memory=? AND name=?",
            (access_index.scope_id(file), entry.memory, entry.name),
        )
        db.execute(
            "DELETE FROM meta WHERE key IN (?, ?)",
            (_DELETE, _binding(file, entry.memory, entry.name)),
        )


def resume(file: MemoryFile, name: str, backend: keychain.Keychain | None, confirm: bool) -> bool:
    with file.locked():
        if (item := removal(file)) and item.entry.name == name:
            store = (
                None if confirm or not item.proof else backend or backend_for(file.path, item.entry)
            )
            finish_removal(file, item, store)
            return True
        if confirm:
            writes = _writes(file)
            for item in writes:
                if item.entry.name == name and item.entry not in committed(file):
                    record_pending(file, [other for other in writes if other != item])
                    return True
    return False


def repair(file: MemoryFile) -> int:
    """A matching SQLite row proves the placeholder transaction committed."""
    if item := removal(file):
        finish_removal(file, item, backend_for(file.path, item.entry) if item.proof else None)
        return 1
    accounts = _writes(file)
    if not accounts:
        return 0
    check_accounts(file, [item.entry for item in accounts])
    saved = committed(file)
    missing = []
    for item in accounts:
        current = find(saved, file.path, item.entry.name)
        if current is not None:
            _verify(file, current, item)
        elif _bound(file, item.entry.memory, item.entry.name) != item:
            missing.append(item)
    publish(file, [item for item in accounts if item.entry in saved])
    cleanup(file, missing)
    return len(missing)


def load(home: Location) -> list[SecretName]:
    saved = committed(home)
    entries = pending(locations.memory(home))
    return saved + [entry for entry in entries if entry not in saved]


def committed(home: Location) -> list[SecretName]:
    return [SecretName(**row) for row in locations.read_rows(home, "secrets")]


def save(home: Location, entries: Sequence[SecretName]) -> None:
    """Replace the name index while holding its lock."""
    locations.save_rows(home, "secrets", [asdict(entry) for entry in entries])


def for_memory(entries: Sequence[SecretName], ids: tuple[str, str]) -> list[SecretName]:
    return [entry for entry in entries if entry.memory in ids]


def list_secrets(home: Path, file: MemoryFile) -> list[tuple[SecretName, bool]]:
    """Show which names still have placeholders, including those in other projects."""
    if file.home != home.absolute():
        file = open_file(file.path, home)
    ids = access_index.memory_ids(file.path)
    entries = for_memory(load(file), ids)
    return check_placeholders(file, entries)


def check_placeholders(
    file: MemoryFile, entries: Sequence[SecretName]
) -> list[tuple[SecretName, bool]]:
    notes = {note.id: note for note in file.snapshot().notes}
    return [(entry, entry.note in notes and entry.matches(notes[entry.note])) for entry in entries]


def find(entries: Sequence[SecretName], path: Path, name: str) -> SecretName | None:
    """Find an account by name, preferring the supplied path spelling."""
    current, supplied = access_index.memory_ids(path)
    for entry in entries:
        if entry.memory == supplied and entry.name == name:
            return entry
    return next((e for e in entries if e.memory == current and e.name == name), None)


def backend_for(path: Path, entry: SecretName | None) -> keychain.Keychain:
    """Use the path spelling recorded for this account."""
    if entry is not None and entry.memory != access_index.memory_id(path):
        backend = keychain.backend(path, legacy=True)
    else:
        backend = keychain.backend(path)
    if not backend.available():
        raise StorageError(keychain.UNAVAILABLE)
    return backend


def placeholders(notes: Sequence[Note]) -> Iterator[tuple[str, str]]:
    """Find terminal and inline placeholders independently of the local index."""
    for note in notes:
        if note.origin == "agent":
            for field in (note.text, note.source or ""):
                for name in _INLINE.findall(field):
                    yield name, note.id
            continue
        if note.origin != "user" or not note.source or not note.source.startswith("keychain:"):
            continue
        name = note.source.removeprefix("keychain:")
        try:
            keychain.validate_name(name)
        except ConfigurationError:
            continue
        yield name, note.id
