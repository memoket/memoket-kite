"""Erasure across snapshots, active readers and interrupted writes."""

from __future__ import annotations

import errno
import io
import json
import multiprocessing
import os
import signal
import sqlite3
from contextlib import closing
from pathlib import Path

import pytest

from memoket_kite import StorageError
from memoket_kite import _durable as durable_module
from memoket_kite.agent import AgentMemory, Caller, NoteInput
from memoket_kite.agent.storage import database as sql
from memoket_kite.agent.storage.maintenance.health import check_memory
from memoket_kite.agent.storage.maintenance.recovery import (
    export_memory,
    import_memory,
    repair_memory,
)
from memoket_kite.agent.storage.store import MemoryFile
from memoket_kite.cli import main
from memoket_kite.core.algebra import Store
from tests.fake_windows import assert_private

from .helpers import holding, join_children, receipt_ops
from .sqlite_helpers import (
    LEGACY_TEXT,
    POSIX,
    damage_an_index,
    open_viewer,
    spoil_date_on_marker_change,
    write_legacy,
)

INTERRUPTED = 87 if os.name == "nt" else -signal.SIGKILL


@pytest.mark.parametrize("operation", ["forget", "replace"])
def test_erase_clears_open_wal_and_snapshots(open_as, memory_file, operation, observer):
    memory = open_as()
    memory.remember([NoteInput("The lighthouse is lit at dusk.")])
    with observer(memory_file):
        note = NoteInput(LEGACY_TEXT, topics=["sundial"], source="the argent manual")
        (entry,) = memory.remember([note])["stored"]
        wal = Path(f"{memory_file}-wal")
        shm = Path(f"{memory_file}-shm")
        assert LEGACY_TEXT.encode() in wal.read_bytes()
        snapshots = memory.receipts_path.parent / "snapshots"
        assert any(LEGACY_TEXT.encode() in file.read_bytes() for file in snapshots.iterdir())
        for path in (memory_file, wal, shm, *snapshots.iterdir()):
            assert_private(path)
        if operation == "forget":
            result = memory.forget([entry["id"]])
        else:
            result = memory.remember([NoteInput("Use new optics.", replaces=[entry["id"]])])
        assert result["forgot"] == [entry["id"]]
        files = {file for file in memory_file.parent.rglob("*") if file.is_file()}
        assert {memory_file, wal, shm} <= files
        assert wal.stat().st_size == 0
        for file in files:
            data = file.read_bytes()
            for word in (b"zircon", b"sundial", b"argent"):
                assert word not in data, file


def test_hard_linked_snapshot_blocks_forget(open_as, tmp_path):
    memory = open_as()
    (entry,) = memory.remember([NoteInput(LEGACY_TEXT)])["stored"]
    (snapshot,) = (memory.receipts_path.parent / "snapshots").glob("*.sqlite3")
    alias = tmp_path / "alias"
    os.link(snapshot, alias)
    with pytest.raises(StorageError, match="hard link"):
        memory.forget([entry["id"]])
    assert memory.recall("lighthouse")["notes"][0]["id"] == entry["id"]
    alias.unlink()
    assert memory.forget([entry["id"]])["forgot"] == [entry["id"]]


@pytest.fixture
def short_waits(monkeypatch):
    """Limit waits for a concurrent reader."""
    monkeypatch.setattr(sql, "BUSY_MS", 100)


@pytest.mark.parametrize("operation", ["forget", "replace"])
def test_delayed_erase_keeps_receipt_and_finishes_on_next_write(
    open_as, memory_file, short_waits, capsys, operation
):
    memory = open_as()
    memory.remember([NoteInput("The lighthouse is lit at dusk.")])
    (entry,) = memory.remember([NoteInput(LEGACY_TEXT)])["stored"]
    with closing(open_viewer(memory_file)) as viewer:
        viewer.execute("BEGIN")
        viewer.execute("SELECT count(*) FROM notes").fetchone()
        held = "the memory was changed, but another program reading .*kite memory repair"
        with pytest.raises(StorageError, match=held):
            if operation == "forget":
                memory.forget([entry["id"]])
            else:
                memory.remember([NoteInput("Use new optics.", replaces=[entry["id"]])])
        viewer.execute("COMMIT")
        last = json.loads(memory.receipts_path.read_text().splitlines()[-1])
        assert (last["op"], last["forgot"]) == (
            "forget" if operation == "forget" else "remember",
            [entry["id"]],
        )
        assert memory.recall("zircon")["notes"] == []
        assert holding(memory_file.parent, b"zircon") != []
        problems = check_memory(memory_file)["problems"]
        assert any("the text it erased is still in the files" in line for line in problems)
        assert main(["memory", "check", "--memory", str(memory_file)]) == 1
        assert "kite memory repair" in capsys.readouterr().err

        memory.remember([NoteInput("Beacon uses port 7070.")])
        files = {path for path in memory_file.parent.rglob("*") if path.is_file()}
        assert {Path(f"{memory_file}-wal"), Path(f"{memory_file}-shm")} <= files
        assert holding(memory_file.parent, b"zircon") == []
        assert check_memory(memory_file)["problems"] == []


def test_repair_completes_delayed_erase(open_as, memory_file, short_waits, capsys):
    memory = open_as()
    (entry,) = memory.remember([NoteInput(LEGACY_TEXT)])["stored"]
    repair = ["memory", "repair", "--memory", str(memory_file)]
    with closing(open_viewer(memory_file)) as viewer:
        viewer.execute("BEGIN")
        viewer.execute("SELECT count(*) FROM notes").fetchone()
        with pytest.raises(StorageError, match="the memory was changed, but another program"):
            memory.forget([entry["id"]])
        assert main(repair) == 1
        assert "another program reading" in capsys.readouterr().err
        viewer.execute("COMMIT")
    assert main(repair) == 0
    assert "erased the text of forgotten notes" in capsys.readouterr().out
    assert holding(memory_file.parent, b"zircon") == []
    assert receipt_ops(memory) == ["remember", "forget"]
    assert check_memory(memory_file)["problems"] == []
    assert main(repair) == 0
    assert "erased the text" not in capsys.readouterr().out


def _interrupt(*args, **kwargs):
    """Exit the child at the selected write step without running Python cleanup."""
    if os.name == "nt":
        os._exit(INTERRUPTED)
    os.kill(os.getpid(), signal.SIGKILL)


def _interrupt_forget(path, home, project, note_id, step):
    if step == "truncate":
        sql.truncate = _interrupt
    else:
        MemoryFile._finish = _interrupt
    AgentMemory(path, caller=Caller.agent("codex"), project=project, home=home).forget([note_id])


@pytest.mark.parametrize("finish", ["repair", "write"])
def test_repair_detects_and_finishes_interrupted_erase(open_as, memory_file, home, demo, finish):
    memory = open_as()
    memory.remember([NoteInput("The lighthouse is lit at dusk.")])
    (entry,) = memory.remember([NoteInput(LEGACY_TEXT)])["stored"]
    ctx = multiprocessing.get_context("spawn")
    forget = ctx.Process(
        target=_interrupt_forget, args=(memory_file, home, demo, entry["id"], "truncate")
    )
    forget.start()
    join_children([forget], expected=INTERRUPTED, timeout=60)
    assert memory.recall("zircon")["notes"] == []
    assert holding(memory_file.parent, b"zircon") != []
    problems = check_memory(memory_file)["problems"]
    assert any("the text it erased is still in the files" in line for line in problems)
    if finish == "repair":
        assert repair_memory(memory_file, home)["erased"]
    else:
        memory.remember([NoteInput("Beacon uses port 7070.")])
    assert holding(memory_file.parent, b"zircon") == []
    assert check_memory(memory_file)["problems"] == []


@POSIX
@pytest.mark.parametrize("layout", ["own", "chosen", "moved"])
def test_linked_memory_folder_supports_all_operations(tmp_path, home, demo, layout):
    real = tmp_path / "synced"
    if layout == "chosen":
        real.mkdir()
        (tmp_path / "team").symlink_to(real, target_is_directory=True)
        path = tmp_path / "team" / "shared.sqlite3"
    else:
        path = home / "memory" / "agents.sqlite3"
        if layout == "own":
            real.mkdir(mode=0o700)
            home.mkdir()
            (home / "memory").symlink_to(real, target_is_directory=True)
    memory = AgentMemory(path, caller=Caller.agent("codex"), project=demo, home=home)
    memory.remember([NoteInput("Beacon uses port 7070.")])
    if layout == "moved":
        (home / "memory").rename(real)
        (home / "memory").symlink_to(real, target_is_directory=True)
    (entry,) = memory.remember([NoteInput(LEGACY_TEXT)])["stored"]
    assert memory.forget([entry["id"]])["forgot"] == [entry["id"]]
    assert holding(real, b"zircon") == []
    assert repair_memory(path, home)["state"] == "whole"
    assert check_memory(path, home)["problems"] == []
    assert [note["text"] for note in memory.recall("beacon")["notes"]] == ["Beacon uses port 7070."]


@pytest.mark.parametrize("operation", ["forget", "replace"])
def test_invalid_erase_preserves_snapshots(open_as, memory_file, operation):
    memory = open_as()
    ids = [
        memory.remember([NoteInput(f"Beacon note {number} is kept.")])["stored"][0]["id"]
        for number in range(3)
    ]
    file = MemoryFile(memory_file)
    kept = {version.name: version.read_bytes() for version in file.sidecar.versions()}
    damage_an_index(memory_file)
    with pytest.raises(StorageError, match="integrity checks.*unchanged.*kite memory repair"):
        if operation == "forget":
            memory.forget([ids[-1]])
        else:
            memory.remember([NoteInput("Use the new optics.", replaces=[ids[-1]])])
    assert {version.name: version.read_bytes() for version in file.sidecar.versions()} == kept
    assert receipt_ops(memory) == ["remember"] * 3
    assert repair_memory(memory_file)["restored"]["snapshot"] == "000003.sqlite3"
    assert memory.forget([ids[-1]])["forgot"] == [ids[-1]]
    assert holding(memory_file.parent, b"note 2") == []


@pytest.mark.parametrize("operation", ["forget", "replace"])
@pytest.mark.parametrize(
    "action, key",
    [("INSERT", "erase_pending"), ("DELETE", "erase_pending"), ("DELETE", "migration_backup")],
)
def test_erase_validates_markers_before_removing_copies(
    open_as, memory_file, demo, operation, action, key
):
    original = write_legacy(memory_file.with_suffix(".xml"), demo)
    memory = open_as()
    memory.remember([NoteInput("The lighthouse is lit at dusk.")])
    file = MemoryFile(memory_file)
    kept = {version: version.read_bytes() for version in file.sidecar.versions()}
    assert kept
    before = file.sidecar.xml_bytes()
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        spoil_date_on_marker_change(db, action, key)
    with pytest.raises(StorageError, match="invalid Unit date.*unchanged.*kite memory repair"):
        if operation == "forget":
            memory.forget(["legacyF1"])
        else:
            memory.remember([NoteInput("Use the new optics.", replaces=["legacyF1"])])

    assert receipt_ops(memory) == ["migrate", "remember"]
    assert file.sidecar.migration_backup().read_bytes() == original
    assert {version: version.read_bytes() for version in file.sidecar.versions()} == kept
    assert file.sidecar.xml_bytes() == before
    for version in [None, *kept]:
        data = file.sidecar.xml_bytes(version)
        loaded, _ = Store.load([io.BytesIO(data)], allow_governed=True)
        assert "legacyF1" in loaded.facts


def test_resumed_erase_rolls_back_invalid_marker_changes(open_as, memory_file):
    open_as().remember([NoteInput("The lighthouse is lit at dusk.")])
    file = MemoryFile(memory_file)
    before = file.sidecar.xml_bytes()
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        db.execute("INSERT INTO meta(key, value) VALUES ('erase_pending', 'log')")
        spoil_date_on_marker_change(db, "DELETE", "erase_pending")
    with file.locked(), pytest.raises(StorageError):
        file.finish_erase()
    assert file.sidecar.xml_bytes() == before
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        assert db.execute("SELECT value FROM meta WHERE key='erase_pending'").fetchone() == ("log",)
        db.execute("DROP TRIGGER spoil")
    with file.locked():
        assert file.finish_erase()
        assert not file.finish_erase()


def test_erase_revalidates_after_concurrent_write(open_as, memory_file, monkeypatch):
    memory = open_as()
    first, other = memory.remember([NoteInput("The lens is blue."), NoteInput(LEGACY_TEXT)])[
        "stored"
    ]
    truncate = sql.truncate

    def change_schema(db, *, wait=True):
        done = truncate(db, wait=wait)
        if done and wait:
            # A separate writer can act after the erase commits and before cleanup.
            monkeypatch.setattr(sql, "truncate", truncate)
            with closing(sqlite3.connect(memory_file, isolation_level=None)) as writer:
                spoil_date_on_marker_change(writer, "DELETE", "erase_pending")
        return done

    monkeypatch.setattr(sql, "truncate", change_schema)
    with pytest.raises(StorageError, match="memory was changed.*erase record.*kite memory repair"):
        memory.forget([other["id"]])
    file = MemoryFile(memory_file)
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        assert db.execute("SELECT value FROM meta WHERE key='erase_pending'").fetchone() == ("log",)
    assert file.sidecar.versions()
    for version in [None, *file.sidecar.versions()]:
        loaded, _ = Store.load([io.BytesIO(file.sidecar.xml_bytes(version))], allow_governed=True)
        assert set(loaded.facts) == {first["id"]}


@pytest.mark.parametrize("operation", ["forget", "replace"])
def test_blocked_forget_can_be_retried(open_as, memory_file, monkeypatch, operation):
    memory = open_as()
    memory.remember([NoteInput("The lighthouse is lit at dusk.")])
    (entry,) = memory.remember([NoteInput(LEGACY_TEXT)])["stored"]
    newest = MemoryFile(memory_file).sidecar.versions()[0]
    unlink = durable_module._unlink

    def held(path, status, descriptor):
        if path.name == newest.name:
            raise PermissionError(errno.EPERM, "Operation not permitted", str(path))
        unlink(path, status, descriptor)

    def erase():
        if operation == "forget":
            return memory.forget([entry["id"]])["forgot"]
        return memory.remember([NoteInput("Use the new optics.", replaces=[entry["id"]])])

    with monkeypatch.context() as fault:
        fault.setattr(durable_module, "_unlink", held)
        with pytest.raises(
            StorageError, match="could not remove an older copy.*memory is unchanged"
        ):
            erase()
    assert receipt_ops(memory) == ["remember", "remember"]
    assert [row["id"] for row in memory.recall("zircon")["notes"]] == [entry["id"]]
    assert MemoryFile(memory_file).sidecar.versions() == [newest]
    assert check_memory(memory_file)["problems"] == []
    damage_an_index(memory_file)
    assert repair_memory(memory_file)["restored"]["snapshot"] == newest.name
    assert [row["id"] for row in memory.recall("zircon")["notes"]] == [entry["id"]]
    assert Path(os.environ["KITE_HOME"]) == memory_file.parent.parent
    assert erase()
    assert memory.recall("zircon")["notes"] == []
    assert holding(memory_file.parent, b"zircon") == []
    assert check_memory(memory_file)["problems"] == []
    assert len(MemoryFile(memory_file).sidecar.versions()) == 1


def test_repair_cannot_restore_forgotten_text_after_interruption(open_as, memory_file, home, demo):
    memory = open_as()
    memory.remember([NoteInput("The lighthouse is lit at dusk.")])
    (entry,) = memory.remember([NoteInput(LEGACY_TEXT)])["stored"]
    memory.remember([NoteInput("Harbor crane three.")])
    sidecar = MemoryFile(memory_file).sidecar.directory
    assert holding(sidecar, b"zircon")
    ctx = multiprocessing.get_context("spawn")
    forget = ctx.Process(
        target=_interrupt_forget, args=(memory_file, home, demo, entry["id"], "finish")
    )
    forget.start()
    join_children([forget], expected=INTERRUPTED, timeout=60)
    assert holding(sidecar, b"zircon") == []
    damage_an_index(memory_file)
    result = repair_memory(memory_file)
    assert result["state"] == "unrepaired" and "restored" not in result
    assert holding(sidecar, b"zircon") == []


def test_unchanged_import_finishes_delayed_erase(open_as, memory_file, short_waits, tmp_path):
    memory = open_as()
    memory.remember([NoteInput("The lighthouse is lit at dusk.")])
    (entry,) = memory.remember([NoteInput(LEGACY_TEXT)])["stored"]
    with closing(open_viewer(memory_file)) as viewer:
        viewer.execute("BEGIN")
        viewer.execute("SELECT count(*) FROM notes").fetchone()
        with pytest.raises(StorageError, match="another program reading"):
            memory.forget([entry["id"]])
        viewer.execute("COMMIT")
        export_memory(tmp_path / "current.tar.gz", memory_file)
        assert import_memory(tmp_path / "current.tar.gz", memory_file)["unchanged"]
        assert holding(memory_file.parent, b"zircon") == []
        assert check_memory(memory_file)["problems"] == []
