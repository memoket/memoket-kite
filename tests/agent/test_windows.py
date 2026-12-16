"""Windows API bindings, file handles and permissions."""

from __future__ import annotations

import ctypes
import errno
import os
import stat
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from memoket_kite import StorageError
from memoket_kite import _durable as durable
from memoket_kite import _platform as platform
from memoket_kite.agent import NoteInput
from memoket_kite.agent.storage import files as memory_files
from memoket_kite.agent.storage.maintenance.health import check_memory
from tests.fake_windows import (
    ADMINISTRATORS,
    FAKES,
    MOUNT_POINT,
    OWN,
    OWN_FOLDER,
    SYMLINK,
    access_denied,
    sharing_violation,
    simulated,
)


def _balanced(fake) -> None:
    """Every descriptor and string Windows handed out was freed."""
    assert not fake.buffers
    assert not [value for value in fake.memory.values() if isinstance(value, str)]


P, D, B, INT = ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int, ctypes.c_int


W, PP, PD = ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(ctypes.c_uint32)


DOCUMENTED = {
    "CreateDirectoryW": (B, [W, ctypes.POINTER(platform.SECURITY_ATTRIBUTES)]),
    "CreateFileW": (P, [W, D, D, ctypes.POINTER(platform.SECURITY_ATTRIBUTES), D, D, P]),
    "CloseHandle": (B, [P]),
    "LockFileEx": (B, [P, D, D, D, D, ctypes.POINTER(platform.OVERLAPPED)]),
    "UnlockFileEx": (B, [P, D, D, D, ctypes.POINTER(platform.OVERLAPPED)]),
    "GetFileInformationByHandleEx": (B, [P, INT, P, D]),
    "GetCurrentProcess": (P, []),
    "LocalFree": (P, [P]),
    "OpenProcessToken": (B, [P, D, ctypes.POINTER(P)]),
    "GetTokenInformation": (B, [P, INT, P, D, PD]),
    "ConvertSidToStringSidW": (B, [P, PP]),
    "ConvertStringSidToSidW": (B, [W, PP]),
    "ConvertStringSecurityDescriptorToSecurityDescriptorW": (B, [W, D, PP, PD]),
    "ConvertSecurityDescriptorToStringSecurityDescriptorW": (B, [P, D, D, PP, PD]),
    "GetSecurityInfo": (D, [P, INT, D, PP, PP, PP, PP, PP]),
    "GetSecurityDescriptorDacl": (B, [P, ctypes.POINTER(B), PP, ctypes.POINTER(B)]),
    "SetSecurityInfo": (D, [P, INT, D, P, P, P, P]),
}


def test_windows_api_signatures():
    declared = {**platform.KERNEL32, **platform.ADVAPI32}
    assert set(declared) == set(DOCUMENTED)
    for name, (restype, argtypes) in DOCUMENTED.items():
        assert declared[name] == (restype, tuple(argtypes)), name
    library = SimpleNamespace(**{name: SimpleNamespace() for name in platform.KERNEL32})
    platform.declare(library, platform.KERNEL32)
    assert library.LockFileEx.restype is B
    assert library.LockFileEx.argtypes == DOCUMENTED["LockFileEx"][1]


@pytest.mark.skipif(ctypes.sizeof(ctypes.c_void_p) != 8, reason="64-bit layouts")
def test_windows_struct_layouts_on_64_bit():
    def layout(kind):
        return [(name, getattr(kind, name).offset) for name, _ in kind._fields_]

    assert ctypes.sizeof(platform.SECURITY_ATTRIBUTES) == 24
    assert layout(platform.SECURITY_ATTRIBUTES) == [
        ("nLength", 0),
        ("lpSecurityDescriptor", 8),
        ("bInheritHandle", 16),
    ]
    assert ctypes.sizeof(platform.OVERLAPPED) == 32
    assert layout(platform.OVERLAPPED) == [
        ("Internal", 0),
        ("InternalHigh", 8),
        ("Offset", 16),
        ("OffsetHigh", 20),
        ("hEvent", 24),
    ]
    assert ctypes.sizeof(platform.FILE_ATTRIBUTE_TAG_INFO) == 8


def test_windows_api_constants():
    assert (platform.GENERIC_READ, platform.GENERIC_WRITE) == (0x80000000, 0x40000000)
    assert (platform.DELETE, platform.READ_CONTROL, platform.WRITE_DAC) == (
        0x10000,
        0x20000,
        0x40000,
    )
    assert (platform.CREATE_NEW, platform.OPEN_EXISTING, platform.OPEN_ALWAYS) == (1, 3, 4)
    assert platform.FILE_FLAG_BACKUP_SEMANTICS == 0x02000000
    assert platform.FILE_FLAG_OPEN_REPARSE_POINT == 0x00200000
    assert platform.LOCKFILE_EXCLUSIVE_LOCK == 2  # LOCKFILE_FAIL_IMMEDIATELY is 1
    assert platform.PROTECTED_DACL_SECURITY_INFORMATION == 0x80000000
    assert (platform.TOKEN_USER, platform.TOKEN_OWNER, platform.SE_FILE_OBJECT) == (1, 4, 1)
    assert platform.FILE_ATTRIBUTE_TAG_INFO_CLASS == 9


@pytest.mark.parametrize(
    "code,kind",
    [
        (2, FileNotFoundError),
        (3, FileNotFoundError),
        (5, PermissionError),
        (32, PermissionError),
        (33, PermissionError),
        (80, FileExistsError),
        (183, FileExistsError),
        (1, OSError),
    ],
)
def test_windows_errors_map_to_python_exceptions(code, kind):
    error = platform.windows_error(code, "C:\\memory")
    assert type(error) is kind and error.winerror == code and error.filename == "C:\\memory"


def _status(mode=stat.S_IFREG, tag=0, attributes=0):
    return SimpleNamespace(st_mode=mode, st_reparse_tag=tag, st_file_attributes=attributes)


@pytest.mark.parametrize(
    "status,link",
    [
        (_status(), False),
        (_status(stat.S_IFLNK), True),
        (_status(stat.S_IFDIR, MOUNT_POINT, platform.FILE_ATTRIBUTE_REPARSE_POINT), True),
        (_status(stat.S_IFDIR, MOUNT_POINT), True),
        (_status(stat.S_IFREG, SYMLINK), True),
        (_status(stat.S_IFDIR, 0, platform.FILE_ATTRIBUTE_REPARSE_POINT), True),
        (_status(stat.S_IFREG, 0x9000601A, platform.FILE_ATTRIBUTE_REPARSE_POINT), True),
        (_status(stat.S_IFREG, 0x80000013, platform.FILE_ATTRIBUTE_REPARSE_POINT), True),
        (_status(stat.S_IFREG, 0x8000001B, platform.FILE_ATTRIBUTE_REPARSE_POINT), True),
    ],
)
def test_links_junctions_and_other_reparse_points_are_refused(status, link):
    assert platform.is_link(status) is link
    assert platform.is_link(status) is link


@FAKES
def test_cleanup_removes_the_junction_itself(tmp_path, monkeypatch):
    folder = tmp_path / "snapshots"
    folder.mkdir()
    junction = folder / "000001.sqlite3"
    junction.mkdir()
    removed = []
    monkeypatch.setattr(os, "rmdir", lambda path, **_: removed.append(Path(path)))
    with simulated(monkeypatch) as fake:
        fake.links[str(junction)] = MOUNT_POINT
        with pytest.raises(StorageError, match="is a link"):
            durable.remove_managed(folder, memory_files.SNAPSHOT_NAME, reject_links=True)
        assert removed == []
        assert durable.remove_managed(folder, memory_files.SNAPSHOT_NAME) == [junction.name]
        assert removed == [junction]


@FAKES
def test_check_reports_a_sidecar_junction(open_as, memory_file, monkeypatch):
    with simulated(monkeypatch) as fake:
        open_as().remember([NoteInput("Beacon uses port 7070.")])
        sidecar = memory_file.with_name("agents.xml.kite")
        fake.links[str(sidecar)] = MOUNT_POINT
        assert f"{sidecar} should be a folder" in "\n".join(check_memory(memory_file)["problems"])


@FAKES
def test_private_files_are_created_with_owner_only_access(tmp_path, monkeypatch):
    path = tmp_path / "salt"
    flags = os.O_RDWR | os.O_CREAT | os.O_EXCL
    with simulated(monkeypatch) as fake:
        os.close(platform.open_file(path, flags, 0o600))
        ((_, name, access, share, disposition, made),) = fake.named("CreateFileW")
        assert (name, access, share) == (str(path), 0xC0000000, 0x3)  # no FILE_SHARE_DELETE
        assert disposition == platform.CREATE_NEW
        assert made == platform.FILE_ATTRIBUTE_NORMAL | platform.FILE_FLAG_OPEN_REPARSE_POINT
        assert fake.dacl(path) == OWN
        ((_, _, crt),) = fake.named("open_osfhandle")
        assert crt & 0x8000 and crt & 0x80  # O_BINARY and O_NOINHERIT
        _balanced(fake)


@FAKES
@pytest.mark.parametrize(
    "flags,disposition,access",
    [
        (os.O_RDONLY, platform.OPEN_EXISTING, platform.GENERIC_READ),
        (
            os.O_WRONLY | os.O_CREAT | os.O_APPEND,
            platform.OPEN_ALWAYS,
            platform.GENERIC_WRITE | platform.FILE_READ_ATTRIBUTES,
        ),
        (os.O_RDWR | os.O_CREAT, platform.OPEN_ALWAYS, 0xC0000000),
    ],
)
def test_open_flags_select_windows_access_rights(tmp_path, monkeypatch, flags, disposition, access):
    path = tmp_path / "receipts.jsonl"
    path.write_bytes(b"")
    with simulated(monkeypatch) as fake:
        before = fake.dacl(path)
        os.close(platform.open_file(path, flags, 0o600))
        ((_, _, asked, _, how, _),) = fake.named("CreateFileW")
        assert (asked, how) == (access, disposition)
        assert fake.dacl(path) == before
        ((_, _, crt),) = fake.named("open_osfhandle")
        assert bool(crt & os.O_APPEND) == bool(flags & os.O_APPEND)


@FAKES
def test_open_rejects_links_and_junctions(tmp_path, monkeypatch):
    path = tmp_path / "lock"
    path.write_bytes(b"")
    with simulated(monkeypatch) as fake:
        fake.links[str(path)] = MOUNT_POINT
        with pytest.raises(OSError) as refused:
            platform.open_file(path, os.O_RDWR | os.O_CREAT, 0o600)
        assert refused.value.errno == errno.ELOOP
        with pytest.raises(OSError, match="link or junction"):
            durable.open_regular(path)


@FAKES
def test_pinning_blocks_folder_deletion_and_rejects_junctions(tmp_path, monkeypatch):
    with simulated(monkeypatch) as fake:
        os.close(platform.open_folder(tmp_path, pin=True))
        os.close(platform.open_folder(tmp_path))
        pinned, plain = (call[3:] for call in fake.named("CreateFileW"))
        assert pinned[0] == platform.SHARE_OPEN and plain[0] == platform.SHARE_ALL
        assert (
            pinned[2] == platform.FILE_FLAG_BACKUP_SEMANTICS | platform.FILE_FLAG_OPEN_REPARSE_POINT
        )
        fake.links[str(tmp_path)] = MOUNT_POINT
        with pytest.raises(OSError, match="link or junction"):
            platform.open_folder(tmp_path)


@FAKES
def test_cleanup_stops_if_the_folder_changes(tmp_path, monkeypatch):
    folder = tmp_path / "memory.xml.kite"
    folder.mkdir()
    (folder / "staging-k1ll3d00.xml").write_bytes(b"left")
    (folder / "staging-k1ll3d01.xml").write_bytes(b"left")
    real = durable._folder_status
    seen = []

    def status(path, follow):
        seen.append(path)
        if len(seen) > 2:  # after the listing and the pin: another folder at the name
            return os.lstat(tmp_path)
        return real(path, follow)

    monkeypatch.setattr(durable, "_folder_status", status)
    with simulated(monkeypatch):
        with pytest.raises(StorageError, match="folder changed during cleanup"):
            durable.remove_staged(folder)
    assert sorted(path.name for path in folder.iterdir())[1:] == ["staging-k1ll3d01.xml"]


@FAKES
def test_in_use_checks_delete_sharing(tmp_path, monkeypatch):
    held, free = tmp_path / "agents.sqlite3", tmp_path / "other"
    held.write_bytes(b"")
    free.write_bytes(b"")
    assert platform.in_use(held) is False
    with simulated(monkeypatch) as fake:
        fake.busy.add(str(held))
        assert platform.in_use(held) and not platform.in_use(free)
        assert not platform.in_use(tmp_path / "missing")
        ((_, _, access, share, how, flags), *_) = fake.named("CreateFileW")
        assert (access, share, how) == (platform.DELETE, platform.SHARE_ALL, platform.OPEN_EXISTING)
        assert flags & platform.FILE_FLAG_OPEN_REPARSE_POINT


@FAKES
def test_read_only_lock_files_can_be_locked(tmp_path, monkeypatch):
    lock = tmp_path / "lock"
    lock.write_bytes(b"")
    with simulated(monkeypatch) as fake:
        fake.set_rules(lock, OWN)
        fake.read_only.add(str(lock))
        with durable.exclusive_lock(lock):
            assert len(fake.named("LockFileEx")) == 1
        writes, reads = (call[2] for call in fake.named("CreateFileW"))
        extra = platform.READ_CONTROL | platform.WRITE_DAC
        assert (writes, reads) == (0xC0000000 | extra, platform.GENERIC_READ | extra)
        assert str(lock) in fake.read_only


@FAKES
def test_private_locks_require_ownership(tmp_path, monkeypatch):
    lock = tmp_path / "lock"
    lock.write_bytes(b"")
    with simulated(monkeypatch) as fake:
        fake.set_rules(lock, OWN, owner="S-1-5-21-1111-2222-3333-1002")
        with pytest.raises(durable.UnsafeLocation, match="another account"):
            with durable.exclusive_lock(lock):
                pass
        assert fake.named("LockFileEx") == []


@FAKES
@pytest.mark.parametrize(
    "dacl",
    [
        "D:P(A;OICI;FA;;;{user})(A;OICI;FR;;;WD)",
        "D:AI(A;ID;0x1200a9;;;BU)",
        "D:P(A;;FR;;;AU)",
        "D:NO_ACCESS_CONTROL",
        "",
        "D:P",
        "D:(A;OICI;FA;;;SY)",
        "D:(A;OICI;FA;;;BA)",
        "D:P(A;OICI;FA;;;S-1-5-21-1111-2222-3333-1002)",
        "D:(XA;;FA;;;WD;(Member_of {{SID(BA)}}))",
        "D:P(A;;FA;;;{user})",
        "D:P(A;OI;FA;;;{user})",
        "D:P(A;OICINP;FA;;;{user})",
    ],
)
def test_only_an_inheritable_user_rule_is_private(tmp_path, monkeypatch, dacl):
    with simulated(monkeypatch) as fake:
        fake.set_rules(tmp_path, dacl)
        assert platform.access_problem(tmp_path, folder=True)
        durable.private_directory(tmp_path)
        assert fake.dacl(tmp_path) == OWN_FOLDER
        assert platform.access_problem(tmp_path, folder=True) is None


@FAKES
def test_permission_repair_uses_the_original_file_handle(tmp_path, monkeypatch):
    path = tmp_path / "agents.sqlite3"
    path.write_bytes(b"")
    with simulated(monkeypatch) as fake:
        assert durable.private_file(path) is True
        assert fake.dacl(path) == OWN
        ((_, _, access, share, _, flags),) = fake.named("CreateFileW")
        assert access == platform.GENERIC_READ | platform.READ_CONTROL | platform.WRITE_DAC
        assert share == platform.SHARE_OPEN and flags & platform.FILE_FLAG_OPEN_REPARSE_POINT
        assert not fake.named("ReOpenFile")
        ((_, where, what),) = fake.named("SetSecurityInfo")
        assert where == str(path)
        assert (
            what
            == platform.DACL_SECURITY_INFORMATION | platform.PROTECTED_DACL_SECURITY_INFORMATION
        )
        assert durable.private_file(path) is False
        assert len(fake.named("SetSecurityInfo")) == 1
        assert len(fake.named("GetTokenInformation")) == 4  # each SID read once, twice a call
        _balanced(fake)


@FAKES
def test_permission_repair_preserves_read_only(tmp_path, monkeypatch):
    path = tmp_path / "salt"
    path.write_bytes(b"s" * 32)
    with simulated(monkeypatch) as fake:
        fake.set_rules(path, OWN)
        fake.read_only.add(str(path))
        assert durable.private_file(path) is False
        assert str(path) in fake.read_only and fake.named("SetSecurityInfo") == []


@FAKES
def test_private_folders_require_ownership_and_pass_on_permissions(tmp_path, monkeypatch):
    folder = tmp_path / "memory.xml.kite"
    with simulated(monkeypatch) as fake:
        durable.private_directory(folder)
        assert fake.dacl(folder) == OWN_FOLDER
        child = folder / "staging-a.xml"
        os.close(platform.open_file(child, os.O_RDWR | os.O_CREAT, 0o666))
        assert platform.access_problem(child) is None
        other = tmp_path / "shared.xml.kite"
        other.mkdir()
        fake.set_rules(other, OWN_FOLDER, owner="S-1-5-21-1111-2222-3333-1002")
        with pytest.raises(durable.UnsafeLocation, match="another account"):
            durable.private_directory(other)
        before = len(fake.calls)
        durable.managed_directory(tmp_path / "group", 0o770, repair=False)
        assert all(call[0] != "SetSecurityInfo" for call in fake.calls[before:])


@FAKES
def test_access_problems_distinguish_ownership_and_loose_rules(tmp_path, monkeypatch):
    path = tmp_path / "agents.sqlite3"
    path.write_bytes(b"")
    with simulated(monkeypatch) as fake:
        fake.set_rules(path, "D:(A;;FR;;;S-1-5-21-1111-2222-3333-1002)(A;;FR;;;BU)")
        assert "other accounts" in platform.access_problem(path)
        fake.set_rules(path, OWN, owner="S-1-5-21-1111-2222-3333-1002")
        assert platform.access_problem(path) == f"{path} belongs to another account"
        fake.set_rules(tmp_path, "D:(A;OICI;FR;;;AU)")
        found = platform.access_problem(tmp_path, folder=True)
        assert found.startswith(f"the folder {tmp_path} needs an owner-only access rule")
    assert platform.access_problem(path) is None


@FAKES
def test_elevated_users_accept_their_default_group_owner(tmp_path, monkeypatch):
    path = tmp_path / "lock"
    with simulated(monkeypatch, owner=ADMINISTRATORS) as fake:
        with durable.exclusive_lock(path):
            pass
        assert fake.owner_of(path) == ADMINISTRATORS
        assert fake.dacl(path) == OWN


@FAKES
def test_failed_replace_restores_read_only(tmp_path, monkeypatch):
    folder = tmp_path / "memory.xml.kite"
    folder.mkdir()
    target = folder / "import.json"
    target.write_bytes(b"old")
    with simulated(monkeypatch) as fake:
        fake.read_only.add(str(target))
        durable.place(durable.stage(folder, b"new"), target)
        assert target.read_bytes() == b"new" and str(target) not in fake.read_only
        fake.read_only.add(str(target))
        monkeypatch.setattr(os, "replace", lambda *_: (_ for _ in ()).throw(access_denied()))
        with pytest.raises(PermissionError):
            durable.place(durable.stage(folder, b"newer"), target)
        assert str(target) in fake.read_only and target.read_bytes() == b"new"


@FAKES
def test_replace_refuses_read_only_targets_owned_by_others(tmp_path, monkeypatch):
    folder = tmp_path / "memory.xml.kite"
    folder.mkdir()
    target = folder / "salt"
    target.write_bytes(b"old")
    with simulated(monkeypatch) as fake:
        fake.read_only.add(str(target))
        fake.set_rules(target, OWN, owner="S-1-5-21-1111-2222-3333-1002")
        with pytest.raises(PermissionError, match="read-only"):
            durable.place(durable.stage(folder, b"new"), target)
        assert target.read_bytes() == b"old" and durable.list_managed(folder) == []


def test_read_only_access_denial_skips_retries(tmp_path, monkeypatch):
    target = tmp_path / "salt"
    target.write_bytes(b"old")
    pauses: list[float] = []
    if os.name != "nt":
        monkeypatch.setattr(platform, "_reparse", lambda path: False)
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(platform.time, "sleep", pauses.append)
    monkeypatch.setattr(os, "replace", lambda *_: (_ for _ in ()).throw(access_denied()))
    monkeypatch.setattr(platform, "read_only", lambda status: True)
    with pytest.raises(PermissionError):
        platform.replace(tmp_path / "staged", target)
    assert pauses == []
    monkeypatch.setattr(platform, "read_only", lambda status: False)
    with pytest.raises(PermissionError):
        platform.replace(tmp_path / "staged", target)
    assert 0.5 < sum(pauses) < 2


def test_rename_reports_a_busy_file_after_retries(tmp_path, monkeypatch):
    source = tmp_path / "agents.xml"
    source.write_bytes(b"<codebook/>")
    pauses: list[float] = []
    monkeypatch.setattr(platform.time, "sleep", pauses.append)
    monkeypatch.setattr(os, "rename", lambda *_: (_ for _ in ()).throw(sharing_violation()))
    monkeypatch.setattr(sys, "platform", "linux")
    with pytest.raises(PermissionError) as posix:
        platform.rename(source, tmp_path / "backup")
    assert pauses == [] and "another program" not in str(posix.value)
    if os.name != "nt":
        monkeypatch.setattr(platform, "_reparse", lambda path: False)
    monkeypatch.setattr(sys, "platform", "win32")
    with pytest.raises(PermissionError, match="another program has it open"):
        platform.rename(source, tmp_path / "backup")
    assert 0.5 < sum(pauses) < 2


def test_unavailable_drive_stops_directory_creation(monkeypatch):
    monkeypatch.setattr(os.path, "lexists", lambda path: False)
    with pytest.raises(FileNotFoundError, match="drive or share is not available"):
        durable.managed_directory(Path("/Z/kite/memory"), 0o700, repair=True)


def test_windows_libraries_load_once_with_typed_functions(monkeypatch):
    signatures = {"kernel32": platform.KERNEL32, "advapi32": platform.ADVAPI32}
    libraries = {
        name: SimpleNamespace(**{function: SimpleNamespace() for function in table})
        for name, table in signatures.items()
    }
    loaded = []

    def windll(name, use_last_error):
        assert use_last_error is True
        loaded.append(name)
        return libraries[name]

    monkeypatch.setattr(ctypes, "WinDLL", windll, raising=False)
    monkeypatch.setattr(ctypes, "get_last_error", lambda: 0, raising=False)
    monkeypatch.setitem(sys.modules, "msvcrt", SimpleNamespace())
    platform.use(None)
    try:
        api = platform._windows_api()
        assert platform._windows_api() is api and loaded == ["kernel32", "advapi32"]
        for name, table in signatures.items():
            for function, (restype, argtypes) in table.items():
                declared = getattr(libraries[name], function)
                assert (declared.restype, declared.argtypes) == (restype, list(argtypes))
    finally:
        platform.use(None)


def test_windows_imports_do_not_load_system_libraries():
    script = """
import importlib, sqlite3, subprocess, shutil, tempfile, ctypes, sys, zipfile, tarfile
sys.platform = "win32"
for name in [
    "memoket_kite._platform", "memoket_kite._durable", "memoket_kite.agent.access.wincred",
    "memoket_kite.agent.storage.database", "memoket_kite.agent.storage.store", "memoket_kite.agent.storage.receipts",
    "memoket_kite.agent.storage.maintenance.recovery", "memoket_kite.agent.storage.maintenance.health", "memoket_kite.agent.hosts.setup",
    "memoket_kite.agent.hosts.configfile", "memoket_kite.agent.hosts.agents", "memoket_kite.cli",
]:
    importlib.import_module(name)

print("imported")
"""
    env = {**os.environ, "PYTHONPATH": os.pathsep.join(sys.path)}
    done = subprocess.run(
        [sys.executable, "-c", script], capture_output=True, text=True, env=env, timeout=120
    )
    assert done.returncode == 0 and done.stdout.strip() == "imported", done.stderr


@FAKES
def test_read_only_hard_links_preserve_other_files(tmp_path, monkeypatch):
    outside = tmp_path / "other"
    outside.write_bytes(b"unchanged")
    target = tmp_path / "salt"
    os.link(outside, target)
    with simulated(monkeypatch) as fake:
        fake.read_only.add(str(target))
        with pytest.raises(PermissionError, match="read-only"):
            durable.place(durable.stage(tmp_path, b"new"), target)
        assert fake.named("make_writable") == []
        assert target.samefile(outside) and outside.read_bytes() == b"unchanged"


@pytest.mark.parametrize("swapped", ["source", "target"])
def test_replace_does_not_retry_over_a_different_file(tmp_path, monkeypatch, swapped):
    source, target = tmp_path / "source", tmp_path / "target"
    source.write_bytes(b"new")
    target.write_bytes(b"old")
    original = tmp_path / "original"
    path = tmp_path / swapped
    attempts = []

    def blocked(*_):
        attempts.append(1)
        raise sharing_violation()

    def swap(_):
        path.rename(original)
        path.write_bytes(b"unrelated")

    if os.name != "nt":
        monkeypatch.setattr(platform, "_reparse", lambda path: False)
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(os, "replace", blocked)
    monkeypatch.setattr(platform.time, "sleep", swap)
    with pytest.raises(OSError, match="changed during move"):
        platform.replace(source, target)
    assert attempts == [1]
    assert path.read_bytes() == b"unrelated"
