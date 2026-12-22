"""Portable memory archives, checksums and policy comparisons."""

from __future__ import annotations

import errno
import gzip
import hashlib
import io
import json
import os
import re
import stat
import tarfile
import xml.etree.ElementTree as ET
import zlib
from collections.abc import Callable
from contextlib import suppress
from datetime import datetime, timezone
from pathlib import Path

from memoket_kite import __version__, _platform
from memoket_kite._durable import fsync_directory, remove_file
from memoket_kite.agent.storage import receipt_log, receipts
from memoket_kite.agent.storage.dates import utc_stamp, valid_stamp
from memoket_kite.agent.storage.erasure.fingerprint import VERSION
from memoket_kite.agent.storage.notes.codebook import (
    PORTABLE_FORMAT,
    check_writes,
    encoding_problem,
    printable,
    xml_snapshot,
)
from memoket_kite.agent.storage.store import MemoryFile
from memoket_kite.errors import StorageError
from memoket_kite.governance.policy import (
    Policy,
    current_policy,
    policy_fingerprint,
    policy_from_override,
    policy_path,
)

KIND = "kite-memory-export"
BUNDLE = 1
MANIFEST = "manifest.json"
NOTES_FILE = "agents.xml"
_LEGACY_NOTES = "memory.xml"
SALT_FILE = "salt"
POLICY_FILE = "policy.json"
LOG_NAME = re.compile(rf"receipts(?:\.[1-{receipt_log.KEEP}]|\.rotating)?\.jsonl")
_LIMITS = {MANIFEST: 1 << 20, NOTES_FILE: 64 << 20, SALT_FILE: 1 << 12, POLICY_FILE: 1 << 20}
# A receipt can push the log past its rotation threshold.
_LOG_LIMIT = 2 * receipt_log.ROTATE_BYTES
_TOTAL_LIMIT = 128 << 20
_MEMBERS = len(_LIMITS) + receipt_log.KEEP + 2
# Tags and attributes can take far more memory than the compressed XML.
_MARKS = 1 << 22
_MARKS_PER_BYTE = 8
_KITE_VERSION = re.compile(r"[0-9A-Za-z][0-9A-Za-z.+!_-]{0,63}")
_POLICY_PARTS = (
    ("classes", lambda rules: rules["classes"]),
    ("read rules", lambda rules: rules["rules"]["read"]),
    ("write rules", lambda rules: rules["rules"]["write"]),
    ("trusted places", lambda rules: rules["places"]),
    ("alerts", lambda rules: rules["alerts"]),
    ("profile", lambda rules: (rules["profile"], rules["version"])),
)


def bundle(
    file: MemoryFile,
    data: bytes,
    root: ET.Element,
    salt: bytes | None,
    home: str | os.PathLike[str] | None,
    clock: Callable[[], datetime],
) -> tuple[bytes, dict]:
    """Pack memory, receipts and policy with a checksum manifest."""
    files = {NOTES_FILE: data}
    if salt is not None:
        files[SALT_FILE] = salt
    rules = _export_policy(home)
    if rules is not None:
        files[POLICY_FILE] = rules
    files |= dict(receipt_log.log_bytes(file.sidecar.receipts))
    for name, value in files.items():
        if len(value) > _limit(name):
            raise StorageError(
                f"{name} of {file.path} is larger than an export holds ({_limit(name):,} bytes)"
            )
    if sum(map(len, files.values())) > _TOTAL_LIMIT:
        raise StorageError(f"{file.path} and its receipts are larger than an export holds")
    snapshot = xml_snapshot(root)
    try:
        fingerprint = check_writes(snapshot, salt, current_policy(home))
    except StorageError as error:
        raise StorageError(
            f"Import would refuse this backup, so no archive was written. {error}"
        ) from error
    created = clock().astimezone(timezone.utc)
    manifest = {
        "kind": KIND,
        "bundle": BUNDLE,
        "memory_format": int(root.get("format", "1")),
        "fingerprints": VERSION,
        "kite": __version__,
        "created": utc_stamp(created),
        "notes": len(snapshot.notes),
        "tombstones": len(snapshot.tombstones),
        "policy": fingerprint,
        "files": {
            name: {"bytes": len(value), "sha256": hashlib.sha256(value).hexdigest()}
            for name, value in files.items()
        },
    }
    packed = _packed(manifest, files, int(created.timestamp()))
    problem = _markup_problem(data, len(packed))
    if problem is not None:
        raise StorageError(f"the memory file {file.path} {problem}, so an import would refuse it")
    return packed, manifest


def _packed(manifest: dict, files: dict[str, bytes], mtime: int) -> bytes:
    buffer = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=buffer, mtime=mtime) as packed:
        with tarfile.open(fileobj=packed, mode="w", format=tarfile.PAX_FORMAT) as tar:
            members = {MANIFEST: json.dumps(manifest, indent=2).encode("utf-8"), **files}
            for name, value in members.items():
                info = tarfile.TarInfo(name)
                info.size, info.mode, info.mtime = len(value), 0o600, mtime
                tar.addfile(info, io.BytesIO(value))
    return buffer.getvalue()


def read_export(source: Path) -> tuple[dict, dict[str, bytes]]:
    """Read a bounded archive and verify its manifest and member checksums."""
    manifest, files, _ = read_with_digest(source)
    return manifest, files


def read_with_digest(source: Path) -> tuple[dict, dict[str, bytes], str]:
    """Verify the export and hash the exact bytes read."""
    try:
        with open(source, "rb") as raw:
            size = os.fstat(raw.fileno()).st_size
            limit = _TOTAL_LIMIT + (_TOTAL_LIMIT >> 8) + (1 << 16)  # gzip adds little
            packed = _Bounded(raw, limit, "it is larger than an export can be")
            with gzip.GzipFile(fileobj=packed, mode="rb") as unpacked:
                stream = _Bounded(unpacked, _TOTAL_LIMIT)
                with tarfile.open(fileobj=stream, mode="r|", tarinfo=_Entry) as tar:
                    members = _members(tar, source)
                while stream.read(1 << 16):
                    pass  # gzip checks its trailer only once the stream is read to the end
            while packed.read(1 << 16):
                pass
    except _Unexpected as error:
        raise _not_export(source, str(error)) from None
    except (tarfile.TarError, OSError, EOFError, zlib.error, ValueError, RecursionError) as error:
        raise StorageError(f"cannot read the export {source}: {printable(error)}") from error
    if MANIFEST not in members:
        raise _not_export(source, "it has no manifest")
    try:
        manifest = json.loads(members[MANIFEST])
    except (ValueError, RecursionError) as error:
        raise StorageError(f"cannot read the export {source}: {error}") from error
    entries = _check_manifest(manifest, source)
    if set(entries) != set(members) - {MANIFEST}:
        raise _not_export(source, "its manifest lists other files than it holds")
    for name, entry in entries.items():
        value = members[name]
        if len(value) != entry["bytes"]:
            raise _not_export(source, f"{name} has another size than its manifest lists")
        if hashlib.sha256(value).hexdigest() != entry["sha256"]:
            raise _not_export(source, f"{name} does not match its checksum")
    # The checksums refer to the original member names.
    if _LEGACY_NOTES in members:
        members[NOTES_FILE] = members.pop(_LEGACY_NOTES)
        entries[NOTES_FILE] = entries.pop(_LEGACY_NOTES)
    problem = _markup_problem(members[NOTES_FILE], size)
    if problem is not None:
        raise _not_export(source, f"its {NOTES_FILE} {problem}")
    files = {name: value for name, value in members.items() if name != MANIFEST}
    return manifest, files, packed.hexdigest()


def _markup_problem(data: bytes, size: int) -> str | None:
    """Reject compressed XML whose expansion could exceed the memory limit."""
    problem = encoding_problem(data)
    if problem is not None:
        return problem
    if b"<!" in data:
        return "holds a declaration, comment or CDATA section, which KITE never writes"
    marks = data.count(b"<") + data.count(b"=")
    if marks > _MARKS:
        return f"holds more than {_MARKS:,} tags and attributes, more than an export holds"
    if marks > _MARKS_PER_BYTE * size:
        return "holds far more tags and attributes than an export of its size can"
    return None


class _Unexpected(tarfile.TarError):
    """A non-file entry in an export."""


class _Entry(tarfile.TarInfo):
    """Reject extended and sparse headers before tarfile reads unbounded data."""

    def _proc_member(self, archive):  # type: ignore[no-untyped-def]
        if self.type not in (tarfile.REGTYPE, tarfile.AREGTYPE):
            raise _Unexpected(f"it holds the unexpected entry {self.name!r}")
        return super()._proc_member(archive)


def _members(tar: tarfile.TarFile, source: Path) -> dict[str, bytes]:
    """Check each member before reading its contents."""
    found: dict[str, bytes] = {}
    for member in tar:
        name = member.name
        if len(found) == _MEMBERS:
            raise _not_export(source, "it holds more entries than an export has")
        if name in found:
            raise _not_export(source, f"it lists {name!r} twice")
        if (
            member.type not in (tarfile.REGTYPE, tarfile.AREGTYPE)
            or member.issparse()
            or not _member_name(name)
        ):
            raise _not_export(source, f"it holds the unexpected entry {name!r}")
        if member.size > _limit(name):
            raise _not_export(source, f"{name} is larger than an export holds")
        handle = tar.extractfile(member)
        value = handle.read(member.size + 1) if handle is not None else b""
        if len(value) != member.size:
            raise _not_export(source, f"{name} is cut short")
        found[name] = value
    return found


class _Bounded(io.RawIOBase):
    """Limit the stream and hash the bytes delivered."""

    def __init__(
        self, inner: object, limit: int, why: str = "it expands to more than an export holds"
    ) -> None:
        self._inner, self._left, self._why = inner, limit, why
        self._hash = hashlib.sha256()

    def readable(self) -> bool:
        return True

    def readinto(self, buffer) -> int:  # type: ignore[no-untyped-def]
        data = self._inner.read(min(len(buffer), self._left + 1))  # type: ignore[attr-defined]
        if len(data) > self._left:
            raise OSError(errno.EFBIG, self._why)
        self._left -= len(data)
        self._hash.update(data)
        buffer[: len(data)] = data
        return len(data)

    def hexdigest(self) -> str:
        return self._hash.hexdigest()


def _check_manifest(manifest: object, source: Path) -> dict[str, dict]:
    if not isinstance(manifest, dict) or manifest.get("kind") != KIND:
        raise _not_export(source, "its manifest is not a KITE memory export")
    bundle, written = manifest.get("bundle"), manifest.get("memory_format")
    if (receipts.valid_count(bundle) and bundle > BUNDLE) or (
        receipts.valid_count(written) and written > PORTABLE_FORMAT
    ):
        raise StorageError(
            f"the export {source} was written by a newer version of KITE; upgrade KITE to import it"
        )
    files, policy = manifest.get("files"), manifest.get("policy")
    if (
        "policy" not in manifest
        or not receipts.valid_count(bundle)
        or bundle != BUNDLE
        or not receipts.valid_count(written)
        or not all(receipts.valid_count(manifest.get(key)) for key in ("notes", "tombstones"))
        or not valid_stamp(manifest.get("created"))
        or not _matches(_KITE_VERSION, manifest.get("kite"))
        or (policy is not None and not receipts.valid_digest(policy))
        or not isinstance(files, dict)
        or (NOTES_FILE in files) == (_LEGACY_NOTES in files)
    ):
        raise _not_export(source, "its manifest lacks fields an export has")
    for name, entry in files.items():
        if (
            not isinstance(entry, dict)
            or not receipts.valid_count(entry.get("bytes"))
            or not receipts.valid_digest(entry.get("sha256"))
        ):
            raise _not_export(source, f"its manifest entry for {name!r} is unreadable")
    return files


def _matches(form: re.Pattern[str], value: object) -> bool:
    return isinstance(value, str) and form.fullmatch(value) is not None


def _member_name(name: str) -> bool:
    return name in _LIMITS or name == _LEGACY_NOTES or LOG_NAME.fullmatch(name) is not None


def _limit(name: str) -> int:
    return _LIMITS.get(NOTES_FILE if name == _LEGACY_NOTES else name, _LOG_LIMIT)


def _not_export(source: Path, why: str) -> StorageError:
    return StorageError(f"{source} is not a KITE memory export: {why}")


def _export_policy(home: str | os.PathLike[str] | None) -> bytes | None:
    path = policy_path(home)
    try:
        status = os.stat(path)
        if not stat.S_ISREG(status.st_mode) or status.st_size > _LIMITS[POLICY_FILE]:
            raise StorageError(f"{path} is not a policy file an export can hold")
        data = path.read_bytes()
    except FileNotFoundError:
        data = None
    except OSError as error:
        raise StorageError(f"cannot read the policy file {path}: {error}") from error
    return data


def policy_difference(
    manifest: dict, files: dict[str, bytes], here: str | None, rules: Policy
) -> tuple[str | None, bool]:
    """Describe policy differences and whether the exported override resolves them."""
    there = manifest["policy"]
    if there is not None and there == here:
        return None, False
    if here is None:
        return (
            "this folder's policy has errors, so the rules its notes would be read under are "
            "not known; kite policy check lists them",
            False,
        )
    if there is None:
        return "the policy of the KITE folder it was exported from had errors", False
    if POLICY_FILE not in files:
        return (
            f"it carries no policy.json, so its notes were read under the default rules of "
            f"KITE {manifest['kite']}, and this folder's rules differ from them",
            False,
        )
    try:
        carried, errors = policy_from_override(json.loads(files[POLICY_FILE].decode("utf-8")))
    except (ValueError, RecursionError):
        carried, errors = rules, ("unreadable",)
    if errors:
        return "its policy.json has errors here", False
    if policy_fingerprint(carried) != there:
        return (
            "applying the exported policy.json to the installed defaults gives different rules. "
            "Copying policy.json cannot restore defaults from another version of KITE",
            False,
        )
    mine, theirs = rules.as_dict(), carried.as_dict()
    parts = [name for name, part in _POLICY_PARTS if part(mine) != part(theirs)]
    if not parts:
        return "its policy.json sets different rules", True
    named = parts[0] if len(parts) == 1 else f"{', '.join(parts[:-1])} and {parts[-1]}"
    return f"its policy.json sets other {named}", True


def new_file(target: str | os.PathLike[str]) -> Path:
    out = Path(target).expanduser().absolute()
    if not _platform.valid_name(out.name):
        raise StorageError(f"{out} is not an unambiguous Windows file name")
    try:
        occupied = out.exists() or (
            _platform.is_link_at(out) if _platform.windows() else out.is_symlink()
        )
    except OSError as error:
        raise StorageError(f"cannot check {out}: {error}") from error
    if occupied:
        raise StorageError(f"{out} already exists; choose a new file name")
    if not out.parent.is_dir():
        raise StorageError(f"the folder {out.parent} does not exist")
    return out


def publish(out: Path, data: bytes) -> None:
    """Write a new private export without replacing any existing file."""
    try:
        _create_new(out, data)
        fsync_directory(out.parent)
    except OSError as error:
        raise StorageError(f"could not write {out}: {error}") from error


def _create_new(out: Path, data: bytes) -> None:
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    flags |= getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
    try:
        descriptor = _platform.open_file(out, flags, 0o600)
    except FileExistsError:
        raise StorageError(f"{out} already exists; choose a new file name") from None
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
    except BaseException:
        if _platform.windows():
            with suppress(OSError, StorageError):
                remove_file(out, follow=True)
        else:
            out.unlink(missing_ok=True)
        raise
