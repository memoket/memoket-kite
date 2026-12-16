"""Store local generic credentials with the Windows Credential Manager API."""

from __future__ import annotations

import ctypes
import errno
import secrets
from collections.abc import Callable
from functools import cache
from typing import Any

from memoket_kite import _platform

SERVICE = "memoket-kite"
CRED_TYPE_GENERIC = 1
CRED_PERSIST_LOCAL_MACHINE = 2
CRED_MAX_CREDENTIAL_BLOB_SIZE = 5 * 512
CRED_MAX_USERNAME_LENGTH = 513
ERROR_NOT_FOUND = 1168


class FILETIME(ctypes.Structure):
    _fields_ = [("dwLowDateTime", ctypes.c_uint32), ("dwHighDateTime", ctypes.c_uint32)]


class CREDENTIAL_ATTRIBUTEW(ctypes.Structure):
    _fields_ = [
        ("Keyword", ctypes.c_wchar_p),
        ("Flags", ctypes.c_uint32),
        ("ValueSize", ctypes.c_uint32),
        ("Value", ctypes.POINTER(ctypes.c_ubyte)),
    ]


class CREDENTIALW(ctypes.Structure):
    _fields_ = [
        ("Flags", ctypes.c_uint32),
        ("Type", ctypes.c_uint32),
        ("TargetName", ctypes.c_wchar_p),
        ("Comment", ctypes.c_wchar_p),
        ("LastWritten", FILETIME),
        ("CredentialBlobSize", ctypes.c_uint32),
        ("CredentialBlob", ctypes.POINTER(ctypes.c_ubyte)),
        ("Persist", ctypes.c_uint32),
        ("AttributeCount", ctypes.c_uint32),
        ("Attributes", ctypes.POINTER(CREDENTIAL_ATTRIBUTEW)),
        ("TargetAlias", ctypes.c_wchar_p),
        ("UserName", ctypes.c_wchar_p),
    ]


PCREDENTIALW = ctypes.POINTER(CREDENTIALW)
SIGNATURES = {
    "CredWriteW": (ctypes.c_int, (PCREDENTIALW, ctypes.c_uint32)),
    "CredReadW": (
        ctypes.c_int,
        (ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.POINTER(PCREDENTIALW)),
    ),
    "CredDeleteW": (ctypes.c_int, (ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32)),
    "CredFree": (None, (ctypes.c_void_p,)),
}


@cache
def _library() -> tuple[Any, Callable[[], int]]:
    if not _platform.windows():
        raise OSError(errno.ENOSYS, "the Windows Credential Manager exists only on Windows")
    try:
        library = ctypes.WinDLL("advapi32", use_last_error=True)  # type: ignore[attr-defined]
        _platform.declare(library, SIGNATURES)
        return library, ctypes.get_last_error  # type: ignore[attr-defined]
    except (AttributeError, OSError) as error:
        raise OSError(errno.ENOSYS, f"cannot load advapi32: {error}") from error


def target(account: str) -> str:
    """Return the case-insensitive Windows target name."""
    if not isinstance(account, str) or not account or "\x00" in account:
        raise ValueError("a credential account must be text without NUL characters")
    if len(account.encode("utf-16-le")) > 2 * CRED_MAX_USERNAME_LENGTH:
        raise ValueError(f"a credential account is at most {CRED_MAX_USERNAME_LENGTH} UTF-16 units")
    return f"{SERVICE}:{account}"


def _error(code: int, what: str) -> OSError:
    error = OSError(errno.EIO, f"the Credential Manager could not {what} (Windows error {code})")
    error.winerror = code  # type: ignore[attr-defined]
    return error


def put(account: str, value: bytes) -> None:
    """Set a local, non-roaming credential."""
    if not isinstance(value, (bytes, bytearray, memoryview)):
        raise TypeError("a secret is passed as bytes")
    view = memoryview(value)
    size = view.nbytes
    if size > CRED_MAX_CREDENTIAL_BLOB_SIZE:
        raise ValueError(
            f"a secret holds at most {CRED_MAX_CREDENTIAL_BLOB_SIZE} bytes in the Credential "
            "Manager"
        )
    name = target(account)
    library, last_error = _library()
    data = view if view.c_contiguous else view.tobytes()
    blob = (ctypes.c_ubyte * size).from_buffer_copy(data) if size else None
    try:
        credential = CREDENTIALW()
        credential.Type = CRED_TYPE_GENERIC
        credential.TargetName = name
        credential.UserName = account
        credential.Persist = CRED_PERSIST_LOCAL_MACHINE
        credential.CredentialBlobSize = size
        if blob is not None:
            credential.CredentialBlob = ctypes.cast(blob, ctypes.POINTER(ctypes.c_ubyte))
        if not library.CredWriteW(ctypes.byref(credential), 0):
            raise _error(last_error(), "store the secret")
    finally:
        if blob is not None:
            ctypes.memset(blob, 0, size)


def get(account: str) -> bytes | None:
    """Return the secret or None if the item is absent."""
    name = target(account)
    library, last_error = _library()
    found = PCREDENTIALW()
    if not library.CredReadW(name, CRED_TYPE_GENERIC, 0, ctypes.byref(found)):
        code = last_error()
        if code == ERROR_NOT_FOUND:
            return None
        raise _error(code, "read the secret")
    try:
        credential = found.contents
        size = credential.CredentialBlobSize
        if not size:
            return b""
        if size > CRED_MAX_CREDENTIAL_BLOB_SIZE or not credential.CredentialBlob:
            raise OSError(errno.EIO, "the Credential Manager returned an invalid secret buffer")
        return ctypes.string_at(credential.CredentialBlob, size)
    finally:
        library.CredFree(found)


def delete(account: str) -> bool:
    """Delete the credential, returning False for an absent item."""
    name = target(account)
    library, last_error = _library()
    if library.CredDeleteW(name, CRED_TYPE_GENERIC, 0):
        return True
    code = last_error()
    if code == ERROR_NOT_FOUND:
        return False
    raise _error(code, "remove the secret")


def available() -> bool:
    """Check that this logon has access to a credential store."""
    if not _platform.windows():
        return False
    try:
        library, last_error = _library()
    except OSError:
        return False
    found = PCREDENTIALW()
    probe = f"{SERVICE}:probe/{secrets.token_hex(16)}"
    if library.CredReadW(probe, CRED_TYPE_GENERIC, 0, ctypes.byref(found)):
        library.CredFree(found)
        return True
    return last_error() == ERROR_NOT_FOUND
