"""Approval stays bound to one conversation, provider and revision."""

import io
import json
import os
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import pytest

from memoket_kite.agent.storage import receipt_log
from memoket_kite.cli import main
from memoket_kite.handoff.receipts import record
from memoket_kite.handoff.server import AppServer, HandoffError

from .test_from_codex import thread, turn, user
from .test_to_codex import SESSION, THREAD, found, write_session

CHANGED = "This conversation changed; press again"
GENERIC = "Codex did not answer. Try again."


def prepare(args, capsys, monkeypatch):
    monkeypatch.setattr(sys, "stdin", io.StringIO("[]"))
    assert main(["handoff", *args, "--prepare", "--json"]) == 0
    return json.loads(capsys.readouterr().out)


def execute(prepared, capsys, monkeypatch):
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps(prepared)))
    status = main(["handoff", "execute", "--no-open", "--json"])
    out, err = capsys.readouterr()
    return status, out, err


def test_approval_checks_the_transcript_stamp_before_import(codex, kite_home, capsys, monkeypatch):
    source = write_session(kite_home.parent / "source")
    codex.serve(sessions=found(source), target=THREAD)
    prepared = prepare(["to-codex", "--transcript", str(source)], capsys, monkeypatch)
    with source.open("a") as file:
        file.write("{}\n")
    assert execute(prepared, capsys, monkeypatch) == (1, "", f"kite: {CHANGED}\n")
    assert "externalAgentConfig/import" not in codex.methods()


def test_approval_checks_the_thread_provider_and_target(
    codex, project, kite_home, capsys, monkeypatch
):
    source = write_session(kite_home.parent / "source")
    history = [{"successes": [{"source": str(source), "target": THREAD}]}]
    state = dict(config={"model_provider": "ollama"}, histories=history)
    codex.serve(**state, threads=[thread(str(project), modelProvider="openai")])
    prepared = prepare(["to-codex", "--transcript", str(source)], capsys, monkeypatch)
    assert prepared["provider"] == prepared["crossing"]["to"] == "OpenAI"
    codex.serve(**state, threads=[thread(str(project), modelProvider="ollama")])
    assert execute(prepared, capsys, monkeypatch) == (1, "", f"kite: {CHANGED}\n")
    assert "externalAgentConfig/import" not in codex.methods()


def test_diverged_thread_stops_with_a_fixed_action(codex, project, kite_home, capsys):
    source = write_session(kite_home.parent / "source")
    codex.serve(
        histories=[{"successes": [{"source": str(source), "target": THREAD}]}],
        sessions=found(source),
        target=THREAD,
        threads=[
            thread(str(project), turn(1, user("A fictional native turn.")), modelProvider="openai")
        ],
    )
    assert main(["handoff", "to-codex", "--transcript", str(source), "--yes", "--no-open"]) == 1
    assert (
        capsys.readouterr().err
        == "kite: This conversation already continued in Codex. Open its Codex thread.\n"
    )
    assert "externalAgentConfig/import" not in codex.methods()


def test_export_uses_the_approved_packet_and_checks_the_last_item_id(
    codex, project, kite_home, capsys, monkeypatch
):
    def serve(item, text):
        codex.serve(threads=[thread(str(project), turn(1, user(text) | {"id": item}))])

    serve("first", "Fictional approved words.")
    args = ["from-codex", THREAD, "--destination", SESSION, "--provider", "Google Cloud"]
    prepared = prepare(args, capsys, monkeypatch)
    assert prepared["revision"] == {"turns": 1, "lastItem": "first"}
    serve("different", "Fictional other words.")
    assert execute(prepared, capsys, monkeypatch) == (1, "", f"kite: {CHANGED}\n")
    serve("first", "Fictional replacement with same revision.")
    status, out, _ = execute(prepared, capsys, monkeypatch)
    assert status == 0 and json.loads(out) == prepared["packet"] | {
        "crossing": prepared["crossing"]
    }
    row = json.loads((kite_home / "handoffs.jsonl").read_text().splitlines()[-1])
    assert (row["outcome"], row["to"], row["session"]) == ("exported", "Google Cloud", SESSION)


def test_incomplete_preparation_never_executes(codex, capsys, monkeypatch):
    assert execute({}, capsys, monkeypatch) == (
        1,
        "",
        "kite: The handoff check was incomplete. Press again.\n",
    )
    assert not codex.methods()


def test_only_builtin_class_names_reach_disk(kite_home):
    path = kite_home / "handoffs.jsonl"
    record(
        path,
        "to-codex",
        {"thread": THREAD},
        {
            "to": "OpenAI",
            "secrets": 0,
            "classes": {"health": 2, "fictional-a": 3, "fictional-b": 4},
        },
        "imported",
    )
    assert json.loads(path.read_text())["classes"] == {"health": 2, "custom": 7}


def test_concurrent_recovery_and_append_keep_both_receipts(monkeypatch, kite_home):
    path = kite_home / "handoffs.jsonl"
    reading, second_done = threading.Event(), threading.Event()
    original = receipt_log._complete_end

    def overlapping(fd):
        end = original(fd)
        if not reading.is_set():
            reading.set()
            second_done.wait(0.2)
        return end

    monkeypatch.setattr(receipt_log, "_complete_end", overlapping)

    def write():
        record(
            path,
            "to-codex",
            {"thread": THREAD},
            {"to": "OpenAI", "classes": {}, "secrets": 0},
            "imported",
        )

    with ThreadPoolExecutor() as pool:
        first = pool.submit(write)
        assert reading.wait(2)
        write()
        second_done.set()
        first.result()
    assert len(receipt_log.read(path)[0]) == 2


@pytest.mark.skipif(os.name != "posix", reason="checks POSIX process groups")
@pytest.mark.parametrize("hang", [True, False], ids=["timeout", "exit"])
def test_the_operation_deadline_and_exit_reap_the_server_group(tmp_path, hang):
    launcher = tmp_path / "server.py"
    child = tmp_path / "child"
    launcher.write_text("""
import json, os, subprocess, sys, time
from pathlib import Path
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(25)"],
    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
Path(sys.argv[1]).write_text(str(child.pid))
for line in sys.stdin:
    message = json.loads(line)
    if "id" in message:
        time.sleep(0.10)
        print(json.dumps({"id": message["id"], "result": {}}), flush=True)
""")
    start = time.monotonic()
    try:
        if hang:
            with pytest.raises(HandoffError, match="Codex timed out"):
                with AppServer([sys.executable, str(launcher), str(child)], timeout=0.27) as server:
                    for _ in range(4):
                        server.request("thread/list")
        else:
            with AppServer([sys.executable, str(launcher), str(child)]) as server:
                server.request("thread/list")
        assert time.monotonic() - start < 1.5
        for _ in range(50):
            try:
                os.kill(int(child.read_text()), 0)
            except ProcessLookupError:
                break
            time.sleep(0.01)
        else:
            pytest.fail("server child survived")
    finally:
        if child.exists():
            try:
                os.kill(int(child.read_text()), 9)
            except ProcessLookupError:
                pass


@pytest.mark.parametrize("provider", ["Google Vertex AI", "Microsoft Foundry", "Amazon Bedrock"])
def test_each_supported_claude_provider_is_named_in_the_export_receipt(
    codex, project, kite_home, capsys, provider
):
    codex.serve(threads=[thread(str(project), turn(1, user("A fictional question.")))])
    assert main(["handoff", "from-codex", THREAD, "--provider", provider, "--json"]) == 0
    assert json.loads(capsys.readouterr().out)["crossing"]["to"] == provider
    assert json.loads((kite_home / "handoffs.jsonl").read_text())["to"] == provider


def test_a_slow_stdin_reader_cannot_extend_the_operation_deadline(tmp_path):
    launcher = tmp_path / "reader.py"
    launcher.write_text("""
import json, sys, time
msg = json.loads(sys.stdin.readline())
print(json.dumps({"id": msg["id"], "result": {}}), flush=True)
time.sleep(1.4)
""")
    start = time.monotonic()
    with pytest.raises(HandoffError, match="Codex timed out"):
        with AppServer([sys.executable, str(launcher)], timeout=0.35) as server:
            server.request("externalAgentConfig/import", {"data": "x" * 2_000_000})
    assert time.monotonic() - start < 1.3


def test_export_rejects_free_text_in_place_of_a_session_id(
    codex, project, kite_home, capsys, monkeypatch
):
    codex.serve(threads=[thread(str(project), turn(1, user("Fictional words.")))])
    args = ["from-codex", THREAD, "--destination", SESSION, "--provider", "Anthropic"]
    approved = prepare(args, capsys, monkeypatch)
    approved["destination"] = "fictional private message"
    assert execute(approved, capsys, monkeypatch) == (
        1,
        "",
        "kite: The handoff check was incomplete. Press again.\n",
    )
    assert not (kite_home / "handoffs.jsonl").exists()


def test_a_thread_removed_during_approval_reports_a_changed_conversation(
    codex, project, capsys, monkeypatch
):
    codex.serve(threads=[thread(str(project), turn(1, user("Fictional words.")))])
    approved = prepare(["from-codex", THREAD, "--destination", SESSION], capsys, monkeypatch)
    codex.serve(threads=[])
    assert execute(approved, capsys, monkeypatch) == (1, "", f"kite: {CHANGED}\n")


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need extra rights on Windows")
def test_symlinked_project_paths_keep_the_spelling_bound_to_the_press(
    codex, project, capsys, monkeypatch
):
    source = write_session(project / "sessions")
    alias = project / "alias"
    alias.symlink_to(source.parent)
    selected = alias / source.name
    codex.serve(sessions=found(source), target=THREAD)
    approved = prepare(["to-codex", "--transcript", str(selected)], capsys, monkeypatch)
    assert approved["source"] == str(selected)
    assert execute(approved, capsys, monkeypatch)[0] == 0


def test_a_positive_key_count_without_a_masked_row_is_an_incomplete_check(
    codex, kite_home, capsys, monkeypatch
):
    source = write_session(kite_home.parent / "source")
    codex.serve(sessions=found(source), target=THREAD)
    approved = prepare(["to-codex", "--transcript", str(source)], capsys, monkeypatch)
    approved["crossing"]["items"] = []
    assert approved["crossing"]["secrets"] > 0
    assert execute(approved, capsys, monkeypatch) == (
        1,
        "",
        "kite: The handoff check was incomplete. Press again.\n",
    )
    assert "externalAgentConfig/import" not in codex.methods()


@pytest.mark.skipif(sys.platform == "win32", reason="exercises the subprocess-based opener")
def test_opening_the_imported_thread_uses_only_the_remaining_operation_time(
    codex, kite_home, monkeypatch
):
    from types import SimpleNamespace

    from memoket_kite.governance.policy import default_policy
    from memoket_kite.handoff import server, to_codex

    source = write_session(kite_home.parent / "source")
    codex.serve(sessions=found(source), target=THREAD)
    limits = []

    def fake_opener(command, *, capture_output, timeout):
        limits.append(timeout)
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(server.subprocess, "run", fake_opener)
    result = to_codex(
        source,
        policy=default_policy(),
        receipts=kite_home / "handoffs.jsonl",
        confirm=lambda _: True,
        timeout=3,
    )
    assert result["opened"] and len(limits) == 1 and 0 < limits[0] < 3
