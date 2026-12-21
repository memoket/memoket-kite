"""Migration from XML and the lifecycle of its backup."""

from __future__ import annotations

import json
import multiprocessing
import os
import re
import shutil
import sqlite3
import stat
import xml.etree.ElementTree as ET
from contextlib import closing
from pathlib import Path

import pytest

from memoket_kite import StorageError
from memoket_kite import _durable as durable_module
from memoket_kite._durable import folds_case
from memoket_kite.agent import PERSON, AgentMemory, Caller, NoteInput
from memoket_kite.agent.storage.maintenance.health import check_memory
from memoket_kite.agent.storage.maintenance.recovery import (
    export_memory,
    import_memory,
    repair_memory,
)
from memoket_kite.agent.storage.store import MemoryFile
from memoket_kite.cli import main
from tests.fake_windows import assert_private

from .helpers import assert_read_only, holding, join_children, note_ids, receipt_ops, remember_id
from .sqlite_helpers import (
    FOLDS,
    LEGACY_TEXT,
    POSIX,
    spoil_date_on_marker_change,
    write_legacy,
)


@pytest.mark.usefixtures("private_parent")
def test_xml_path_migrates_once_and_forget_removes_backup(tmp_path, home, demo, capsys):
    legacy = tmp_path / "team" / "shared.xml"
    original = write_legacy(legacy, demo)
    legacy.chmod(0o644)
    for _ in range(2):
        args = ["recall", "lighthouse", "--memory", str(legacy), "--project", str(demo.root)]
        assert main([*args, "--json"]) == 0
        (note,) = json.loads(capsys.readouterr().out)["notes"]
        assert note["text"] == LEGACY_TEXT and note["source"] == "file:design.md"
        assert note["by"] == "codex" and note["id"] == "legacyF1"

    assert not legacy.exists()
    (backup,) = legacy.parent.glob("shared.xml.migrated-*")
    assert backup.read_bytes() == original
    assert_private(backup)
    memory = AgentMemory(legacy, caller=Caller.agent("codex"), project=demo, home=home)
    assert memory.path == legacy.with_suffix(".sqlite3")
    assert receipt_ops(memory) == ["migrate", "recall", "recall"]
    assert memory.forget(["legacyF1"])["forgot"] == ["legacyF1"]
    for path in legacy.parent.rglob("*"):
        if path.is_file():
            assert LEGACY_TEXT.encode() not in path.read_bytes(), path


def test_resumed_migration_keeps_one_receipt(open_as, memory_file, demo, monkeypatch):
    legacy = memory_file.with_suffix(".xml")
    original = write_legacy(legacy, demo)
    rename = os.rename

    def interrupted(source, target, **kwargs):
        if source == legacy:
            raise OSError("backup interrupted")
        rename(source, target, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(os, "rename", interrupted)
        with pytest.raises(StorageError, match="backup interrupted"):
            open_as().overview()
    assert legacy.read_bytes() == original and memory_file.exists()
    assert receipt_ops(open_as()) == ["migrate"]
    assert [item["id"] for item in open_as().overview()["notes"]] == ["legacyF1"]
    assert receipt_ops(open_as()) == ["migrate", "overview"]
    assert not legacy.exists()


@pytest.mark.usefixtures("private_parent")
def test_migration_preserves_receipts_salt_and_tombstones(
    open_as, home, tmp_path, demo, exported_xml
):
    original = open_as()
    forgotten = NoteInput("Deployments use the eastern satellite gateway for remote offices.")
    (stored,) = original.remember([forgotten])["stored"]
    original.forget([stored["id"]])
    legacy = tmp_path / "old" / "agents.xml"
    sidecar = legacy.with_name("agents.xml.kite")
    sidecar.mkdir(parents=True)
    legacy.write_bytes(exported_xml().read_bytes())
    for name in ("salt", "receipts.jsonl"):
        (sidecar / name).write_bytes((original.receipts_path.parent / name).read_bytes())
    upgraded = AgentMemory(legacy, caller=Caller.agent("claude-code"), project=demo, home=home)
    (refused,) = upgraded.remember([forgotten])["refused"]
    assert refused["rule"] == "kite.write.forgotten"
    assert receipt_ops(upgraded) == ["remember", "forget", "migrate", "remember"]
    assert (sidecar / "salt").read_bytes() == (original.receipts_path.parent / "salt").read_bytes()


def _first_reader(path, project, home, start):
    start.wait(timeout=30)
    reader = AgentMemory(path, caller=Caller.agent("codex"), project=project, home=home)
    (note,) = reader.recall("lighthouse")["notes"]
    assert note["id"] == "legacyF1" and note["text"] == LEGACY_TEXT


def test_concurrent_first_open_migrates_once(memory_file, demo, home, open_as):
    legacy = memory_file.with_suffix(".xml")
    original = write_legacy(legacy, demo)
    ctx = multiprocessing.get_context("spawn")
    start = ctx.Barrier(4)
    readers = [
        ctx.Process(target=_first_reader, args=(path, demo, home, start))
        for path in (legacy, memory_file) * 2
    ]
    for reader in readers:
        reader.start()
    join_children(readers, timeout=60)
    (backup,) = memory_file.parent.glob("agents.xml.migrated-*")
    assert backup.read_bytes() == original
    assert not legacy.exists()
    assert receipt_ops(open_as()) == ["migrate"] + ["recall"] * 4


def test_damaged_xml_stays_in_place_for_repair(memory_file, demo, open_as):
    legacy = memory_file.with_suffix(".xml")
    broken = write_legacy(legacy, demo)[:-30]
    legacy.write_bytes(broken)
    sidecar = legacy.with_name("agents.xml.kite")
    snapshots = sidecar / "snapshots"
    snapshots.mkdir(parents=True)
    write_legacy(snapshots / "000001.xml", demo)
    for operation in (
        lambda: open_as().overview(),
        lambda: open_as().remember([NoteInput("New.")]),
    ):
        with pytest.raises(StorageError, match="kite memory repair"):
            operation()
        assert legacy.read_bytes() == broken
        assert not memory_file.exists()
        assert not list(legacy.parent.glob("*.migrated-*"))
        assert not open_as().receipts_path.exists()


@POSIX
def test_forget_clears_migration_backup_in_linked_folder(tmp_path, home, demo, capsys):
    real = tmp_path / "synced"
    real.mkdir(mode=0o700)
    home.mkdir()
    (home / "memory").symlink_to(real, target_is_directory=True)
    original = write_legacy(real / "agents.xml", demo)
    project = ["--project", str(demo.root)]
    assert main(["recall", "lighthouse", *project, "--json"]) == 0
    (note,) = json.loads(capsys.readouterr().out)["notes"]
    assert note["text"] == LEGACY_TEXT
    (backup,) = real.glob("agents.xml.migrated-*")
    assert backup.read_bytes() == original
    assert main(["memory", "repair"]) == 0
    assert main(["memory", "check"]) == 0
    assert main(["forget", note["id"], *project]) == 0
    assert not list(real.glob("agents.xml.migrated-*"))
    assert holding(real, b"zircon") == []


@pytest.mark.parametrize("name", ["team-memory", "Team.XML"])
@pytest.mark.usefixtures("private_parent")
def test_legacy_xml_with_wrong_suffix_prompts_rename(tmp_path, home, demo, capsys, name):
    folder = tmp_path / "team"
    legacy = folder / name
    original = write_legacy(legacy, demo)
    legacy.chmod(0o600)
    sidecar = folder / f"{name}.kite"
    durable_module.private_directory(sidecar)
    if name == "Team.XML" and folds_case(folder):
        args = ["recall", "lighthouse", "--project", str(demo.root), "--memory", str(legacy)]
        assert main([*args, "--json"]) == 0
        (note,) = json.loads(capsys.readouterr().out)["notes"]
        assert note["text"] == LEGACY_TEXT
        (backup,) = folder.glob("*.migrated-*")
        assert backup.name.startswith("Team.XML.migrated-") and backup.read_bytes() == original
        assert [path.name for path in folder.glob("*.sqlite3")] == ["Team.sqlite3"]
        return
    renamed = folder / ("Team.xml" if name == "Team.XML" else "team-memory.xml")
    rename = f"Rename it to {renamed}, and its folder {sidecar} to {renamed}.kite"
    for command in (
        ["recall", "lighthouse", "--project", str(demo.root)],
        ["memory", "check"],
        ["memory", "repair"],
    ):
        assert main([*command, "--memory", str(legacy)]) == 1
        assert rename in capsys.readouterr().err
    assert legacy.read_bytes() == original
    legacy.rename(renamed)
    sidecar.rename(f"{renamed}.kite")
    args = ["recall", "lighthouse", "--project", str(demo.root), "--memory", str(renamed)]
    assert main([*args, "--json"]) == 0
    (note,) = json.loads(capsys.readouterr().out)["notes"]
    assert note["text"] == LEGACY_TEXT


@pytest.mark.parametrize("recoverable", [True, False])
def test_repair_checks_forgotten_notes_before_migration(
    moved, home, memory_file, open_as, recoverable
):
    writer = moved()
    phrase = "The cobalt field team relocates to a garden in July."
    forgotten = remember_id(writer, phrase)
    remember_id(writer, "Some other ordinary fact.")
    writer.forget([forgotten])
    root = ET.fromstring(MemoryFile(moved.path).sidecar.xml_bytes())
    root.find("timeline/session/fact").text = phrase
    file = MemoryFile(memory_file)
    file.sidecar.prepare()
    original = ET.tostring(root)
    file.legacy.write_bytes(original)
    salt = file.sidecar.directory / "salt"
    salt.write_bytes((writer.receipts_path.parent / "salt").read_bytes())
    with pytest.raises(StorageError, match="kite.write.forgotten"):
        open_as().overview()
    if recoverable:
        salt.rename(salt.with_name("replaced-20261215T114501Z.salt"))
        with pytest.raises(StorageError, match="kite.write.forgotten"):
            repair_memory(memory_file, home)
    else:
        salt.unlink()
        assert repair_memory(memory_file, home)["state"] == "unrepaired"
    assert not memory_file.exists() and file.legacy.read_bytes() == original


def test_migration_screens_the_end_of_oversized_sources(open_as, memory_file, demo):
    legacy = memory_file.with_suffix(".xml")
    original = write_legacy(legacy, demo).replace(b"file:design.md", b"text " * 500 + b"pin: 9831")
    legacy.write_bytes(original)
    with pytest.raises(StorageError, match="kite.write.secret") as refusal:
        open_as().overview()
    assert "9831" not in str(refusal.value)
    assert not memory_file.exists() and legacy.read_bytes() == original
    assert not list(legacy.parent.glob("*.migrated-*"))


def test_migration_keeps_oversized_notes_hidden_but_forgettable(open_as, memory_file, demo):
    memory_file.parent.mkdir(parents=True)
    long = "ordinary words about the build " * 80
    memory_file.with_suffix(".xml").write_text(
        f"""<codebook governed="kite-policy/0.1">
      <vocab><topic code="notes"/></vocab>
      <timeline>
        <session id="first" date="2026-12-04" project="{demo.id}">
          <fact id="firstF1" by="codex">Atlas uses port 8080.</fact>
          <fact id="firstF2" by="codex">{long}</fact>
        </session>
      </timeline>
    </codebook>""",
        "utf-8",
    )
    assert [note["id"] for note in open_as().overview()["notes"]] == ["firstF1"]
    problems = check_memory(memory_file)["problems"]
    assert [line for line in problems if "outside the limits every write enforces" in line]
    assert open_as(caller=PERSON).forget(["firstF2"])["forgot"] == ["firstF2"]
    assert check_memory(memory_file)["problems"] == []
    assert open_as().remember([NoteInput("Beacon uses port 7070.")])["stored"]


def _migrated(folder: Path, demo, home: Path) -> Path:
    """Migrate team.xml and return the path of its backup."""
    write_legacy(folder / "team.xml", demo)
    AgentMemory(folder / "team.xml", caller=PERSON, project=demo, home=home).overview()
    (backup,) = folder.glob("team.xml.migrated-*")
    return backup


@pytest.mark.usefixtures("private_parent")
def test_forget_removes_only_the_recorded_migration_backup(tmp_path, home, demo):
    folder = tmp_path / "team"
    backup = _migrated(folder, demo, home)
    unrelated = folder / "team.xml.migrated-20261201T000000Z-1"
    unrelated.write_bytes(LEGACY_TEXT.encode())
    memory = AgentMemory(folder / "team.sqlite3", caller=PERSON, project=demo, home=home)
    assert memory.forget(["legacyF1"])["forgot"] == ["legacyF1"]
    assert not backup.exists()
    assert unrelated.read_bytes() == LEGACY_TEXT.encode()
    assert holding(folder, b"zircon") == [unrelated.name]


@FOLDS
@pytest.mark.parametrize(
    "spelling", ["TEAM.sqlite3", "team.SQLITE3", "Team.Sqlite3", "TEAM.XML", "team.ſqlite3"]
)
@pytest.mark.usefixtures("private_parent")
def test_case_aliases_share_one_memory(tmp_path, home, demo, spelling):
    folder = tmp_path / "team"
    backup = _migrated(folder, demo, home)
    unrelated = folder / "TEAM.xml.migrated-20261201T000000Z-1"
    unrelated.write_bytes(b"keep")
    sidecar = folder / "team.xml.kite"
    alias = AgentMemory(folder / spelling, caller=PERSON, project=demo, home=home)
    assert os.path.samefile(alias.receipts_path.parent, sidecar)
    assert alias.forget(["legacyF1"])["forgot"] == ["legacyF1"]
    assert not os.path.lexists(backup) and unrelated.read_bytes() == b"keep"
    assert holding(folder, b"zircon") == []
    assert sorted(path.name for path in folder.iterdir()) == sorted(
        [unrelated.name, "team.sqlite3", "team.xml.kite"]
        + [name for name in ("team.sqlite3-wal", "team.sqlite3-shm") if (folder / name).exists()]
    )
    lower = AgentMemory(folder / "team.sqlite3", caller=PERSON, project=demo, home=home)
    assert lower.remember([NoteInput("Beacon uses port 7070.")])["stored"]
    assert receipt_ops(lower) == ["migrate", "overview", "forget", "remember"]
    (folder / "team.sqlite3").write_bytes(b"broken" + (folder / "team.sqlite3").read_bytes()[6:])
    assert repair_memory(folder / spelling)["state"] == "restored"
    assert [row["text"] for row in lower.overview()["notes"]] == ["Beacon uses port 7070."]
    assert holding(folder, b"zircon") == []


def test_resumed_migration_validates_backup_marker(open_as, memory_file, demo):
    legacy = memory_file.with_suffix(".xml")
    original = write_legacy(legacy, demo)
    open_as().overview()
    file = MemoryFile(memory_file)
    backup = file.sidecar.migration_backup()
    before = file.sidecar.xml_bytes()
    legacy.write_bytes(original)
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        spoil_date_on_marker_change(db, "INSERT", "migration_backup")
    with pytest.raises(StorageError, match="invalid Unit date"):
        open_as().overview()
    assert file.sidecar.xml_bytes() == before
    assert file.sidecar.migration_backup() == backup
    assert legacy.read_bytes() == backup.read_bytes() == original


@pytest.mark.skipif(os.name != "posix", reason="POSIX file modes")
@pytest.mark.parametrize("sidecar", [True, False])
@pytest.mark.parametrize("refusal", ["rename", "conflict"])
@pytest.mark.usefixtures("private_parent")
def test_rejected_path_leaves_files_untouched(tmp_path, home, demo, sidecar, refusal):
    folder = tmp_path / "team"
    if refusal == "rename":
        path, side, refused = folder / "team-memory", folder / "team-memory.kite", "Rename it to"
        legacy = path
    else:
        path, side, refused = folder / "team.sqlite3", folder / "team.xml.kite", "Move the XML"
        AgentMemory(path, caller=PERSON, project=demo, home=home).remember([NoteInput("Kept.")])
        shutil.rmtree(side)
        legacy = folder / "team.xml"
    original = write_legacy(legacy, demo)
    legacy.chmod(0o644)
    if sidecar:
        side.mkdir()
        side.chmod(0o755)
        (side / "staging-abcdefgh.xml").write_text("a staged copy")

    def state():
        return sorted(
            (path.relative_to(folder).as_posix(), stat.S_IMODE(path.lstat().st_mode))
            for path in [folder, *folder.rglob("*")]
        )

    other = AgentMemory(tmp_path / "other.sqlite3", caller=PERSON, project=demo, home=home)
    other.remember([NoteInput("Another memory's note.")])
    archive = export_memory(tmp_path / "other.tar.gz", other.path)["path"]
    before = state()
    memory = AgentMemory(path, caller=PERSON, project=demo, home=home)
    for call in (
        lambda: memory.remember([NoteInput("New note.")]),
        lambda: memory.recall("lighthouse"),
        lambda: memory.forget(["legacyF1"]),
        lambda: repair_memory(path),
        lambda: export_memory(tmp_path / "out.tar.gz", path),
        lambda: import_memory(archive, path, replace=True),
    ):
        with pytest.raises(StorageError, match=refused):
            call()
        assert state() == before
    assert legacy.read_bytes() == original


@pytest.mark.skipif(os.name != "posix", reason="POSIX file modes")
def test_repair_secures_migration_backup_through_path_aliases(tmp_path, home, demo):
    folder = tmp_path / "team"
    backup = _migrated(folder, demo, home)
    backup.chmod(0o644)
    problems = check_memory(folder / "team.sqlite3")["problems"]
    assert [line for line in problems if str(backup) in line and "other users" in line]
    (folder / "team.sqlite3").chmod(0o644)
    spelling = "TEAM.sqlite3" if folds_case(folder) else "team.xml"
    assert repair_memory(folder / spelling)["tidied"]["private"] >= 2
    assert stat.S_IMODE(backup.stat().st_mode) == 0o600
    assert stat.S_IMODE((folder / "team.sqlite3").stat().st_mode) == 0o600
    assert check_memory(folder / "team.sqlite3")["problems"] == []


def test_check_reports_unrelated_xml_beside_database(open_as, memory_file, demo, capsys):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    write_legacy(memory_file.with_suffix(".xml"), demo)
    conflict = "both .* exist. Move the XML file aside"
    assert [line for line in check_memory(memory_file)["problems"] if re.search(conflict, line)]
    assert main(["memory", "check", "--memory", str(memory_file)]) == 1
    assert re.search(conflict, capsys.readouterr().err)
    with pytest.raises(StorageError, match=conflict):
        open_as().overview()


@pytest.mark.skipif(os.name != "posix", reason="POSIX file modes")
def test_repair_secures_database_and_reports_xml_conflict(open_as, memory_file, demo):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    write_legacy(memory_file.with_suffix(".xml"), demo)
    memory_file.chmod(0o644)
    conflict = "both .* exist. Move the XML file aside"
    with pytest.raises(StorageError, match="can be read by other users"):
        open_as().overview()
    with pytest.raises(StorageError, match=conflict):
        repair_memory(memory_file)
    assert stat.S_IMODE(memory_file.stat().st_mode) == 0o600
    with pytest.raises(StorageError, match=conflict):
        open_as().overview()


@FOLDS
@pytest.mark.usefixtures("private_parent")
def test_migration_preserves_filename_case(tmp_path, home, demo):
    folder = tmp_path / "team"
    write_legacy(folder / "team.xml", demo)
    memory = AgentMemory(folder / "TEAM.XML", caller=PERSON, project=demo, home=home)
    assert [row["id"] for row in memory.overview()["notes"]] == ["legacyF1"]
    names = sorted(path.name for path in folder.iterdir())
    assert [name for name in names if not name.endswith(("-wal", "-shm"))] == [
        "team.sqlite3",
        "team.xml.kite",
        names[-1],
    ]
    assert names[-1].startswith("team.xml.migrated-")


@POSIX
def test_restore_keeps_the_legacy_file_if_staged_cleanup_fails(open_as, memory_file, monkeypatch):
    from memoket_kite.agent.storage import store

    open_as().remember([NoteInput("Keep the lighthouse log.")])
    file = MemoryFile(memory_file)
    version = file.sidecar.versions()[0]
    data = file.sidecar.xml_bytes(version)
    memory_file.unlink()
    file.legacy.write_bytes(b"damaged")
    remove = store.remove_file

    def interrupted(path, **kwargs):
        if path.name.startswith("staging-") and not path.exists():
            raise OSError("cleanup interrupted")
        remove(path, **kwargs)

    monkeypatch.setattr(store, "remove_file", interrupted)
    with pytest.raises(StorageError, match="cleanup interrupted"):
        file.restore(version, data)
    assert memory_file.is_file()
    assert file.legacy.read_bytes() == b"damaged"


@pytest.mark.parametrize("key", ["legacy.F1", "legacy.0123456789abcdef"])
def test_migrated_dotted_id_is_read_only_in_every_project(memory_file, open_as, demo, other, key):
    legacy = memory_file.with_suffix(".xml")
    write_legacy(legacy, demo, key=key)
    legacy.chmod(0o600)
    reader = open_as()
    for caller in (open_as(project=other), reader, open_as(caller=PERSON)):
        assert_read_only(caller, key)
        assert caller.history(key) == caller.history("unknown")
    (note,) = reader.recall("lighthouse")["notes"]
    renamed = note["id"]
    assert "." not in renamed
    assert reader.history(renamed)["notes"] == [note]
    assert open_as(caller=PERSON).forget([renamed])["forgot"] == [renamed]
    assert not reader.history(renamed)["notes"]


@pytest.mark.parametrize("source", ["xml", "sqlite"])
def test_dotted_ids_keep_revision_history_and_writable_links(memory_file, open_as, source):
    writer = open_as()
    first = remember_id(writer, "Use crystal for the lens.")
    second = remember_id(writer, "Use glass for the lens.", supersedes=[first])
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        db.execute("PRAGMA foreign_keys=OFF")
        db.execute("UPDATE notes SET id='old.F1' WHERE id=?", (first,))
        db.execute("UPDATE history SET note_id='old.F1' WHERE note_id=?", (first,))
        db.execute("UPDATE notes SET id='old.F2' WHERE id=?", (second,))
        db.execute("UPDATE notes SET superseded_by='old.F2' WHERE id='old.F1'")
    if source == "xml":
        legacy = memory_file.with_suffix(".xml")
        legacy.write_bytes(MemoryFile(memory_file).sidecar.xml_bytes())
        legacy.chmod(0o600)
        memory_file.unlink()
    reader = open_as()
    (current,) = note_ids(reader.recall("glass"))
    assert "." not in current
    previous, latest = reader.history(current)["notes"]
    assert "." not in previous["id"] and previous["superseded_by"] == current == latest["id"]
    assert previous["superseded_by_agent"] == "codex"
    assert_read_only(reader, "old.F1")
    assert_read_only(reader, "old.F2")
    next_id = remember_id(reader, "Use acrylic.", supersedes=[current])
    assert note_ids(open_as().history(next_id)) == [previous["id"], current, next_id]
    result = reader.remember([NoteInput("Use a mirror.", replaces=[next_id])])
    assert result["forgot"] == [next_id]
