"""Keep memory, policy and project files in each test's temporary directory."""

from __future__ import annotations

import json
import os
from collections.abc import Callable
from datetime import datetime, timedelta, timezone
from itertools import count
from pathlib import Path

import pytest

from memoket_kite.agent import AgentMemory, Caller
from memoket_kite.agent.hosts.project import Project


@pytest.fixture
def home(tmp_path, monkeypatch) -> Path:
    path = tmp_path / "kite-home"
    monkeypatch.setenv("KITE_HOME", str(path))
    monkeypatch.delenv("KITE_MEMORY", raising=False)
    monkeypatch.delenv("CLAUDE_PROJECT_DIR", raising=False)
    return path


@pytest.fixture
def memory_file(home) -> Path:
    return home / "memory" / "agents.xml"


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
    minutes = count(1)

    def clock() -> datetime:
        return start + timedelta(minutes=next(minutes))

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
