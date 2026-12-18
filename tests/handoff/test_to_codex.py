"""kite handoff to-codex: one Claude Code session imported by Codex, checked and receipted."""

from __future__ import annotations

import io
import json
import os
import sys
import time
from pathlib import Path

import pytest

from memoket_kite._platform import access_problem
from memoket_kite.cli import main
from memoket_kite.errors import StorageError
from memoket_kite.governance.conformance import generated_key
from memoket_kite.governance.policy import default_policy
from memoket_kite.handoff import HandoffError, check_to_codex, to_codex
from memoket_kite.handoff import codex as handoff_codex
from memoket_kite.handoff import server as handoff_server
from memoket_kite.handoff.crossing import MASK
from memoket_kite.handoff.receipts import NOT_RECORDED
from memoket_kite.handoff.server import CHANGED, DIVERGED, GONE, KITE_FOLDER, NO_ANSWER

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


@pytest.fixture
def transcript(tmp_path) -> Path:
    return write_session(tmp_path / "home/.claude/projects/-project")


def found(*paths: Path) -> list[dict]:
    return [{"path": str(path), "cwd": "/project", "title": "Release script"} for path in paths]


def run(*arguments: str, capsys) -> tuple[int, str, str]:
    code = main(["handoff", *arguments])
    out, err = capsys.readouterr()
    return code, out, err


def handoffs(kite_home: Path) -> list[dict]:
    lines = (kite_home / "handoffs.jsonl").read_text("utf-8").splitlines()
    return [json.loads(line) for line in lines]


def test_only_the_given_session_is_imported_and_its_thread_opens_with_continue(
    codex, kite_home, transcript
):
    other = write_session(transcript.parent, OTHER)
    codex.serve(sessions=found(other, transcript), target=THREAD)
    opened: list[str] = []
    result = to_codex(
        transcript,
        policy=default_policy(),
        receipts=kite_home / "handoffs.jsonl",
        confirm=lambda summary: True,
        opener=lambda url: opened.append(url) or True,
    )
    assert opened == [f"codex://threads/{THREAD}?prompt=Continue"]
    assert (result["thread"], result["title"], result["opened"]) == (
        THREAD,
        "Fictional: wire the release script. My dentist moved to Tuesday.",
        True,
    )
    (imported,) = [params for method, params in codex.requests() if method.endswith("/import")]
    assert imported["migrationItems"][0]["details"] == {"sessions": found(transcript)}
    assert "externalAgentConfig/detect" in codex.methods()


def test_the_json_result_carries_the_crossing_and_the_receipt_only_ids_and_counts(
    codex, kite_home, transcript, capsys
):
    codex.serve(sessions=found(transcript), target=THREAD)
    code, out, _ = run(
        "to-codex", "--transcript", str(transcript), "--yes", "--json", "--no-open", capsys=capsys
    )
    assert code == 0
    assert json.loads(out) == {
        "thread": THREAD,
        "title": "Fictional: wire the release script. My dentist moved to Tuesday.",
        "opened": False,
        "recorded": True,
        "crossing": {
            "to": "OpenAI",
            "secrets": 1,
            "classes": {"health": 1},
            "items": [
                {"class": "secret", "label": f"ghp_{MASK}"},
                {"class": "health", "label": "dentist"},
            ],
        },
    }
    (receipt,) = handoffs(kite_home)
    assert receipt == {
        "at": receipt["at"],
        "direction": "to-codex",
        "from": "claude-code",
        "to": "OpenAI",
        "session": SESSION,
        "thread": THREAD,
        "secrets": 1,
        "classes": {"health": 1},
        "outcome": "imported",
    }
    written = (kite_home / "handoffs.jsonl").read_text("utf-8")
    assert not any(text in written for text in ("Fictional", "Release", "dentist", KEY[:8]))


def test_handoff_check_warns_and_uses_defaults_for_an_invalid_policy(
    codex, kite_home, transcript, capsys
):
    codex.serve(sessions=found(transcript), target=THREAD)
    kite_home.mkdir(exist_ok=True)
    (kite_home / "policy.json").write_text("[]", encoding="utf-8")
    code, out, err = run(
        "to-codex", "--transcript", str(transcript), "--check", "--json", capsys=capsys
    )
    assert code == 0 and json.loads(out) == check_to_codex(transcript, policy=default_policy())
    assert err == "kite: The handoff policy could not be loaded. Run kite policy check.\n"
    assert not (kite_home / "handoffs.jsonl").exists()


def test_check_counts_what_the_person_typed_without_importing_or_writing_a_receipt(
    codex, kite_home, transcript, capsys
):
    codex.serve(sessions=found(transcript), target=THREAD)
    code, out, _ = run(
        "to-codex", "--transcript", str(transcript), "--check", "--json", capsys=capsys
    )
    # "dentist" is in the person's own first message, not in anything a tool brought in.
    assert (code, json.loads(out)) == (
        0,
        {
            "to": "OpenAI",
            "secrets": 1,
            "classes": {"health": 1},
            "items": [
                {"class": "secret", "label": f"ghp_{MASK}"},
                {"class": "health", "label": "dentist"},
            ],
        },
    )
    assert json.loads(out) == check_to_codex(transcript, policy=default_policy())
    code, out, _ = run("to-codex", "--transcript", str(transcript), "--check", capsys=capsys)
    assert (code, out.splitlines()) == (
        0,
        [
            "Goes to OpenAI with this conversation:",
            f"  secrets (1): ghp_{MASK}",
            "  health: dentist",
        ],
    )
    assert "externalAgentConfig/import" not in codex.methods() and not kite_home.exists()


def test_check_and_yes_are_not_given_together(codex, transcript, capsys):
    with pytest.raises(SystemExit) as refused:
        run("to-codex", "--transcript", str(transcript), "--check", "--yes", capsys=capsys)
    assert refused.value.code == 2 and codex.methods() == []


def test_open_brings_codex_to_the_thread_again_with_the_same_link(monkeypatch, capsys):
    opened: list[str] = []
    monkeypatch.setattr(handoff_codex, "open_url", lambda url: opened.append(url) or True)
    code, out, _ = run("open", THREAD, "--json", capsys=capsys)
    assert (code, json.loads(out)) == (0, {"thread": THREAD, "opened": True})
    # An id is quoted into the link whole, so it can only name a thread.
    assert run("open", "../x?y", capsys=capsys)[0] == 0
    assert opened == [
        f"codex://threads/{THREAD}?prompt=Continue",
        "codex://threads/..%2Fx%3Fy?prompt=Continue",
    ]


def test_open_that_does_not_start_says_so_in_one_line(monkeypatch, capsys):
    monkeypatch.setattr(handoff_codex, "open_url", lambda url: False)
    code, out, err = run("open", THREAD, "--json", capsys=capsys)
    assert (code, out) == (1, "")
    assert err == "kite: Codex did not open. Open the conversation in Codex.\n"


def test_a_key_in_the_title_codex_gives_the_thread_is_shown_masked(
    codex, kite_home, transcript, capsys
):
    with transcript.open("a") as file:
        file.write(
            json.dumps({"type": "custom-title", "customTitle": f"Fictional: use {KEY}"}) + "\n"
        )
    named = [one | {"title": KEY[:12]} for one in found(transcript)]
    codex.serve(sessions=named, target=THREAD)
    code, out, _ = run(
        "to-codex", "--transcript", str(transcript), "--yes", "--json", "--no-open", capsys=capsys
    )
    assert (code, json.loads(out)["title"]) == (0, f"Fictional: use {MASK}")


def test_a_session_with_nothing_new_returns_to_the_thread_codex_made_before(
    codex, transcript, capsys
):
    earlier = {"itemType": "SESSIONS", "source": str(transcript), "target": THREAD, "title": "Old"}
    older = earlier | {"target": "7a7a7a7a-0000-4000-8000-000000000000"}
    histories = [
        {"completedAtMs": 1, "successes": [older]},
        {"completedAtMs": 2, "successes": [earlier]},
    ]
    codex.serve(
        sessions=[], histories=histories, threads=[{"id": THREAD, "modelProvider": "openai"}]
    )
    code, out, _ = run(
        "to-codex", "--transcript", str(transcript), "--yes", "--json", "--no-open", capsys=capsys
    )
    assert (code, json.loads(out)["thread"]) == (0, THREAD)
    assert "externalAgentConfig/import" not in codex.methods()
    assert handoffs(codex.state.parent / "kite-home")[-1]["outcome"] == "reopened"


def test_without_yes_the_summary_is_shown_and_no_stops_before_import(
    codex, kite_home, transcript, capsys, monkeypatch
):
    class Terminal(io.StringIO):
        def isatty(self) -> bool:
            return True

    monkeypatch.setattr("sys.stdin", Terminal("n\n"))
    code, out, err = run("to-codex", "--transcript", str(transcript), "--no-open", capsys=capsys)
    assert (code, out) == (1, "")
    assert err.splitlines() == [
        "Goes to OpenAI with this conversation:",
        f"  secrets (1): ghp_{MASK}",
        "  health: dentist",
        "Continue in Codex? [y/N] kite: Handoff cancelled.",
    ]
    assert "externalAgentConfig/import" not in codex.methods()
    assert [receipt["outcome"] for receipt in handoffs(kite_home)] == ["cancelled"]


def test_without_a_terminal_it_asks_for_yes_and_runs_nothing(
    codex, kite_home, transcript, capsys, monkeypatch
):
    monkeypatch.setattr("sys.stdin", io.StringIO("y\n"))
    code, _, err = run("to-codex", "--transcript", str(transcript), capsys=capsys)
    assert code == 1 and err.endswith(
        "kite: cannot ask without a terminal; run again with --yes to continue\n"
    )
    assert (
        "externalAgentConfig/import" not in codex.methods()
        and not (kite_home / "handoffs.jsonl").exists()
    )


@pytest.mark.parametrize(
    "state,message",
    [
        (
            {"sessions": []},
            "Codex did not find this session. Check the conversation and try again.",
        ),
        ({"import": "fail"}, "Codex did not answer. Try again."),
        ({"import": "skip"}, "Codex did not answer. Try again."),
    ],
)
def test_a_failed_import_is_explained_in_one_line_and_receipted(
    codex, kite_home, transcript, capsys, state, message
):
    codex.serve(**{"sessions": found(transcript), "target": THREAD} | state)
    code, out, err = run(
        "to-codex", "--transcript", str(transcript), "--yes", "--no-open", capsys=capsys
    )
    assert (code, out, err) == (1, "", f"kite: {message}\n")
    assert [(r["outcome"], "thread" in r) for r in handoffs(kite_home)] == [("failed", False)]


def test_an_import_codex_never_finishes_times_out(codex, kite_home, transcript):
    codex.serve(sessions=found(transcript), target=THREAD, **{"import": "hang"})
    with pytest.raises(HandoffError, match="Codex timed out"):
        to_codex(
            transcript,
            policy=default_policy(),
            receipts=kite_home / "handoffs.jsonl",
            confirm=lambda summary: True,
            open_thread=False,
            timeout=0.5,
        )


def test_without_codex_the_command_says_how_to_get_it(
    kite_home, project, transcript, capsys, monkeypatch
):
    monkeypatch.delenv("KITE_CODEX", raising=False)
    monkeypatch.setenv("PATH", str(project))
    monkeypatch.setattr(handoff_server, "APP_CODEX", project / "missing" / "codex")
    code, _, err = run(
        "to-codex", "--transcript", str(transcript), "--yes", "--no-open", capsys=capsys
    )
    assert code == 1
    assert err == "kite: Codex is not installed. Install the Codex app or CLI and try again.\n"


@pytest.mark.parametrize("asked", ["--yes", "--check"])
def test_a_missing_transcript_is_named_before_anything_else(
    codex, kite_home, project, capsys, asked
):
    code, _, err = run(
        "to-codex", "--transcript", str(project / "gone.jsonl"), asked, capsys=capsys
    )
    assert (code, err) == (1, "kite: cannot read the transcript file; check --transcript\n")
    assert codex.methods() == [] and not kite_home.exists()


def test_prepare_reports_a_change_when_the_session_file_is_gone(
    codex, kite_home, project, capsys, monkeypatch
):
    monkeypatch.setattr("sys.stdin", io.StringIO("[]"))
    code, _, err = run(
        "to-codex", "--transcript", str(project / "gone.jsonl"), "--prepare", capsys=capsys
    )
    assert (code, err) == (1, f"kite: {CHANGED}\n")


def earlier_import(transcript: Path, **thread: object) -> dict:
    """A Codex state where an earlier handoff of `transcript` made THREAD."""
    done = {"itemType": "SESSIONS", "source": str(transcript), "target": THREAD, "title": "Old"}
    threads = [{"id": THREAD, "modelProvider": "openai", **thread}] if thread else []
    return {
        "sessions": found(transcript),
        "target": THREAD,
        "histories": [{"completedAtMs": 1, "successes": [done]}],
        "threads": threads,
    }


def test_a_codex_thread_deleted_after_a_handoff_is_named_on_check_and_move(
    codex, kite_home, transcript, capsys
):
    codex.serve(**earlier_import(transcript))
    for asked in ("--check", "--yes"):
        code, out, err = run("to-codex", "--transcript", str(transcript), asked, capsys=capsys)
        assert (code, out, err) == (1, "", f"kite: {GONE}\n")
    # The check fails before anything is approved, so there is no handoff to receipt.
    assert not (kite_home / "handoffs.jsonl").exists()


def test_a_codex_thread_archived_after_a_handoff_is_named_when_codex_imports_nothing(
    codex, kite_home, transcript, capsys
):
    imported = {"id": "external-import-turn-1", "items": []}
    codex.serve(**earlier_import(transcript, turns=[imported]) | {"import": "skip"})
    code, out, err = run("to-codex", "--transcript", str(transcript), "--yes", capsys=capsys)
    assert (code, out, err) == (1, "", f"kite: {GONE}\n")
    assert [receipt["outcome"] for receipt in handoffs(kite_home)] == ["failed"]


@pytest.mark.parametrize(
    "turn,message",
    [("external-import-turn-3", None), ("external-import-turn-0", DIVERGED)],
)
def test_only_turns_numbered_as_the_importer_numbers_them_count_as_imported(
    codex, kite_home, transcript, capsys, turn, message
):
    codex.serve(**earlier_import(transcript, turns=[{"id": turn, "items": []}]))
    code, _, err = run(
        "to-codex", "--transcript", str(transcript), "--yes", "--no-open", capsys=capsys
    )
    assert (code, err) == ((1, f"kite: {message}\n") if message else (0, ""))


def test_a_slow_answer_to_the_question_still_leaves_the_import_its_full_time(
    codex, kite_home, transcript, monkeypatch
):
    codex.serve(sessions=found(transcript), target=THREAD)
    started = time.monotonic

    def answer_an_hour_later(summary: dict) -> bool:
        monkeypatch.setattr(time, "monotonic", lambda: started() + 3600)
        return True

    result = to_codex(
        transcript,
        policy=default_policy(),
        receipts=kite_home / "handoffs.jsonl",
        confirm=answer_an_hour_later,
        open_thread=False,
        timeout=10,
    )
    assert result["thread"] == THREAD
    assert [receipt["outcome"] for receipt in handoffs(kite_home)] == ["imported"]


@pytest.mark.parametrize("folder", ["relative", "file"])
def test_a_kite_folder_that_cannot_be_used_is_not_blamed_on_codex(
    tmp_path, monkeypatch, capsys, folder
):
    if folder == "relative":
        monkeypatch.setenv("KITE_HOME", "relative/kite")
    else:
        (tmp_path / "kite").write_text("", "utf-8")
        monkeypatch.setenv("KITE_HOME", str(tmp_path / "kite"))
    code, out, err = run("receipts", capsys=capsys)
    assert (code, out, err) == (1, "", f"kite: {KITE_FOLDER}\n")


def test_a_receipt_that_cannot_be_written_is_not_blamed_on_codex(
    codex, tmp_path, transcript, capsys, monkeypatch
):
    codex.serve(sessions=found(transcript), target=THREAD)
    (tmp_path / "kite").write_text("", "utf-8")
    monkeypatch.setenv("KITE_HOME", str(tmp_path / "kite"))
    code, _, err = run(
        "to-codex", "--transcript", str(transcript), "--yes", "--no-open", capsys=capsys
    )
    assert code == 1 and err.endswith(f"kite: {KITE_FOLDER}\n")
    assert NO_ANSWER not in err
    assert "externalAgentConfig/import" not in codex.methods()


def test_execute_reports_an_unwritable_receipt_folder_before_codex_imports(
    codex, tmp_path, transcript, capsys, monkeypatch
):
    codex.serve(sessions=found(transcript), target=THREAD)
    monkeypatch.setattr("sys.stdin", io.StringIO("[]"))
    code, prepared, _ = run(
        "to-codex", "--transcript", str(transcript), "--prepare", "--json", capsys=capsys
    )
    assert code == 0
    (tmp_path / "kite").write_text("", "utf-8")
    monkeypatch.setenv("KITE_HOME", str(tmp_path / "kite"))
    monkeypatch.setattr("sys.stdin", io.StringIO(prepared))
    code, out, err = run("execute", "--no-open", "--json", capsys=capsys)
    assert (code, out, err) == (1, "", f"kite: {KITE_FOLDER}\n")
    assert "externalAgentConfig/import" not in codex.methods()


@pytest.mark.parametrize("as_json", [True, False])
def test_an_import_whose_receipt_then_fails_still_gives_its_thread_and_names_the_receipt_apart(
    codex, kite_home, transcript, capsys, monkeypatch, as_json
):
    codex.serve(sessions=found(transcript), target=THREAD)
    write = handoff_codex.record

    def refuse_the_import_receipt(path, direction, ids, crossing, outcome):
        if outcome == "imported":
            raise StorageError("could not write the receipt: fictional full disk")
        write(path, direction, ids, crossing, outcome)

    monkeypatch.setattr(handoff_codex, "record", refuse_the_import_receipt)
    asked = ["--yes", "--no-open", *(["--json"] if as_json else [])]
    code, out, err = run("to-codex", "--transcript", str(transcript), *asked, capsys=capsys)
    assert (code, err) == (0, f"kite: {NOT_RECORDED}\n")
    if as_json:
        result = json.loads(out)
        assert (result["thread"], result["recorded"]) == (THREAD, False)
    else:
        assert out.splitlines()[-1] == f"open it: codex://threads/{THREAD}?prompt=Continue"
    assert "externalAgentConfig/import" in codex.methods()


def test_the_receipts_command_lists_handoffs_newest_last(codex, kite_home, transcript, capsys):
    codex.serve(sessions=found(transcript), target=THREAD)
    for _ in range(2):
        run("to-codex", "--transcript", str(transcript), "--yes", "--no-open", capsys=capsys)
    code, out, _ = run("receipts", "--last", "1", capsys=capsys)
    header, row = out.splitlines()
    assert code == 0 and header.split() == [
        "TIME",
        "DIRECTION",
        "ID",
        "SECRETS",
        "CLASSES",
        "OUTCOME",
    ]
    assert row.split()[1:] == ["to-codex", SESSION, "1", "health", "1", "imported"]
    code, out, _ = run("receipts", "--json", capsys=capsys)
    assert [json.loads(line)["outcome"] for line in out.splitlines()] == ["imported", "imported"]
    if sys.platform == "win32":
        assert access_problem(kite_home / "handoffs.jsonl") is None
    else:
        assert os.stat(kite_home / "handoffs.jsonl").st_mode & 0o777 == 0o600
