"""Revision storage under concurrent writes, interruptions and migration."""

from __future__ import annotations

import io
import multiprocessing
import os
import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

import pytest

from memoket_kite import StorageError
from memoket_kite.agent import PERSON, AgentMemory, Caller, NoteInput
from memoket_kite.agent.storage import database as sql
from memoket_kite.agent.storage import receipt_log, schema, store
from memoket_kite.agent.storage.files import MemorySidecar
from memoket_kite.agent.storage.maintenance.archive import read_export
from memoket_kite.agent.storage.maintenance.recovery import (
    export_memory,
    import_memory,
    repair_memory,
)
from memoket_kite.agent.storage.notes import codebook
from memoket_kite.agent.storage.notes.edit import Edit
from memoket_kite.agent.storage.store import MemoryFile
from memoket_kite.core.algebra import Store

from .helpers import assert_absent_from_files, join_children, remember_id

_START = "Marigold ferries leave at dawn."
_NEXT = "Lighthouse ferries leave at noon."
_QUOTE = "Velvet harbor dispatch confirmed the route."
_DATE = "2027-02-01"
_LATER = "2031-12-30"
_EXIT = 71


def _clock():
    return datetime(2026, 12, 12, 12, tzinfo=timezone.utc)


def _call(path, home, project, agent, action, key):
    memory = AgentMemory(
        path,
        home=home,
        project=project,
        caller=PERSON if agent == "user" else Caller.agent(agent),
        clock=_clock,
    )
    if action == "extend":
        memory.extend(key, _LATER)
    elif action == "merge":
        memory.remember([NoteInput(_START, source=f"file:{agent}.md")])
    elif action == "supersede":
        result = memory.remember(
            [NoteInput(f"{agent} changes the harbor schedule.", supersedes=[key])]
        )
        assert result.get("superseded") == [key] or result["not_found"] == [key]
    elif action == "history":
        assert memory.history(key)["notes"][0]["id"] == key
    else:
        memory.forget([key], chain=action == "chain")


def _race(args, start):
    start.wait(timeout=30)
    _call(*args)


def _together(memory_file, home, demo, key, tasks):
    ctx = multiprocessing.get_context("spawn")
    start = ctx.Barrier(len(tasks))
    children = [
        ctx.Process(target=_race, args=((memory_file, home, demo, agent, op, key), start))
        for agent, op in tasks
    ]
    for child in children:
        child.start()
    join_children(children)


def test_concurrent_revision_writes_are_serialized(open_as, memory_file, home, demo):
    memory = open_as()
    key = remember_id(memory, _START, valid_until=_DATE)
    _together(memory_file, home, demo, key, [("cursor", "merge"), ("zed", "merge")])
    (note,) = memory._file.snapshot().notes
    assert {s.by for s in note.contributors} == {"codex", "cursor", "zed"}
    _together(memory_file, home, demo, key, [("user", "extend"), ("codex", "withdraw")])
    (note,) = memory._file.snapshot().notes
    assert note.valid_until == _LATER and {s.by for s in note.contributors} == {"cursor", "zed"}
    _together(memory_file, home, demo, key, [("cursor", "supersede"), ("zed", "supersede")])
    old, head = memory.history(key)["notes"]
    assert old["superseded_by"] == head["id"]
    assert len(memory.overview()["notes"]) == 1
    _together(memory_file, home, demo, key, [("cursor", "withdraw"), ("zed", "withdraw")])
    assert memory.history(head["id"])["notes"] == [head]
    assert memory.remember([NoteInput(_START)])["refused"][0]["code"] == "forgotten"


def _halt(*_args, **_kwargs):
    os._exit(_EXIT)


def _interrupted(args, step):
    if step.startswith("sql:"):
        original = Edit.__init__

        def watch(self, *params, **kwargs):
            original(self, *params, **kwargs)
            self._db.set_trace_callback(
                lambda statement: _halt() if statement.startswith(step[4:]) else None
            )

        Edit.__init__ = watch
    elif step == "truncate":
        sql.truncate = _halt
    elif step == "snapshot":
        MemorySidecar.keep_version = _halt
    elif step == "receipt":
        receipt_log.append = _halt
    elif step == "clear":
        store._clear_erase = _halt
    else:
        Edit.commit = _halt
    _call(*args)


@pytest.mark.parametrize(
    "action,step",
    [
        (action, step)
        for action in ["supersede", "merge", "extend", "withdraw", "chain"]
        for step in ["validate", "sql:COMMIT", "snapshot", "receipt"]
    ]
    + [
        ("supersede", "sql:UPDATE notes SET superseded_by"),
        ("supersede", "sql:INSERT INTO history"),
        ("withdraw", "sql:UPDATE notes SET sources"),
        ("withdraw", "sql:INSERT INTO tombstones"),
        ("chain", "sql:DELETE FROM notes"),
        ("chain", "sql:INSERT INTO tombstones"),
        *((action, step) for action in ["withdraw", "chain"] for step in ["truncate", "clear"]),
    ],
)
def test_repair_keeps_only_committed_revision_changes_after_interruption(
    action, step, open_as, memory_file, home, demo
):
    memory = open_as()
    key = remember_id(memory, _START, source=_QUOTE, valid_until=_DATE)
    if action in {"withdraw", "chain"}:
        open_as("zed").remember([NoteInput(_START, source="file:other.md")])
    if action == "chain":
        memory.remember([NoteInput(_NEXT, supersedes=[key])])
    actor = {"merge": "zed", "chain": "user", "extend": "user"}.get(action, "codex")
    before = memory._file.snapshot()
    ctx = multiprocessing.get_context("spawn")
    child = ctx.Process(
        target=_interrupted, args=((memory_file, home, demo, actor, action, key), step)
    )
    child.start()
    join_children([child], expected=_EXIT)
    repair_memory(memory_file, home)
    assert memory._file.sidecar.holds_current(memory._file.sidecar.xml_bytes())
    after = memory._file.snapshot()
    if step == "validate" or step.startswith("sql:"):
        assert after == before
    elif action == "supersede":
        old, head = after.notes
        assert old.superseded_by == head.id and old.superseded_by_agent == "codex"
    elif action == "extend":
        assert after.notes[0].valid_until == _LATER
    elif action == "merge":
        assert [source.by for source in after.notes[0].contributors] == ["codex", "zed"]
    else:
        if action == "chain":
            assert not after.notes
        else:
            (note,) = after.notes
            assert note.by == "zed" and note.sources == () and note.source == "file:other.md"
        erased = (_START, _NEXT) if action == "chain" else ()
        assert_absent_from_files(memory_file.parent, _QUOTE, *erased)
    assert memory.remember([NoteInput("The quay is clear.")])["stored"]


def test_history_ignores_uncommitted_changes(open_as):
    memory = open_as()
    key = remember_id(memory, _START)
    with memory._file.edit() as edit:
        edit.db.execute("UPDATE notes SET text='uncommitted'")
        assert open_as("zed").history(key)["notes"][0]["text"] == _START


def test_storage_rejects_project_links_across_projects(open_as, other):
    memory = open_as()
    remember_id(memory, _START)
    remember_id(open_as(project=other), _NEXT)
    with memory._file.edit() as edit:
        old, new = edit.snapshot.notes
        edit.supersede(old, new.id, by=new.by, at=new.at)
        with pytest.raises(StorageError, match="invalid successor"):
            edit.commit()


def test_revisions_survive_export_and_can_be_erased(open_as, home, memory_file, tmp_path, observer):
    memory = open_as()
    key = remember_id(memory, _START, source=_QUOTE)
    open_as("zed").remember([NoteInput(_START, source="port office", topics=["docks"])])
    memory.remember([NoteInput(_NEXT, supersedes=[key], valid_until=_DATE)])
    archive = tmp_path / "backup.tar.gz"
    export_memory(archive, memory_file, home)
    _, files = read_export(archive)
    frozen, _ = Store.load([io.BytesIO(files["agents.xml"])], allow_governed=True)
    assert set(frozen.facts) == {note.id for note in memory._file.snapshot().notes}
    other = memory_file.with_name("other.sqlite3")
    import_memory(archive, other, home)
    assert MemoryFile(other).snapshot() == memory._file.snapshot()
    assert import_memory(archive, other, home)["unchanged"]
    target = AgentMemory(other, caller=PERSON, project=memory.project, home=home)
    with observer(other):
        target.forget([key], chain=True)
        for path in [*sql.files(other), *target._file.sidecar.directory.rglob("*")]:
            if path.is_file():
                assert all(
                    word not in path.read_bytes()
                    for word in (b"Velvet", b"port office", b"Marigold", b"Lighthouse")
                ), path
    for text in (_START, _NEXT, _QUOTE, "port office"):
        agent = AgentMemory(other, caller=Caller.agent("zed"), project=memory.project, home=home)
        assert agent.remember([NoteInput(text)])["refused"][0]["code"] == "forgotten"
    with pytest.raises(StorageError, match="forgotten"):
        import_memory(archive, other, home, replace=True)


def _version_one(path: Path, project):
    from memoket_kite._durable import private_directory

    private_directory(path.parent)
    with closing(sqlite3.connect(path, isolation_level=None)) as db:
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("BEGIN IMMEDIATE")
        for statement in schema.MIGRATIONS[0]:
            db.execute(statement)
        db.execute("PRAGMA user_version=1")
        db.executemany(
            "INSERT INTO meta VALUES(?,?)",
            [
                ("memory_id", "legacy"),
                ("schema_version", "1"),
                ("format", "1"),
                ("governed", codebook.GOVERNED_BY),
            ],
        )
        db.execute("INSERT INTO projects VALUES(?,?)", (project.id, project.name))
        db.execute(
            """INSERT INTO notes VALUES
            (1, 'legacyF1', 'fact', ?, '', NULL, 'project', ?, ?, 'codex',
            '2026-12-12T10:00:00Z', 'agent', 'agent', 'external', '', 'legacy',
            '2026-12-12', NULL, NULL)""",
            (_START, project.id, project.name),
        )
        db.execute("COMMIT")
        sql.checkpoint(db)
    if os.name != "nt":
        path.chmod(0o600)


def test_upgrade_2_0_1_preserves_contributors(memory_file, demo, open_as, monkeypatch):
    _version_one(memory_file, demo)
    with closing(sqlite3.connect(memory_file)) as db, monkeypatch.context() as patch:
        patch.setattr(schema, "SCHEMA_VERSION", 3)
        schema.migrate(db, 1)
        sources = (
            '[{"by":"cursor","at":"2026-12-12T10:00:00Z","source":null,'
            '"topics":[],"kind":"fact","trust":"external"}]'
        )
        db.execute("UPDATE notes SET classes='health', sources=?", (sources,))
        db.commit()

    reader = open_as("zed")
    (note,) = reader._file.snapshot().notes
    assert [source.sensitive for source in note.contributors] == [(), ()]
    assert reader.history(note.id)["notes"][0]["text"] == _START
    with closing(sqlite3.connect(memory_file)) as db:
        assert schema.kite_schema(db)
        assert db.execute("PRAGMA user_version").fetchone() == (schema.SCHEMA_VERSION,)
        assert db.execute("SELECT sensitive FROM notes").fetchone() == (None,)
    assert remember_id(open_as("cursor"), _START, sensitive=["legal"]) == note.id
    assert reader.history(note.id)["notes"][0]["classes"] == ["legal"]


def test_concurrent_readers_upgrade_and_restore_schema_one(
    open_as,
    memory_file,
    home,
    demo,
):
    _version_one(memory_file, demo)
    file = open_as()._file
    file.sidecar.prepare()
    with sql.connection(memory_file, snapshot=True) as db:
        assert db.execute("SELECT note_id, at, action FROM history").fetchall() == []
        assert db.execute("SELECT superseded_by FROM notes").fetchone() == (None,)
        version = file.sidecar.keep_version(db)
    original = version.read_bytes()
    _together(memory_file, home, demo, "legacyF1", [("zed", "history"), ("cursor", "history")])
    with sql.connection(memory_file) as db:
        assert schema.kite_schema(db)
        assert db.execute("SELECT value FROM meta WHERE key='memory_id'").fetchone() == ("legacy",)
    assert version.read_bytes() == original
    memory_file.unlink()
    assert repair_memory(memory_file, home)["state"] == "restored"
    assert open_as().recall("ferries")["notes"][0]["id"] == "legacyF1"
    assert open_as().remember([NoteInput(_NEXT, supersedes=["legacyF1"])])["superseded"] == [
        "legacyF1"
    ]


def test_forgetting_middle_revision_preserves_successor_attribution(open_as):
    first = open_as()
    old = remember_id(first, _START)
    middle = remember_id(open_as("zed"), _NEXT, supersedes=[old])
    person = open_as(caller=PERSON)
    latest = remember_id(person, "Depart in the evening.", supersedes=[middle])
    person.forget([middle])
    previous, current = first.history(latest)["notes"]
    assert previous["superseded_by"] == latest
    assert previous["superseded_at"] == current["at"]
    assert previous["superseded_by_agent"] == current["by"] == "user"


def _assert_version_one(db):
    assert db.execute("PRAGMA user_version").fetchone() == (1,)
    assert db.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone() == ("1",)


def test_invalid_upgrade_preserves_schema_one(open_as, memory_file, demo):
    _version_one(memory_file, demo)
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        db.execute("UPDATE notes SET session_date='not a date'")
    with pytest.raises(StorageError, match="invalid Unit date"):
        open_as().overview()
    with closing(sqlite3.connect(memory_file)) as db:
        _assert_version_one(db)
        assert not {"valid_until", "sources"} & {
            row[1] for row in db.execute("PRAGMA table_info(notes)")
        }


def _exit_during_upgrade(path, home, project, step):
    configure = sql._configure

    def stop(db, *, new):
        configure(db, new=new)
        db.set_trace_callback(lambda statement: _halt() if statement.startswith(step) else None)

    sql._configure = stop
    _call(path, home, project, "cursor", "history", "legacyF1")


@pytest.mark.parametrize(
    "step",
    [
        *schema.MIGRATIONS[1],
        "PRAGMA user_version=2",
        *schema.MIGRATIONS[2],
        "PRAGMA user_version=3",
        "COMMIT",
    ],
)
def test_interrupted_upgrade_retries_from_schema_one(memory_file, open_as, home, demo, step):
    _version_one(memory_file, demo)
    ctx = multiprocessing.get_context("spawn")
    child = ctx.Process(target=_exit_during_upgrade, args=(memory_file, home, demo, step))
    child.start()
    join_children([child], expected=_EXIT)
    with closing(sqlite3.connect(memory_file)) as db:
        _assert_version_one(db)
    assert open_as().history("legacyF1")["notes"][0]["text"] == _START
    with sql.connection(memory_file) as db:
        assert schema.kite_schema(db)


def test_cached_read_rechecks_sources_expiry_and_history(open_as, memory_file):
    reader = open_as("cursor")
    writer = open_as()
    old = remember_id(writer, _START)
    head = remember_id(writer, _NEXT, supersedes=[old])
    original = reader.history(head)["notes"]
    assert original[0]["superseded_by_agent"] == "codex"
    assert "sources" not in original[1]
    second = open_as("zed")
    second.remember([NoteInput(_NEXT, source=_QUOTE)])
    assert reader.recall("velvet")["notes"][0]["id"] == head
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        db.execute("UPDATE history SET by='alice'")
        assert reader.history(old)["notes"][0]["superseded_by_agent"] == "alice"
        db.execute("UPDATE notes SET valid_until='2000-01-01' WHERE id=?", (head,))
        assert reader.overview()["totals"]["expired"] == 1
        db.execute("UPDATE notes SET valid_until=NULL WHERE id=?", (head,))
        assert reader.recall("velvet")["notes"]
    second.forget([head])
    assert reader.recall("velvet")["notes"] == []
    assert _QUOTE not in repr(reader._cache._seen._read_rows)
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        db.execute("UPDATE notes SET sources=CAST(sources AS BLOB) WHERE id=?", (head,))
    with pytest.raises(StorageError, match="binary data"):
        reader.history(old)


def test_rejoining_in_same_second_preserves_source_identity(memory_file, home, demo, tmp_path):
    from memoket_kite.agent.storage.notes.revisions import contribution_id

    first, second, third = [
        AgentMemory(memory_file, caller=Caller.agent(name), home=home, project=demo, clock=_clock)
        for name in ("codex", "cursor", "zed")
    ]
    key = remember_id(first, _START)
    second.remember([NoteInput(_START, source="file:two")])
    assert second.forget([key])["withdrawn"] == [key]
    second.remember([NoteInput(_START, source="file:three")])
    snapshot = second._file.snapshot()
    joined = contribution_id(key, snapshot.notes[0].sources[0])
    assert joined not in {item.id for item in snapshot.tombstones}
    third.remember([NoteInput(_START)])
    archive = tmp_path / "rejoined.tar.gz"
    export_memory(archive, memory_file, home)
    first.remember([NoteInput(_NEXT)])
    import_memory(archive, memory_file, home, replace=True)
    assert first.forget([key])["withdrawn"] == [key]
    archive = tmp_path / "promoted.tar.gz"
    export_memory(archive, memory_file, home)
    first.remember([NoteInput(_NEXT)])
    import_memory(archive, memory_file, home, replace=True)
    primary = second._file.snapshot().notes[0].contributors[0]
    assert primary.source == "file:three" and contribution_id(key, primary) == joined
    assert second.forget([key])["withdrawn"] == [key]
    with pytest.raises(StorageError, match="forgotten"):
        import_memory(archive, memory_file, home, replace=True)


def test_export_preserves_spelling_for_policy_checks(
    open_as, home, memory_file, tmp_path, write_policy
):
    first, second = open_as(), open_as("cursor")
    key = remember_id(first, "Café releases Friday.")
    variant = "ＣＡＦＥ\u0301  RELEASES friday!"
    assert remember_id(second, variant, source="file:saffron") == key
    archive = tmp_path / "spelling.tar.gz"
    export_memory(archive, memory_file, home)
    first.remember([NoteInput(_NEXT)])
    import_memory(archive, memory_file, home, replace=True)
    assert first.recall("saffron")["notes"]
    write_policy({"classes": {"restricted": {"tier": "never", "words": ["friday!"]}}})
    assert first.recall("saffron")["notes"] == []
    assert first.history(key)["notes"] == []
    assert second.forget([key])["withdrawn"] == [key]
    assert first.history(key)["notes"][0]["text"] == "Café releases Friday."
