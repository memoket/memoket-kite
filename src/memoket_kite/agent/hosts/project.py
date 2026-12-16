"""Bind the server to one project, shared by all worktrees of a repository."""

from __future__ import annotations

import hashlib
import os
import re
import subprocess
import unicodedata
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path

# ${workspaceFolder}, ${env:NAME}, ${COPILOT_SESSION_CWD} and the like, left as written.
PLACEHOLDER = re.compile(r"\$\{[^{}]*\}")


def _fold_name(name: str) -> str:
    return unicodedata.normalize("NFD", name).casefold()


def _same_entry(left: Path, right: Path) -> bool:
    if str(left) == str(right):
        return True
    if _fold_name(left.name) != _fold_name(right.name):
        return False
    try:
        return os.path.samestat(left.lstat(), right.lstat())
    except OSError:
        return False


def disk_spelling(path: Path) -> Path:
    """Use on-disk names where possible, preserving exact matches between hard links."""
    result = Path(path.anchor)
    parts = path.parts[1:] if path.anchor else path.parts
    for part in parts:
        try:
            names = os.listdir(result)
            if part not in names:
                # Case and Unicode aliases must also identify the same file.
                folded = _fold_name(part)
                for name in names:
                    if _fold_name(name) == folded and _same_entry(result / part, result / name):
                        part = name
                        break
        except OSError:
            # The path can still be usable without permission to list its parent.
            pass
        result /= part
    return result


def _project_id(root: Path) -> str:
    return hashlib.sha256(str(root).encode("utf-8")).hexdigest()[:12]


@dataclass(frozen=True)
class Project:
    root: Path
    ids: frozenset[str] = field(init=False, compare=False, repr=False)

    def __post_init__(self) -> None:
        # Notes and grants may use either spelling of this path.
        supplied = _project_id(self.root)
        object.__setattr__(self, "root", disk_spelling(self.root))
        object.__setattr__(self, "ids", frozenset((self.id, supplied)))

    @property
    def id(self) -> str:
        return _project_id(self.root)

    @property
    def name(self) -> str:
        return self.root.name


def is_placeholder(value: str | os.PathLike[str]) -> bool:
    """True for a project a host left unexpanded: empty, or exactly one ${...} expression."""
    text = os.fspath(value)
    return not text or PLACEHOLDER.fullmatch(text) is not None


def launch_directory(
    explicit: str | os.PathLike[str] | None,
    variable: str | None,
    environ: Mapping[str, str],
    cwd: Path,
) -> Path:
    """Use a host's launch variable only when registration explicitly names it."""
    for value in (explicit, environ.get(variable) if variable else None):
        # A host that does not expand ${...} passes the placeholder itself. A real folder may
        # still contain ${ in its name, so only a value that is nothing but one is set aside.
        if value is not None and not is_placeholder(value):
            return Path(value)
    return cwd


def find_project(directory: str | os.PathLike[str], home: Path | None = None) -> Project | None:
    """Bind to the nearest repository below home, or to the launch directory outside git."""
    home = (home or Path.home()).resolve()
    try:
        start = Path(directory).expanduser().resolve(strict=True)
    except (OSError, RuntimeError):
        return None
    if not start.is_dir() or not os.access(start, os.R_OK | os.X_OK):
        return None
    root = start
    for folder in (start, *start.parents):
        if _same_entry(folder, home):
            break
        marker = folder / ".git"
        if marker.is_dir():
            root = folder
            break
        if marker.is_file():
            root = _main_worktree(marker) or folder
            break
    return None if _same_entry(root, home) or root == Path(root.anchor) else Project(root)


def _main_worktree(marker: Path) -> Path | None:
    """Follow gitdir and commondir to the identity shared by all checkouts."""
    try:
        line = marker.read_text(encoding="utf-8").splitlines()[0]
        if not line.startswith("gitdir:"):
            return None
        common = (marker.parent / line.removeprefix("gitdir:").strip()).resolve()
        pointer = common / "commondir"
        if pointer.is_file():
            common = (common / pointer.read_text(encoding="utf-8").strip()).resolve()
        if common.name == ".git":
            return common.parent
        config = common / "config"
        if not config.is_file():
            return None
    except (OSError, UnicodeDecodeError, IndexError, RuntimeError):
        return None

    # An absorbed submodule records its checkout in core.worktree. Let Git decode the path.
    try:
        setting = subprocess.run(
            ["git", "config", "--file", config, "--null", "--get", "core.worktree"],
            capture_output=True,
        )
        if setting.returncode == 0:
            return (common / os.fsdecode(setting.stdout.removesuffix(b"\0"))).resolve()
    except (OSError, RuntimeError):
        pass
    return common
