"""Both plugins show a `kite handoff` failure only when its line matches one they list exactly."""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from memoket_kite.handoff import server
from memoket_kite.handoff.server import (
    CHANGED,
    CLAUDE_NOT_OPENED,
    CODEX_NOT_OPENED,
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
# What the commands each plugin runs can print: to-codex, from-codex, execute, codex-threads
# and open for the Claude Code pane; to-claude for the Codex pane.
CLAUDE_CODE_PANE = {
    CHANGED,
    NO_ANSWER,
    TIMEOUT,
    NOT_FOUND,
    DIVERGED,
    GONE,
    NOT_INSTALLED,
    INCOMPLETE,
    CODEX_NOT_OPENED,
    KITE_FOLDER,
}
CODEX_PANE = {CLAUDE_NOT_OPENED, NOT_FOUND, NOT_INSTALLED, TIMEOUT, NO_ANSWER}


def listed(path: Path) -> set[str]:
    """The `ERRORS` array of a plugin source file, with its named constants resolved."""
    text = path.read_text("utf-8")
    found = re.search(r"\bconst ERRORS = \[(.*?)\]", text, re.DOTALL)
    assert found, f"no ERRORS list in {path.name}"
    constants = dict(re.findall(r"\bconst ([A-Z][A-Z0-9_]*) = '([^']*)'", text))
    items = re.findall(r"'([^']*)'|\"([^\"]*)\"|\b([A-Z][A-Z0-9_]*)\b", found[1])
    return {single or double or constants[name] for single, double, name in items}


@pytest.mark.parametrize(
    "source,expected",
    [
        ("plugins/kite/hooks/handoff.ts", CLAUDE_CODE_PANE),
        ("plugins/kite-codex/src/claude.ts", CODEX_PANE),
    ],
)
def test_each_plugin_lists_exactly_the_fixed_lines_its_commands_can_print(source, expected):
    assert listed(ROOT / source) == expected


def test_every_fixed_handoff_line_is_shown_by_a_plugin():
    fixed = {
        value for name, value in vars(server).items() if name.isupper() and isinstance(value, str)
    }
    assert CLAUDE_CODE_PANE | CODEX_PANE == fixed
