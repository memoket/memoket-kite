"""A KITE folder, a project folder and a fake Codex app server for each test."""

from __future__ import annotations

import json
import shlex
import sys
import threading
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from memoket_kite.handoff import codex as handoff_codex
from memoket_kite.handoff import server

from .helpers import write_session

FAKE = Path(__file__).with_name("fake_app_server.py")


@pytest.fixture
def handoff_clock(monkeypatch):
    clock = SimpleNamespace(now=0)
    clock.monotonic = lambda: clock.now

    def timer(interval, callback):
        deadline = clock.now + interval
        watchdog = Mock()

        def expire():
            watchdog.start.assert_called_once_with()
            watchdog.cancel.assert_not_called()
            clock.now = deadline
            callback()

        clock.expire = expire
        return watchdog

    monkeypatch.setattr(handoff_codex, "time", clock)
    monkeypatch.setattr(server, "time", clock)
    monkeypatch.setattr(server, "threading", SimpleNamespace(Thread=threading.Thread, Timer=timer))
    return clock


@dataclass
class FakeCodex:
    """What the fake app server will answer, and the requests it received."""

    state: Path
    log: Path

    def serve(self, **state: object) -> None:
        self.state.write_text(json.dumps(state), "utf-8")

    def requests(self) -> list[tuple[str, dict]]:
        if not self.log.exists():
            return []
        messages = map(json.loads, self.log.read_text("utf-8").splitlines())
        return [(m["method"], m.get("params") or {}) for m in messages if "id" in m]

    def methods(self) -> list[str]:
        return [method for method, _ in self.requests()]


@pytest.fixture(autouse=True)
def codex_home(tmp_path, monkeypatch) -> Path:
    """An empty Codex config folder, so no test reads this computer's own Codex config."""
    path = tmp_path / "codex-home"
    monkeypatch.setenv("CODEX_HOME", str(path))
    monkeypatch.delenv("CODEX_OSS_BASE_URL", raising=False)
    return path


@pytest.fixture
def kite_home(tmp_path, monkeypatch) -> Path:
    path = tmp_path / "kite-home"
    monkeypatch.setenv("KITE_HOME", str(path))
    return path


@pytest.fixture
def project(tmp_path, monkeypatch) -> Path:
    root = tmp_path / "project"
    root.mkdir()
    monkeypatch.chdir(root)
    return root


@pytest.fixture
def codex(tmp_path, monkeypatch, kite_home, project) -> FakeCodex:
    """Run the fake app server, which answers from `serve`'s state."""
    if sys.platform == "win32":
        for module in ("memoket_kite.handoff.commands", "memoket_kite.handoff.codex"):
            monkeypatch.setattr(f"{module}.find_codex", lambda: [sys.executable, str(FAKE)])
    else:
        launcher = tmp_path / "bin" / "codex"
        launcher.parent.mkdir()
        command = shlex.join([sys.executable, str(FAKE)])
        launcher.write_text(f"#!/bin/sh\nexec {command}\n", "utf-8", newline="\n")
        launcher.chmod(0o755)
        monkeypatch.setenv("KITE_CODEX", str(launcher))
    fake = FakeCodex(tmp_path / "codex-state.json", tmp_path / "codex-log.jsonl")
    fake.serve()
    monkeypatch.setenv("FAKE_CODEX_STATE", str(fake.state))
    monkeypatch.setenv("FAKE_CODEX_LOG", str(fake.log))
    return fake


@pytest.fixture
def transcript(tmp_path) -> Path:
    return write_session(tmp_path / "home/.claude/projects/-project")
