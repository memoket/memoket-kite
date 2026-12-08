"""Both directions against the real Codex app server, in a made-up home. Opt in: KITE_TEST_CODEX=1.

Codex is found as `kite` finds it ($KITE_CODEX, PATH, then the Codex app). HOME, CODEX_HOME,
CLAUDE_CONFIG_DIR and KITE_HOME all point into the test's temporary folder, nothing is opened,
and no turn is started, so no model is called.
"""

from __future__ import annotations

import io
import json
import os
import sys
from pathlib import Path

import pytest

from memoket_kite.cli import main
from memoket_kite.governance.conformance import generated_key
from memoket_kite.handoff.crossing import MASK

pytestmark = pytest.mark.skipif(
    not os.environ.get("KITE_TEST_CODEX"), reason="set KITE_TEST_CODEX=1 to run the real Codex"
)

SESSION = "5e55e55e-0000-4000-8000-0000000000c0"
KEY = generated_key("github", "real-codex#0")


def row(session: str, cwd: Path, role: str, content: object, second: int) -> str:
    return json.dumps(
        {
            "type": role,
            "uuid": f"{session[:8]}-{second}",
            "sessionId": session,
            "cwd": str(cwd),
            "timestamp": f"2026-12-06T20:00:{second:02d}Z",
            "message": {"role": role, "content": content},
        }
    )


def kite(*arguments: str, capsys) -> dict | list:
    code = main(["handoff", *arguments, "--json"])
    out, err = capsys.readouterr()
    assert code == 0, err
    return json.loads(out)


def test_a_claude_code_session_goes_to_codex_and_comes_back_masked(tmp_path, monkeypatch, capsys):
    home, project = tmp_path / "home", tmp_path / "project"
    project.mkdir()
    for variable, path in (
        ("HOME", home),
        ("CODEX_HOME", tmp_path / "codex"),
        ("CLAUDE_CONFIG_DIR", home / ".claude"),
        ("KITE_HOME", tmp_path / "kite"),
    ):
        path.mkdir(parents=True, exist_ok=True)
        monkeypatch.setenv(variable, str(path))
    monkeypatch.chdir(project)
    folder = home / ".claude" / "projects" / str(project).replace("/", "-")
    folder.mkdir(parents=True)
    transcript = folder / f"{SESSION}.jsonl"
    call = {"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "cat .env"}}
    output = {"type": "tool_result", "tool_use_id": "t1", "content": f"GITHUB_TOKEN={KEY}"}
    transcript.write_text(
        "\n".join(
            [
                row(SESSION, project, "user", "Fictional: wire the release script.", 0),
                row(SESSION, project, "assistant", [call], 1),
                row(SESSION, project, "user", [output], 2),
                row(
                    SESSION, project, "assistant", [{"type": "text", "text": "Fictional: done."}], 3
                ),
            ]
        )
        + "\n",
        "utf-8",
    )

    checked = kite("to-codex", "--transcript", str(transcript), "--check", capsys=capsys)
    assert (checked["to"], checked["secrets"]) == ("OpenAI", 1)
    assert not (tmp_path / "kite" / "handoffs.jsonl").exists()
    monkeypatch.setattr(sys, "stdin", io.StringIO("[]"))
    prepared = kite("to-codex", "--transcript", str(transcript), "--prepare", capsys=capsys)
    assert prepared["crossing"] == checked
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps(prepared)))
    sent = kite("execute", "--no-open", capsys=capsys)
    assert sent["opened"] is False and sent["crossing"] == checked
    again = kite("to-codex", "--transcript", str(transcript), "--yes", "--no-open", capsys=capsys)
    assert again["thread"] == sent["thread"]

    listed = kite("codex-threads", capsys=capsys)
    assert [thread["id"] for thread in listed] == [sent["thread"]]
    assert set(listed[0]) == {"id", "title", "updatedAt"}

    with transcript.open("a", encoding="utf-8") as file:
        file.write(row(SESSION, project, "user", "Fictional: now add a changelog entry.", 4) + "\n")
        file.write(row(SESSION, project, "assistant", "Fictional: changelog updated.", 5) + "\n")
    grown = kite("to-codex", "--transcript", str(transcript), "--yes", "--no-open", capsys=capsys)
    assert grown["thread"] == sent["thread"]

    crossing = kite("from-codex", sent["thread"], "--check", capsys=capsys)
    prepared = kite(
        "from-codex", sent["thread"], "--prepare", "--destination", SESSION, capsys=capsys
    )
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps(prepared)))
    packet = kite("execute", "--no-open", capsys=capsys)
    assert packet == prepared["packet"] | {"crossing": prepared["crossing"]}
    assert packet["crossing"] == crossing
    assert "User: Fictional: wire the release script." in packet["text"]
    assert "Codex: Fictional: changelog updated." in packet["text"]
    assert packet["tools"] == [{"name": "Bash", "input": "command: cat .env"}]
    assert "[tool]" not in packet["text"]
    assert KEY not in packet["text"] and MASK not in packet["text"]  # tool output stays behind
    assert packet["crossing"]["to"] == "Anthropic"
    receipts = (tmp_path / "kite" / "handoffs.jsonl").read_text("utf-8").splitlines()
    outcomes = [(json.loads(line)["direction"], json.loads(line)["outcome"]) for line in receipts]
    assert outcomes == [
        ("to-codex", "imported"),
        ("to-codex", "reopened"),
        ("to-codex", "imported"),
        ("from-codex", "exported"),
    ]
