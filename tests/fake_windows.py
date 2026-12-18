"""Windows file handles and access rules backed by local files."""

from __future__ import annotations

import builtins
import ctypes
import errno
import io
import os
import re
import sqlite3
import stat
import sys
import threading
from collections.abc import Iterator
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass, field
from os import open as native_open
from pathlib import Path
from types import SimpleNamespace

import pytest

from memoket_kite import _platform as platform

FAKES = pytest.mark.skipif(os.name == "nt", reason="requires POSIX-backed Windows handles")
USER = "S-1-5-21-1111-2222-3333-1001"
OTHER = "S-1-5-21-1111-2222-3333-1002"
LOOSE = "D:AI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)(A;OICI;FA;;;{user})"
PRIVATE = "D:P(A;OICI;FA;;;{user})"
OWN = f"D:P(A;;FA;;;{USER})"
OWN_FOLDER = PRIVATE.format(user=USER)
MOUNT_POINT = 0xA0000003
SYMLINK = 0xA000000C
ADMINISTRATORS = "S-1-5-32-544"
INVALID = ctypes.c_void_p(-1).value
DELETE = platform.DELETE
GENERIC_WRITE = platform.GENERIC_WRITE
GENERIC_READ = platform.GENERIC_READ


@dataclass
class Opened:
    path: str
    access: int
    share: int
    flags: int
    tag: int = 0
    key: tuple[int, int] | None = None


@dataclass
class FakeWindows:
    user: str = USER
    owner: str | None = None  # the owner new files get; the user when None
    default: str = LOOSE
    error: int = 0
    calls: list[tuple] = field(default_factory=list)
    rules: dict[tuple[int, int], str] = field(default_factory=dict)
    handles: dict[int, Opened] = field(default_factory=dict)
    memory: dict[int, object] = field(default_factory=dict)
    buffers: dict[int, object] = field(default_factory=dict)
    busy: set[str] = field(default_factory=set)
    read_only: set[str] = field(default_factory=set)
    links: dict[str, int] = field(default_factory=dict)
    owners: dict[tuple[int, int], str] = field(default_factory=dict)
    crt: dict[int, int] = field(default_factory=dict)
    _next: int = 0x7F000000

    def __post_init__(self) -> None:
        self._condition = threading.Condition()
        self._locks: dict[int, tuple[tuple[int, int] | None, int]] = {}
        names = (
            "CreateDirectoryW CreateFileW ReOpenFile CloseHandle LockFileEx UnlockFileEx "
            "GetFileInformationByHandleEx GetCurrentProcess LocalFree"
        ).split()
        self.kernel32 = SimpleNamespace(**{name: getattr(self, name) for name in names})
        names = (
            "OpenProcessToken GetTokenInformation ConvertSidToStringSidW ConvertStringSidToSidW "
            "ConvertStringSecurityDescriptorToSecurityDescriptorW "
            "ConvertSecurityDescriptorToStringSecurityDescriptorW GetSecurityInfo "
            "GetSecurityDescriptorDacl SetSecurityInfo"
        ).split()
        self.advapi32 = SimpleNamespace(**{name: getattr(self, name) for name in names})
        self.msvcrt = SimpleNamespace(
            open_osfhandle=self.open_osfhandle, get_osfhandle=self.get_osfhandle
        )

    def api(self) -> platform.WindowsApi:
        return platform.WindowsApi(self.kernel32, self.advapi32, self.msvcrt, lambda: self.error)

    def key(self, path: str | os.PathLike[str]) -> tuple[int, int]:
        status = os.stat(path)
        return status.st_dev, status.st_ino

    def set_rules(self, path: str | os.PathLike[str], dacl: str, owner: str | None = None) -> None:
        self.rules[self.key(path)] = dacl.format(user=self.user)
        if owner is not None:
            self.owners[self.key(path)] = owner

    def dacl(self, path: str | os.PathLike[str]) -> str:
        return self._rules_of(self.key(path), path)

    def owner_of(self, path: str | os.PathLike[str]) -> str:
        return self.owners.get(self.key(path), self.owner or self.user)

    def named(self, name: str) -> list[tuple]:
        return [call for call in self.calls if call[0] == name]

    def _alloc(self, value: object) -> int:
        self._next += 0x10
        self.memory[self._next] = value
        return self._next

    def _wide(self, text: str) -> int:
        buffer = ctypes.create_unicode_buffer(text)
        address = ctypes.addressof(buffer)
        self.buffers[address] = buffer
        return address

    @staticmethod
    def _address(value: object) -> int | None:
        if value is None:
            return None
        if isinstance(value, ctypes.c_void_p):
            return value.value
        return int(value)  # type: ignore[call-overload]

    def LocalFree(self, pointer: object) -> None:
        address = self._address(pointer)
        self.calls.append(("LocalFree", address))
        if address is not None and address not in self.memory and address not in self.buffers:
            raise AssertionError(f"LocalFree of memory the fake did not hand out: {address}")
        self.memory.pop(address, None)
        self.buffers.pop(address, None)

    def _fail(self, code: int) -> int:
        self.error = code
        return INVALID

    def CreateDirectoryW(self, name, attributes):  # noqa: N802
        self.calls.append(("CreateDirectoryW", name))
        try:
            os.mkdir(name, 0o700)
        except FileExistsError:
            self.error = platform.ERROR_ALREADY_EXISTS
            return 0
        self.rules[self.key(name)] = str(self.memory[attributes._obj.lpSecurityDescriptor])
        return 1

    @staticmethod
    def _shares(access: int, share: int) -> bool:
        return not (
            (
                access & (GENERIC_READ | platform.FILE_LIST_DIRECTORY)
                and not share & platform.FILE_SHARE_READ
            )
            or (access & GENERIC_WRITE and not share & platform.FILE_SHARE_WRITE)
            or (access & DELETE and not share & platform.FILE_SHARE_DELETE)
        )

    def _open_handles(self, name):
        key = self.key(name)
        for fd, opened in list(self.handles.items()):
            try:
                status = os.fstat(fd)
                active = opened.key == (status.st_dev, status.st_ino)
            except OSError:
                active = False
            if not active:
                if self.handles.get(fd) is opened:
                    self.handles.pop(fd, None)
                continue
            if opened.key == key:
                yield opened

    def compatible(self, name, access, share):
        for opened in self._open_handles(name):
            if not (self._shares(access, opened.share) and self._shares(opened.access, share)):
                return False
        return True

    def CreateFileW(self, name, access, share, attributes, disposition, flags, template):  # noqa: N802
        self.calls.append(("CreateFileW", name, access, share, disposition, flags))
        if access & DELETE and name in self.busy:
            return self._fail(platform.ERROR_SHARING_VIOLATION)
        os_flags = {
            GENERIC_READ: os.O_RDONLY,
            GENERIC_WRITE: os.O_WRONLY,
            GENERIC_READ | GENERIC_WRITE: os.O_RDWR,
        }.get(access & (GENERIC_READ | GENERIC_WRITE), os.O_RDONLY)
        existed = os.path.lexists(name)
        if disposition == platform.CREATE_NEW:
            os_flags |= os.O_CREAT | os.O_EXCL
        elif disposition == platform.OPEN_ALWAYS:
            os_flags |= os.O_CREAT
        tag = self.links.get(os.fspath(name), 0)
        if os.path.islink(name):
            tag = tag or SYMLINK
        if tag and flags & platform.FILE_FLAG_OPEN_REPARSE_POINT:
            if disposition == platform.CREATE_NEW:
                return self._fail(platform.ERROR_FILE_EXISTS)
            # The reparse point itself: a stand-in descriptor that reports its tag.
            handle = native_open(os.devnull, os.O_RDONLY)
            self.handles[handle] = Opened(os.fspath(name), access, share, flags, tag)
            return handle
        if existed and not self.compatible(name, access, share):
            return self._fail(platform.ERROR_SHARING_VIOLATION)
        if os.path.isdir(name) and not flags & platform.FILE_FLAG_BACKUP_SEMANTICS:
            return self._fail(platform.ERROR_ACCESS_DENIED)
        if access & GENERIC_WRITE and os.fspath(name) in self.read_only:
            return self._fail(platform.ERROR_ACCESS_DENIED)
        try:
            handle = native_open(name, os_flags, 0o600)
        except FileNotFoundError:
            return self._fail(platform.ERROR_FILE_NOT_FOUND)
        except FileExistsError:
            return self._fail(platform.ERROR_FILE_EXISTS)
        except (PermissionError, IsADirectoryError):
            return self._fail(platform.ERROR_ACCESS_DENIED)
        self.handles[handle] = Opened(os.fspath(name), access, share, flags, key=self.key(name))
        if not existed:
            key = self.key(name)
            if attributes is not None:
                sddl = self.memory[attributes._obj.lpSecurityDescriptor]
                self.rules[key] = str(sddl)
            else:
                self.rules[key] = self._inherited(Path(name).parent)
        return handle

    def _inherited(self, folder: Path, *, directory: bool = False) -> str:
        """Derive inherited access rules from the parent folder."""
        try:
            key = self.key(folder)
        except FileNotFoundError:
            return self.default.format(user=self.user)
        if key not in self.rules:
            return self.default.format(user=self.user)
        passed = []
        for ace in re.findall(r"\(([^()]*)\)", self.rules[key]):
            kind, flags, *rest = ace.split(";")
            if not directory:
                if "OI" not in flags:
                    continue
                inherited = ""
            elif "CI" in flags:
                inherited = "" if "NP" in flags else ("OICI" if "OI" in flags else "CI")
            elif "OI" in flags and "NP" not in flags:
                inherited = "OIIO"
            else:
                continue
            passed.append(f"({kind};{inherited}ID;{';'.join(rest)})")
        return "D:AI" + "".join(passed)

    def _rules_of(self, key: tuple[int, int], path: object) -> str:
        """Resolve access rules, including inherited rules for SQLite files."""
        if key not in self.rules:
            self.rules[key] = self._inherited(
                Path(os.fspath(path)).parent, directory=os.path.isdir(path)
            )
        return self.rules[key]

    def ReOpenFile(self, handle, access, share, flags):  # noqa: N802
        self.calls.append(("ReOpenFile", handle, access, share, flags))
        return self._fail(platform.ERROR_ACCESS_DENIED)

    def CloseHandle(self, handle):  # noqa: N802
        handle = self._address(handle)
        self.calls.append(("CloseHandle", handle))
        if handle == 4242:  # the token
            return 1
        self.handles.pop(handle, None)
        os.close(handle)
        return 1

    def LockFileEx(self, handle, flags, reserved, low, high, overlapped):  # noqa: N802
        where = overlapped._obj
        self.calls.append(
            ("LockFileEx", handle, flags, reserved, low, high, where.Offset, where.OffsetHigh)
        )
        assert (low, high) == (1, 0)
        byte = self.handles[handle].key, where.Offset + (where.OffsetHigh << 32)
        with self._condition:
            if flags & 1 and byte in self._locks.values():
                self.error = platform.ERROR_LOCK_VIOLATION
                return 0
            self._condition.wait_for(lambda: byte not in self._locks.values())
            self._locks[handle] = byte
        return 1

    def UnlockFileEx(self, handle, reserved, low, high, overlapped):  # noqa: N802
        where = overlapped._obj
        self.calls.append(
            ("UnlockFileEx", handle, reserved, low, high, where.Offset, where.OffsetHigh)
        )
        assert (low, high) == (1, 0)
        with self._condition:
            assert self._locks.pop(handle) == (
                self.handles[handle].key,
                where.Offset + (where.OffsetHigh << 32),
            )
            self._condition.notify_all()
        return 1

    def GetFileInformationByHandleEx(self, handle, kind, info, size):  # noqa: N802
        self.calls.append(("GetFileInformationByHandleEx", handle, kind, size))
        assert kind == platform.FILE_ATTRIBUTE_TAG_INFO_CLASS
        assert size == ctypes.sizeof(platform.FILE_ATTRIBUTE_TAG_INFO)
        opened = self.handles[handle]
        target = info._obj
        target.ReparseTag = opened.tag
        target.FileAttributes = platform.FILE_ATTRIBUTE_REPARSE_POINT if opened.tag else 0x80
        return 1

    def GetCurrentProcess(self):  # noqa: N802
        return INVALID

    def open_osfhandle(self, handle, flags):
        self.calls.append(("open_osfhandle", handle, flags))
        self.crt[handle] = flags
        if flags & os.O_APPEND:
            import fcntl

            fcntl.fcntl(handle, fcntl.F_SETFL, fcntl.fcntl(handle, fcntl.F_GETFL) | os.O_APPEND)
        return handle

    def get_osfhandle(self, descriptor):
        return descriptor

    def OpenProcessToken(self, process, access, token):  # noqa: N802
        assert access == platform.TOKEN_QUERY
        token._obj.value = 4242
        return 1

    def GetTokenInformation(self, token, kind, buffer, size, needed):  # noqa: N802
        self.calls.append(("GetTokenInformation", kind, size))
        sid = {platform.TOKEN_USER: self.user, platform.TOKEN_OWNER: self.owner or self.user}[kind]
        required = 16
        if buffer is None or size < required:
            needed._obj.value = required
            self.error = platform.ERROR_INSUFFICIENT_BUFFER
            return 0
        ctypes.c_void_p.from_buffer(buffer).value = self._alloc(("sid", sid))
        return 1

    def ConvertSidToStringSidW(self, sid, text):  # noqa: N802
        kind, value = self.memory[self._address(sid)]  # type: ignore[misc]
        assert kind == "sid"
        text._obj.value = self._wide(str(value))
        return 1

    def ConvertStringSidToSidW(self, text, sid):  # noqa: N802
        value = {
            "BA": ADMINISTRATORS,
            "SY": "S-1-5-18",
            "AU": "S-1-5-11",
            "WD": "S-1-1-0",
            "BU": "S-1-5-32-545",
        }.get(text.upper(), text)
        if text.upper() == "LA":
            value = "S-1-5-21-1111-2222-3333-500"
        if not re.fullmatch(r"S-1-[0-9-]+", value, re.IGNORECASE):
            self.error = 1337  # ERROR_INVALID_SID
            return 0
        sid._obj.value = self._alloc(("sid", value))
        return 1

    def ConvertStringSecurityDescriptorToSecurityDescriptorW(self, text, revision, out, size):  # noqa: N802
        assert revision == platform.SDDL_REVISION_1 and size is None
        self.calls.append(("ConvertStringSecurityDescriptor", text))
        out._obj.value = self._alloc(text)
        return 1

    def ConvertSecurityDescriptorToStringSecurityDescriptorW(
        self, security, revision, what, out, size
    ):  # noqa: N802
        assert revision == platform.SDDL_REVISION_1
        assert what == platform.OWNER_SECURITY_INFORMATION | platform.DACL_SECURITY_INFORMATION
        out._obj.value = self._wide(str(self.memory[self._address(security)]))
        return 1

    def GetSecurityInfo(self, handle, kind, what, owner, group, dacl, sacl, security):  # noqa: N802
        assert kind == platform.SE_FILE_OBJECT
        self.calls.append(("GetSecurityInfo", handle))
        opened = self.handles[handle]
        key = (os.fstat(handle).st_dev, os.fstat(handle).st_ino)
        rules = self._rules_of(key, opened.path)
        if not opened.access & (platform.READ_CONTROL | GENERIC_READ | GENERIC_WRITE):
            return platform.ERROR_ACCESS_DENIED
        sid = self.owners.get(key, self.owner or self.user)
        owner._obj.value = self._alloc(("sid", sid))
        if rules and rules != "D:NO_ACCESS_CONTROL":
            dacl._obj.value = self._alloc(("dacl", rules))
        security._obj.value = self._alloc(f"O:{sid}{rules}")
        return 0

    def GetSecurityDescriptorDacl(self, security, present, dacl, defaulted):  # noqa: N802
        text = str(self.memory[self._address(security)])
        present._obj.value = 1
        defaulted._obj.value = 0
        # The DACL lies inside the descriptor, so nothing frees it on its own.
        dacl._obj.value = self._alloc(("dacl", text[text.index("D:") :]))
        return 1

    def SetSecurityInfo(self, handle, kind, what, owner, group, dacl, sacl):  # noqa: N802
        assert kind == platform.SE_FILE_OBJECT
        opened = self.handles[handle]
        self.calls.append(("SetSecurityInfo", opened.path, what))
        assert owner is None and group is None and sacl is None
        if not opened.access & platform.WRITE_DAC:
            return platform.ERROR_ACCESS_DENIED
        _, text = self.memory[self._address(dacl)]  # type: ignore[misc]
        key = (os.fstat(handle).st_dev, os.fstat(handle).st_ino)
        self.rules[key] = str(text)
        return 0


def assert_private(path: Path, *, folder: bool = False) -> None:
    if platform.windows():
        assert platform.access_problem(path, folder=folder) is None, path
    else:
        assert stat.S_IMODE(path.stat().st_mode) == (0o700 if folder else 0o600), path


def windows_environment(monkeypatch: pytest.MonkeyPatch):
    """Simulate Windows file access only when native APIs are unavailable."""
    return nullcontext() if os.name == "nt" else simulated(monkeypatch)


@contextmanager
def simulated(monkeypatch: pytest.MonkeyPatch, **options: object) -> Iterator[FakeWindows]:
    """Use fake Windows bindings and file attributes for this block."""
    fake = FakeWindows(**options)  # type: ignore[arg-type]

    def read_only(status: os.stat_result) -> bool:
        for path in fake.read_only:
            try:
                other = os.stat(path)
            except OSError:
                continue
            if (other.st_dev, other.st_ino) == (status.st_dev, status.st_ino):
                return True
        return False

    def writable(path: object) -> None:
        fake.calls.append(("make_writable", os.fspath(path)))  # type: ignore[arg-type]
        fake.read_only.discard(os.fspath(path))  # type: ignore[arg-type]

    def locked(path: object) -> None:
        fake.calls.append(("make_read_only", os.fspath(path)))  # type: ignore[arg-type]
        fake.read_only.add(os.fspath(path))  # type: ignore[arg-type]

    close, rename, lstat = os.close, os.rename, os.lstat

    def release(fd):
        with fake._condition:
            if fake._locks.pop(fd, None) is not None:
                fake._condition.notify_all()
        fake.handles.pop(fd, None)
        close(fd)

    replace = os.replace

    def replace_file(source, target, **kwargs):
        # MoveFileExW cannot replace a destination with open handles, even
        # when their sharing mode permits a second open for DELETE access.
        if os.path.lexists(target) and any(fake._open_handles(target)):
            raise access_denied(target)
        return replace(source, target, **kwargs)

    def move(source, target, **kwargs):
        if os.path.lexists(target):
            raise platform.windows_error(platform.ERROR_ALREADY_EXISTS, target)
        return rename(source, target, **kwargs)

    def metadata(path, *args, **kwargs):
        status = lstat(path, *args, **kwargs)
        if not isinstance(path, int) and (tag := fake.links.get(os.fspath(path))):
            return SimpleNamespace(
                **{key: getattr(status, key) for key in dir(status) if key.startswith("st_")},
                st_reparse_tag=tag,
                st_file_attributes=platform.FILE_ATTRIBUTE_REPARSE_POINT,
            )
        return status

    mkdir, open_stream = os.mkdir, io.open

    def make_directory(path, *args, **kwargs):
        mkdir(path, *args, **kwargs)
        if kwargs.get("dir_fd") is None:
            fake.dacl(path)

    def track_crt(path, fd, *, readable, writable):
        status = os.fstat(fd)
        if stat.S_ISREG(status.st_mode):
            access = (GENERIC_READ if readable else 0) | (GENERIC_WRITE if writable else 0)
            fake.handles[fd] = Opened(
                os.fspath(path), access, platform.SHARE_OPEN, 0, key=(status.st_dev, status.st_ino)
            )

    def descriptor(path, flags, *args, **kwargs):
        fd = native_open(path, flags, *args, **kwargs)
        track_crt(
            path,
            fd,
            readable=not flags & os.O_WRONLY,
            writable=flags & (os.O_WRONLY | os.O_RDWR),
        )
        return fd

    def stream(file, mode="r", *args, **kwargs):
        created = (
            not isinstance(file, int)
            and any(flag in mode for flag in "wax")
            and not os.path.lexists(file)
        )
        result = open_stream(file, mode, *args, **kwargs)
        if not isinstance(file, int) and not kwargs.get("opener"):
            track_crt(file, result.fileno(), readable=result.readable(), writable=result.writable())
        if created:
            fake.dacl(file)
        return result

    # SQLite creates its own files in C. Inheritance depends on the ACL at creation.
    connect = sqlite3.connect

    class Database(sqlite3.Connection):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            self.path = super().execute("PRAGMA database_list").fetchone()[2]
            if self.path:
                fake.dacl(self.path)

        def execute(self, *args, **kwargs):
            result = super().execute(*args, **kwargs)
            if self.path:
                for suffix in ("-wal", "-shm", "-journal"):
                    name = self.path + suffix
                    if os.path.isfile(name):
                        fake.dacl(name)
            return result

    def sqlite_open(*args, **kwargs):
        kwargs.setdefault("factory", Database)
        return connect(*args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(sys, "platform", "win32")
        patch.setattr(platform, "read_only", read_only)
        patch.setattr(platform, "make_writable", writable)
        patch.setattr(platform, "make_read_only", locked)
        patch.setattr(os, "close", release)
        patch.setattr(os, "mkdir", make_directory)
        patch.setattr(os, "open", descriptor)
        patch.setattr(builtins, "open", stream)
        patch.setattr(io, "open", stream)
        patch.setattr(os, "rename", move)
        patch.setattr(os, "replace", replace_file)
        # Python 3.10's pathlib caches these functions when it is imported.
        if (accessor := getattr(Path, "_accessor", None)) is not None:
            patch.setattr(accessor, "mkdir", make_directory)
            patch.setattr(accessor, "open", stream)
            patch.setattr(accessor, "rename", move)
        patch.setattr(os, "lstat", metadata)
        patch.setattr(sqlite3, "connect", sqlite_open)
        platform.use(fake.api())
        try:
            yield fake
        finally:
            platform.use(None)


def _permission_error(code: int, message: str, path: object) -> PermissionError:
    error = PermissionError(errno.EACCES, message, path)
    error.winerror = code  # type: ignore[attr-defined]
    return error


def sharing_violation(path: object = None) -> PermissionError:
    return _permission_error(32, "The process cannot access the file", path)


def access_denied(path: object = None) -> PermissionError:
    return _permission_error(5, "Access is denied", path)
