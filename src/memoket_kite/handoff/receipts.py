"""One line per handoff in `$KITE_HOME/handoffs.jsonl`: ids, counts and the outcome, no text."""

from __future__ import annotations

import os
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

from memoket_kite import _platform
from memoket_kite._durable import fsync_directory
from memoket_kite.agent.storage import receipt_log
from memoket_kite.governance.policy import default_policy, kite_home
from memoket_kite.handoff.provider import receipt_name
from memoket_kite.handoff.server import KITE_FOLDER, HandoffError

SOURCES = {"to-codex": "claude-code", "from-codex": "codex"}
# Printed beside a finished import whose receipt could not be written; the thread still opens.
NOT_RECORDED = (
    "The handoff went through, but KITE could not write its receipt. "
    "Check KITE_HOME and the folder's permissions."
)


def receipts_path(home: str | os.PathLike[str] | None = None) -> Path:
    return kite_home(home) / "handoffs.jsonl"


def record(
    path: Path, direction: str, ids: dict[str, str | None], crossing: dict, outcome: str
) -> None:
    """Append with the memory receipts' writer: whole lines, flushed before this returns.

    Concurrent processes serialize incomplete-line recovery with the append.
    A provider named by its endpoint's host is kept as a plain "Model provider".
    """
    at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    to = receipt_name(crossing["to"])
    classes: Counter[str] = Counter()
    for name, count in crossing["classes"].items():
        classes[name if name in default_policy().classes else "custom"] += count
    line = (
        {"at": at, "direction": direction, "from": SOURCES[direction], "to": to}
        | {name: value for name, value in ids.items() if value}
        | {"secrets": crossing["secrets"], "classes": dict(classes), "outcome": outcome}
    )
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    receipt_log.append_record(path, line)


def ensure_writable(path: Path) -> None:
    """Refuse before anything crosses when the receipt of a handoff could not be written.

    The log is opened for appending as its writer opens it, which creates it if needed.
    """
    try:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        created = not path.exists()
        flags = os.O_WRONLY | os.O_CREAT | os.O_APPEND | getattr(os, "O_BINARY", 0)
        os.close(_platform.open_file(path, flags, 0o600))
        if created:
            # The writer flushes the folder only for a log it creates itself.
            fsync_directory(path.parent)
    except OSError:
        raise HandoffError(KITE_FOLDER) from None
