"""Fictional transcripts, threads and command results shared by handoff tests."""

import json
from pathlib import Path

from memoket_kite.cli import main
from memoket_kite.governance.conformance import generated_key

SESSION = "5e55e55e-0000-4000-8000-000000000001"
OTHER = "5e55e55e-0000-4000-8000-000000000002"
THREAD = "7a7a7a7a-0000-4000-8000-000000000003"
KEY = generated_key("github", "to-codex#0")


def write_session(folder: Path, session: str = SESSION) -> Path:
    """A fictional Claude Code session: a health word, a tool call, and a key in tool output."""
    rows = [
        ("user", "Fictional: wire the release script. My dentist moved to Tuesday."),
        (
            "assistant",
            [
                {"type": "thinking", "thinking": "Fictional private reasoning about a therapist"},
                {"type": "text", "text": "Fictional: reading the env file."},
                {"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "cat .env"}},
            ],
        ),
        ("user", [{"type": "tool_result", "tool_use_id": "t1", "content": f"GITHUB_TOKEN={KEY}"}]),
    ]
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"{session}.jsonl"
    lines = [
        json.dumps({"type": role, "sessionId": session, "message": {"role": role, "content": body}})
        for role, body in rows
    ]
    path.write_text("\n".join([*lines, json.dumps({"type": "custom-title"})]) + "\n", "utf-8")
    return path


def found(*paths: Path) -> list[dict]:
    return [{"path": str(path), "cwd": "/project", "title": "Release script"} for path in paths]


def run(*arguments: str, capsys) -> tuple[int, str, str]:
    code = main(["handoff", *arguments])
    out, err = capsys.readouterr()
    return code, out, err


def user(text: str) -> dict:
    return {"type": "userMessage", "content": [{"type": "text", "text": text}]}


def agent(text: str) -> dict:
    return {"type": "agentMessage", "text": text}


def turn(number: int, *items: dict) -> dict:
    return {
        "id": f"turn-{number}",
        "items": [{"id": f"item-{i + 1}"} | item for i, item in enumerate(items)],
    }


def thread(cwd: str, *turns: dict, **fields: object) -> dict:
    return (
        {"id": THREAD, "cwd": cwd, "updatedAt": 1_796_600_000, "name": None, "preview": ""}
        | {"turns": list(turns)}
        | fields
    )
