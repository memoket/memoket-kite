"""Shared helpers and fakes for memory access tests."""

import json
import multiprocessing
import os
import stat
from collections.abc import Sequence
from contextlib import contextmanager
from datetime import datetime, timedelta
from itertools import count
from pathlib import Path
from unittest.mock import patch

from memoket_kite import _platform
from memoket_kite.agent import AgentMemory, NoteInput
from memoket_kite.agent.access import grants, keychain
from memoket_kite.agent.operations.writes import SECRET_NOTICE
from memoket_kite.agent.storage import receipt_log, receipts
from memoket_kite.agent.storage.accounts.index import IndexNotFlushed
from memoket_kite.agent.storage.maintenance.archive import read_export
from memoket_kite.agent.storage.store import MemoryFile
from memoket_kite.errors import StorageError


class FakeKeychain:
    def __init__(self):
        self.values = {}
        self.enabled = True
        self.put_count = 0

    @property
    def named(self):
        return {
            name.partition(".")[2] if name.startswith("@") else name: value
            for name, value in self.values.items()
        }

    def available(self):
        return self.enabled

    def put(self, name, value):
        self.put_count += 1
        self.values[name] = value

    def get(self, name):
        if name not in self.values:
            raise keychain.ItemNotFound("no such secret")
        return self.values[name]

    def delete(self, name):
        if name not in self.values:
            raise keychain.ItemNotFound("missing item")
        del self.values[name]


def secret_refusal(index=0, field="text"):
    return {
        "index": index,
        "field": field,
        "code": "secret",
        "rule": "kite.write.secret",
        "notice": SECRET_NOTICE,
    }


def read_receipts(memory):
    rows, incomplete = receipt_log.read(memory.receipts_path)
    assert not incomplete and all(map(receipts.well_formed, rows))
    return rows


def receipt_ops(memory):
    return [row["op"] for row in read_receipts(memory)]


def memory_sidecar(path: Path) -> Path:
    return MemoryFile(path).sidecar.directory


def file_mode(path: Path) -> int:
    return stat.S_IMODE(path.stat().st_mode)


def assert_absent_from_files(home, value, *others):
    for path in home.rglob("*"):
        if path.is_file():
            data = path.read_bytes()
            for text in (value, *others):
                assert text.encode() not in data, path


def fail_grant_save(monkeypatch, *, after_commit=False):
    """Fail the next grant transaction, allowing any subsequent recovery."""
    save = grants.save

    def fail(*args, **kwargs):
        monkeypatch.setattr(grants, "save", save)
        if after_commit:
            save(*args, **kwargs)
            raise IndexNotFlushed("uncertain grant commit")
        raise StorageError("grant write failed")

    monkeypatch.setattr(grants, "save", fail)


HOLD_QUOTES = {"id": "me.hold-quotes", "if": {"speaker": "other"}, "then": "summary"}


def hold_health_notes(write_policy):
    hold = {"id": "hold-health", "if": {"class": "health"}, "then": "summary"}
    write_policy({"rules": {"read": [hold]}})


def answer_with(questions, answer):
    """Record each question and give the same reply on every call."""
    from mcp import types

    async def reply(_context, params):
        questions.append(params)
        if answer in ("cancel", "decline"):
            return types.ElicitResult(action=answer)
        return types.ElicitResult(action="accept", content={"answer": answer})

    return reply


def minute_clock(start: datetime):
    minutes = count(1)

    def clock() -> datetime:
        return start + timedelta(minutes=next(minutes))

    return clock


def track_fsync(monkeypatch) -> list[int]:
    synced = []
    real_fsync = os.fsync

    def recording(descriptor):
        synced.append(os.fstat(descriptor).st_ino)
        real_fsync(descriptor)

    monkeypatch.setattr(os, "fsync", recording)
    return synced


def stored_ids(result: dict) -> list[str]:
    return [entry["id"] for entry in result["stored"]]


def remember_id(memory, text, **fields):
    (entry,) = memory.remember([NoteInput(text, **fields)])["stored"]
    return entry["id"]


def pause(channel):
    channel.send("paused")
    assert channel.recv() == "resume"


@contextmanager
def paused_process(target, *args):
    ctx = multiprocessing.get_context("spawn")
    parent, child = ctx.Pipe()
    with parent, child:
        process = ctx.Process(target=target, args=(*args, child))
        process.start()
        child.close()
        try:
            assert parent.recv() == "paused"
            yield process, parent
        finally:
            if process.is_alive():
                process.kill()
            process.join()


def on_lock_contention(action):
    lock = _platform.lock

    def observe(fd, *, wait=None):
        lock(fd, wait=action)

    return patch.object(_platform, "lock", observe)


@contextmanager
def contend_with_writer(target, *args):
    with paused_process(target, *args) as (writer, channel):

        def release():
            channel.send("resume")
            writer.join()
            assert writer.exitcode == 0

        with on_lock_contention(release):
            yield
        assert writer.exitcode == 0, "second writer did not contend for the lock"


def join_children(children, expected=0, timeout=45):
    try:
        for child in children:
            child.join(timeout=timeout)
            assert child.exitcode == expected
    finally:
        for child in children:
            if child.is_alive():
                child.kill()
                child.join()


FORGOTTEN_TEXT = "The zircon marigold launch moves to the spring window."


def fill_for_export(open_as) -> tuple[AgentMemory, str, str]:
    memory = open_as()
    kept, secret = (
        entry["id"]
        for entry in memory.remember(
            [NoteInput("Beacon uses port 7070."), NoteInput(FORGOTTEN_TEXT)]
        )["stored"]
    )
    memory.forget([secret], reason="private")
    memory.recall("beacon")
    return memory, kept, secret


def replaced_files(memory_file: Path) -> list[str]:
    return sorted(path.name for path in memory_sidecar(memory_file).glob("replaced-*"))


def holding(
    folder: Path, word: bytes, *, including: Sequence[Path] = (), unpack: bool = False
) -> list[str]:
    """Find copies of a value, checking that expected files were scanned."""
    files = [path for path in sorted(folder.rglob("*")) if path.is_file()]
    assert set(including) <= set(files)
    found = []
    for path in files:
        if unpack and path.name.endswith(".tar.gz"):
            data = b"".join(read_export(path)[1].values())
        else:
            data = path.read_bytes()
        if word in data:
            found.append(path.relative_to(folder).as_posix())
    return found


SERVICES = (
    "gateway auth search billing storage metrics alerts queue worker "
    "catalog profiles reports archive images exports mailer scheduler notifications"
).split()


def service_notes(service, index):
    return [
        {"text": f"{service} listens on port {8000 + index} in staging."},
        {"text": f"Canary {service} in one region first.", "kind": "decision"},
        {"text": f"Check {service} latency after rollout.", "kind": "todo"},
    ]


def fail_receipt(receipt):
    raise StorageError("receipt unavailable")


def assert_read_only(reader, key):
    result = reader.forget([key])
    assert result["read_only"] == [key] and not result["not_found"] and not result["forgot"]
    for field in ("replaces", "supersedes"):
        result = reader.remember([NoteInput("Move the demo.", **{field: [key]})])
        assert result["refused"] == [
            {"index": 0, "field": field, "code": "read_only", "rule": "kite.write.read-only"}
        ]
        assert not result["stored"] and not result["not_found"]


def note_ids(found):
    return [row["id"] for row in found["notes"]]


def receipt_record(minute: int, op: str = "recall", **fields) -> dict:
    record = {"at": f"2026-12-05T08:{minute:02d}:00Z", "agent": "codex", "op": op}
    return record | {"project": None, "notes": [], "withheld": minute} | fields


def receipt_lines(*records) -> bytes:
    return b"".join(json.dumps(r, separators=(",", ":")).encode() + b"\n" for r in records)


def write_book(path, facts, vocab="", session="team-call", session_date="2026-02-01"):
    path.write_text(
        f"<codebook><vocab>{vocab}</vocab><timeline>"
        f'<session id="{session}" date="{session_date}">{facts}</session>'
        "</timeline></codebook>",
        encoding="utf-8",
    )
    return path
