"""SQLite connections, schema upgrades and file integrity."""

from __future__ import annotations

import multiprocessing
import os
import shutil
import sqlite3
import subprocess
import sys
import threading
from contextlib import closing, suppress
from pathlib import Path

import pytest

from memoket_kite import StorageError
from memoket_kite import _durable as durable_module
from memoket_kite.agent import PERSON, AgentMemory, Caller, NoteInput
from memoket_kite.agent.storage import schema
from memoket_kite.agent.storage.files import KEEP_SNAPSHOTS
from memoket_kite.agent.storage.maintenance.health import check_memory
from memoket_kite.agent.storage.maintenance.recovery import (
    export_memory,
    import_memory,
    repair_memory,
)
from memoket_kite.agent.storage.notes.edit import Edit
from memoket_kite.agent.storage.store import MemoryFile
from memoket_kite.cli import main

from .helpers import join_children, receipt_ops
from .sqlite_helpers import (
    FOLDS,
    damage_an_index,
    open_viewer,
)


@pytest.mark.parametrize("source", ["application", "header"])
def test_newer_schema_blocks_reads_writes_and_repair(open_as, memory_file, capsys, source):
    open_as().remember([NoteInput("The lighthouse is lit at dusk.")])
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        if source == "application":
            db.execute("UPDATE meta SET value = '9999' WHERE key = 'schema_version'")
        else:
            db.execute("PRAGMA user_version=9999")
    for args in (["overview"], ["remember", "Another note."], ["memory", "repair"]):
        assert main([*args, "--memory", str(memory_file)]) == 1
        output = capsys.readouterr()
        assert not output.out
        (line,) = output.err.splitlines()
        assert "schema" in line.lower() and "9999" in line and "upgrade" in line.lower()
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        if source == "application":
            assert db.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone() == (
                "9999",
            )
        else:
            assert db.execute("PRAGMA user_version").fetchone() == (9999,)


def test_write_connection_settings(open_as, monkeypatch):
    original = Edit.commit
    checked = []

    def check(edit):
        db = edit.db
        assert db.isolation_level is None and db.in_transaction
        assert db.execute("PRAGMA journal_mode").fetchone() == ("wal",)
        assert db.execute("PRAGMA synchronous").fetchone() == (2,)
        assert db.execute("PRAGMA secure_delete").fetchone() == (1,)
        assert db.execute("PRAGMA foreign_keys").fetchone() == (1,)
        assert 0 < db.execute("PRAGMA busy_timeout").fetchone()[0] < 2**31
        checked.append(True)
        return original(edit)

    monkeypatch.setattr(Edit, "commit", check)
    open_as().remember([NoteInput("The lighthouse is lit at dusk.")])
    assert checked


@pytest.mark.parametrize("suffix", ["", "-wal", "-shm"])
@pytest.mark.parametrize("link", ["hard", "symbolic"])
def test_linked_database_files_block_reads_and_writes(open_as, memory_file, tmp_path, suffix, link):
    if link == "symbolic" and os.name == "nt":
        pytest.skip("creating symbolic links requires additional rights")
    memory = open_as()
    memory.remember([NoteInput("The lighthouse is lit at dusk.")])
    path = Path(f"{memory_file}{suffix}")
    outside = tmp_path / "outside"
    if path.exists():
        path.replace(outside)
    else:
        outside.write_bytes(b"Keep this file intact.")
    before = outside.read_bytes()
    if link == "hard":
        os.link(outside, path)
    else:
        path.symlink_to(outside)
    with pytest.raises(StorageError, match="link"):
        memory.recall("lighthouse")
    with pytest.raises(StorageError, match="link"):
        memory.remember([NoteInput("Another note.")])
    assert outside.read_bytes() == before and path.samefile(outside)


def _interrupt_write(path, home, project, ready, stop):
    original = Edit.commit

    def pause_on_commit(edit):
        def trace(sql):
            if sql.strip().upper() == "COMMIT":
                ready.set()
                stop.wait(timeout=60)

        edit.db.set_trace_callback(trace)
        return original(edit)

    Edit.commit = pause_on_commit
    memory = AgentMemory(path, caller=Caller.agent("codex"), project=project, home=home)
    memory.remember([NoteInput(f"Interrupted batch item {i}.") for i in range(20)])


def test_interrupted_write_preserves_commits_and_releases_lock(open_as, memory_file, home, demo):
    memory = open_as()
    first = NoteInput("The lighthouse is lit at dusk.")
    memory.remember([first])
    ctx = multiprocessing.get_context("spawn")
    ready, stop = ctx.Event(), ctx.Event()
    writer = ctx.Process(target=_interrupt_write, args=(memory_file, home, demo, ready, stop))
    writer.start()
    try:
        assert ready.wait(timeout=30), "write did not reach COMMIT"
    finally:
        if writer.is_alive():
            writer.kill()
        writer.join(timeout=30)
    assert writer.exitcode
    assert receipt_ops(memory) == ["remember"]
    assert [row["text"] for row in open_as().overview()["notes"]] == [first.text]
    assert open_as().remember([NoteInput("After the interruption.")])["stored"]
    assert open_as().projects()[0]["notes"] == 2


def test_unsupported_sqlite_blocks_database_creation(open_as, memory_file, monkeypatch):
    monkeypatch.setattr(sqlite3, "sqlite_version_info", (3, 21, 0))
    with pytest.raises(StorageError, match="SQLite 3.22"):
        open_as().remember([NoteInput("Beacon uses port 7070.")])
    assert not memory_file.exists()
    assert not list(memory_file.parent.rglob("staging-*"))


def test_schema_upgrade_runs_once_and_preserves_notes(open_as, memory_file, monkeypatch):

    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        meta = dict(db.execute("SELECT key, value FROM meta"))
        assert meta["schema_version"] == str(schema.SCHEMA_VERSION)
        assert meta["format"] == "1" and len(meta["policy_fingerprint"]) == 64
        assert db.execute("SELECT superseded_by FROM notes").fetchall() == [(None,)]
        assert db.execute("SELECT count(*) FROM history").fetchone() == (0,)
    migration = ("CREATE TABLE extra (name TEXT)", "INSERT INTO extra VALUES ('ready')")
    monkeypatch.setattr(schema, "MIGRATIONS", (*schema.MIGRATIONS, migration))
    monkeypatch.setattr(schema, "SCHEMA_VERSION", len(schema.MIGRATIONS))
    for _ in range(2):
        (note,) = open_as().recall("beacon")["notes"]
        assert note["text"] == "Beacon uses port 7070."
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        assert db.execute("SELECT name FROM extra").fetchall() == [("ready",)]
        current = dict(db.execute("SELECT key, value FROM meta"))
    assert current == meta | {"schema_version": str(schema.SCHEMA_VERSION)}


def test_newer_header_protects_unknown_schema(open_as, memory_file):
    from memoket_kite.agent.storage.maintenance.recovery import repair_memory

    open_as().remember([NoteInput("The lighthouse is lit at dusk.")])
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        db.execute("DROP TABLE meta")
        db.execute("PRAGMA user_version=999")
    with pytest.raises(StorageError, match="newer KITE schema version 999"):
        repair_memory(memory_file)
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        assert db.execute("PRAGMA user_version").fetchone() == (999,)


def test_repair_restores_identity_after_binary_text_damage(open_as, memory_file):
    from memoket_kite.agent.storage.maintenance.recovery import repair_memory

    memory = open_as()
    memory.remember([NoteInput("The lighthouse is lit at dusk.")])
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        identity = db.execute("SELECT value FROM meta WHERE key='memory_id'").fetchone()
        db.execute("UPDATE notes SET text=?", (b"unreadable private bytes",))
    with pytest.raises(StorageError, match="binary data.*kite memory repair") as stopped:
        memory.recall("lighthouse")
    assert "private bytes" not in str(stopped.value)
    repair = repair_memory(memory_file)
    assert repair["state"] == "restored"
    assert repair["damaged"]["notes"] == 1
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        assert db.execute("SELECT value FROM meta WHERE key='memory_id'").fetchone() == identity
    assert memory.recall("lighthouse")["notes"][0]["text"] == "The lighthouse is lit at dusk."


def _write_schema(path: Path, name: str, statement: object) -> None:
    """Replace the stored CREATE statement to simulate schema damage."""
    with closing(sqlite3.connect(path, isolation_level=None)) as db:
        try:
            db.execute("PRAGMA writable_schema=ON")
            db.execute(
                "UPDATE sqlite_master SET sql=CAST(? AS TEXT) WHERE name=?", (statement, name)
            )
        except sqlite3.DatabaseError as error:
            pytest.skip(f"this SQLite refuses to change its schema: {error}")


@pytest.mark.parametrize("damaged", ["database", "newest snapshot"])
def test_repair_recovers_from_invalid_utf8_schema(open_as, memory_file, damaged):
    memory = open_as()
    for number in range(3):
        memory.remember([NoteInput(f"Harbor crane {number} lifts containers.")])
    versions = MemoryFile(memory_file).sidecar.versions()
    target = memory_file if damaged == "database" else versions[0]
    # SQLite may quote invalid UTF-8 in a schema error.
    _write_schema(target, "history", b"CREATE TABE\xbc history")
    if damaged == "newest snapshot":
        memory_file.write_bytes(memory_file.read_bytes()[:50])
    with pytest.raises(StorageError, match="kite memory repair"):
        open_as().recall("harbor")
    report = repair_memory(memory_file)
    restored = versions[0] if damaged == "database" else versions[1]
    assert (report["state"], report["restored"]["snapshot"]) == ("restored", restored.name)
    assert len(open_as().recall("harbor")["notes"]) == (3 if damaged == "database" else 2)


@pytest.mark.parametrize("value", [None, 7])
def test_reads_and_writes_report_invalid_text_fields(open_as, memory_file, value):
    memory = open_as()
    for number in range(2):
        memory.remember([NoteInput(f"Harbor crane {number} lifts containers.")])
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        (schema,) = db.execute("SELECT sql FROM sqlite_master WHERE name='notes'").fetchone()
    # Without a declared type, the column keeps an integer as an integer.
    _write_schema(memory_file, "notes", schema.replace("topics TEXT NOT NULL", "topics"))
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        db.execute(
            "UPDATE notes SET topics=? WHERE position=(SELECT max(position) FROM notes)", (value,)
        )
    _write_schema(memory_file, "notes", schema)
    for call in (
        lambda: open_as().recall("harbor"),
        lambda: open_as().remember([NoteInput("Harbor crane four.")]),
    ):
        with pytest.raises(StorageError, match="non-text value in a field.*kite memory repair"):
            call()
    assert repair_memory(memory_file)["state"] == "restored"
    assert len(open_as().recall("harbor")["notes"]) == 2


def test_failed_integrity_check_preserves_snapshots(open_as, memory_file, tmp_path):
    memory = open_as()
    for number in range(3):
        memory.remember([NoteInput(f"Beacon note {number} is kept.")])
    file = MemoryFile(memory_file)
    kept = {version.name: version.read_bytes() for version in file.sidecar.versions()}
    damage_an_index(memory_file)
    assert len(open_as().recall("beacon kept")["notes"]) == 3
    for number in range(KEEP_SNAPSHOTS + 1):
        with pytest.raises(StorageError, match="integrity checks.*kite memory repair"):
            open_as().remember([NoteInput(f"Atlas step {number} uses port 8080.")])
    assert {version.name: version.read_bytes() for version in file.sidecar.versions()} == kept
    assert receipt_ops(memory) == ["remember", "remember", "remember", "recall"]
    report = repair_memory(memory_file)
    assert (report["state"], report["restored"]["snapshot"]) == ("restored", "000003.sqlite3")
    assert len(open_as().recall("beacon kept")["notes"]) == 3
    assert export_memory(tmp_path / "after.tar.gz", memory_file)["notes"] == 3


@pytest.mark.parametrize("link", ["hard", "symbolic"])
@pytest.mark.usefixtures("private_parent")
def test_linked_snapshots_allow_pruning_and_repair(open_as, memory_file, tmp_path, capsys, link):
    if link == "symbolic" and os.name == "nt":
        pytest.skip("creating symbolic links requires additional rights")
    memory = open_as()
    file = MemoryFile(memory_file)

    def link_newest(outside: Path) -> Path:
        newest = file.sidecar.versions()[0]
        if link == "hard":
            os.link(newest, outside)
        else:
            newest.replace(outside)
            newest.symlink_to(outside)
        return newest

    memory.remember([NoteInput("Beacon uses port 7070.")])
    first = tmp_path / "first.sqlite3"
    link_newest(first)
    before = first.read_bytes()
    for number in range(8):
        memory.remember([NoteInput(f"Atlas step {number} uses port 8080.")])
    assert len(file.sidecar.versions()) == KEEP_SNAPSHOTS
    assert first.read_bytes() == before
    assert check_memory(memory_file)["problems"] == []

    newest = link_newest(tmp_path / "second.sqlite3")
    problems = check_memory(memory_file)["problems"]
    assert [line for line in problems if "is a link or has another hard link" in line]
    assert not [line for line in problems if "other users" in line]
    assert main(["memory", "repair", "--memory", str(memory_file)]) == 0
    assert "removed 1 snapshot names" in capsys.readouterr().out
    assert not os.path.lexists(newest) and (tmp_path / "second.sqlite3").is_file()
    assert check_memory(memory_file)["problems"] == []


def test_git_ignores_local_memory_files():
    root = Path(__file__).resolve().parents[2]
    git = shutil.which("git")
    if git is None or not (root / ".git").exists():
        pytest.skip("needs a git checkout of the repository")
    names = [
        f"kite-home/memory/{name}"
        for name in (
            "agents.xml",
            "agents.sqlite3",
            "agents.sqlite3-wal",
            "agents.sqlite3-shm",
            "agents.xml.migrated-20261216T033948Z",
            "agents.xml.kite/salt",
        )
    ]
    checked = subprocess.run(
        [git, "check-ignore", "--no-index", *names], cwd=root, capture_output=True, text=True
    )
    assert checked.stdout.split() == names


@pytest.mark.parametrize("folds", [True, False])
def test_suffix_matching_respects_filesystem_case_rules(tmp_path, monkeypatch, folds):
    monkeypatch.setattr(durable_module, "folds_case", lambda folder: folds)
    for spelling in ("team.SQLITE3", "team.XML", "team.ſqlite3"):
        file = MemoryFile(tmp_path / spelling)
        if folds:
            assert (file.path.name, file.legacy.name) == ("team.sqlite3", "team.xml")
            assert file.sidecar.directory.name == "team.xml.kite"
        else:
            assert (file.path.name, file.legacy) == (spelling, None)
            assert file.sidecar.directory.name == f"{spelling}.kite"
    exact = MemoryFile(tmp_path / "Team.sqlite3")
    assert (exact.path.name, exact.legacy.name) == ("Team.sqlite3", "Team.xml")


def _first_writer(path, home, project, start, publishing, number):
    original = MemoryFile._publish

    def publish(self, staged, **options):
        # With a shared lock only one writer can reach publication.
        with suppress(threading.BrokenBarrierError):
            publishing.wait(timeout=3)
        return original(self, staged, **options)

    MemoryFile._publish = publish
    start.wait(timeout=30)
    memory = AgentMemory(path, caller=Caller.agent("codex"), project=project, home=home)
    memory.remember([NoteInput(f"Writer {number} saved this note.")])


@FOLDS
@pytest.mark.usefixtures("private_parent")
def test_concurrent_writers_using_case_aliases_share_one_lock(tmp_path, home, demo):
    folder = tmp_path / "team"
    folder.mkdir()
    ctx = multiprocessing.get_context("spawn")
    start, publishing = ctx.Barrier(2), ctx.Barrier(2)
    writers = [
        ctx.Process(target=_first_writer, args=(folder / name, home, demo, start, publishing, n))
        for n, name in enumerate(["team.sqlite3", "team.SQLITE3"])
    ]
    for writer in writers:
        writer.start()
    join_children(writers, timeout=60)
    memory = AgentMemory(folder / "team.sqlite3", caller=PERSON, project=demo, home=home)
    texts = sorted(row["text"] for row in memory.overview()["notes"])
    assert texts == ["Writer 0 saved this note.", "Writer 1 saved this note."]
    assert [path.name for path in folder.glob("*.kite")] == ["team.xml.kite"]


@pytest.mark.usefixtures("private_parent")
def test_first_write_preserves_concurrently_created_database(
    open_as, memory_file, tmp_path, demo, monkeypatch
):
    other = AgentMemory(tmp_path / "other.sqlite3", caller=PERSON, project=demo, home=tmp_path)
    other.remember([NoteInput("Someone else's memory.")])
    original = MemoryFile._publish

    def appear(self, staged, **options):
        shutil.copyfile(other.path, self.path)
        os.chmod(self.path, 0o600)
        return original(self, staged, **options)

    monkeypatch.setattr(MemoryFile, "_publish", appear)
    with pytest.raises(StorageError, match="appeared while KITE was writing it"):
        open_as().remember([NoteInput("Beacon uses port 7070.")])
    assert memory_file.read_bytes() == other.path.read_bytes()


@pytest.mark.parametrize(
    "corruption",
    [
        "UPDATE notes SET session_id=''",
        "UPDATE notes SET source_id=NULL",
        "UPDATE notes SET classes=CAST('private' AS BLOB)",
    ],
)
def test_unloadable_database_blocks_writes_and_preserves_snapshots(
    open_as, memory_file, tmp_path, corruption
):
    memory = open_as()
    memory.remember([NoteInput("The original note.", source="file:design.md")])
    file = MemoryFile(memory_file)
    kept = {version.name: version.read_bytes() for version in file.sidecar.versions()}
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        db.execute(corruption)
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    # Retained tracebacks can keep SQLite cursors alive.
    failures = []
    for number in range(KEEP_SNAPSHOTS + 1):
        with pytest.raises(
            StorageError, match="previous file is unchanged.*kite memory repair"
        ) as failure:
            memory.remember([NoteInput(f"Additional note {number}.")])
        failures.append(failure.value)
    assert {version.name: version.read_bytes() for version in file.sidecar.versions()} == kept
    assert receipt_ops(memory) == ["remember"]
    assert repair_memory(memory_file)["state"] == "restored"
    assert [row["text"] for row in open_as().overview()["notes"]] == ["The original note."]
    assert export_memory(tmp_path / "after.tar.gz", memory_file)["notes"] == 1


@pytest.mark.parametrize(
    "operation, corruption",
    [
        ("remember", "UPDATE notes SET classes=x'00' WHERE position=1"),
        ("remember", "UPDATE notes SET session_date=x'00' WHERE position=1"),
        ("remember", "UPDATE meta SET value=x'00' WHERE key='format'"),
        ("remember", "INSERT INTO tombstones(id) VALUES (x'00'), ('gone')"),
        ("recall", "UPDATE notes SET text=x'00' WHERE position=1"),
    ],
)
def test_retained_error_releases_writer_and_checkpoint(open_as, memory_file, operation, corruption):
    memory = open_as()
    memory.remember([NoteInput("First note."), NoteInput("Second note.")])
    with closing(sqlite3.connect(memory_file, isolation_level=None, timeout=0)) as db:
        db.execute(corruption)
        assert not db.in_transaction
        with pytest.raises(StorageError, match="binary data") as failure:
            if operation == "recall":
                memory.recall("note")
            else:
                memory.remember([NoteInput("Third note.")])
        db.execute("BEGIN IMMEDIATE")
        db.execute("ROLLBACK")
        assert db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall() == [(0, 0, 0)]
        assert "kite memory repair" in str(failure.value)


def _sqlite_database(path: Path) -> None:
    with closing(sqlite3.connect(path, isolation_level=None)) as db:
        db.execute("CREATE TABLE kept (value TEXT)")
        db.execute("INSERT INTO kept VALUES ('an unrelated database')")


@pytest.mark.parametrize("neighbour", ["memory", "database", "text"])
@pytest.mark.usefixtures("private_parent")
def test_sqlite_auxiliary_names_preserve_unrelated_files(tmp_path, home, demo, neighbour):
    folder = tmp_path / "team"
    folder.mkdir()
    research = folder / "research"
    names = ["research-journal"] if neighbour == "memory" else ["research-wal", "research-journal"]
    if neighbour == "memory":
        journal = AgentMemory(folder / "research-journal", caller=PERSON, project=demo, home=home)
        journal.remember([NoteInput("The journal memory keeps this note.")])
    for name in names if neighbour != "memory" else []:
        if neighbour == "database":
            _sqlite_database(folder / name)
        else:
            (folder / name).write_text("a file of the person's\n")
    before = {name: (folder / name).read_bytes() for name in names}
    memory = AgentMemory(research, caller=PERSON, project=demo, home=home)
    for call in (
        lambda: memory.remember([NoteInput("Research note.")]),
        memory.overview,
        lambda: repair_memory(research),
    ):
        with pytest.raises(StorageError, match="is not a file SQLite made for the database"):
            call()
    problems = check_memory(research, home)["problems"]
    assert [line for line in problems if "is not a file SQLite made for the database" in line]
    assert {name: (folder / name).read_bytes() for name in names} == before
    assert not research.exists() and not (folder / "research.kite").exists()
    if neighbour == "memory":
        (note,) = journal.recall("journal memory")["notes"]
        assert note["text"] == "The journal memory keeps this note."


@pytest.mark.usefixtures("private_parent")
def test_database_path_cannot_use_another_database_auxiliary_name(tmp_path, home, demo):
    folder = tmp_path / "team"
    research = AgentMemory(folder / "research", caller=PERSON, project=demo, home=home)
    research.remember([NoteInput("Research note.")])
    for name in ("research-journal", "research-wal", "research-shm"):
        clash = AgentMemory(folder / name, caller=PERSON, project=demo, home=home)
        with pytest.raises(StorageError, match="is the name SQLite gives a file of the database"):
            clash.remember([NoteInput("A note that never lands.")])
        assert not (folder / f"{name}.kite").exists()
    assert [row["text"] for row in research.overview()["notes"]] == ["Research note."]


def _archive(tmp_path: Path, home: Path, demo) -> str:
    """An export of another memory, for an import to install."""
    other = AgentMemory(tmp_path / "other.sqlite3", caller=PERSON, project=demo, home=home)
    other.remember([NoteInput("Another memory's note.")])
    return export_memory(tmp_path / "other.tar.gz", other.path)["path"]


@FOLDS
@pytest.mark.usefixtures("private_parent")
def test_auxiliary_name_collision_respects_case_aliases(tmp_path, home, demo):
    folder = tmp_path / "team"
    research = AgentMemory(folder / "Research", caller=PERSON, project=demo, home=home)
    research.remember([NoteInput("Research note.")])
    archive = _archive(tmp_path, home, demo)
    before = sorted(path.name for path in folder.iterdir())
    for name in ("Research-Journal", "research-Wal", "RESEARCH-SHM", "Research-ſhm"):
        clash = AgentMemory(folder / name, caller=PERSON, project=demo, home=home)
        for call in (
            lambda: clash.remember([NoteInput("A note that never lands.")]),
            lambda: repair_memory(folder / name),
            lambda: import_memory(archive, folder / name, replace=True),
        ):
            with pytest.raises(
                StorageError, match="is the name SQLite gives a file of the database"
            ):
                call()
        assert sorted(path.name for path in folder.iterdir()) == before
    assert [row["text"] for row in research.overview()["notes"]] == ["Research note."]


@FOLDS
@pytest.mark.usefixtures("private_parent")
def test_import_preserves_live_wal_under_case_alias(tmp_path, home, demo):
    folder = tmp_path / "team"
    research = AgentMemory(folder / "research", caller=PERSON, project=demo, home=home)
    research.remember([NoteInput("Research note zero.")])
    archive = _archive(tmp_path, home, demo)
    alias = folder / "research-Wal"
    taken = "is the name SQLite gives a file of the database"
    with closing(open_viewer(research.path)) as viewer:
        viewer.execute("BEGIN")
        viewer.execute("SELECT count(*) FROM notes").fetchone()
        research.remember([NoteInput("Research note one is only in the log.")])
        log = Path(f"{research.path}-wal").read_bytes()
        assert log
        for call in (
            lambda: import_memory(archive, alias, replace=True),
            lambda: repair_memory(alias),
            AgentMemory(alias, caller=PERSON, project=demo, home=home).overview,
        ):
            with pytest.raises(StorageError, match=taken):
                call()
        assert [line for line in check_memory(alias)["problems"] if taken in line]
        assert Path(f"{research.path}-wal").read_bytes() == log
        assert not list(folder.glob("*.kite/damaged-*"))
        viewer.execute("COMMIT")
    texts = sorted(row["text"] for row in research.overview()["notes"])
    assert texts == ["Research note one is only in the log.", "Research note zero."]


def test_restore_removes_only_stale_sqlite_log(open_as, memory_file, observer):
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    with observer(memory_file):
        memory.remember([NoteInput("Atlas uses port 8080.")])
        wal = Path(f"{memory_file}-wal").read_bytes()
    assert wal[:4] in (bytes.fromhex("377f0682"), bytes.fromhex("377f0683"))
    memory_file.unlink()
    Path(f"{memory_file}-wal").write_bytes(wal)
    Path(f"{memory_file}-journal").write_bytes(b"")
    assert repair_memory(memory_file)["state"] == "restored"
    assert not Path(f"{memory_file}-wal").exists() or Path(f"{memory_file}-wal").read_bytes() != wal
    assert Path(f"{memory_file}-journal").read_bytes() == b""
    texts = sorted(row["text"] for row in open_as().overview()["notes"])
    assert texts == ["Atlas uses port 8080.", "Beacon uses port 7070."]
    assert check_memory(memory_file)["problems"] == []


@pytest.mark.parametrize(
    "suffix,start",
    [
        ("-shm", (3007000).to_bytes(4, sys.byteorder)[:3]),
        ("-shm", bytes(32)),
        ("-wal", b""),
        ("-wal", bytes.fromhex("377f06")),
        ("-journal", b""),
    ],
)
def test_partial_auxiliary_files_are_valid(open_as, memory_file, suffix, start):
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    Path(f"{memory_file}{suffix}").write_bytes(start)
    os.chmod(f"{memory_file}{suffix}", 0o600)
    assert [row["text"] for row in memory.recall("beacon")["notes"]] == ["Beacon uses port 7070."]
    assert memory.remember([NoteInput("Atlas uses port 8080.")])["stored"]
    assert check_memory(memory_file)["problems"] == []
