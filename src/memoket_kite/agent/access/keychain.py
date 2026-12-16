"""Keep secret values in the system keychain, scoped to one memory file."""

from __future__ import annotations

import base64
import hashlib
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

from memoket_kite.agent.hosts.project import disk_spelling
from memoket_kite.errors import ConfigurationError, StorageError

SERVICE = "memoket-kite"
NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,95}")
_SECURITY = "/usr/bin/security"
_ENCODED = "kite-utf8:"
UNAVAILABLE = "the system keychain is unavailable. Use macOS or Linux with secret-tool."


class ItemNotFound(StorageError):
    """The keychain confirmed the item is absent."""


def validate_name(name: str) -> None:
    if not isinstance(name, str) or not NAME.fullmatch(name):
        raise ConfigurationError(
            "a secret name is 1 to 96 letters, digits, '.', '_' or '-', starting with a "
            "letter or digit"
        )


def memory_id(memory: Path) -> str:
    """Return a stable account prefix without exposing the memory path."""
    return memory_ids(memory)[0]


def memory_ids(memory: Path) -> tuple[str, str]:
    """Return account prefixes for the on-disk and supplied path spellings."""
    try:
        path = memory.resolve()
    except (OSError, RuntimeError):
        raise StorageError("cannot resolve the memory path for the system keychain") from None

    def prefix(path: Path) -> str:
        return hashlib.sha256(os.fsencode(path)).hexdigest()[:24]

    return prefix(disk_spelling(path)), prefix(path)


def backend(memory: Path, *, legacy: bool = False) -> Keychain:
    """Select the system keychain for this memory file."""
    if sys.platform == "darwin":
        tool = shutil.which(_SECURITY)
    elif sys.platform == "linux":
        tool = shutil.which("secret-tool")
    else:
        tool = None
    return Keychain(memory, tool, legacy=legacy)


class Keychain:
    """Keep secret values out of command arguments and diagnostics."""

    def __init__(self, memory: Path, tool: str | None, *, legacy: bool = False) -> None:
        current, supplied = memory_ids(memory)
        self._prefix = supplied if legacy else current
        self._tool = tool

    def available(self) -> bool:
        return self._tool is not None

    def _account(self, name: str) -> str:
        validate_name(name)
        return f"{self._prefix}/{name}"

    def _run(self, operation: str, *args: str, data: bytes = b"") -> bytes:
        if self._tool is None:
            raise StorageError(UNAVAILABLE)
        try:
            result = subprocess.run(
                [self._tool, *args],
                input=data,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                timeout=60,
            )
        except (OSError, subprocess.SubprocessError):
            raise StorageError(UNAVAILABLE) from None
        if result.returncode:
            # A failed lookup can mean either a missing item or a keychain error.
            raise StorageError(f"could not {operation} the secret. Check the system keychain.")
        return result.stdout

    def put(self, name: str, value: str) -> None:
        account = self._account(name)
        if not value or "\0" in value:
            raise ConfigurationError("a secret must be nonempty text without a null byte")
        try:
            data = value.encode("utf-8")
        except UnicodeError:
            raise ConfigurationError("a secret must be valid UTF-8 text") from None
        if self._tool == _SECURITY:
            # Input must fit one line. A tag distinguishes encoded values from literal hex.
            if not (value.isascii() and value.isprintable()) or value.startswith(_ENCODED):
                value = _ENCODED + base64.b64encode(data).decode("ascii")
            quoted = value.replace("\\", "\\\\").replace('"', '\\"')
            command = f'add-generic-password -U -s {SERVICE} -a {account} -w "{quoted}"\n'
            # The input buffer must also fit the terminator.
            if len(command) >= 4096:
                raise ConfigurationError("the secret is too long for the macOS keychain command")
            self._run("store", "-i", data=command.encode("ascii"))
        else:
            self._run(
                "store",
                "store",
                f"--label={SERVICE}",
                "service",
                SERVICE,
                "account",
                account,
                data=data,
            )

    def get(self, name: str) -> str:
        account = self._account(name)
        if self._tool == _SECURITY:
            data = self._run("read", "find-generic-password", "-s", SERVICE, "-a", account, "-w")
            data = data.removesuffix(b"\n")
        else:
            # Piped output has no added newline to strip.
            data = self._run("read", "lookup", "service", SERVICE, "account", account)
        try:
            value = data.decode("utf-8")
            if self._tool == _SECURITY and value.startswith(_ENCODED):
                return base64.b64decode(value[len(_ENCODED) :], validate=True).decode("utf-8")
            return value
        except ValueError:
            raise StorageError("the system keychain returned an unreadable value") from None

    def delete(self, name: str) -> None:
        account = self._account(name)
        if self._tool == _SECURITY:
            self._run("remove", "delete-generic-password", "-s", SERVICE, "-a", account)
        else:
            self._run("remove", "clear", "service", SERVICE, "account", account)
