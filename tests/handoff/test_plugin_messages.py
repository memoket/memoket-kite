"""Claude Code displays only the fixed errors of handoff preparation and execution."""

from __future__ import annotations

import re
from pathlib import Path

from memoket_kite.handoff.server import (
    CHANGED,
    DIVERGED,
    GONE,
    INCOMPLETE,
    KITE_FOLDER,
    NO_ANSWER,
    NOT_FOUND,
    NOT_INSTALLED,
    TIMEOUT,
)

ROOT = Path(__file__).resolve().parents[2]
HANDOFF_ERRORS = {
    CHANGED,
    NO_ANSWER,
    TIMEOUT,
    NOT_FOUND,
    DIVERGED,
    GONE,
    NOT_INSTALLED,
    INCOMPLETE,
    KITE_FOLDER,
}


def test_claude_code_recognizes_only_prepare_and_execute_errors():
    path = ROOT / "plugins/kite/hooks/handoff.ts"
    text = path.read_text("utf-8")
    found = re.search(r"\bconst ERRORS = \[(.*?)\]", text, re.DOTALL)
    assert found, f"no ERRORS list in {path.name}"
    constants = dict(re.findall(r"\bconst ([A-Z][A-Z0-9_]*) = '([^']*)'", text))
    items = re.findall(r"'([^']*)'|\"([^\"]*)\"|\b([A-Z][A-Z0-9_]*)\b", found[1])
    assert {single or double or constants[name] for single, double, name in items} == HANDOFF_ERRORS
