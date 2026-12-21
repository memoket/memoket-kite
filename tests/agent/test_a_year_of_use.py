"""A simulated year of daily use by two agents in three projects stays bounded and correct."""

from __future__ import annotations

import random
from datetime import datetime, timedelta, timezone
from unittest.mock import Mock

from memoket_kite.agent import AgentMemory, Caller, NoteInput
from memoket_kite.agent.hosts.project import Project
from memoket_kite.agent.operations import recall
from memoket_kite.agent.storage import receipt_log
from memoket_kite.agent.storage.maintenance.health import check_memory

WORDS = (
    "beacon gateway release staging deploy schema auth cache index queue worker migration "
    "rollout metrics alert budget latency handbook owner docs port backup"
).split()


def test_a_year_of_use_keeps_logs_bounded_and_review_reasons_right(tmp_path, monkeypatch):
    monkeypatch.setattr(receipt_log, "ROTATE_BYTES", 16 * 1024)
    random.seed(2026)
    home = tmp_path / "home"
    path = home / "memory" / "agents.sqlite3"
    projects = [Project(tmp_path / name) for name in ("atlas", "beacon", "comet")]
    for project in projects:
        project.root.mkdir()
    now = [datetime(2026, 1, 1, 9, tzinfo=timezone.utc)]

    def clock() -> datetime:
        now[0] += timedelta(seconds=1)
        return now[0]

    agents = [
        AgentMemory(path, caller=Caller.agent(name), project=project, home=home, clock=clock)
        for name in ("codex", "claude-code")
        for project in projects
    ]
    written: dict[str, str] = {}
    recalled: dict[str, str] = {}
    gone: set[str] = set()
    by_project: dict[str, list[str]] = {}
    for step, day in enumerate(range(0, 365, 3)):
        memory = agents[step % len(agents)]
        own = by_project.setdefault(memory.project.id, [])
        notes = [
            NoteInput(
                f"Day {day} note {k}: " + " ".join(random.choices(WORDS, k=10)) + ".",
                kind=random.choice(("fact", "decision", "todo", "lesson")),
                topics=[random.choice(WORDS)],
            )
            for k in range(10)
        ]
        if step % 5 == 4 and own:
            notes[0] = NoteInput(notes[0].text, kind=notes[0].kind, replaces=[own.pop(0)])
        result = memory.remember(notes)
        gone.update(result["forgot"])
        for entry in result["stored"]:
            written[entry["id"]] = memory._now()
            own.append(entry["id"])
        for agent in random.sample(agents, 2):
            for row in agent.recall(" ".join(random.choices(WORDS, k=2)), limit=3)["notes"]:
                recalled[row["id"]] = agent._now()
        if day % 30 == 0 and written:
            victim = random.choice(sorted(set(written) - gone))
            for agent in agents:
                gone.update(agent.forget([victim], reason="outdated")["forgot"])
        now[0] += timedelta(days=3)

    logs = [*receipt_log.archives(memory.receipts_path), memory.receipts_path]
    assert all(log.exists() for log in logs)
    assert sum(log.stat().st_size for log in logs) <= 4 * 16 * 1024 + 4096

    report = check_memory(path, home)
    assert report["problems"] == [] and report["notes"] == len(written) - len(gone)

    reader = agents[0]
    review = reader.review()
    unused_before = (now[0] - timedelta(days=90)).strftime("%Y-%m-%dT%H:%M:%SZ")
    for row in review["notes"]:
        assert row["id"] not in gone and row["project"] == "atlas"
        if row["why"] == "unused":
            assert written[row["id"]] < unused_before
            assert recalled.get(row["id"], "") < unused_before
        if row["why"] == "old-todo":
            assert row["kind"] == "todo"

    assert len(reader.projects()) == 3
    assert len(gone) > 20

    assert reader.recall(WORDS[0])["notes"]
    terms = Mock(wraps=recall.terms_for)
    fingerprints = Mock(wraps=recall.comparison_print)
    monkeypatch.setattr(recall, "terms_for", terms)
    monkeypatch.setattr(recall, "comparison_print", fingerprints)
    for attempt in range(3):
        for word in WORDS[:10]:
            assert reader.recall(word)["notes"]
        assert terms.call_count <= attempt

        result = reader.remember([NoteInput(f"Final note {attempt} after a year of use.")])
        assert len(result["stored"]) == 1 and not result["stored"][0].get("existing")
        assert fingerprints.call_count <= 2
        fingerprints.reset_mock()
