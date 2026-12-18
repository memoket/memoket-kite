"""File access and locking across Windows and POSIX."""

from __future__ import annotations

import ctypes
import errno
import os
import re
import stat
import sys
import time
from collections.abc import Callable, Iterator, Mapping
from contextlib import ExitStack, contextmanager, suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any, TypeVar

ERROR_FILE_NOT_FOUND = 2
ERROR_PATH_NOT_FOUND = 3
ERROR_ACCESS_DENIED = 5
ERROR_SHARING_VIOLATION = 32
ERROR_LOCK_VIOLATION = 33
ERROR_FILE_EXISTS = 80
ERROR_INSUFFICIENT_BUFFER = 122
ERROR_ALREADY_EXISTS = 183

GENERIC_READ = 0x80000000
GENERIC_WRITE = 0x40000000
DELETE = 0x00010000
READ_CONTROL = 0x00020000
WRITE_DAC = 0x00040000
FILE_LIST_DIRECTORY = 0x1
FILE_READ_ATTRIBUTES = 0x0080
FILE_SHARE_READ = 0x1
FILE_SHARE_WRITE = 0x2
FILE_SHARE_DELETE = 0x4
CREATE_NEW = 1
OPEN_EXISTING = 3
OPEN_ALWAYS = 4
FILE_ATTRIBUTE_NORMAL = 0x80
FILE_ATTRIBUTE_REPARSE_POINT = 0x400
FILE_FLAG_BACKUP_SEMANTICS = 0x02000000
FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000
FILE_ATTRIBUTE_TAG_INFO_CLASS = 9  # FileAttributeTagInfo in FILE_INFO_BY_HANDLE_CLASS
LOCKFILE_FAIL_IMMEDIATELY = 0x1
LOCKFILE_EXCLUSIVE_LOCK = 0x2
TOKEN_QUERY = 0x0008
TOKEN_USER = 1  # TOKEN_INFORMATION_CLASS
TOKEN_OWNER = 4
SE_FILE_OBJECT = 1  # SE_OBJECT_TYPE
OWNER_SECURITY_INFORMATION = 0x1
DACL_SECURITY_INFORMATION = 0x4
PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000
SDDL_REVISION_1 = 1
NAME_SURROGATE = 0x20000000  # reparse tags that redirect a name: links and junctions

SHARE_ALL = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE
SHARE_OPEN = FILE_SHARE_READ | FILE_SHARE_WRITE
BINARY = getattr(os, "O_BINARY", 0) | getattr(os, "O_NOINHERIT", 0)
_CRT_FLAGS = getattr(os, "O_BINARY", 0x8000) | getattr(os, "O_NOINHERIT", 0x80)

HANDLE = ctypes.c_void_p
DWORD = ctypes.c_uint32
BOOL = ctypes.c_int
LPCWSTR = ctypes.c_wchar_p
PVOID = ctypes.c_void_p
PPVOID = ctypes.POINTER(ctypes.c_void_p)
LPDWORD = ctypes.POINTER(ctypes.c_uint32)
INVALID_HANDLE = ctypes.c_void_p(-1).value


class SECURITY_ATTRIBUTES(ctypes.Structure):
    _fields_ = [("nLength", DWORD), ("lpSecurityDescriptor", PVOID), ("bInheritHandle", BOOL)]


class OVERLAPPED(ctypes.Structure):
    # The OVERLAPPED union is used only for its two offsets.
    _fields_ = [
        ("Internal", ctypes.c_size_t),
        ("InternalHigh", ctypes.c_size_t),
        ("Offset", DWORD),
        ("OffsetHigh", DWORD),
        ("hEvent", HANDLE),
    ]


class FILE_ATTRIBUTE_TAG_INFO(ctypes.Structure):
    _fields_ = [("FileAttributes", DWORD), ("ReparseTag", DWORD)]


KERNEL32 = {
    "CreateDirectoryW": (BOOL, (LPCWSTR, ctypes.POINTER(SECURITY_ATTRIBUTES))),
    "CreateFileW": (
        HANDLE,
        (LPCWSTR, DWORD, DWORD, ctypes.POINTER(SECURITY_ATTRIBUTES), DWORD, DWORD, HANDLE),
    ),
    "CloseHandle": (BOOL, (HANDLE,)),
    "LockFileEx": (BOOL, (HANDLE, DWORD, DWORD, DWORD, DWORD, ctypes.POINTER(OVERLAPPED))),
    "UnlockFileEx": (BOOL, (HANDLE, DWORD, DWORD, DWORD, ctypes.POINTER(OVERLAPPED))),
    "GetFileInformationByHandleEx": (BOOL, (HANDLE, ctypes.c_int, PVOID, DWORD)),
    "GetCurrentProcess": (HANDLE, ()),
    "LocalFree": (PVOID, (PVOID,)),
}
ADVAPI32 = {
    "OpenProcessToken": (BOOL, (HANDLE, DWORD, ctypes.POINTER(HANDLE))),
    "GetTokenInformation": (BOOL, (HANDLE, ctypes.c_int, PVOID, DWORD, LPDWORD)),
    "ConvertSidToStringSidW": (BOOL, (PVOID, PPVOID)),
    "ConvertStringSidToSidW": (BOOL, (LPCWSTR, PPVOID)),
    "ConvertStringSecurityDescriptorToSecurityDescriptorW": (
        BOOL,
        (LPCWSTR, DWORD, PPVOID, LPDWORD),
    ),
    "ConvertSecurityDescriptorToStringSecurityDescriptorW": (
        BOOL,
        (PVOID, DWORD, DWORD, PPVOID, LPDWORD),
    ),
    "GetSecurityInfo": (
        DWORD,
        (HANDLE, ctypes.c_int, DWORD, PPVOID, PPVOID, PPVOID, PPVOID, PPVOID),
    ),
    "GetSecurityDescriptorDacl": (
        BOOL,
        (PVOID, ctypes.POINTER(BOOL), PPVOID, ctypes.POINTER(BOOL)),
    ),
    "SetSecurityInfo": (DWORD, (HANDLE, ctypes.c_int, DWORD, PVOID, PVOID, PVOID, PVOID)),
}


def declare(library: Any, signatures: Mapping[str, tuple[Any, tuple[Any, ...]]]) -> None:
    """Assign ctypes signatures to the library functions."""
    for name, (restype, argtypes) in signatures.items():
        function = getattr(library, name)
        function.restype = restype
        function.argtypes = list(argtypes)


@dataclass
class WindowsApi:
    """Windows filesystem bindings and error reporting."""

    kernel32: Any
    advapi32: Any
    msvcrt: Any
    last_error: Any


_api: WindowsApi | None = None
_sids: dict[int, str] = {}


def use(api: WindowsApi | None) -> None:
    """Select Windows bindings and clear cached account identifiers."""
    global _api
    _api = api
    _sids.clear()


def _windows_api() -> WindowsApi:
    global _api
    if _api is None:
        try:
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)  # type: ignore[attr-defined]
            advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)  # type: ignore[attr-defined]
            import msvcrt
        except (AttributeError, ImportError, OSError) as error:
            raise OSError(
                errno.ENOSYS, f"the Windows system libraries cannot be loaded: {error}"
            ) from error
        declare(kernel32, KERNEL32)
        declare(advapi32, ADVAPI32)
        _api = WindowsApi(kernel32, advapi32, msvcrt, ctypes.get_last_error)  # type: ignore[attr-defined]
    return _api


def windows() -> bool:
    return sys.platform == "win32"


def windows_error(code: int, path: object = None) -> OSError:
    """Preserve winerror when mapping Windows errors to OSError."""
    numbers = {
        ERROR_FILE_NOT_FOUND: errno.ENOENT,
        ERROR_PATH_NOT_FOUND: errno.ENOENT,
        ERROR_ACCESS_DENIED: errno.EACCES,
        ERROR_SHARING_VIOLATION: errno.EACCES,
        ERROR_LOCK_VIOLATION: errno.EACCES,
        ERROR_FILE_EXISTS: errno.EEXIST,
        ERROR_ALREADY_EXISTS: errno.EEXIST,
    }
    number = numbers.get(code, errno.EIO)
    message = ctypes.FormatError(code).strip() if os.name == "nt" else os.strerror(number)
    error = OSError(number, message, None if path is None else str(path))
    error.winerror = code  # type: ignore[attr-defined]
    return error


def winerror(error: BaseException | None) -> int | None:
    return getattr(error, "winerror", None)


def _fail(path: object = None) -> OSError:
    return windows_error(_windows_api().last_error(), path)


def _checked_handle(value: int | None, path: object = None) -> int:
    if value is None or value == INVALID_HANDLE:
        raise _fail(path)
    return value


def is_link(status: os.stat_result) -> bool:
    """Refuse reparse points even when Python does not expose their tag."""
    return (
        stat.S_ISLNK(status.st_mode)
        or bool(getattr(status, "st_reparse_tag", 0) & NAME_SURROGATE)
        or bool(getattr(status, "st_file_attributes", 0) & FILE_ATTRIBUTE_REPARSE_POINT)
    )


def is_link_at(path: str | os.PathLike[str]) -> bool:
    """Check for a link or junction without following the final component."""
    try:
        status = os.lstat(path)
    except FileNotFoundError:
        return False
    return is_link(status) or junction(path) or (windows() and _reparse(path))


def junction(path: str | os.PathLike[str]) -> bool:
    isjunction = getattr(os.path, "isjunction", None)  # Python 3.12 and later
    return bool(isjunction(path)) if isjunction is not None else False


def read_only(status: os.stat_result) -> bool:
    """Check the Windows read-only attribute."""
    return bool(getattr(status, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_READONLY)


def make_writable(path: str | os.PathLike[str]) -> None:
    """Clear the Windows read-only attribute."""
    os.chmod(path, stat.S_IREAD | stat.S_IWRITE)


def make_read_only(path: str | os.PathLike[str]) -> None:
    os.chmod(path, stat.S_IREAD)


def held_by_another(error: BaseException | None, status: os.stat_result | None = None) -> bool:
    """Check whether a sharing conflict warrants a retry."""
    if not windows():
        return False
    code = winerror(error)
    if code == ERROR_SHARING_VIOLATION:
        return True
    return code == ERROR_ACCESS_DENIED and (status is None or not read_only(status))


def open_file(
    path: str | os.PathLike[str],
    flags: int,
    mode: int = 0o777,
    *,
    repair: bool = False,
    share_delete: bool = False,
) -> int:
    """Open a file, refusing Windows reparse points and protecting private files."""
    if not windows():
        return os.open(path, flags, mode)
    access = {
        os.O_RDONLY: GENERIC_READ,
        os.O_WRONLY: GENERIC_WRITE | FILE_READ_ATTRIBUTES,
        os.O_RDWR: GENERIC_READ | GENERIC_WRITE,
    }[flags & (os.O_RDONLY | os.O_WRONLY | os.O_RDWR)]
    if repair:
        access |= READ_CONTROL | WRITE_DAC
    if flags & os.O_CREAT:
        disposition = CREATE_NEW if flags & os.O_EXCL else OPEN_ALWAYS
    else:
        disposition = OPEN_EXISTING
    private = bool(flags & os.O_CREAT) and not mode & 0o077
    crt = _CRT_FLAGS
    if flags & os.O_APPEND:
        crt |= os.O_APPEND
    descriptor = _create(
        path,
        access,
        SHARE_ALL if share_delete else SHARE_OPEN,
        disposition,
        FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
        private=private,
        crt=crt,
    )
    try:
        _refuse_link(descriptor, path)
        if private and disposition == CREATE_NEW:
            # File systems without persistent ACLs can silently ignore the descriptor.
            if not _private(rules_of(descriptor), folder=False, protected=True):
                raise PermissionError(errno.EPERM, "cannot create a private file", str(path))
    except BaseException:
        try:
            created = os.fstat(descriptor) if disposition == CREATE_NEW else None
        finally:
            os.close(descriptor)
        if created is not None:
            with suppress(OSError):
                unlink(Path(path), created)
        raise
    return descriptor


def open_lock(path: Path, mode: int, flags: int) -> tuple[int, bool]:
    """LockFileEx needs read access only, even for the exclusive lock."""
    private = not mode & 0o077
    try:
        return open_file(path, os.O_RDWR | os.O_CREAT | flags, mode & 0o600, repair=private), True
    except PermissionError as error:
        if not windows() or winerror(error) != ERROR_ACCESS_DENIED or not read_only(path.lstat()):
            raise
        return open_file(path, os.O_RDONLY | flags, repair=private), False


def open_folder(
    path: str | os.PathLike[str], *, follow: bool = False, pin: bool = False, repair: bool = False
) -> int:
    """Open a Windows folder, optionally preventing deletion or renaming."""
    share = SHARE_OPEN if pin else SHARE_ALL
    flags = FILE_FLAG_BACKUP_SEMANTICS | (0 if follow else FILE_FLAG_OPEN_REPARSE_POINT)
    crt = _CRT_FLAGS | os.O_RDONLY
    access = FILE_READ_ATTRIBUTES | READ_CONTROL | (FILE_LIST_DIRECTORY if pin else 0)
    if repair:
        access |= WRITE_DAC
    descriptor = _create(path, access, share, OPEN_EXISTING, flags, crt=crt)
    try:
        if not follow:
            _refuse_link(descriptor, path)
    except BaseException:
        os.close(descriptor)
        raise
    return descriptor


@contextmanager
def _security(*, folder: bool, private: bool = True):
    """Supply a protected DACL at creation, before any data can be written."""
    if not private:
        yield None
        return
    security = _descriptor_from(_private_sddl(folder=folder))
    try:
        attributes = SECURITY_ATTRIBUTES(ctypes.sizeof(SECURITY_ATTRIBUTES), security, 0)
        yield ctypes.byref(attributes)
    finally:
        _windows_api().kernel32.LocalFree(security)


def mkdir(path: Path, mode: int) -> None:
    if not windows() or mode & 0o077:
        path.mkdir(mode=mode)
        return
    with _security(folder=True) as attributes:
        if not _windows_api().kernel32.CreateDirectoryW(str(path), attributes):
            raise _fail(path)


def _create(
    path: str | os.PathLike[str],
    access: int,
    share: int,
    disposition: int,
    flags: int,
    *,
    crt: int,
    private: bool = False,
) -> int:
    """CreateFileW, its handle wrapped as a C runtime descriptor."""
    api = _windows_api()
    with _security(folder=False, private=private) as attributes:
        handle = _checked_handle(
            api.kernel32.CreateFileW(
                os.fspath(path), access, share, attributes, disposition, flags, None
            ),
            path,
        )
    try:
        return api.msvcrt.open_osfhandle(handle, crt)
    except BaseException:
        api.kernel32.CloseHandle(handle)
        raise


def _handle(descriptor: int) -> int:
    return _windows_api().msvcrt.get_osfhandle(descriptor)


def _reparse(path: str | os.PathLike[str]) -> bool:
    """Check the leaf without following reparse tags that lstat can resolve."""
    api = _windows_api()
    handle = _checked_handle(
        api.kernel32.CreateFileW(
            os.fspath(path),
            FILE_READ_ATTRIBUTES,
            SHARE_ALL,
            None,
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
            None,
        ),
        path,
    )
    try:
        return _handle_reparse(handle, path)
    finally:
        api.kernel32.CloseHandle(handle)


def _handle_reparse(handle: int, path: object) -> bool:
    info = FILE_ATTRIBUTE_TAG_INFO()
    api = _windows_api()
    ok = api.kernel32.GetFileInformationByHandleEx(
        handle, FILE_ATTRIBUTE_TAG_INFO_CLASS, ctypes.byref(info), ctypes.sizeof(info)
    )
    if not ok:
        raise _fail(path)
    return bool(info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)


def _refuse_link(descriptor: int, path: object) -> None:
    if _handle_reparse(_handle(descriptor), path):
        raise OSError(errno.ELOOP, "is a link or junction", str(path))


def in_use(path: str | os.PathLike[str]) -> bool:
    """Check for blocked deletion on Windows, treating failed probes as busy."""
    if not windows():
        return False
    api = _windows_api()

    def probe():
        handle = _checked_handle(
            api.kernel32.CreateFileW(
                os.fspath(path),
                DELETE,
                SHARE_ALL,
                None,
                OPEN_EXISTING,
                FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
                None,
            ),
            path,
        )
        api.kernel32.CloseHandle(handle)

    try:
        retry(probe, Path(path))
    except FileNotFoundError:
        pass
    except OSError:
        return True
    return False


def lock(descriptor: int, *, wait: Callable[[], None] | None = None) -> None:
    """Acquire an exclusive lock, calling wait on contention when supplied."""
    if not windows():
        import fcntl

        flags = fcntl.LOCK_EX | (fcntl.LOCK_NB if wait else 0)
        while True:
            try:
                fcntl.flock(descriptor, flags)
                return
            except BlockingIOError:
                if wait is None:
                    raise
                wait()
    api = _windows_api()
    overlapped = OVERLAPPED()
    flags = LOCKFILE_EXCLUSIVE_LOCK | (LOCKFILE_FAIL_IMMEDIATELY if wait else 0)
    while not api.kernel32.LockFileEx(
        _handle(descriptor), flags, 0, 1, 0, ctypes.byref(overlapped)
    ):
        error = _fail()
        if wait is None or winerror(error) != ERROR_LOCK_VIOLATION:
            raise error
        wait()


def unlock(descriptor: int) -> None:
    if not windows():
        import fcntl

        fcntl.flock(descriptor, fcntl.LOCK_UN)
        return
    api = _windows_api()
    overlapped = OVERLAPPED()
    if not api.kernel32.UnlockFileEx(_handle(descriptor), 0, 1, 0, ctypes.byref(overlapped)):
        raise _fail()


# Accept the owner-only rule, including its inherited form.
_PRIVATE = re.compile(
    r"O:([^:()]+)D:((?:P|AI|AR)*)\(A;((?:OI|CI|ID)*);(?:FA|0x1[fF]01[fF][fF]);;;([^;()]+)\)"
)


def _sid(name: str) -> str:
    return name if name.startswith("S-") else _resolve_alias(name)


def _private_sddl(*, folder: bool) -> str:
    """Build an owner-only rule that propagates to folder contents."""
    flags = "OICI" if folder else ""
    return f"D:P(A;{flags};FA;;;{user_sid()})"


def user_sid() -> str:
    """The SID of the account this process runs as."""
    return _token_sid(TOKEN_USER)


def _user_sids() -> frozenset[str]:
    """Include the default owner SID for elevated administrators."""
    return frozenset({_token_sid(TOKEN_USER), _token_sid(TOKEN_OWNER)})


def _token_sid(kind: int) -> str:
    if kind not in _sids:
        _sids[kind] = _read_token_sid(kind)
    return _sids[kind]


def _read_token_sid(kind: int) -> str:
    api = _windows_api()
    token = ctypes.c_void_p()
    if not api.advapi32.OpenProcessToken(
        api.kernel32.GetCurrentProcess(), TOKEN_QUERY, ctypes.byref(token)
    ):
        raise _fail()
    try:
        needed = ctypes.c_uint32()
        api.advapi32.GetTokenInformation(token, kind, None, 0, ctypes.byref(needed))
        if api.last_error() != ERROR_INSUFFICIENT_BUFFER or needed.value == 0:
            raise _fail()
        buffer = ctypes.create_string_buffer(needed.value)
        if not api.advapi32.GetTokenInformation(
            token, kind, buffer, needed.value, ctypes.byref(needed)
        ):
            raise _fail()
        # TOKEN_USER and TOKEN_OWNER both begin with the pointer to the SID.
        return _sid_text(ctypes.c_void_p.from_buffer(buffer).value)
    finally:
        api.kernel32.CloseHandle(token)


def _sid_text(sid: int | None) -> str:
    api = _windows_api()
    text = ctypes.c_void_p()
    if not api.advapi32.ConvertSidToStringSidW(sid, ctypes.byref(text)):
        raise _fail()
    try:
        return ctypes.wstring_at(text.value).upper()
    finally:
        api.kernel32.LocalFree(text)


def _resolve_alias(alias: str) -> str:
    """A two-letter SDDL name that depends on the machine, such as LA, as its SID."""
    api = _windows_api()
    sid = ctypes.c_void_p()
    if not api.advapi32.ConvertStringSidToSidW(alias, ctypes.byref(sid)):
        raise _fail()
    try:
        return _sid_text(sid.value)
    finally:
        api.kernel32.LocalFree(sid)


def _descriptor_from(sddl: str) -> int:
    api = _windows_api()
    descriptor = ctypes.c_void_p()
    if not api.advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW(
        sddl, SDDL_REVISION_1, ctypes.byref(descriptor), None
    ):
        raise _fail()
    return descriptor.value  # type: ignore[return-value]


def rules_of(descriptor: int) -> str:
    """The owner and access rules of the open file or folder `descriptor`."""
    api = _windows_api()
    owner, dacl, security = ctypes.c_void_p(), ctypes.c_void_p(), ctypes.c_void_p()
    what = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION
    code = api.advapi32.GetSecurityInfo(
        _handle(descriptor),
        SE_FILE_OBJECT,
        what,
        ctypes.byref(owner),
        None,
        ctypes.byref(dacl),
        None,
        ctypes.byref(security),
    )
    if code:
        raise windows_error(code)
    try:
        # A missing or null DACL grants full access. SDDL conversion can fail
        # for it. The owner SID remains valid until we free the descriptor.
        if not owner.value:
            raise PermissionError(errno.EPERM, "missing owner SID")
        if not dacl.value:
            return f"O:{_sid_text(owner.value)}D:NO_ACCESS_CONTROL"
        text = ctypes.c_void_p()
        if not api.advapi32.ConvertSecurityDescriptorToStringSecurityDescriptorW(
            security, SDDL_REVISION_1, what, ctypes.byref(text), None
        ):
            raise _fail()
        try:
            return ctypes.wstring_at(text.value)
        finally:
            api.kernel32.LocalFree(text)
    finally:
        api.kernel32.LocalFree(security)


def _owner(rules: str) -> str:
    match = re.match(r"O:([^:()]+?)(?=D:|$)", rules)
    return _sid(match[1]) if match else ""


def owned(descriptor: int) -> bool:
    return _owner(rules_of(descriptor)) in _user_sids()


def _private(rules: str, *, folder: bool, protected: bool = False) -> bool:
    match = _PRIVATE.fullmatch(rules)
    if not match or _sid(match[4]) != user_sid():
        return False
    if protected and "P" not in match[2]:
        return False
    return not folder or ("OI" in match[3] and "CI" in match[3])


def access_problem(path: Path, *, folder: bool = False, follow: bool = False) -> str | None:
    """Report unsafe ownership or permissions without changing the file."""
    if not windows():
        return None
    try:
        if not follow and is_link_at(path):
            return f"{path} is a link or junction"
        fd = open_folder(path, follow=follow) if folder else open_file(path, os.O_RDONLY)
        try:
            rules = rules_of(fd)
        finally:
            os.close(fd)
        if _owner(rules) not in _user_sids():
            return f"{path} belongs to another account"
        if not _private(rules, folder=folder):
            if folder:
                return f"the folder {path} needs an owner-only access rule inherited by files and folders"
            return f"{path} can be read by other accounts or lacks an owner-only access rule"
    except FileNotFoundError:
        pass
    except OSError as error:
        return f"cannot check {path}: {error}"
    return None


def protect(descriptor: int, *, folder: bool = False) -> bool:
    """Set a protected user-only DACL by handle and verify that it took effect."""
    rules = rules_of(descriptor)
    if _owner(rules) not in _user_sids():
        raise PermissionError(errno.EPERM, "belongs to another account")
    if _private(rules, folder=folder, protected=True):
        return False
    api = _windows_api()
    security = _descriptor_from(_private_sddl(folder=folder))
    try:
        present, defaulted, dacl = ctypes.c_int(), ctypes.c_int(), ctypes.c_void_p()
        if not api.advapi32.GetSecurityDescriptorDacl(
            security, ctypes.byref(present), ctypes.byref(dacl), ctypes.byref(defaulted)
        ):
            raise _fail()
        if not present.value or not dacl.value:
            raise PermissionError(errno.EPERM, "missing private DACL")
        # The name can change during permission repair. Keep using the original handle.
        what = DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION
        code = api.advapi32.SetSecurityInfo(
            _handle(descriptor), SE_FILE_OBJECT, what, None, None, dacl, None
        )
        if code:
            raise windows_error(code)
    finally:
        api.kernel32.LocalFree(security)
    if not _private(rules_of(descriptor), folder=folder, protected=True):
        raise PermissionError(errno.EPERM, "could not set owner-only access")
    return not _private(rules, folder=folder)


_Result = TypeVar("_Result")


# A sharing violation permits retrying one operation, never the transaction.
def retry(
    operation: Callable[[], _Result],
    path: Path,
    *,
    status: os.stat_result | None = None,
    clear_read_only: Callable[[], None] | None = None,
) -> _Result:
    if not windows():
        return operation()
    for pause in (0.01, 0.02, 0.05, 0.1, 0.2, 0.4, None):
        try:
            return operation()
        except OSError as error:
            if (
                clear_read_only is not None
                and pause is not None
                and winerror(error) == ERROR_ACCESS_DENIED
                and status is not None
                and read_only(status)
            ):
                clear_read_only()
                clear_read_only = None
                continue
            if not held_by_another(error, status):
                raise
            if pause is None:
                problem = PermissionError(
                    errno.EACCES,
                    "another program has it open or access is denied. Close the program and try again",
                    str(path),
                )
                problem.winerror = winerror(error)
                raise problem from error
        time.sleep(pause)
    raise AssertionError("retry budget exhausted")


def _attribute(path: Path, expected: os.stat_result, *, writable: bool) -> None:
    # Deny delete sharing while chmod acts on the name.
    fd = open_file(path, os.O_RDONLY)
    try:
        actual = os.fstat(fd)
        if (
            not os.path.samestat(expected, actual)
            or actual.st_nlink != 1
            or not stat.S_ISREG(actual.st_mode)
            or not owned(fd)
        ):
            raise PermissionError(errno.EACCES, "is read-only or not a file KITE owns", str(path))
        (make_writable if writable else make_read_only)(path)
    finally:
        os.close(fd)


@contextmanager
def removing(path: Path, *, ours: bool, expected: os.stat_result | None = None) -> Iterator[None]:
    """Temporarily clear read-only on a verified file before removal."""
    status = None
    if windows():
        with suppress(FileNotFoundError):
            status = os.lstat(path)
    restore = status is not None and read_only(status)
    if restore:
        if not ours or is_link(status) or status.st_nlink != 1 or not stat.S_ISREG(status.st_mode):
            raise PermissionError(
                errno.EACCES, "is read-only. Clear it with attrib -r and try again", str(path)
            )
        _attribute(path, expected or status, writable=True)
    try:
        yield
    except BaseException:
        if restore:
            with suppress(OSError):
                _attribute(path, status, writable=False)
        raise


def same_file(before: os.stat_result, current: os.stat_result) -> bool:
    """Require the same file identity and hard link count."""
    return os.path.samestat(before, current) and before.st_nlink == current.st_nlink


def unlink(path: Path, status: os.stat_result, *, ours: bool = False) -> None:
    if not windows():
        return os.unlink(path)

    with ExitStack() as changes:

        def clear():
            changes.enter_context(removing(path, ours=True, expected=status))

        def remove():
            current = os.lstat(path)
            if not same_file(status, current):
                raise OSError(errno.EINVAL, "file changed during removal", str(path))
            if is_link(status):
                if stat.S_ISDIR(status.st_mode):
                    return os.rmdir(path)
                return os.unlink(path)
            if _reparse(path):
                raise OSError(errno.ELOOP, "is a reparse point", str(path))
            os.unlink(path)

        can_clear = ours and not is_link(status) and status.st_nlink == 1
        retry(remove, path, status=status, clear_read_only=clear if can_clear else None)


def file_status(path: Path) -> os.stat_result | None:
    try:
        return os.lstat(path)
    except FileNotFoundError:
        return None


def _move(
    source: Path,
    target: Path,
    *,
    overwrite: bool,
    before_attempt: Callable[[], None] | None = None,
) -> None:
    move = os.replace if overwrite else os.rename
    if not windows():
        return move(source, target)

    def identity(path: Path) -> os.stat_result | None:
        status = file_status(path)
        if status is not None and (is_link(status) or _reparse(path)):
            raise OSError(errno.ELOOP, "is a link or junction", str(path))
        return status

    # A reader may take long enough to close for either name to change hands.
    before = {path: identity(path) for path in (source, target)}

    def attempt():
        for path, expected in before.items():
            current = identity(path)
            if not overwrite and path == target and current is not None:
                raise FileExistsError(errno.EEXIST, "destination already exists", str(target))
            if current is expected:
                continue
            if current is None or expected is None or not same_file(expected, current):
                raise OSError(errno.EINVAL, "file changed during move", str(path))
        if before_attempt is not None:
            before_attempt()
        move(source, target)

    retry(attempt, target if overwrite else source, status=before[target])


def replace(
    source: Path, target: Path, *, before_attempt: Callable[[], None] | None = None
) -> None:
    _move(source, target, overwrite=True, before_attempt=before_attempt)


def rename(source: Path, target: Path, *, before_attempt: Callable[[], None] | None = None) -> None:
    _move(source, target, overwrite=False, before_attempt=before_attempt)


def valid_name(name: str) -> bool:
    """Reject ambiguous Windows filenames and alternate data streams."""
    return not windows() or (
        ":" not in name
        and not name.endswith((".", " "))
        and not re.fullmatch(r"(?i)(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³])(?:\..*)?", name)
    )
