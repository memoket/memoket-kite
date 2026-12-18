"""Concurrent publication and private erasure for both conversation writers."""

import os
import re
import sqlite3
import subprocess
import sys
import threading
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import Mock

import pytest

from memoket_kite import KiteError, Memory, StorageError, _platform
from memoket_kite._durable import sidecar_folder
from memoket_kite.agent import AgentMemory, Caller, NoteError, NoteInput
from memoket_kite.agent.storage import receipt_log
from memoket_kite.agent.storage.private import read_private
from memoket_kite.mcp import server as evaluation

from .helpers import anyio_backend as anyio_backend
from .helpers import fail_receipt, read_receipts, write_book
from .helpers import terminal as terminal

mcp = pytest.importorskip("mcp")
TOOL = "remember_conversation"
HELD = "My dentist knows JasperCanary."
ARGS = {"messages": [{"role": "Alice", "content": HELD + " Ship today."}]}


def write(agent, args=ARGS):
    return agent.remember_conversation(
        args["messages"], title=args.get("title"), memory=args.get("memory")
    )


def result(prompt, **kwargs):
    line = re.search(r"^(session-\w+L1)\|", prompt, re.M)[1]
    return {"facts": [{"content": "Ship the blue banner.", "src": [line]}]}


@pytest.fixture
def book(tmp_path, owner, extraction_provider):
    path = write_book(tmp_path / "team.xml", "", '<topic code="work" status="canonical"/>')
    owner.attach(path, "team", lambda _: None)
    extraction_provider.side_effect = result
    return path


def event_log(owner):
    return [r for r in read_receipts(owner) if r["op"] == TOOL]


def interrupt_commit(book, monkeypatch, *, after=False):
    db_path = sidecar_folder(book) / "private.sqlite3"
    connect = sqlite3.connect

    class Interrupted(sqlite3.Connection):
        def commit(self):
            if after:
                super().commit()
            if self.total_changes:
                raise sqlite3.OperationalError("interrupted commit")
            if not after:
                super().commit()

    def open_connection(path, *args, **kwargs):
        if str(path).startswith(db_path.as_uri()):
            kwargs["factory"] = Interrupted
        return connect(path, *args, **kwargs)

    monkeypatch.setattr(sqlite3, "connect", open_connection)


def contend(monkeypatch, writer, ready, release, call, *args):
    attempted = threading.Event()
    finished = threading.Event()
    lock = _platform.lock

    def observe(fd, *, wait=None):
        def blocked():
            attempted.set()
            finished.wait()

        lock(fd, wait=blocked)

    with ThreadPoolExecutor(max_workers=2) as pool:
        pending = pool.submit(write, writer)
        pending.add_done_callback(lambda _: ready.set())
        pending.add_done_callback(lambda _: finished.set())
        try:
            ready.wait()
            assert not pending.done(), "writer finished before reaching the pause"
            with monkeypatch.context() as patch:
                patch.setattr(_platform, "lock", observe)
                other = pool.submit(call, *args)
                other.add_done_callback(lambda _: attempted.set())
                attempted.wait()
                assert not other.done(), "operation completed without waiting for the writer"
        finally:
            release.set()
    return pending, other.result()


def test_no_dirty_reads_on_rollback(book, owner, open_as, monkeypatch):
    reader, writer = open_as("reader"), open_as("writer")
    owner.remember([NoteInput("Seed text.")])
    assert "blue banner" not in str(reader.overview())
    before = book.read_bytes()
    ready, go = threading.Event(), threading.Event()
    original = receipt_log.append

    def stop(path, receipt, at):
        if receipt.op == TOOL and receipt.attached:
            ready.set()
            go.wait()
            raise StorageError("disk error")
        return original(path, receipt, at)

    monkeypatch.setattr(receipt_log, "append", stop)
    pending, observed = contend(monkeypatch, writer, ready, go, reader.overview)
    with pytest.raises(KiteError):
        pending.result()
    assert book.read_bytes() == before and not read_private(book)
    assert "blue banner" not in str(reader.overview())
    assert "blue banner" not in str(observed), observed["notes"]


@pytest.mark.parametrize("stage", ["sqlite_commit", "receipt_fsync"])
def test_no_false_success(stage, book, owner, open_as, monkeypatch):
    before = book.read_bytes()
    writer = open_as("writer")
    flush = os.fsync
    failed = False

    def fail_once(fd):
        nonlocal failed
        if not failed and os.path.samestat(os.fstat(fd), owner.receipts_path.stat()):
            failed = True
            raise OSError("simulated receipt flush failure")
        flush(fd)

    if stage == "sqlite_commit":
        interrupt_commit(book, monkeypatch)
    else:
        monkeypatch.setattr(os, "fsync", fail_once)
    with pytest.raises(KiteError):
        write(writer)
    assert book.read_bytes() == before and not read_private(book)
    events = event_log(owner)
    assert len(events) == 1 and events[0]["refused"] == 1 and not events[0]["notes"], events


def test_forget_receipt_failure(book, owner, open_as, monkeypatch):
    session = write(open_as())["session_id"]
    assert len(read_private(book)) == 1
    baseline = owner._cache.snapshot().tombstones
    with monkeypatch.context() as m:
        m.setattr(receipt_log, "append", Mock(side_effect=StorageError("offline")))
        with pytest.raises(StorageError) as failure:
            owner.forget_private(book, [session], reason="private")
    assert str(failure.value) == "offline"
    assert len(read_private(book)) == 1
    assert all(e["op"] != "forget" for e in read_receipts(owner))
    assert owner._cache.snapshot().tombstones == baseline, "aborted delete still left a tombstone"


@pytest.mark.anyio
async def test_eval_forget_retry(book, owner, extraction_provider):
    owner.detach("team")
    extraction_provider.side_effect = None
    async with mcp.Client(evaluation.create_server(book)) as c:
        r = await c.call_tool("kite_remember", ARGS)
        assert not r.is_error, r
        key = read_private(book)[0].session_id
        assert owner.forget_private(book, [key], reason="private") == 1
        assert not read_private(book)
        r = await c.call_tool("kite_remember", ARGS)
        assert not r.is_error, r
        assert not read_private(book), read_private(book)


def test_forget_new_notes_database_same_attachment(book, owner, open_as):
    agent = open_as("writer")
    key = write(agent)["session_id"]
    assert owner.forget_private(book, [key], reason="private") == 1
    write(agent)
    assert not read_private(book)
    other = AgentMemory(
        owner.home / "alt.sqlite3",
        caller=Caller.agent("writer"),
        project=agent.project,
        home=owner.home,
    )
    write(other)
    assert not read_private(book), read_private(book)


def test_first_failure_persists_on_full_disk(book, open_as, owner, monkeypatch):
    before = book.read_bytes()
    flush = os.fsync
    full = []

    def no_space(descriptor):
        if full or os.path.samestat(os.fstat(descriptor), owner.receipts_path.stat()):
            full.append(os.path.samestat(os.fstat(descriptor), owner.receipts_path.stat()))
            raise OSError(28, "No space left on device")
        flush(descriptor)

    with monkeypatch.context() as m:
        m.setattr(os, "fsync", no_space)
        with pytest.raises(KiteError):
            write(open_as())
    assert full and full[0]

    assert not read_private(book)
    assert book.read_bytes() == before


def test_process_exit_before_private_commit(book, owner, open_as):
    before = book.read_bytes()
    child = r"""
import os
import re
import sys

from memoket_kite.agent import Caller, open_memory
from memoket_kite.mcp import conversation
from memoket_kite.pipeline import extract

def fake(prompt, **kwargs):
    line = re.search(r"^(session-\w+L1)\|", prompt, re.M)[1]
    return {"facts": [{"content": "A fact from the interrupted session.", "src": [line]}]}

extract.llm_json = fake
agent = open_memory(Caller.agent("writer"), project=sys.argv[1])
conversation.write_private = lambda *args, **kwargs: os._exit(77)
agent.remember_conversation(
    [{"role": "user", "content": "My dentist saw JasperCanary. Ship today."}],
    title=None, memory=None
)
"""
    p = subprocess.run([sys.executable, "-c", child, str(owner.project.root)], timeout=12)
    assert p.returncode == 77
    notes = open_as("reader").overview()["notes"]

    assert not read_private(book) and not event_log(owner)
    assert not notes and book.read_bytes() == before


def test_private_erase_commit_failure(book, owner, open_as, monkeypatch):
    session = write(open_as())["session_id"]
    with monkeypatch.context() as m:
        interrupt_commit(book, m)
        with pytest.raises(StorageError):
            owner.forget_private(book, [session], reason="private")
    rows = read_private(book)
    events = [e for e in read_receipts(owner) if e["op"] == "forget"]

    assert len(rows) == 1
    assert not events and not owner._cache.snapshot().tombstones


def test_visibility_and_provider_use_one_locked_snapshot(
    book, open_as, extraction_provider, monkeypatch
):
    entered, release = threading.Event(), threading.Event()
    load = Memory.load

    def pause(*args, **kwargs):
        if not entered.is_set():
            entered.set()
            release.wait()
        return load(*args, **kwargs)

    def propose(prompt, **kwargs):
        proposal = result(prompt)
        if "second session" in prompt:
            proposal["facts"][0].update(content="My dentist called.", entities=["VioletCanary"])
        return proposal

    monkeypatch.setattr(Memory, "load", pause)
    extraction_provider.side_effect = propose
    writer = open_as("first")
    other = open_as("other")
    second = {"messages": [{"role": "user", "content": "Start the second session."}]}
    pending, _ = contend(monkeypatch, writer, entered, release, write, other, second)
    pending.result()
    write(writer)
    assert "violetcanary" in book.read_text()
    assert "violetcanary" not in str(extraction_provider.call_args_list).lower()


@pytest.mark.anyio
@pytest.mark.parametrize("change", ["attachment", "policy"])
async def test_evaluation_rechecks_destination_and_rules(
    book, owner, extraction_provider, write_policy, change
):
    owner.detach("team")
    before = book.read_bytes()

    def change_during_extraction(prompt, **kwargs):
        if change == "attachment":
            owner.attach(book, "team", lambda _: None)
        else:
            write_policy("[]")
        return result(prompt)

    extraction_provider.side_effect = change_during_extraction
    async with mcp.Client(evaluation.create_server(book)) as client:
        response = await client.call_tool("kite_remember", ARGS)
        assert response.is_error
        retry = await client.call_tool("kite_remember", ARGS)
        assert retry.is_error
    assert book.read_bytes() == before
    assert not read_private(book) and not event_log(owner)


@pytest.mark.parametrize("action", ["write", "forget"])
@pytest.mark.parametrize("committed", [False, True])
def test_process_exit_at_receipt_commit(book, owner, open_as, action, committed):
    session = write(open_as())["session_id"] if action == "forget" else ""
    before = book.read_bytes()
    child = """
import os
import sys
from pathlib import Path

from memoket_kite.agent import Caller, PERSON, open_memory
from memoket_kite.agent.storage import receipt_log
from memoket_kite.agent.storage.notes.edit import Edit
from memoket_kite.agent.storage.publication import Publication
from memoket_kite.pipeline import extract

def stop(*args, **kwargs):
    os._exit(77)

project, book, session, committed = sys.argv[1:]
if committed == "True":
    Publication.finish = stop
elif session:
    Edit.commit = stop
else:
    append = receipt_log.append
    def interrupt(*args, **kwargs):
        append(*args, **kwargs)
        stop()
    receipt_log.append = interrupt

if session:
    owner = open_memory(PERSON, project=project, interactive=True)
    owner.forget_private(Path(book), [session], reason="private")
else:
    extract.llm_json = lambda *args, **kwargs: {"facts": []}
    agent = open_memory(Caller.agent("writer"), project=project)
    agent.remember_conversation(
        [{"role":"user","content":"My dentist saw JasperCanary."}], title=None, memory=None
    )
"""
    proc = subprocess.run(
        [sys.executable, "-c", child, str(owner.project.root), str(book), session, str(committed)],
        timeout=15,
    )
    assert proc.returncode == 77
    events = [
        event for event in read_receipts(owner) if event["op"] == ("forget" if session else TOOL)
    ]
    assert len(events) == int(committed)
    remaining = int(not committed if session else committed)
    assert len(read_private(book)) == remaining
    assert (book.read_bytes() != before) == (not session and committed)
    assert len(owner._cache.snapshot().tombstones) == int(bool(session) and committed)
    assert not list(sidecar_folder(book).glob("conversation.*"))
    write(open_as("second"))
    assert len(read_private(book)) == (0 if session and committed else remaining + 1)


def test_committed_private_batch_does_not_get_a_refusal(book, owner, open_as, monkeypatch):
    interrupt_commit(book, monkeypatch, after=True)
    session = write(open_as())["session_id"]
    assert read_private(book)[0].session_id == session
    (event,) = event_log(owner)
    assert event["notes"] and not event["refused"]


def test_known_values_do_not_enter_extraction_vocabulary_or_new_facts(
    tmp_path, owner, open_as, extraction_provider
):
    book = write_book(tmp_path / "work.xml", "", '<topic code="work"/><entity code="hunter2x9"/>')
    owner.attach(book, "work", lambda _: None)

    def propose(prompt, **kwargs):
        proposal = result(prompt)
        proposal["facts"][0]["content"] = "Use Hunter2x9."
        return proposal

    extraction_provider.side_effect = propose
    write(
        open_as(),
        {"messages": [{"role": "user", "content": "My password is Hunter2x9."}]},
    )
    assert "hunter2x9" not in extraction_provider.call_args.args[0].casefold()
    assert "Use Hunter2x9." not in book.read_text()
    assert not open_as("reader").overview()["notes"]


@pytest.mark.anyio
@pytest.mark.parametrize("agent", [False, True])
async def test_speaker_alias_survives_successive_reloads(
    book, agent, owner, open_as, extraction_provider
):
    def echo(prompt, **kwargs):
        line, role = re.search(r"^(session-\w+L1)\|([^|]+)\|", prompt, re.M).groups()
        return {"facts": [{"who": role, "content": "Ship Friday.", "src": [line]}]}

    extraction_provider.side_effect = echo
    args = {"messages": [{"role": "Alex", "content": "Ship Friday."}]}
    if not agent:
        owner.detach("team")
    for count in (1, 2):
        if agent:
            write(open_as(), args)
        else:
            async with mcp.Client(evaluation.create_server(book)) as client:
                response = await client.call_tool("kite_remember", args)
                assert not response.is_error, response
        xml = ET.parse(book)
        assert xml.getroot().get("speakers") == "speaker_1"
        assert Memory.load(book)._book._store.speakers == {"speaker_1"}
        for tag in ("line", "fact"):
            assert [row.get("who") for row in xml.iter(tag)] == ["speaker_1"] * count


@pytest.mark.parametrize("rollback", [False, True])
def test_name_only_attachment_needs_fresh_terminal_consent(
    book, owner, open_as, terminal, extraction_provider, monkeypatch, rollback
):
    marker = sidecar_folder(book) / "attached"
    marker.write_text('{"name":"team"}')
    if rollback:
        with monkeypatch.context() as patch:
            patch.setattr(owner, "_record", fail_receipt)
            with pytest.raises(StorageError):
                owner.detach("team")
    writer = open_as()
    assert writer.overview()["attached"]["attached"][0]["status"] == "ok"
    before = book.read_bytes()
    with pytest.raises(NoteError, match="attach"):
        write(writer)
    extraction_provider.assert_not_called()
    assert book.read_bytes() == before
    assert terminal("memory", "detach", "team")[0] == 0
    monkeypatch.setattr(sys.stdin, "readline", lambda: "yes\n")
    command = ("memory", "attach", str(book))
    assert terminal(*command, stdin=False)[0] == 1
    code, preview, error = terminal(*command)
    assert code == 0 and "append conversations?" in preview, error
    write(writer)
    extraction_provider.assert_called_once()
    assert book.read_bytes() != before


@pytest.mark.skipif(os.name != "posix", reason="POSIX permissions")
@pytest.mark.parametrize("destination", ["file", "directory"])
@pytest.mark.parametrize("during_extraction", [False, True])
def test_conversation_requires_writable_destination(
    book, open_as, extraction_provider, destination, during_extraction
):
    target = book if destination == "file" else book.parent
    original = target.stat().st_mode
    before = book.read_bytes()

    def restrict(*args, **kwargs):
        target.chmod(original & ~0o222)
        return {"facts": []}

    try:
        if during_extraction:
            extraction_provider.side_effect = restrict
        else:
            restrict()
        with pytest.raises(KiteError):
            write(open_as())
        assert extraction_provider.call_count == int(during_extraction)
        assert book.read_bytes() == before
        assert not (sidecar_folder(book) / "conversation.pending").exists()
    finally:
        target.chmod(original)
    assert not read_private(book)


@pytest.mark.parametrize("op", ["attach", "detach"])
@pytest.mark.parametrize("guard", [False, True])
def test_attachment_recovery_cannot_grant_append_access(
    book, owner, open_as, extraction_provider, op, guard
):
    from memoket_kite.agent.storage.accounts.index import read_index, write_index

    (row,) = read_index(owner.home, "attached")
    row.pop("memory")
    write_index(owner.home, "attached", [row])
    run = "a" * 32
    journal = {"op": op, "row": row, "log": str(owner.receipts_path), "run": run}
    write_index(owner.home, "attached.pending", [journal])
    folder = sidecar_folder(book)
    (folder / "attached").unlink()
    if guard:
        (folder / f"attachment-{run}").write_text('{"name":"team"}')
    agent = open_as()
    assert agent.overview()["attached"]["attached"][0]["status"] == "ok"
    assert not (owner.home / "attached.pending.json").exists()
    before = book.read_bytes()
    with pytest.raises(NoteError, match="attach"):
        write(agent)
    extraction_provider.assert_not_called()
    assert book.read_bytes() == before
