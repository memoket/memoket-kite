"""Snapshots, repair and the lost-salt escape: a damaged memory comes back, forgotten text does not."""

from __future__ import annotations

import io
import json
import os
import re
import sqlite3
import sys
import xml.etree.ElementTree as ET
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

import pytest

from memoket_kite import StorageError
from memoket_kite import _durable as durable
from memoket_kite import _platform as platform
from memoket_kite.agent import PERSON, NoteInput
from memoket_kite.agent.hosts.shell import repair_command
from memoket_kite.agent.storage import DamagedMemory, receipt_log
from memoket_kite.agent.storage.erasure.salt import salt_problem
from memoket_kite.agent.storage.files import KEEP_SNAPSHOTS, MemorySidecar
from memoket_kite.agent.storage.maintenance import health
from memoket_kite.agent.storage.maintenance.health import check_memory
from memoket_kite.agent.storage.maintenance.recovery import NOT_BLOCKED, repair_memory
from memoket_kite.agent.storage.notes.codebook import parse_memory
from memoket_kite.agent.storage.store import MemoryFile
from memoket_kite.cli import main
from tests.fake_windows import FAKES, assert_private, simulated

from .helpers import file_mode, holding, memory_sidecar, stored_ids

POSIX = pytest.mark.skipif(sys.platform == "win32", reason="POSIX file modes")
SECRET = "zircon marigold quokka"


def _wal_files(memory_file: Path) -> tuple[Path, Path]:
    return Path(f"{memory_file}-wal"), Path(f"{memory_file}-shm")


def _clock() -> datetime:
    return datetime(2026, 12, 6, 9, 30, tzinfo=timezone.utc)


def _damage(memory_file: Path) -> bytes:
    data = memory_file.read_bytes()
    damaged = b"broken" + data[6:]
    memory_file.write_bytes(damaged)
    return damaged


def test_every_commit_keeps_a_private_snapshot_and_only_the_newest_few(open_as, memory_file):
    memory = open_as()
    for number in range(KEEP_SNAPSHOTS + 2):
        memory.remember([NoteInput(f"Beacon runbook step {number} is documented.")])
    file = MemoryFile(memory_file)
    versions = file.sidecar.versions()
    assert [path.name for path in versions] == [
        "000005.sqlite3",
        "000004.sqlite3",
        "000003.sqlite3",
    ]
    for version, expected in zip(versions, [5, 4, 3]):
        with closing(
            sqlite3.connect(version.as_uri() + "?immutable=1", uri=True, isolation_level=None)
        ) as db:
            assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            assert db.execute("SELECT count(*) FROM notes").fetchone() == (expected,)
    assert check_memory(memory_file)["snapshot_current"]
    assert_private(file.sidecar.snapshots, folder=True)
    for path in versions:
        assert_private(path)


def test_health_check_validates_file_and_decodes_once(open_as, memory_file):
    note = NoteInput("Beacon uses port 7070.", valid_until="2026-12-05")
    for agent in ("codex", "zed"):
        open_as(agent).remember([note])
    with (
        patch.object(health, "xml_snapshot", wraps=health.xml_snapshot) as decode,
        patch.object(health, "loads", wraps=health.loads) as validate,
    ):
        report = check_memory(memory_file, clock=_clock)
    assert len(report["expired"]) == 1 and not report["problems"]
    decode.assert_called_once()
    validate.assert_called_once()


def test_a_damaged_file_stops_every_tool_and_names_the_repair_command(open_as, memory_file, home):
    memory = open_as()
    (note,) = stored_ids(memory.remember([NoteInput("Beacon uses port 7070.")]))
    _damage(memory_file)
    calls = (
        lambda: memory.recall("beacon"),
        memory.overview,
        lambda: memory.remember([NoteInput("Beacon caches for a minute.")]),
        lambda: memory.forget([note]),
    )
    for call in calls:
        with pytest.raises(DamagedMemory, match="not a database") as raised:
            call()
        assert str(raised.value).endswith(repair_command(memory_file, home))


def test_repair_restores_the_newest_snapshot_and_keeps_the_damaged_file(open_as, memory_file):
    memory = open_as()
    ids = stored_ids(memory.remember([NoteInput(f"Beacon note {n} is kept.") for n in range(4)]))
    broken = _damage(memory_file)
    report = repair_memory(memory_file, clock=_clock)
    assert report["state"] == "restored" and "not a database" in report["problem"]
    assert report["restored"]["notes"] == 4 and report["restored"]["snapshot"] == "000001.sqlite3"
    damaged = Path(report["damaged"]["path"])
    assert damaged == memory_sidecar(memory_file) / "damaged-20261206T093000Z.sqlite3"
    assert damaged.read_bytes() == broken
    assert check_memory(memory_file)["problems"] == []
    assert [row["id"] for row in memory.recall("beacon kept")["notes"]] == ids[::-1]
    assert memory.remember([NoteInput("Atlas uses port 8080.")])["stored"]
    assert_private(damaged)


@pytest.mark.parametrize("failure", ["integrity", "validation", "limits", "binary"])
def test_repair_skips_invalid_snapshots(open_as, memory_file, failure):
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    memory.remember([NoteInput("Atlas uses port 8080.")])
    newest = MemoryFile(memory_file).sidecar.versions()[0]
    if failure == "integrity":
        # Falsify the SQLite freelist length without affecting reads of either note.
        with newest.open("r+b") as stream:
            stream.seek(36)
            stream.write((1_000_000).to_bytes(4, "big"))
        with closing(sqlite3.connect(newest, isolation_level=None)) as db:
            assert db.execute("SELECT count(*) FROM notes").fetchone() == (2,)
            assert db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]
    else:
        with closing(sqlite3.connect(newest, isolation_level=None)) as db:
            if failure == "binary":
                db.execute("UPDATE notes SET text=?", (b"binary data",))
            elif failure == "limits":
                db.execute("UPDATE notes SET text=?", ("beacon " * 500,))
            else:
                db.execute("UPDATE notes SET session_date='invalid date'")
            assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    _damage(memory_file)
    report = repair_memory(memory_file, clock=_clock)
    assert report["restored"] == {
        "snapshot": "000001.sqlite3",
        "taken": report["restored"]["taken"],
        "notes": 1,
    }
    assert [row["text"] for row in memory.recall("port")["notes"]] == ["Beacon uses port 7070."]


def test_repair_without_a_usable_snapshot_changes_nothing(open_as, memory_file, kite):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    for version in MemoryFile(memory_file).sidecar.versions():
        _damage(version)
    damaged = _damage(memory_file)
    code, _, err = kite("memory", "repair")
    assert code == 1 and "no snapshot passes the checks, so nothing was replaced" in err
    assert memory_file.read_bytes() == damaged
    assert not list(memory_sidecar(memory_file).glob("damaged-*"))


def test_missing_snapshots_prompt_restore_from_backup(open_as, memory_file):
    memory_file.parent.mkdir(parents=True)
    memory_file.write_bytes(b"broken header")
    with pytest.raises(DamagedMemory, match="no snapshot of it; restore it from a backup"):
        open_as().overview()
    assert repair_memory(memory_file)["state"] == "unrepaired"


def test_a_missing_file_with_snapshots_is_restored_not_started_over(open_as, memory_file):
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    memory_file.unlink()
    with pytest.raises(DamagedMemory, match="is missing, but its snapshots remain") as raised:
        memory.remember([NoteInput("A note that would start a new memory.")])
    assert "remove" not in str(raised.value)  # agents see this error too
    with pytest.raises(DamagedMemory, match="kite memory repair"):
        memory.recall("beacon")
    assert any("missing" in problem for problem in check_memory(memory_file)["problems"])
    report = repair_memory(memory_file)
    assert report["state"] == "restored" and "damaged" not in report
    assert [row["text"] for row in memory.recall("beacon")["notes"]] == ["Beacon uses port 7070."]


def test_repair_leaves_a_whole_file_alone(open_as, memory_file):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    before = memory_file.read_bytes()
    report = repair_memory(memory_file)
    assert report["state"] == "whole" and memory_file.read_bytes() == before
    assert len(MemoryFile(memory_file).sidecar.versions()) == 1
    assert repair_memory(memory_sidecar(memory_file).parent / "none.xml")["state"] == "empty"


def test_repair_refuses_a_file_from_a_newer_kite(open_as, memory_file):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        assert db.execute("UPDATE meta SET value='9' WHERE key='format'").rowcount == 1
    newer = memory_file.read_bytes()
    with pytest.raises(StorageError, match="newer version of KITE"):
        repair_memory(memory_file)
    assert memory_file.read_bytes() == newer


@POSIX
def test_repair_tidies_the_folder_of_a_whole_memory(open_as, memory_file, kite):
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    sidecar = memory_sidecar(memory_file)
    (sidecar / "staging-k1ll3d00.xml").write_text("<codebook>a plaintext copy</codebook>", "utf-8")
    memory.receipts_path.rename(sidecar / "receipts.rotating.jsonl")  # a rotation cut short
    memory_file.chmod(0o644)
    MemoryFile(memory_file).sidecar.versions()[0].chmod(0o644)
    sidecar.chmod(0o755)
    code, out, _ = kite("memory", "repair")
    assert code == 0 and "nothing to restore" in out
    assert "removed 1 leftover staging copies" in out
    assert "finished an interrupted receipt rotation" in out
    assert "made 3 files and folders private again" in out
    assert not list(sidecar.glob("staging-*"))
    assert [record["op"] for record in receipt_log.read(memory.receipts_path)[0]] == ["remember"]
    assert (sidecar / "receipts.1.jsonl").exists()
    assert (
        file_mode(memory_file) == file_mode(MemoryFile(memory_file).sidecar.versions()[0]) == 0o600
    )
    assert file_mode(sidecar) == 0o700


@pytest.mark.parametrize("how", ["forget", "replace"])
def test_forget_erases_text_from_every_memory_file(open_as, memory_file, observer, how):
    memory = open_as()
    (secret,) = stored_ids(memory.remember([NoteInput(f"The {SECRET} launch moves to spring.")]))
    for number in range(2):
        memory.remember([NoteInput(f"Beacon runbook step {number} is documented.")])
    _damage(memory_file)
    repair_memory(memory_file, clock=_clock)  # also keeps a damaged copy with the text
    sidecar = memory_sidecar(memory_file)
    assert holding(sidecar, SECRET.encode())
    with observer(memory_file):
        if how == "forget":
            assert memory.forget([secret], reason="private")["forgot"] == [secret]
        else:
            replacement = NoteInput("The launch date is still open.", replaces=[secret])
            assert memory.remember([replacement])["forgot"] == [secret]
        assert not holding(
            memory_file.parent, SECRET.split()[0].encode(), including=_wal_files(memory_file)
        )
    assert len(MemoryFile(memory_file).sidecar.versions()) == 1
    assert check_memory(memory_file)["snapshot_current"]
    assert not list(sidecar.glob("damaged-*"))


def test_a_write_that_erases_nothing_keeps_the_earlier_snapshots(open_as, memory_file, other):
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    memory.remember([NoteInput("Atlas uses port 8080.")])
    project = memory.project.id
    open_as(project=other, caller=PERSON).move_project(project)
    assert len(MemoryFile(memory_file).sidecar.versions()) == 3


def _lose_the_salt(open_as, memory_file) -> tuple[str, str]:
    memory = open_as()
    text = f"The {SECRET} launch moves to spring."
    (secret,) = stored_ids(memory.remember([NoteInput(text)]))
    memory.forget([secret], reason="private")
    (memory_sidecar(memory_file) / "salt").unlink()
    return text, secret


def test_dropping_fingerprints_restores_writes_after_salt_loss(
    open_as, memory_file, kite, exported_xml
):
    text, secret = _lose_the_salt(open_as, memory_file)
    with pytest.raises(StorageError, match="salt file .* is missing"):
        open_as().remember([NoteInput("Atlas uses port 8080.")])
    code, out, _ = kite("memory", "repair", "--drop-fingerprints")
    assert code == 0
    assert "dropped the fingerprints of 1 forgotten notes" in out
    assert "Agents can now write the text of those forgotten notes back" in out
    (gone,) = ET.parse(exported_xml()).getroot().iterfind("forgotten/gone")
    assert set(gone.attrib) == {"id", "at", "by", "reason", "v"}
    assert (gone.get("id"), gone.get("by"), gone.get("reason")) == (secret, "codex", "private")
    assert open_as().remember([NoteInput("Atlas uses port 8080.")])["stored"]
    assert open_as("claude-code").remember([NoteInput(text)])["stored"]


def test_fingerprints_that_stop_no_write_are_kept(open_as, memory_file, kite):
    memory = open_as()
    (note,) = stored_ids(memory.remember([NoteInput("Beacon uses port 7070.")]))
    memory.forget([note])
    before = memory_file.read_bytes()
    code, _, err = kite("memory", "repair", "--drop-fingerprints")
    assert code == 1 and NOT_BLOCKED in err
    assert memory_file.read_bytes() == before


def test_dropping_fingerprints_also_restores_a_damaged_file_first(open_as, memory_file):
    _lose_the_salt(open_as, memory_file)
    open_as(caller=PERSON).overview()
    _damage(memory_file)
    # Its only snapshot holds fingerprints no salt can match, so a plain repair skips it.
    assert repair_memory(memory_file, clock=_clock)["state"] == "unrepaired"
    report = repair_memory(memory_file, drop_fingerprints=True, clock=_clock)
    assert report["state"] == "restored" and report["dropped"] == 1
    assert open_as().remember([NoteInput("Atlas uses port 8080.")])["stored"]


def test_a_snapshot_that_cannot_be_kept_does_not_fail_the_write(
    open_as, memory_file, monkeypatch, kite
):
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    (gone,) = stored_ids(memory.remember([NoteInput("Lantern ships on Fridays.")]))

    def refuse(self, *args):
        raise OSError("disk full")

    with monkeypatch.context() as fault:
        fault.setattr(MemorySidecar, "keep_version", refuse)
        assert memory.remember([NoteInput("Atlas uses port 8080.")])["stored"]
        assert memory.forget([gone])["forgot"] == [gone]
        assert check_memory(memory_file)["notes"] == 2
        ops = [record["op"] for record in receipt_log.read(memory.receipts_path)[0]]
        assert ops == ["remember", "remember", "remember", "forget"]
        assert check_memory(memory_file)["snapshot_current"] is False
        code, out, _ = kite("memory", "check")
        assert code == 0 and "no snapshot holds the current file yet" in out
        with pytest.raises(StorageError, match="snapshot.*disk full"):
            repair_memory(memory_file)
    assert Path(os.environ["KITE_HOME"]) == memory_file.parent.parent
    memory.remember([NoteInput("Beacon caches for a minute.")])
    assert check_memory(memory_file)["snapshot_current"] is True


def test_a_file_that_fails_validation_names_the_repair_in_write_errors(open_as, memory_file, home):
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        db.execute("UPDATE notes SET session_date='invalid'")
    assert memory.recall("beacon")["notes"]
    with pytest.raises(StorageError, match="fails validation") as raised:
        memory.remember([NoteInput("Atlas uses port 8080.")])
    assert str(raised.value).endswith(repair_command(memory_file, home))
    assert repair_memory(memory_file)["state"] == "restored"
    assert memory.remember([NoteInput("Atlas uses port 8080.")])["stored"]


@POSIX
def test_the_repair_command_names_the_kite_folder_the_memory_lives_in(tmp_path, monkeypatch, demo):
    from memoket_kite.agent import AgentMemory, Caller

    custom = tmp_path / "custom-home"
    path = custom / "memory" / "agents.sqlite3"
    monkeypatch.setenv("KITE_HOME", str(tmp_path / "shell-home"))
    memory = AgentMemory(path, caller=Caller.agent("codex"), project=demo, home=custom)
    memory.remember([NoteInput("Beacon uses port 7070.")])
    path.parent.chmod(0o755)
    _damage(path)
    with pytest.raises(DamagedMemory) as raised:
        memory.overview()
    command = repair_command(path, custom)
    assert str(raised.value).endswith(command)
    arguments = command.split()[1:]
    assert main(arguments) == 0
    assert file_mode(path.parent) == 0o700
    assert memory.overview()["notes"]


@pytest.mark.parametrize(
    ("path", "windows", "quoted"),
    [
        ("/home/me/kite/agents.xml", False, "/home/me/kite/agents.xml"),
        ("/home/me/My Notes/agents.xml", False, "'/home/me/My Notes/agents.xml'"),
        ("/home/me/R&D/it's.xml", False, "'/home/me/R&D/it'\"'\"'s.xml'"),
        ("C:\\Users\\me\\kite\\agents.xml", True, "C:\\Users\\me\\kite\\agents.xml"),
        ("C:\\R&D\\agents.xml", True, "'C:\\R&D\\agents.xml'"),
        ("C:\\My Notes\\$HOME\\it's.xml", True, "'C:\\My Notes\\$HOME\\it''s.xml'"),
        ("C:\\Notes\\it\u2019s.xml", True, "'C:\\Notes\\it\u2019\u2019s.xml'"),
    ],
)
def test_the_repair_command_is_quoted_for_the_shell_of_each_platform(path, windows, quoted):
    assert repair_command(path, windows=windows) == f"kite memory repair --memory {quoted}"


@FAKES
def test_removing_a_copy_waits_briefly_for_another_program_on_windows(tmp_path, monkeypatch):
    held = tmp_path / "000001.sqlite3"
    held.write_text(SECRET, "utf-8")
    real_unlink = os.unlink
    refusals = []

    def unlink(path, *args, **kwargs):
        if Path(path) == held and len(refusals) < 2:
            refusals.append(path)
            error = PermissionError(13, "in use by another program")
            error.winerror = 32
            raise error
        return real_unlink(path, *args, **kwargs)

    monkeypatch.setattr(platform.time, "sleep", lambda seconds: None)
    monkeypatch.setattr(durable.os, "unlink", unlink)
    with simulated(monkeypatch) as fake:
        durable.remove_file(held)
    assert len(refusals) == 2 and not held.exists()
    (pin,) = [call for call in fake.named("CreateFileW") if call[1] == str(tmp_path)]
    assert not pin[3] & 0x4  # FILE_SHARE_DELETE


def test_check_reports_size_snapshots_and_the_repair_of_a_damaged_file(open_as, memory_file, kite):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    report = check_memory(memory_file)
    assert (report["notes"], report["snapshots"]) == (1, 1)
    assert report["bytes"] == memory_file.stat().st_size
    _damage(memory_file)
    report = check_memory(memory_file)
    assert report["bytes"] == memory_file.stat().st_size and "notes" not in report
    assert report["repair"].endswith(repair_command(memory_file, memory_file.parent.parent))
    code, out, err = kite("memory", "check")
    assert code == 1 and "notes unknown" in out and "snapshots: 1" in out
    assert "kite memory repair --memory" in err
    assert json.load(io.StringIO(kite("memory", "check", "--json")[1]))["snapshots"] == 1
    memory_file.unlink()
    code, out, err = kite("memory", "check")
    assert code == 1 and "memory file missing, snapshots: 1" in out
    assert "no notes yet" not in out and "kite memory repair --memory" in err


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need extra rights on Windows")
def test_a_snapshot_folder_that_is_a_link_stops_a_forget_and_is_never_followed(
    open_as, memory_file, tmp_path
):
    memory = open_as()
    (secret,) = stored_ids(memory.remember([NoteInput(f"The {SECRET} launch moves to spring.")]))
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    (elsewhere / "000001.sqlite3").write_text("someone else's file", "utf-8")
    snapshots = MemoryFile(memory_file).sidecar.snapshots
    for version in MemoryFile(memory_file).sidecar.versions():
        version.unlink()
    snapshots.rmdir()
    snapshots.symlink_to(elsewhere, target_is_directory=True)
    before = memory_file.read_bytes()
    with pytest.raises(StorageError, match="link or junction"):
        memory.forget([secret], reason="private")
    assert memory_file.read_bytes() == before
    assert sorted(path.name for path in elsewhere.iterdir()) == ["000001.sqlite3"]
    with pytest.raises(StorageError, match="link or junction"):
        repair_memory(memory_file)


def test_a_folder_that_cannot_be_listed_stops_a_forget_before_it_commits(
    open_as, memory_file, monkeypatch
):
    memory = open_as()
    (secret,) = stored_ids(memory.remember([NoteInput(f"The {SECRET} launch moves to spring.")]))
    sidecar = memory_sidecar(memory_file)
    real = os.scandir

    def refused(path=None):
        if (
            os.path.samestat(os.fstat(path), sidecar.stat())
            if isinstance(path, int)
            else Path(path) == sidecar
        ):
            raise PermissionError(13, "listing denied")
        return real(path)

    before = memory_file.read_bytes()
    with monkeypatch.context() as fault:
        fault.setattr(os, "scandir", refused)
        with pytest.raises(StorageError, match="listing denied"):
            memory.forget([secret], reason="private")
    assert memory_file.read_bytes() == before


@pytest.mark.parametrize(
    "change",
    [
        lambda xml: xml.replace("</timeline>", "</timeline><timeline />", 1),
        lambda xml: xml.replace(
            "<line ", "<session id='x'><fact id='xF1'>hidden</fact></session><line ", 1
        ),
        lambda xml: xml.replace("</codebook>", "<instances /></codebook>", 1),
        lambda xml: re.sub(r' src="[^"]+"', "", xml, count=1),  # a line no note cites
        lambda xml: re.sub(r'src="([^"]+)"', r'src="\1 \1"', xml, count=1),
        lambda xml: re.sub(  # a line two notes of the session cite
            r'(<fact [^>]*src="([^"]+)"[^>]*>[^<]*</fact>)',
            r'\1<fact id="extraF1" src="\2">Lantern ships on Fridays.</fact>',
            xml,
            count=1,
        ),
    ],
)
def test_unsupported_xml_structure_is_reported_as_damage(
    open_as, memory_file, change, exported_xml
):
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.", source="the runbook")])
    legacy = memory_file.with_suffix(".xml")
    legacy.write_text(change(exported_xml().read_text("utf-8")), "utf-8")
    memory_file.unlink()
    with pytest.raises(DamagedMemory, match="shared memory file"):
        memory.recall("beacon")
    assert not memory_file.exists()
    assert repair_memory(memory_file)["state"] == "restored"
    assert memory.recall("beacon")["notes"]


def test_a_forget_that_would_leave_its_note_behind_writes_nothing(open_as, memory_file):
    memory = open_as()
    (secret,) = stored_ids(memory.remember([NoteInput(f"The {SECRET} launch moves to spring.")]))
    # Simulate a delete that succeeds without removing a row.
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        db.execute("CREATE TRIGGER skip BEFORE DELETE ON notes BEGIN SELECT RAISE(IGNORE); END")
    with pytest.raises(StorageError, match="would still hold 1 of the notes"):
        memory.forget([secret], reason="private")
    assert memory.recall("zircon")["notes"][0]["id"] == secret
    assert check_memory(memory_file)["tombstones"] == 0


def test_a_stored_field_longer_than_writes_allow_is_withheld(open_as, memory_file, kite):
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    long = "ordinary words about the build " * 80 + "and my salary is 182,000 dollars."
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        db.execute("UPDATE notes SET text=?", (long,))
    assert memory.recall("build salary")["notes"] == []
    assert receipt_log.read(memory.receipts_path)[0][-1]["withheld"] == 1
    (problem,) = check_memory(memory_file)["problems"]
    assert "outside the limits every write enforces" in problem


def test_a_newer_policy_version_is_refused_not_repaired(open_as, memory_file):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        db.execute("UPDATE meta SET value='2' WHERE key='format'")
        assert (
            db.execute("UPDATE meta SET value='kite-policy/0.2' WHERE key='governed'").rowcount == 1
        )
    with pytest.raises(StorageError, match="newer version of KITE") as raised:
        repair_memory(memory_file)
    assert not isinstance(raised.value, DamagedMemory)
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        db.execute("UPDATE meta SET value='1' WHERE key='format'")
    with pytest.raises(StorageError, match="kite-policy/0.2, which this version"):
        repair_memory(memory_file)
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        assert db.execute("SELECT value FROM meta WHERE key='governed'").fetchone() == (
            "kite-policy/0.2",
        )


def test_a_snapshot_whose_salt_is_cut_short_is_not_restored(open_as, memory_file):
    text, _ = _lose_the_salt(open_as, memory_file)
    (memory_sidecar(memory_file) / "salt").write_bytes(b"short")
    _damage(memory_file)
    assert repair_memory(memory_file, clock=_clock)["state"] == "unrepaired"


def test_a_snapshot_folder_that_cannot_be_listed_after_a_commit_fails_nothing(
    open_as, memory_file, monkeypatch
):
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])

    def unlisted(self):
        raise StorageError("cannot list the folder")

    with monkeypatch.context() as fault:
        fault.setattr(MemorySidecar, "versions", unlisted)
        assert memory.remember([NoteInput("Atlas uses port 8080.")])["stored"]
    ops = [record["op"] for record in receipt_log.read(memory.receipts_path)[0]]
    assert ops == ["remember", "remember"] and memory.recall("Atlas")["notes"]


@POSIX
def test_repair_never_changes_the_mode_of_a_file_a_link_leads_to(open_as, memory_file, tmp_path):
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    outside = tmp_path / "outside.txt"
    outside.write_text("someone else's file", "utf-8")
    outside.chmod(0o644)
    receipts = memory_sidecar(memory_file) / "receipts.jsonl"
    receipts.unlink()
    receipts.symlink_to(outside)
    with pytest.raises(StorageError, match="not a file KITE made"):
        repair_memory(memory_file)
    assert file_mode(outside) == 0o644
    with pytest.raises(durable.UnsafeLocation):
        durable.private_file(receipts)


def test_live_notes_cannot_also_be_forgotten(open_as, memory_file, exported_xml):
    memory = open_as()
    kept, secret = stored_ids(
        memory.remember([NoteInput("Beacon uses port 7070."), NoteInput(f"The {SECRET} plan.")])
    )
    before = exported_xml().read_bytes()
    memory.forget([secret], reason="private")
    after = exported_xml().read_bytes()
    forgotten = re.search(rb"<forgotten.*</forgotten>", after, re.DOTALL)[0]
    both = re.sub(rb"<forgotten[^>]*/>", forgotten, before)
    assert SECRET.encode() in both and b"<gone" in both
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        db.execute("UPDATE tombstones SET id=?", (kept,))
    with pytest.raises(StorageError, match="lists a note as forgotten that it still holds"):
        open_as().recall("plan")
    with pytest.raises(DamagedMemory, match="lists a note as forgotten"):
        parse_memory(both, memory_file)
    assert repair_memory(memory_file)["state"] == "restored"
    assert exported_xml().read_bytes() == after


def test_a_surviving_source_fingerprint_needs_the_matching_salt(open_as, memory_file):
    memory = open_as()
    (secret,) = stored_ids(memory.remember([NoteInput(f"The {SECRET} plan.", source="standup")]))
    memory.forget([secret], reason="private")
    salt_path = memory_sidecar(memory_file) / "salt"
    salt = salt_path.read_bytes()
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        db.execute("UPDATE tombstones SET digest=NULL, prints=NULL")
    stripped = MemoryFile(memory_file).sidecar.xml_bytes()
    assert b' source-digest="' in stripped and b' digest="' not in stripped
    root = parse_memory(stripped, memory_file)
    assert salt_problem(root, salt, salt_path) is None
    assert "is missing" in salt_problem(root, None, salt_path)
    assert "not the one" in salt_problem(root, bytes(32), salt_path)
    salt_path.unlink()
    with pytest.raises(StorageError, match="salt file .* is missing"):
        open_as().remember([NoteInput("Atlas uses port 8080.")])
    kept = memory_sidecar(memory_file) / "replaced-20261206T093000Z.salt"
    kept.write_bytes(salt)
    assert MemoryFile(memory_file).sidecar.kept_salt(root) == kept


def test_forget_removes_unused_topics_with_parents(open_as, memory_file, exported_xml, observer):
    memory = open_as()
    (secret,) = stored_ids(
        memory.remember([NoteInput(f"The {SECRET} plan.", topics=["zircon-plan"])])
    )
    memory.remember([NoteInput("Beacon uses port 7070.", topics=["beacon"])])
    data = exported_xml().read_bytes()
    data = re.sub(rb'(code="zircon-plan"[^>]*?) parents="notes"', rb"\1", data)
    data = re.sub(rb'(code="beacon"[^>]*?) parents="notes"', rb'\1 parents="zircon-plan"', data)
    assert data.count(b'parents="notes"') == 0  # as a file from elsewhere might hold them
    memory_file.unlink()
    memory_file.with_suffix(".xml").write_bytes(data)
    assert memory.recall("beacon")["notes"]
    with observer(memory_file):
        assert memory.forget([secret], reason="private")["forgot"] == [secret]
        assert not holding(memory_file.parent, b"zircon", including=_wal_files(memory_file))
    assert b'code="beacon" status="canonical" parents="notes"' in exported_xml().read_bytes()
    assert memory.recall("beacon")["notes"]


def test_every_snapshot_kite_keeps_has_a_name_cleanup_removes(open_as, memory_file):
    memory = open_as()
    (secret,) = stored_ids(memory.remember([NoteInput(f"The {SECRET} plan.")]))
    file = MemoryFile(memory_file)
    (only,) = file.sidecar.versions()
    only.rename(only.with_name("999999999.sqlite3"))
    memory.remember([NoteInput("Beacon uses port 7070.")])
    assert [path.name for path in file.sidecar.versions()] == [
        "1000000000.sqlite3",
        "999999999.sqlite3",
    ]
    memory.forget([secret], reason="private")
    assert sorted(os.listdir(file.sidecar.snapshots)) == ["000001.sqlite3"]
    top = "9" * 18 + ".sqlite3"
    (file.sidecar.snapshots / top).write_bytes(memory_file.read_bytes())
    assert memory.remember([NoteInput("Atlas uses port 8080.")])["stored"]  # the write succeeds
    assert sorted(os.listdir(file.sidecar.snapshots)) == ["000001.sqlite3", top]
    assert check_memory(memory_file)["snapshot_current"] is False
