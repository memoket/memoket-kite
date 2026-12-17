"""Windows Credential Manager tests using a fake advapi32."""

from __future__ import annotations

import ctypes
import sys
from functools import partial
from types import SimpleNamespace

import pytest

from memoket_kite.agent.access import keychain, wincred
from memoket_kite.agent.storage.accounts import index as access_index
from memoket_kite.errors import ConfigurationError, StorageError

ERROR_NO_SUCH_LOGON_SESSION = 1312


class FakeCredentials:
    """CredWriteW, CredReadW, CredDeleteW and CredFree over a dictionary."""

    def __init__(self) -> None:
        self.stored: dict[str, dict] = {}
        self.error = 0
        self.fail: int | None = None
        self.read: list[wincred.CREDENTIALW] = []
        self.freed: list[int] = []
        self.blobs: list[int] = []

    def last_error(self) -> int:
        return self.error

    def _refuse(self, code: int) -> int:
        self.error = code
        return 0

    def CredWriteW(self, credential, flags):  # noqa: N802
        assert flags == 0
        written = credential._obj
        assert written.AttributeCount == 0 and not written.Attributes
        assert written.TargetAlias is None and written.Comment is None
        if self.fail is not None:
            return self._refuse(self.fail)
        size = written.CredentialBlobSize
        if size:
            self.blobs.append(ctypes.addressof(written.CredentialBlob.contents))
        value = ctypes.string_at(written.CredentialBlob, size) if size else b""
        self.stored[written.TargetName.lower()] = {
            "type": written.Type,
            "persist": written.Persist,
            "user": written.UserName,
            "target": written.TargetName,
            "value": value,
            "flags": written.Flags,
        }
        return 1

    def CredReadW(self, target, kind, flags, found):  # noqa: N802
        assert kind == 1 and flags == 0
        if self.fail is not None:
            return self._refuse(self.fail)
        entry = self.stored.get(target.lower())
        if entry is None or kind != entry["type"]:
            return self._refuse(wincred.ERROR_NOT_FOUND)
        credential = wincred.CREDENTIALW()
        credential.Type, credential.TargetName = entry["type"], entry["target"]
        credential.UserName = entry["user"]
        blob = (ctypes.c_ubyte * max(len(entry["value"]), 1)).from_buffer_copy(
            entry["value"] or b"\0"
        )
        credential.CredentialBlobSize = len(entry["value"])
        credential.CredentialBlob = ctypes.cast(blob, ctypes.POINTER(ctypes.c_ubyte))
        self.read.append(credential)
        found._obj.contents = credential
        return 1

    def CredDeleteW(self, target, kind, flags):  # noqa: N802
        assert kind == 1 and flags == 0
        if self.fail is not None:
            return self._refuse(self.fail)
        if self.stored.pop(target.lower(), None) is None:
            return self._refuse(wincred.ERROR_NOT_FOUND)
        return 1

    def CredFree(self, buffer):  # noqa: N802
        self.freed.append(ctypes.addressof(buffer.contents))


@pytest.fixture(autouse=True)
def isolated_library(monkeypatch):
    def unavailable(*args, **kwargs):
        raise OSError("DLL unavailable")

    wincred._library.cache_clear()
    monkeypatch.setattr(ctypes, "WinDLL", unavailable, raising=False)
    yield
    wincred._library.cache_clear()


@pytest.fixture
def credentials(monkeypatch):
    fake = FakeCredentials()

    def load(name, *, use_last_error):
        assert name == "advapi32" and use_last_error is True
        # Like DLL entry points, these callables allow restype and argtypes assignments.
        return SimpleNamespace(
            **{name: partial(getattr(fake, name)) for name in wincred.SIGNATURES}
        )

    monkeypatch.setattr(ctypes, "WinDLL", load)
    monkeypatch.setattr(ctypes, "get_last_error", fake.last_error, raising=False)
    monkeypatch.setattr(sys, "platform", "win32")
    return fake


def test_credentialw_layout():
    # https://learn.microsoft.com/windows/win32/api/wincred/ns-wincred-credentialw
    # Columns are field type, byte offset on Win32, byte offset on Win64.
    dword, wide = ctypes.c_uint32, ctypes.c_wchar_p
    layout = {
        "Flags": (dword, 0, 0),
        "Type": (dword, 4, 4),
        "TargetName": (wide, 8, 8),
        "Comment": (wide, 12, 16),
        "LastWritten": (wincred.FILETIME, 16, 24),
        "CredentialBlobSize": (dword, 24, 32),
        "CredentialBlob": (ctypes.POINTER(ctypes.c_ubyte), 28, 40),
        "Persist": (dword, 32, 48),
        "AttributeCount": (dword, 36, 52),
        "Attributes": (ctypes.POINTER(wincred.CREDENTIAL_ATTRIBUTEW), 40, 56),
        "TargetAlias": (wide, 44, 64),
        "UserName": (wide, 48, 72),
    }
    width = ctypes.sizeof(ctypes.c_void_p)
    assert wincred.CREDENTIALW._fields_ == [(name, spec[0]) for name, spec in layout.items()]
    for name, (_, win32, win64) in layout.items():
        assert getattr(wincred.CREDENTIALW, name).offset == {4: win32, 8: win64}[width]
    assert ctypes.sizeof(wincred.CREDENTIALW) == {4: 52, 8: 80}[width]
    assert ctypes.alignment(wincred.CREDENTIALW) == width
    assert wincred.FILETIME._fields_ == [("dwLowDateTime", dword), ("dwHighDateTime", dword)]
    assert ctypes.sizeof(wincred.FILETIME) == 8
    assert ctypes.alignment(wincred.FILETIME) == 4


def test_credential_api_signatures(credentials):
    pointer = ctypes.POINTER(wincred.CREDENTIALW)
    dword, wide = ctypes.c_uint32, ctypes.c_wchar_p
    expected = {
        "CredWriteW": (ctypes.c_int, (pointer, dword)),
        "CredReadW": (ctypes.c_int, (wide, dword, dword, ctypes.POINTER(pointer))),
        "CredDeleteW": (ctypes.c_int, (wide, dword, dword)),
        "CredFree": (None, (ctypes.c_void_p,)),
    }
    library, last_error = wincred._library()
    assert last_error == credentials.last_error
    for name, (restype, argtypes) in expected.items():
        function = getattr(library, name)
        assert function.restype is restype
        assert function.argtypes == list(argtypes)
    assert (wincred.CRED_TYPE_GENERIC, wincred.CRED_PERSIST_LOCAL_MACHINE) == (1, 2)
    assert wincred.CRED_MAX_CREDENTIAL_BLOB_SIZE == 2560
    assert wincred.ERROR_NOT_FOUND == 1168


def test_generic_credentials_stay_on_this_computer(credentials):
    account = "f3a9c2/github-token"
    wincred.put(account, b"ghp-not-a-real-token")
    entry = credentials.stored["memoket-kite:f3a9c2/github-token"]
    assert entry["type"] == wincred.CRED_TYPE_GENERIC
    assert entry["persist"] == wincred.CRED_PERSIST_LOCAL_MACHINE
    assert (entry["user"], entry["flags"]) == (account, 0)
    assert wincred.get(account) == b"ghp-not-a-real-token"
    assert credentials.freed == [ctypes.addressof(credentials.read[0])]


@pytest.mark.parametrize(
    "value",
    [
        b"",
        b"a\x00b\x00",
        bytes(range(256)) * 10,
        bytearray(b"\xff" * 2560),
        memoryview(b"abcd")[::2],
    ],
)
def test_credential_bytes_round_trip_up_to_size_limit(credentials, value):
    wincred.put("id/name", value)
    assert wincred.get("id/name") == bytes(value)


def test_credential_buffer_is_zeroed_after_writes(credentials, monkeypatch):
    zeroed = []
    real = ctypes.memset
    monkeypatch.setattr(
        ctypes,
        "memset",
        lambda target, value, size: (
            zeroed.append((ctypes.addressof(target), value, size)) or real(target, value, size)
        ),
    )
    wincred.put("id/name", b"secret value")
    assert zeroed == [(credentials.blobs[0], 0, 12)]
    credentials.fail = 5
    with pytest.raises(OSError):
        wincred.put("id/name", b"another one")
    assert len(zeroed) == 2 and zeroed[1][1:] == (0, 11)


def test_unicode_accounts_round_trip(credentials):
    account = "記憶-a001/クラウド鍵"
    wincred.put(account, "値".encode())
    assert credentials.stored[f"memoket-kite:{account}"]["user"] == account
    assert wincred.get(account) == "値".encode()
    assert wincred.get(account.upper()) == "値".encode()


def test_replacing_a_secret_is_scoped_to_the_memory(credentials):
    wincred.put("first/name", b"a")
    wincred.put("second/name", b"b")
    wincred.put("first/name", b"c")
    assert wincred.get("first/name") == b"c"
    assert wincred.get("second/name") == b"b"
    assert credentials.freed == [ctypes.addressof(item) for item in credentials.read]


def test_missing_credentials_allow_read_and_delete(credentials):
    assert wincred.get("id/none") is None
    assert wincred.delete("id/none") is False
    wincred.put("id/some", b"x")
    assert wincred.delete("id/some") is True and wincred.get("id/some") is None
    assert credentials.freed == []


def test_native_errors_keep_the_windows_code(credentials):
    credentials.fail = 1312
    for call in (lambda: wincred.get("id/a"), lambda: wincred.delete("id/a")):
        with pytest.raises(OSError) as raised:
            call()
        assert raised.value.winerror == 1312


@pytest.mark.parametrize("account", ["", "a\x00b", "x" * 514, "🔑" * 257, None])
def test_invalid_credential_accounts_are_rejected(credentials, account):
    with pytest.raises(ValueError):
        wincred.put(account, b"x")  # type: ignore[arg-type]
    assert credentials.stored == {}


def test_invalid_values_are_rejected_before_write(credentials):
    with pytest.raises(ValueError, match="2560 bytes"):
        wincred.put("id/a", b"x" * 2561)
    with pytest.raises(TypeError):
        wincred.put("id/a", "text")  # type: ignore[arg-type]
    assert credentials.stored == {}


def test_availability_requires_access_to_the_credential_store(credentials, monkeypatch):
    assert wincred.available() is True
    credentials.fail = ERROR_NO_SUCH_LOGON_SESSION
    assert wincred.available() is False
    credentials.fail = None
    monkeypatch.setattr(wincred.secrets, "token_hex", lambda size: "fixed")
    credentials.stored["memoket-kite:probe/fixed"] = {
        "type": 1, "target": "memoket-kite:probe/fixed", "user": "u", "value": b"",
    }  # fmt: skip
    assert wincred.available() is True and len(credentials.freed) == 1
    monkeypatch.setattr(sys, "platform", "linux")
    assert wincred.available() is False


def test_credential_store_is_unavailable_off_windows(monkeypatch):
    monkeypatch.setattr(sys, "platform", "darwin")
    assert wincred.available() is False
    with pytest.raises(OSError, match="only on Windows"):
        wincred.get("id/a")


def test_missing_advapi32_disables_credentials_and_get_raises(monkeypatch):
    monkeypatch.setattr(sys, "platform", "win32")
    assert wincred.available() is False
    with pytest.raises(OSError, match="cannot load advapi32"):
        wincred.get("id/a")


def test_malformed_read_is_refused_and_freed(credentials):
    wincred.put("id/a", b"test")
    credentials.stored["memoket-kite:id/a"]["value"] = b"x" * 2561
    with pytest.raises(OSError, match="invalid secret buffer"):
        wincred.get("id/a")
    assert credentials.freed == [ctypes.addressof(credentials.read[0])]


def test_read_releases_the_allocation_even_when_copying_fails(credentials, monkeypatch):
    wincred.put("id/a", b"secret value")

    def fail(*args):
        raise MemoryError

    monkeypatch.setattr(ctypes, "string_at", fail)
    with pytest.raises(MemoryError):
        wincred.get("id/a")
    assert credentials.freed == [ctypes.addressof(credentials.read[0])]


def test_windows_keychain_preserves_name_case_and_utf8(credentials, tmp_path):
    memory = tmp_path / "notes.sqlite3"
    store = keychain.backend(memory)
    assert store.available()
    value = "  snow 雪\r\n"
    store.put("build", value)
    account = f"{access_index.memory_id(memory)}/build"
    assert credentials.stored[f"memoket-kite:{account}"]["value"] == value.encode()
    store.put("Build", "another")
    assert store.get("build") == value
    assert store.get("Build") == "another"
    store.delete("Build")
    with pytest.raises(keychain.ItemNotFound):
        store.get("Build")
    with pytest.raises(keychain.ItemNotFound):
        store.delete("Build")
    assert store.get("build") == value


def test_windows_keychain_maps_native_errors_without_echoing_values(credentials, tmp_path):
    store = keychain.backend(tmp_path / "notes.sqlite3")
    with pytest.raises(ConfigurationError, match="2560 bytes"):
        store.put("build", "雪" * 854)
    credentials.fail = ERROR_NO_SUCH_LOGON_SESSION
    assert not store.available()
    with pytest.raises(StorageError, match="unavailable") as error:
        store.put("build", "private value")
    assert "private value" not in str(error.value)
    for operation in (store.get, store.delete):
        with pytest.raises(StorageError, match="unavailable") as error:
            operation("build")
        assert not isinstance(error.value, keychain.ItemNotFound)
