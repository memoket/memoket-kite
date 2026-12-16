"""Quote memory commands for the host shell."""

from __future__ import annotations

import os
import re
import shlex
from collections.abc import Sequence

from memoket_kite import _platform

# PowerShell reads these four characters as single quotes too.
_POWERSHELL_QUOTES = "'\u2018\u2019\u201a\u201b"
_POWERSHELL_PLAIN = re.compile(r"[A-Za-z0-9_.:/\\-]+")


def repair_command(
    path: str | os.PathLike[str],
    home: str | os.PathLike[str] | None = None,
    *,
    windows: bool | None = None,
) -> str:
    """Build a repair command for the selected memory."""
    words = ["kite", "memory", "repair", "--memory", str(path)]
    if home is not None:
        words += ["--home", str(home)]
    return command_line(words, windows=windows)


def command_line(words: Sequence[str], *, windows: bool | None = None) -> str:
    """Quote a command for PowerShell on Windows or a POSIX shell elsewhere."""
    if windows is None:
        windows = _platform.windows()
    if windows:
        quoted = [_powershell(word) for word in words]
        if quoted and quoted[0] != words[0]:
            quoted[0] = f"& {quoted[0]}"
        return " ".join(quoted)
    return shlex.join(words)


def _powershell(word: str) -> str:
    """Quote shell metacharacters for PowerShell."""
    if _POWERSHELL_PLAIN.fullmatch(word):
        return word
    return powershell_literal(word)


def powershell_literal(word: str) -> str:
    """Quote a string for PowerShell even where it expects an expression."""
    for quote in _POWERSHELL_QUOTES:
        word = word.replace(quote, quote * 2)
    return f"'{word}'"
