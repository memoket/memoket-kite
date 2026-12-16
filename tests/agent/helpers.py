"""Shared fixtures and fakes for memory access tests."""

import os
import stat
import sys
from collections.abc import Sequence
from datetime import datetime, timedelta
from itertools import count
from pathlib import Path

import pytest

from memoket_kite.agent import AgentMemory, NoteInput
from memoket_kite.agent.access import grants, keychain
from memoket_kite.agent.operations.writes import SECRET_NOTICE
from memoket_kite.agent.storage import receipt_log, receipts
from memoket_kite.agent.storage.accounts.index import IndexNotFlushed
from memoket_kite.agent.storage.maintenance.archive import read_export
from memoket_kite.agent.storage.store import MemoryFile
from memoket_kite.cli import main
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


@pytest.fixture
def terminal(monkeypatch, capsys, demo, home):
    monkeypatch.chdir(demo.root)

    def run(*args, stdin=True, stdout=True):
        monkeypatch.setattr(sys.stdin, "isatty", lambda: stdin)
        monkeypatch.setattr(sys.stdout, "isatty", lambda: stdout)
        code = main(args)
        result = capsys.readouterr()
        return code, result.out, result.err

    return run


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


def assert_absent_from_files(home, value):
    for path in home.rglob("*"):
        if path.is_file():
            assert value.encode() not in path.read_bytes(), path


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


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
def backend(monkeypatch):
    fake = FakeKeychain()
    monkeypatch.setattr(keychain, "backend", lambda memory: fake)
    return fake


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
