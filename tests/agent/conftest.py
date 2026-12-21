"""Keep memory, policy and project files in each test's temporary directory."""

from __future__ import annotations

import io
import json
import os
import sqlite3
import sys
from collections.abc import Callable, Iterator
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
from itertools import count
from pathlib import Path

import pytest

from memoket_kite.agent import PERSON, AgentMemory, Caller
from memoket_kite.agent.access import keychain
from memoket_kite.agent.hosts.project import Project
from memoket_kite.agent.storage.maintenance.archive import NOTES_FILE, read_export
from memoket_kite.agent.storage.maintenance.recovery import export_memory
from memoket_kite.cli import main

from .helpers import FakeKeychain, minute_clock


@pytest.fixture
def home(kite_home, monkeypatch) -> Path:
    monkeypatch.delenv("CLAUDE_PROJECT_DIR", raising=False)
    return kite_home


@pytest.fixture
def memory_file(home) -> Path:
    return home / "memory" / "agents.sqlite3"


@pytest.fixture
def kite(home, demo, capsys, monkeypatch):
    monkeypatch.chdir(demo.root)

    def run(*arguments: str, stdin: str | None = None):
        if stdin is not None:
            monkeypatch.setattr("sys.stdin", io.StringIO(stdin))
        code = main(list(arguments))
        captured = capsys.readouterr()
        return code, captured.out, captured.err

    return run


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


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
def backend(monkeypatch):
    fake = FakeKeychain()
    monkeypatch.setattr(keychain, "backend", lambda memory: fake)
    return fake


@pytest.fixture
def observer() -> Callable[[Path], object]:
    """Keep the WAL and shared memory index open for file scans without blocking writes."""

    @contextmanager
    def hold(path: Path) -> Iterator[sqlite3.Connection]:
        with closing(sqlite3.connect(path, isolation_level=None)) as db:
            assert db.execute("PRAGMA journal_mode").fetchone() == ("wal",)
            yield db
            for suffix in ("-wal", "-shm"):
                assert Path(f"{path}{suffix}").is_file(), f"{path}{suffix} is not there to scan"

    return hold


@pytest.fixture
def exported_xml(memory_file, home, tmp_path) -> Callable[[], Path]:
    """Read the current governed codebook through the public archive format."""
    serial = count()

    def write() -> Path:
        folder = tmp_path / f"export-{next(serial)}"
        folder.mkdir()
        archive = folder / "memory.tar.gz"
        export_memory(archive, memory_file, home)
        _, files = read_export(archive)
        xml = folder / "agents.xml"
        xml.write_bytes(files[NOTES_FILE])
        return xml

    return write


@pytest.fixture
def demo(tmp_path) -> Project:
    root = tmp_path / "demo"
    root.mkdir()
    return Project(root)


@pytest.fixture
def other(tmp_path) -> Project:
    root = tmp_path / "other"
    root.mkdir()
    return Project(root)


@pytest.fixture
def open_as(memory_file, home, demo) -> Callable[..., AgentMemory]:
    """`open_as("codex")` is the memory as that agent sees it from the demo project."""
    start = datetime(2026, 12, 5, 8, 0, tzinfo=timezone.utc)
    clock = minute_clock(start)

    return _memory_factory(memory_file, home, demo, clock)


@pytest.fixture
def owner(open_as) -> AgentMemory:
    person = open_as(caller=PERSON)
    person.interactive = True
    return person


class Clock:
    def __init__(self) -> None:
        self.now = datetime(2026, 1, 5, 9, 0, tzinfo=timezone.utc)

    def __call__(self) -> datetime:
        self.now += timedelta(seconds=1)
        return self.now

    def advance(self, days: int) -> None:
        self.now += timedelta(days=days)


@pytest.fixture
def clock() -> Clock:
    return Clock()


@pytest.fixture
def memory_as(memory_file, home, demo, clock):
    return _memory_factory(memory_file, home, demo, clock)


def _memory_factory(memory_file, home, demo, clock):
    def make(agent: str = "codex", project: Project | None = demo, caller=None) -> AgentMemory:
        who = caller or Caller.agent(agent)
        return AgentMemory(memory_file, caller=who, project=project, home=home, clock=clock)

    return make


@pytest.fixture
def write_policy(home) -> Callable[[object], None]:
    """Write `policy.json`; its modification time always moves, so a reload is never missed."""

    def write(policy: object) -> None:
        home.mkdir(parents=True, exist_ok=True)
        path = home / "policy.json"
        before = path.stat().st_mtime_ns if path.exists() else 0
        path.write_text(policy if isinstance(policy, str) else json.dumps(policy), "utf-8")
        stamp = max(path.stat().st_mtime_ns, before + 1_000_000)
        os.utime(path, ns=(stamp, stamp))

    return write


@pytest.fixture(scope="module")
def verify_windows_teardown():
    """The simulator and injected faults must restore the original file APIs."""
    connect, rename, lstat = sqlite3.connect, os.rename, os.lstat
    yield
    assert sqlite3.connect is connect
    assert os.rename is rename
    assert os.lstat is lstat


@pytest.fixture
def private_parent(tmp_path):
    """Custom database paths need a parent with private, inheritable access rules."""
    if os.name == "nt":
        from memoket_kite._durable import private_directory

        private_directory(tmp_path)
    return tmp_path


@pytest.fixture
def moved(tmp_path, demo):
    """Open the same project in a second KITE folder."""
    home = tmp_path / "new-home"
    path = home / "memory" / "agents.sqlite3"

    def make(agent: str = "codex", caller=None) -> AgentMemory:
        who = caller or Caller.agent(agent)
        return AgentMemory(path, caller=who, project=demo, home=home)

    make.path = path
    return make
