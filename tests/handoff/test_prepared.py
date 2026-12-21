"""Approval stays bound to one conversation, provider and revision."""

import io
import json
import os
import signal
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from memoket_kite import _platform
from memoket_kite.agent.storage import receipt_log
from memoket_kite.cli import main
from memoket_kite.handoff import codex as handoff_codex
from memoket_kite.handoff.receipts import record
from memoket_kite.handoff.server import AppServer, HandoffError

from .helpers import SESSION, THREAD, found, thread, turn, user, write_session

CHANGED = "This conversation changed. Try again."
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
        "kite: The handoff check was incomplete. Try again.\n",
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
    reading, waiting = threading.Event(), threading.Event()
    original = receipt_log._complete_end
    lock = _platform.lock

    def overlapping(fd):
        end = original(fd)
        if not reading.is_set():
            reading.set()
            waiting.wait()
        return end

    def contended():
        waiting.set()
        first.result()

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
        first.add_done_callback(lambda _: reading.set())
        reading.wait()
        monkeypatch.setattr(_platform, "lock", lambda fd, **kw: lock(fd, wait=contended))
        try:
            write()
            assert waiting.is_set()
        finally:
            waiting.set()
        first.result()
    assert len(receipt_log.read(path)[0]) == 2


@pytest.mark.skipif(os.name != "posix", reason="checks POSIX process groups")
@pytest.mark.parametrize("hang", [True, False], ids=["timeout", "exit"])
def test_the_operation_deadline_and_exit_reap_the_server_group(tmp_path, hang, handoff_clock):
    launcher = tmp_path / "server.py"
    launcher.write_text("""
import json, subprocess, sys
child = subprocess.Popen([sys.executable, "-c", "import signal; signal.pause()"],
    stdin=subprocess.DEVNULL)
for line in sys.stdin:
    message = json.loads(line)
    if "id" in message:
        print(json.dumps({"id": message["id"], "result": {"child": child.pid}}), flush=True)
""")
    with patch.object(os, "killpg", wraps=os.killpg) as kill_group:
        with AppServer([sys.executable, str(launcher)]) as server:
            handoff_clock.now += server.timeout / 2
            child = server.request("thread/list")["child"]
            assert os.getpgid(child) == server._process.pid
            if hang:
                handoff_clock.now += server.timeout / 2
                with pytest.raises(HandoffError, match="Codex timed out"):
                    server.request("thread/list")
        kill_group.assert_called_once_with(server._process.pid, signal.SIGKILL)
        assert server._messages.get() is None


@pytest.mark.parametrize("provider", ["Google Vertex AI", "Microsoft Foundry", "Amazon Bedrock"])
def test_each_supported_claude_provider_is_named_in_the_export_receipt(
    codex, project, kite_home, capsys, provider
):
    codex.serve(threads=[thread(str(project), turn(1, user("A fictional question.")))])
    assert main(["handoff", "from-codex", THREAD, "--provider", provider, "--json"]) == 0
    assert json.loads(capsys.readouterr().out)["crossing"]["to"] == provider
    assert json.loads((kite_home / "handoffs.jsonl").read_text())["to"] == provider


def test_a_slow_stdin_reader_cannot_extend_the_operation_deadline(tmp_path, handoff_clock):
    launcher = tmp_path / "reader.py"
    launcher.write_text("""
import json, sys, threading
msg = json.loads(sys.stdin.readline())
print(json.dumps({"id": msg["id"], "result": {}}), flush=True)
assert json.loads(sys.stdin.readline())["method"] == "initialized"
assert sys.stdin.read(1) == "{"
print(json.dumps({"reading": True}), flush=True)
threading.Event().wait()
""")
    message = {"method": "externalAgentConfig/import", "params": {"data": "x" * 2_000_000}}
    with ThreadPoolExecutor() as pool, AppServer([sys.executable, str(launcher)]) as server:
        writing = pool.submit(server._send, message)
        writing.add_done_callback(lambda _: server._messages.put(None))
        assert server._messages.get() == {"reading": True}
        assert not writing.done()
        handoff_clock.expire()
        with pytest.raises(HandoffError, match="Codex timed out"):
            writing.result()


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
        "kite: The handoff check was incomplete. Try again.\n",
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
def test_symlinked_project_paths_keep_the_spelling_bound_to_the_approval(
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
        "kite: The handoff check was incomplete. Try again.\n",
    )
    assert "externalAgentConfig/import" not in codex.methods()


@pytest.mark.skipif(sys.platform == "win32", reason="exercises the subprocess-based opener")
def test_opening_the_imported_thread_uses_only_the_remaining_operation_time(
    codex, kite_home, monkeypatch, handoff_clock
):
    from memoket_kite.governance.policy import default_policy
    from memoket_kite.handoff import server, to_codex

    source = write_session(kite_home.parent / "source")
    codex.serve(sessions=found(source), target=THREAD)
    limits = []
    original = handoff_codex._import

    def timed_import(*args):
        result = original(*args)
        handoff_clock.now += 1
        return result

    def fake_opener(command, *, capture_output, timeout):
        limits.append(timeout)
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(handoff_codex, "_import", timed_import)
    monkeypatch.setattr(server.subprocess, "run", fake_opener)
    result = to_codex(
        source,
        policy=default_policy(),
        receipts=kite_home / "handoffs.jsonl",
        confirm=lambda _: True,
    )
    assert result["opened"] and limits == [handoff_codex.IMPORT_TIMEOUT - 1]
