"""Shared source spans for Claude Code tool masking and Python note recognition."""

import json
from pathlib import Path

from memoket_kite.governance.secrets import note_secret_spans

FIXTURE = Path(__file__).resolve().parents[2] / "plugins/kite/hooks/fixtures/tool-secrets.ts"


def test_tool_masking_cases_match_python_secret_spans():
    source = FIXTURE.read_text("utf-8")
    cases = json.loads(source.split("} = ", 1)[1])
    for before, parts, after, *_ in cases["mask"]:
        value = "".join(parts)
        text = before + value + after
        spans = note_secret_spans(text)
        assert [(start, end) for start, end, _ in spans] == [(len(before), len(before + value))]
    for text in cases["keep"]:
        assert note_secret_spans(text) == [], text
