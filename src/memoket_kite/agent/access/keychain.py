"""Keep secret values in the system keychain, scoped to one memory file."""

from __future__ import annotations

import base64
import hashlib
import re
import shutil
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path
from typing import TypeVar

from memoket_kite.agent.access import wincred
from memoket_kite.agent.storage.accounts.index import memory_ids
from memoket_kite.agent.storage.accounts.rows import validate_name
from memoket_kite.errors import ConfigurationError, StorageError

SERVICE = wincred.SERVICE
_T = TypeVar("_T")
_SECURITY = "/usr/bin/security"
_ENCODED = "kite-utf8:"
UNAVAILABLE = "the system keychain is unavailable. Use macOS, Windows or Linux with secret-tool."


class ItemNotFound(StorageError):
    """The keychain confirmed the item is absent."""


def backend(memory: Path, *, legacy: bool = False) -> Keychain:
    """Select the system keychain for this memory file."""
    if sys.platform == "darwin":
        tool = shutil.which(_SECURITY)
    elif sys.platform == "linux":
        tool = shutil.which("secret-tool")
    else:
        tool = None
    return Keychain(memory, tool, legacy=legacy, windows=sys.platform == "win32")


def _credential(operation: Callable[..., _T], account: str, *args: bytes) -> _T:
    try:
        return operation(account, *args)
    except OSError:
        raise StorageError(UNAVAILABLE) from None
    except ValueError as error:
        raise ConfigurationError(str(error)) from None


class Keychain:
    """Keep secret values out of command arguments and diagnostics."""

    def __init__(
        self, memory: Path, tool: str | None, *, legacy: bool = False, windows: bool = False
    ) -> None:
        current, supplied = memory_ids(memory)
        self._prefix = supplied if legacy else current
        self._tool = tool
        self._windows = windows

    def available(self) -> bool:
        return wincred.available() if self._windows else self._tool is not None

    def _account(self, name: str) -> str:
        prefix = self._prefix
        if match := re.fullmatch(r"@([0-9a-f]{32})\.(.+)", name):
            token, name = match.groups()
            prefix = "k" + hashlib.sha256(f"{prefix}/{token}".encode()).hexdigest()[:23]
        validate_name(name)
        if self._windows:
            # Windows folds case in credential targets. "~" cannot occur in a valid name.
            name = re.sub("[A-Z]", r"~\g<0>", name)
        return f"{prefix}/{name}"

    def _run(self, operation: str, *args: str, data: bytes = b"") -> bytes:
        if self._tool is None:
            raise StorageError(UNAVAILABLE)
        try:
            result = subprocess.run(
                [self._tool, *args],
                input=data,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE if operation == "read" else subprocess.DEVNULL,
                timeout=60,
            )
        except (OSError, subprocess.SubprocessError):
            raise StorageError(UNAVAILABLE) from None
        if result.returncode:
            if operation == "read" and (
                result.returncode == 44
                if self._tool == _SECURITY
                else result.returncode == 1 and not result.stderr and not result.stdout
            ):
                raise ItemNotFound("the secret is missing from the system keychain")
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
        if self._windows:
            _credential(wincred.put, account, data)
        elif self._tool == _SECURITY:
            # Input must fit one line. A tag distinguishes encoded values from literal hex.
            if not (value.isascii() and value.isprintable()) or value.startswith(_ENCODED):
                value = _ENCODED + base64.b64encode(data).decode("ascii")
            quoted = value.replace("\\", "\\\\").replace('"', '\\"')
            command = f'add-generic-password -s {SERVICE} -a {account} -w "{quoted}"\n'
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
        if self._windows:
            data = _credential(wincred.get, account)
            if data is None:
                raise ItemNotFound("the secret is missing from the system keychain")
        elif self._tool == _SECURITY:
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
        if self._windows:
            if not _credential(wincred.delete, account):
                raise ItemNotFound("the secret is missing from the system keychain")
        elif self._tool == _SECURITY:
            self._run("remove", "delete-generic-password", "-s", SERVICE, "-a", account)
        else:
            self._run("remove", "clear", "service", SERVICE, "account", account)
