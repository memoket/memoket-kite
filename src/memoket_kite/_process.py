"""Find host executables and prepare commands for Windows and POSIX."""

from __future__ import annotations

import errno
import os
import shutil
import sys
from collections.abc import Mapping, Sequence

from memoket_kite import _platform


def which(name: str, environ: Mapping[str, str] | None = None) -> str | None:
    """Find a program without adding the working directory on Windows."""
    if not _platform.windows():
        return (
            shutil.which(name) if environ is None else shutil.which(name, path=environ.get("PATH"))
        )
    environ = os.environ if environ is None else environ
    extensions = [ext.lower() for ext in environ.get("PATHEXT", ".COM;.EXE;.BAT;.CMD").split(";")]
    extensions = [".exe", *(ext for ext in extensions if ext in (".com", ".bat", ".cmd"))]
    if os.path.splitext(name)[1].lower() in extensions:
        extensions = [""]
    for folder in environ.get("PATH", "").split(os.pathsep):
        folder = folder.strip().strip('"')
        if not os.path.isabs(folder) or (os.name == "nt" and not os.path.splitdrive(folder)[0]):
            continue
        for ext in extensions:
            candidate = os.path.join(folder, name + ext)
            if os.path.isfile(candidate):
                return candidate
    return None


def kite_program() -> str | None:
    """The console script for this Python, then an executable from PATH."""
    if not _platform.windows():
        beside = os.path.join(os.path.dirname(sys.executable), "kite")
        return beside if os.path.isfile(beside) else which("kite")
    import sysconfig

    folders = [os.path.dirname(sys.executable), sysconfig.get_path("scripts")]
    if "nt_user" in sysconfig.get_scheme_names():
        folders.append(sysconfig.get_path("scripts", "nt_user"))
    for folder in folders:
        if folder and os.path.isabs(folder):
            candidate = os.path.join(folder, "kite.exe")
            if os.path.isfile(candidate):
                return candidate
    return which("kite.exe") or which("kite")


def batch_command(words: Sequence[str]) -> tuple[str, str, dict[str, str]]:
    """Quote a batch command using one child variable per argument."""
    shell = os.environ.get("COMSPEC") or os.path.join(
        os.environ.get("SystemRoot", r"C:\Windows"), "System32", "cmd.exe"
    )
    variables = {}
    params = []
    for index, word in enumerate(words):
        if any(ch in word for ch in "\r\n\0"):
            raise ValueError("a batch command cannot pass a newline or NUL")
        if index == 0 and '"' in word:
            raise ValueError("a program path cannot contain a double quote")
        if not word:
            params.append('""')
            continue
        key = f"_KITE_ARG_{index}"
        # A pair of quotes leaves cmd inside quotes and gives the host's C runtime one
        # literal quote. Double the backslashes before each pair and the closing quote.
        variables[key] = '""'.join(
            part + "\\" * (len(part) - len(part.rstrip("\\"))) for part in word.split('"')
        )
        params.append(f'"%{key}%"')
    return shell, f'/d /v:off /s /c "{" ".join(params)}"', variables


def launch(arguments: Sequence[str]) -> tuple[Sequence[str] | str, dict[str, str] | None]:
    """Prepare a command and optional environment for subprocess."""
    if not _platform.windows():
        return arguments, None
    import ntpath

    words = list(arguments)
    if not ntpath.dirname(words[0]):
        found = which(words[0])
        if not found:
            raise FileNotFoundError(errno.ENOENT, "not found on PATH", words[0])
        words[0] = found
    if not words[0].lower().endswith((".cmd", ".bat")):
        return words, None
    shell, params, variables = batch_command(words)
    return f'"{shell}" {params}', {**os.environ, **variables}


def host_output() -> dict[str, str]:
    """Decode Windows host output as UTF-8."""
    return {"encoding": "utf-8", "errors": "replace"} if _platform.windows() else {}
