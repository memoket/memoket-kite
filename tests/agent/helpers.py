"""Shared fixtures and fakes for memory access tests."""

import sys

import pytest

from memoket_kite import _durable
from memoket_kite.agent.access import keychain
from memoket_kite.agent.memory import SECRET_NOTICE
from memoket_kite.agent.storage import receipts
from memoket_kite.cli import main
from memoket_kite.errors import StorageError


class FakeKeychain:
    def __init__(self):
        self.values = {}
        self.enabled = True
        self.put_count = 0

    def available(self):
        return self.enabled

    def put(self, name, value):
        self.put_count += 1
        self.values[name] = value

    def get(self, name):
        if name not in self.values:
            raise StorageError("no such secret")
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
    rows, incomplete = receipts.read(memory.receipts_path)
    assert not incomplete and all(map(receipts.well_formed, rows))
    return rows


def assert_absent_from_files(home, value):
    for path in home.rglob("*"):
        if path.is_file():
            assert value.encode() not in path.read_bytes(), path


def fail_grant_replace(monkeypatch, home):
    replace = _durable._replace

    def fail(staged, target):
        if target == home / "grants.json":
            raise OSError("cannot replace")
        replace(staged, target)

    monkeypatch.setattr(_durable, "_replace", fail)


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
