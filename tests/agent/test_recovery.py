"""Snapshots, repair and the lost-salt escape: a damaged memory comes back, forgotten text does not."""

from __future__ import annotations

import io
import json
import os
import re
import stat
import sys
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path

import pytest

from memoket_kite import StorageError
from memoket_kite import _durable as durable
from memoket_kite.agent import PERSON, NoteInput
from memoket_kite.agent import receipts as receipts_module
from memoket_kite.agent.health import check_memory
from memoket_kite.agent.recovery import NOT_BLOCKED, repair_memory
from memoket_kite.agent.store import (
    KEEP_SNAPSHOTS,
    DamagedMemory,
    MemoryFile,
    _parse,
    repair_command,
    salt_problem,
)
from memoket_kite.cli import main

POSIX = pytest.mark.skipif(sys.platform == "win32", reason="POSIX file modes")
SECRET = "zircon marigold quokka"


def _mode(path: Path) -> int:
    return stat.S_IMODE(path.stat().st_mode)


def _sidecar(memory_file: Path) -> Path:
    return memory_file.with_name(f"{memory_file.name}.kite")


def _stored(result: dict) -> list[str]:
    return [entry["id"] for entry in result["stored"]]


def _every_byte(folder: Path) -> bytes:
    return b"".join(path.read_bytes() for path in sorted(folder.rglob("*")) if path.is_file())


def _clock() -> datetime:
    return datetime(2026, 12, 6, 9, 30, tzinfo=timezone.utc)


@pytest.fixture
def kite(home, demo, capsys, monkeypatch):
    monkeypatch.chdir(demo.root)

    def run(*arguments: str):
        code = main(list(arguments))
        captured = capsys.readouterr()
        return code, captured.out, captured.err

    return run


def _damage(memory_file: Path) -> bytes:
    data = memory_file.read_bytes()
    memory_file.write_bytes(data[:-40])  # as a sync tool or a bad hand edit might leave it
    return data


def test_every_commit_keeps_a_private_snapshot_and_only_the_newest_few(open_as, memory_file):
    memory = open_as()
    for number in range(KEEP_SNAPSHOTS + 2):
        memory.remember([NoteInput(f"Beacon runbook step {number} is documented.")])
    file = MemoryFile(memory_file)
    versions = file.versions()
    assert [path.name for path in versions] == ["000005.xml", "000004.xml", "000003.xml"]
    assert versions[0].read_bytes() == memory_file.read_bytes()
    if sys.platform != "win32":
        assert _mode(file.snapshots) == 0o700
        assert all(_mode(path) == 0o600 for path in versions)


def test_a_damaged_file_stops_every_tool_and_names_the_repair_command(open_as, memory_file, home):
    memory = open_as()
    (note,) = _stored(memory.remember([NoteInput("Beacon uses port 7070.")]))
    _damage(memory_file)
    calls = (
        lambda: memory.recall("beacon"),
        memory.overview,
        lambda: memory.remember([NoteInput("Beacon caches for a minute.")]),
        lambda: memory.forget([note]),
    )
    for call in calls:
        with pytest.raises(DamagedMemory, match="not valid XML") as raised:
            call()
        assert str(raised.value).endswith(repair_command(memory_file, home))


def test_repair_restores_the_newest_snapshot_and_keeps_the_damaged_file(open_as, memory_file):
    memory = open_as()
    ids = _stored(memory.remember([NoteInput(f"Beacon note {n} is kept.") for n in range(4)]))
    good = _damage(memory_file)
    report = repair_memory(memory_file, clock=_clock)
    assert report["state"] == "restored" and "not valid XML" in report["problem"]
    assert report["restored"]["notes"] == 4 and report["restored"]["snapshot"] == "000001.xml"
    damaged = Path(report["damaged"]["path"])
    assert damaged == _sidecar(memory_file) / "damaged-20261206T093000Z.xml"
    assert damaged.read_bytes() == good[:-40] and report["damaged"]["notes"] == 4
    assert memory_file.read_bytes() == good
    assert [row["id"] for row in memory.recall("beacon kept")["notes"]] == ids[::-1]
    assert memory.remember([NoteInput("Atlas uses port 8080.")])["stored"]
    if sys.platform != "win32":
        assert _mode(damaged) == 0o600


def test_repair_passes_over_a_snapshot_that_does_not_load(open_as, memory_file):
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    memory.remember([NoteInput("Atlas uses port 8080.")])
    newest = MemoryFile(memory_file).versions()[0]
    newest.write_text(newest.read_text("utf-8").replace('date="', 'date="x'), "utf-8")
    _damage(memory_file)
    report = repair_memory(memory_file, clock=_clock)
    assert report["restored"] == {
        "snapshot": "000001.xml",
        "taken": report["restored"]["taken"],
        "notes": 1,
    }
    assert [note.text for note in MemoryFile(memory_file).snapshot().notes] == [
        "Beacon uses port 7070."
    ]


def test_repair_without_a_usable_snapshot_changes_nothing(open_as, memory_file, kite):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    for version in MemoryFile(memory_file).versions():
        version.write_text("<codebook", "utf-8")
    damaged = _damage(memory_file)[:-40]
    code, _, err = kite("memory", "repair")
    assert code == 1 and "no snapshot passes the checks, so nothing was replaced" in err
    assert memory_file.read_bytes() == damaged
    assert not list(_sidecar(memory_file).glob("damaged-*"))


def test_a_file_without_snapshots_points_to_a_backup_or_an_export(memory_file):
    memory_file.parent.mkdir(parents=True)
    memory_file.write_text("<codebook", "utf-8")
    with pytest.raises(DamagedMemory, match="no snapshot of it; restore it from a backup"):
        MemoryFile(memory_file).snapshot()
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
    assert len(MemoryFile(memory_file).versions()) == 1
    assert repair_memory(_sidecar(memory_file).parent / "none.xml")["state"] == "empty"


def test_repair_refuses_a_file_from_a_newer_kite(open_as, memory_file):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    newer = memory_file.read_text("utf-8").replace('format="1"', 'format="9"')
    memory_file.write_text(newer, "utf-8")
    with pytest.raises(StorageError, match="newer version of KITE"):
        repair_memory(memory_file)
    assert memory_file.read_text("utf-8") == newer


@POSIX
def test_repair_tidies_the_folder_of_a_whole_memory(open_as, memory_file, kite):
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    sidecar = _sidecar(memory_file)
    (sidecar / "staging-k1ll3d00.xml").write_text("<codebook>a plaintext copy</codebook>", "utf-8")
    memory.receipts_path.rename(sidecar / "receipts.rotating.jsonl")  # a rotation cut short
    memory_file.chmod(0o644)
    MemoryFile(memory_file).versions()[0].chmod(0o644)
    sidecar.chmod(0o755)
    code, out, _ = kite("memory", "repair")
    assert code == 0 and "nothing to restore" in out
    assert "removed 1 leftover staging copies" in out
    assert "finished an interrupted receipt rotation" in out
    assert "made 3 files and folders private again" in out
    assert not list(sidecar.glob("staging-*"))
    assert [record["op"] for record in receipts_module.read(memory.receipts_path)[0]] == [
        "remember"
    ]
    assert (sidecar / "receipts.1.jsonl").exists()
    assert _mode(memory_file) == _mode(MemoryFile(memory_file).versions()[0]) == 0o600
    assert _mode(sidecar) == 0o700


@pytest.mark.parametrize("how", ["forget", "replace"])
def test_forgotten_text_survives_nowhere_in_the_memory_folder(open_as, memory_file, how):
    memory = open_as()
    (secret,) = _stored(memory.remember([NoteInput(f"The {SECRET} launch moves to spring.")]))
    for number in range(2):
        memory.remember([NoteInput(f"Beacon runbook step {number} is documented.")])
    _damage(memory_file)
    repair_memory(memory_file, clock=_clock)  # also keeps a damaged copy with the text
    sidecar = _sidecar(memory_file)
    assert SECRET.encode() in _every_byte(sidecar)
    if how == "forget":
        assert memory.forget([secret], reason="private")["forgot"] == [secret]
    else:
        replacement = NoteInput("The launch date is still open.", replaces=[secret])
        assert memory.remember([replacement])["forgot"] == [secret]
    assert SECRET.split()[0].encode() not in _every_byte(sidecar)
    assert SECRET.split()[0].encode() not in memory_file.read_bytes()
    (kept,) = MemoryFile(memory_file).versions()
    assert kept.read_bytes() == memory_file.read_bytes()
    assert not list(sidecar.glob("damaged-*"))


def test_a_write_that_erases_nothing_keeps_the_earlier_snapshots(open_as, memory_file, other):
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    memory.remember([NoteInput("Atlas uses port 8080.")])
    project = memory.project.id
    open_as(project=other, caller=PERSON).move_project(project)
    assert len(MemoryFile(memory_file).versions()) == 3


def _lose_the_salt(open_as, memory_file) -> tuple[str, str]:
    memory = open_as()
    text = f"The {SECRET} launch moves to spring."
    (secret,) = _stored(memory.remember([NoteInput(text)]))
    memory.forget([secret], reason="private")
    (_sidecar(memory_file) / "salt").unlink()
    return text, secret


def test_dropping_fingerprints_after_a_lost_salt_lets_writes_resume(open_as, memory_file, kite):
    text, secret = _lose_the_salt(open_as, memory_file)
    with pytest.raises(StorageError, match="salt file .* is missing"):
        open_as().remember([NoteInput("Atlas uses port 8080.")])
    code, out, _ = kite("memory", "repair", "--drop-fingerprints")
    assert code == 0
    assert "dropped the fingerprints of 1 forgotten notes" in out
    assert "Agents can now write the text of those forgotten notes back" in out
    (gone,) = ET.parse(memory_file).getroot().iterfind("forgotten/gone")
    assert set(gone.attrib) == {"id", "at", "by", "reason", "v"}
    assert (gone.get("id"), gone.get("by"), gone.get("reason")) == (secret, "codex", "private")
    assert open_as().remember([NoteInput("Atlas uses port 8080.")])["stored"]
    assert open_as("claude-code").remember([NoteInput(text)])["stored"]


def test_fingerprints_that_stop_no_write_are_kept(open_as, memory_file, kite):
    memory = open_as()
    (note,) = _stored(memory.remember([NoteInput("Beacon uses port 7070.")]))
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
    (gone,) = _stored(memory.remember([NoteInput("Lantern ships on Fridays.")]))

    def refuse(self, data):
        raise OSError("disk full")

    monkeypatch.setattr(MemoryFile, "keep_version", refuse)
    assert memory.remember([NoteInput("Atlas uses port 8080.")])["stored"]
    assert memory.forget([gone])["forgot"] == [gone]
    assert len(MemoryFile(memory_file).snapshot().notes) == 2
    ops = [record["op"] for record in receipts_module.read(memory.receipts_path)[0]]
    assert ops == ["remember", "remember", "remember", "forget"]
    assert check_memory(memory_file)["snapshot_current"] is False
    code, out, _ = kite("memory", "check")
    assert code == 0 and "no snapshot holds the current file yet" in out
    monkeypatch.undo()
    memory.remember([NoteInput("Beacon caches for a minute.")])
    assert check_memory(memory_file)["snapshot_current"] is True


def test_a_file_that_fails_validation_names_the_repair_in_write_errors(open_as, memory_file, home):
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    memory_file.write_text(memory_file.read_text("utf-8").replace('date="', 'date="x', 1), "utf-8")
    assert memory.recall("beacon")["notes"]
    with pytest.raises(StorageError, match="fails validation too") as raised:
        memory.remember([NoteInput("Atlas uses port 8080.")])
    assert str(raised.value).endswith(repair_command(memory_file, home))
    assert repair_memory(memory_file)["state"] == "restored"
    assert memory.remember([NoteInput("Atlas uses port 8080.")])["stored"]


@POSIX
def test_the_repair_command_names_the_kite_folder_the_memory_lives_in(tmp_path, monkeypatch, demo):
    from memoket_kite.agent import AgentMemory, Caller

    custom = tmp_path / "custom-home"
    path = custom / "memory" / "agents.xml"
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
    assert _mode(path.parent) == 0o700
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


def test_removing_a_copy_waits_briefly_for_another_program_on_windows(tmp_path, monkeypatch):
    held = tmp_path / "000001.xml"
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

    monkeypatch.setattr(durable.sys, "platform", "win32")
    monkeypatch.setattr(durable.time, "sleep", lambda seconds: None)
    monkeypatch.setattr(durable.os, "unlink", unlink)
    durable.remove_file(held)
    assert len(refusals) == 2 and not held.exists()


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


def test_a_snapshot_folder_that_is_a_link_stops_a_forget_and_is_never_followed(
    open_as, memory_file, tmp_path
):
    memory = open_as()
    (secret,) = _stored(memory.remember([NoteInput(f"The {SECRET} launch moves to spring.")]))
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    (elsewhere / "000001.xml").write_text("someone else's file", "utf-8")
    snapshots = MemoryFile(memory_file).snapshots
    for version in MemoryFile(memory_file).versions():
        version.unlink()
    snapshots.rmdir()
    snapshots.symlink_to(elsewhere, target_is_directory=True)
    before = memory_file.read_bytes()
    with pytest.raises(StorageError, match="link or junction"):
        memory.forget([secret], reason="private")
    assert memory_file.read_bytes() == before
    assert sorted(path.name for path in elsewhere.iterdir()) == ["000001.xml"]
    with pytest.raises(StorageError, match="link or junction"):
        repair_memory(memory_file)


def test_a_folder_that_cannot_be_listed_stops_a_forget_before_it_commits(
    open_as, memory_file, monkeypatch
):
    memory = open_as()
    (secret,) = _stored(memory.remember([NoteInput(f"The {SECRET} launch moves to spring.")]))
    sidecar = _sidecar(memory_file)
    real = os.scandir

    def refused(path=None):
        if Path(path) == sidecar:
            raise PermissionError(13, "listing denied")
        return real(path)

    before = memory_file.read_bytes()
    monkeypatch.setattr(os, "scandir", refused)
    with pytest.raises(StorageError, match="listing denied"):
        memory.forget([secret], reason="private")
    monkeypatch.undo()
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
def test_a_file_outside_the_structure_kite_writes_is_damaged(open_as, memory_file, change):
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.", source="the runbook")])
    memory_file.write_text(change(memory_file.read_text("utf-8")), "utf-8")
    with pytest.raises(DamagedMemory, match="shared memory file"):
        memory.recall("beacon")
    assert repair_memory(memory_file)["state"] == "restored"
    assert memory.recall("beacon")["notes"]


def test_a_forget_that_would_leave_its_note_behind_writes_nothing(open_as, memory_file):
    memory = open_as()
    (secret,) = _stored(memory.remember([NoteInput(f"The {SECRET} launch moves to spring.")]))
    before = memory_file.read_bytes()
    file = MemoryFile(memory_file)
    with file.edit() as edit:
        notes = [note for note in edit.snapshot.notes if note.id == secret]
        copy = ET.fromstring(ET.tostring(edit.root.find("timeline/session")))
        edit.forget(notes, by="codex", at="2026-12-06T09:30:00Z", reason="private")
        edit.root.find("timeline").append(copy)
        with pytest.raises(StorageError, match="would still hold 1 of the notes.*unchanged"):
            edit.commit()
    assert memory_file.read_bytes() == before


def test_a_stored_field_longer_than_writes_allow_is_withheld(open_as, memory_file, kite):
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    long = "ordinary words about the build " * 80 + "and my salary is 182,000 dollars."
    xml = memory_file.read_text("utf-8").replace("Beacon uses port 7070.", long)
    memory_file.write_text(xml, "utf-8")
    assert memory.recall("build salary")["notes"] == []
    assert receipts_module.read(memory.receipts_path)[0][-1]["withheld"] == 1
    (problem,) = check_memory(memory_file)["problems"]
    assert "outside the limits every write enforces" in problem


def test_a_newer_policy_version_is_refused_not_repaired(open_as, memory_file):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    newer = memory_file.read_text("utf-8").replace('format="1"', 'format="2"')
    newer = newer.replace('"kite-policy/0.1"', '"kite-policy/0.2"')
    memory_file.write_text(newer, "utf-8")
    with pytest.raises(StorageError, match="newer version of KITE") as raised:
        repair_memory(memory_file)
    assert not isinstance(raised.value, DamagedMemory)
    memory_file.write_text(newer.replace('format="2"', 'format="1"'), "utf-8")
    with pytest.raises(StorageError, match="kite-policy/0.2, which this version"):
        repair_memory(memory_file)
    assert "kite-policy/0.2" in memory_file.read_text("utf-8")


def test_a_snapshot_whose_salt_is_cut_short_is_not_restored(open_as, memory_file):
    text, _ = _lose_the_salt(open_as, memory_file)
    (_sidecar(memory_file) / "salt").write_bytes(b"short")
    _damage(memory_file)
    assert repair_memory(memory_file, clock=_clock)["state"] == "unrepaired"


def test_a_snapshot_folder_that_cannot_be_listed_after_a_commit_fails_nothing(
    open_as, memory_file, monkeypatch
):
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])

    def unlisted(self):
        raise StorageError("cannot list the folder")

    monkeypatch.setattr(MemoryFile, "versions", unlisted)
    assert memory.remember([NoteInput("Atlas uses port 8080.")])["stored"]
    monkeypatch.undo()
    ops = [record["op"] for record in receipts_module.read(memory.receipts_path)[0]]
    assert ops == ["remember", "remember"] and b"Atlas" in memory_file.read_bytes()


@POSIX
def test_repair_never_changes_the_mode_of_a_file_a_link_leads_to(open_as, memory_file, tmp_path):
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    outside = tmp_path / "outside.txt"
    outside.write_text("someone else's file", "utf-8")
    outside.chmod(0o644)
    receipts = _sidecar(memory_file) / "receipts.jsonl"
    receipts.unlink()
    receipts.symlink_to(outside)
    with pytest.raises(StorageError, match="not a file KITE made"):
        repair_memory(memory_file)
    assert _mode(outside) == 0o644
    with pytest.raises(durable.UnsafeLocation):
        durable.private_file(receipts)


def test_a_note_also_listed_as_forgotten_is_damage(open_as, memory_file):
    memory = open_as()
    kept, secret = _stored(
        memory.remember([NoteInput("Beacon uses port 7070."), NoteInput(f"The {SECRET} plan.")])
    )
    before = memory_file.read_bytes()
    memory.forget([secret], reason="private")
    after = memory_file.read_bytes()
    forgotten = re.search(rb"<forgotten.*</forgotten>", after, re.DOTALL)[0]
    both = re.sub(rb"<forgotten[^>]*/>", forgotten, before)
    assert SECRET.encode() in both and b"<gone" in both
    memory_file.write_bytes(both)
    with pytest.raises(StorageError, match="lists a note as forgotten that it still holds"):
        open_as().recall("plan")
    with pytest.raises(DamagedMemory, match="lists a note as forgotten"):
        _parse(both, memory_file)
    assert repair_memory(memory_file)["state"] == "restored"
    assert memory_file.read_bytes() == after


def test_a_surviving_source_fingerprint_needs_the_matching_salt(open_as, memory_file):
    memory = open_as()
    (secret,) = _stored(memory.remember([NoteInput(f"The {SECRET} plan.", source="standup")]))
    memory.forget([secret], reason="private")
    salt_path = _sidecar(memory_file) / "salt"
    salt = salt_path.read_bytes()
    stripped = re.sub(rb' (?:digest|prints)="[^"]*"', b"", memory_file.read_bytes())
    assert b' source-digest="' in stripped and b' digest="' not in stripped
    root = _parse(stripped, memory_file)
    assert salt_problem(root, salt, salt_path) is None
    assert "is missing" in salt_problem(root, None, salt_path)
    assert "not the one" in salt_problem(root, bytes(32), salt_path)
    memory_file.write_bytes(stripped)
    salt_path.unlink()
    with pytest.raises(StorageError, match="salt file .* is missing"):
        open_as().remember([NoteInput("Atlas uses port 8080.")])
    kept = _sidecar(memory_file) / "replaced-20261206T093000Z.salt"
    kept.write_bytes(salt)
    assert MemoryFile(memory_file).kept_salt(root) == kept


def test_forget_removes_an_unused_topic_whatever_its_parents(open_as, memory_file):
    memory = open_as()
    (secret,) = _stored(memory.remember([NoteInput(f"The {SECRET} plan.", topics=["zircon-plan"])]))
    memory.remember([NoteInput("Beacon uses port 7070.", topics=["beacon"])])
    data = memory_file.read_bytes()
    data = re.sub(rb'(code="zircon-plan"[^>]*?) parents="notes"', rb"\1", data)
    data = re.sub(rb'(code="beacon"[^>]*?) parents="notes"', rb'\1 parents="zircon-plan"', data)
    assert data.count(b'parents="notes"') == 0  # as a file from elsewhere might hold them
    memory_file.write_bytes(data)
    memory.forget([secret], reason="private")
    assert b"zircon" not in memory_file.read_bytes()
    assert b"zircon" not in _every_byte(_sidecar(memory_file))
    assert b'code="beacon" status="canonical" parents="notes"' in memory_file.read_bytes()
    assert memory.recall("beacon")["notes"]


def test_every_snapshot_kite_keeps_has_a_name_cleanup_removes(open_as, memory_file):
    memory = open_as()
    (secret,) = _stored(memory.remember([NoteInput(f"The {SECRET} plan.")]))
    file = MemoryFile(memory_file)
    (only,) = file.versions()
    only.rename(only.with_name("999999999.xml"))
    memory.remember([NoteInput("Beacon uses port 7070.")])
    assert [path.name for path in file.versions()] == ["1000000000.xml", "999999999.xml"]
    memory.forget([secret], reason="private")
    assert sorted(os.listdir(file.snapshots)) == ["000001.xml"]
    top = "9" * 18 + ".xml"
    (file.snapshots / top).write_bytes(memory_file.read_bytes())
    assert memory.remember([NoteInput("Atlas uses port 8080.")])["stored"]  # the write succeeds
    assert sorted(os.listdir(file.snapshots)) == ["000001.xml", top]
    assert check_memory(memory_file)["snapshot_current"] is False
