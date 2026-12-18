"""Memory diagnostics, with commands quoted for the local shell."""

from __future__ import annotations

import os
import re
import shlex
from collections.abc import Mapping, Sequence
from pathlib import Path

from memoket_kite import _platform

PRIVATE_STORE_UNAVAILABLE = "Could not save private entries. KITE did not call the model provider."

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


def repair_hint(path: Path, home: Path, kept: bool) -> str:
    if kept:
        return f"To restore its newest good snapshot, run: {repair_command(path, home)}"
    return (
        "KITE has no snapshot of it; restore it from a backup, "
        "or from an export with kite memory import --replace"
    )


def missing_memory(path: Path, home: Path) -> str:
    return (
        f"the memory file {path} is missing, but its snapshots remain. "
        f"To restore the newest, run: {repair_command(path, home)}"
    )


def pending_message(path: Path, home: Path, directory: Path, record: Mapping[str, object]) -> str:
    source = [str(record["source"])]
    options = ["--replace"] if record["replaces"] else []
    if record["accepted_policy"] is not None:
        options.append("--accept-policy")
    target = ["--memory", str(path), "--home", str(home)]
    finish = command_line(["kite", "memory", "import", *options, *source, *target])
    message = (
        f"an import into {path} was cut short, so KITE writes nothing to it until the "
        f"import is finished or undone. To finish it, run: {finish}"
    )
    if record["rollback"] is None:
        return f"{message}. To keep the memory as it is now, run: {repair_command(path, home)}"
    rollback = str(directory / str(record["rollback"]))
    back = command_line(["kite", "memory", "import", "--replace", rollback, *target])
    return f"{message}. To go back to the memory it replaced, run: {back}"


def policy_refusal(
    origin: Path, difference: str, can_copy: bool, folder: Path, policy_file: str
) -> str:
    """Explain how to resolve the policy mismatch."""
    carry = (
        f" To carry its rules instead, extract them into an empty folder with "
        f"{command_line(['tar', '-xzf', str(origin), policy_file])}, check them with "
        "kite policy check --home FOLDER, "
        f"copy the file into {folder} and import again."
        if can_copy
        else ""
    )
    return (
        f"the export {origin} was made under other policy rules than the KITE folder "
        f"{folder}: {difference}. Agents would read its notes under this folder's rules, so a "
        "note its rules held could be shared, and nothing was changed. Review the rules with "
        f"{command_line(['kite', 'policy', 'show', '--home', str(folder)])}. To read its notes "
        f"under this folder's rules, run the import again with --accept-policy.{carry}"
    )
