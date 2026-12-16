"""Opening Claude Code from a Codex conversation, with the continue command waiting."""

from __future__ import annotations

import json
from urllib.parse import quote

import pytest

from memoket_kite.cli import main
from memoket_kite.handoff import HandoffError, to_claude
from memoket_kite.handoff import codex as links

THREAD = "7a7a7a7a-0000-4000-8000-000000000004"
PROMPT = "%2Fkite%20continue%207a7a7a7a-0000-4000-8000-000000000004"


def thread(cwd: str, **fields: object) -> dict:
    base = {"id": THREAD, "cwd": cwd, "updatedAt": 1, "name": "Fictional port", "preview": ""}
    return base | {"turns": []} | fields


def opened_with(*answers: bool):
    urls: list[str] = []

    def opener(url: str) -> bool:
        urls.append(url)
        return answers[len(urls) - 1]

    return urls, opener


def test_the_desktop_app_opens_with_the_continue_command_waiting(codex, project, monkeypatch):
    monkeypatch.setattr(links, "claude_desktop", lambda: True)
    codex.serve(threads=[thread(str(project))])
    urls, opener = opened_with(True)
    result = to_claude(THREAD, opener=opener)
    assert urls == [f"claude://code/new?q={PROMPT}"]
    assert result | {"url": ""} == {
        "thread": THREAD,
        "title": "Fictional port",
        "opened": True,
        "via": "desktop",
        "url": "",
    }
    assert codex.methods() == ["initialize", "thread/read"]
    (read,) = [params for method, params in codex.requests() if method == "thread/read"]
    assert read == {"threadId": THREAD, "includeTurns": False}


def test_the_terminal_link_is_tried_when_the_desktop_app_does_not_open(codex, project, monkeypatch):
    monkeypatch.setattr(links, "claude_desktop", lambda: True)
    codex.serve(threads=[thread(str(project / "sub dir"))])
    urls, opener = opened_with(False, True)
    result = to_claude(THREAD, opener=opener)
    folder = quote(str(project / "sub dir"))
    assert urls[1] == f"claude-cli://open?cwd={folder}&q={PROMPT}"
    assert (result["via"], result["opened"]) == ("cli", True)


@pytest.mark.parametrize(
    "cwd",
    [
        "relative/folder",
        "/tmp/../etc",
        "/tmp/bad\u202efolder",
        "/tmp/blank\u2800folder",
        "/tmp/filler\u3164folder",
        "/tmp/joiner\u034ffolder",
        None,
    ],
)
def test_a_folder_claude_code_would_refuse_is_left_out_of_the_terminal_link(cwd):
    assert links.claude_url(THREAD, cwd, "cli") == f"claude-cli://open?q={PROMPT}"


def test_a_folder_with_an_emoji_variation_keeps_its_place_in_the_terminal_link(tmp_path):
    folder = str(tmp_path / "notes")
    url = links.claude_url(THREAD, folder + " \u2764\ufe0f", "cli")
    assert url.startswith(f"claude-cli://open?cwd={quote(folder)}%20%E2%9D%A4%EF%B8%8F&")


def test_nothing_opens_and_nothing_is_recorded_with_no_open(codex, project, kite_home, capsys):
    codex.serve(threads=[thread(str(project))])
    code = main(["handoff", "to-claude", THREAD, "--via", "cli", "--no-open", "--json"])
    out, _ = capsys.readouterr()
    assert code == 0
    assert json.loads(out)["url"] == f"claude-cli://open?cwd={quote(str(project))}&q={PROMPT}"
    assert json.loads(out)["opened"] is False
    assert not (kite_home / "handoffs.jsonl").exists()


def test_a_link_that_opens_nowhere_is_a_fixed_error(codex, project, monkeypatch):
    monkeypatch.setattr(links, "claude_desktop", lambda: False)
    codex.serve(threads=[thread(str(project))])
    urls, opener = opened_with(False)
    with pytest.raises(HandoffError, match="^Claude Code did not open. Install Claude Code"):
        to_claude(THREAD, opener=opener)
    assert len(urls) == 1 and urls[0].startswith("claude-cli://")


def test_an_invalid_or_unknown_thread_is_refused_before_anything_opens(codex, project, capsys):
    urls, opener = opened_with(True)
    with pytest.raises(HandoffError, match="did not find this session"):
        to_claude("not-a-thread", opener=opener)
    assert codex.methods() == []
    code = main(["handoff", "to-claude", THREAD, "--no-open"])
    _, err = capsys.readouterr()
    assert (code, err) == (
        1,
        "kite: Codex did not find this session. Check the conversation and try again.\n",
    )
    assert urls == []
