"""Moving, replacing and restoring private memory."""

from __future__ import annotations

import errno
import hashlib
import json
import os
import re
import shlex
import sqlite3
import sys
import tarfile
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from memoket_kite import StorageError, __version__, _platform
from memoket_kite.agent import AgentMemory, Caller, NoteInput
from memoket_kite.agent.diagnostics import policy_refusal
from memoket_kite.agent.hosts import shell
from memoket_kite.agent.operations import recovery
from memoket_kite.agent.storage import database, receipt_log, receipts
from memoket_kite.agent.storage import store as store_module
from memoket_kite.agent.storage.files import MemorySidecar
from memoket_kite.agent.storage.maintenance import archive, backups
from memoket_kite.agent.storage.maintenance.archive import read_export
from memoket_kite.agent.storage.maintenance.health import check_memory
from memoket_kite.agent.storage.maintenance.recovery import (
    export_memory,
    export_notes,
    import_memory,
    repair_memory,
)
from memoket_kite.agent.storage.store import MemoryFile
from memoket_kite.cli import main
from tests.fake_windows import FAKES, assert_private, simulated

from .helpers import (
    FORGOTTEN_TEXT,
    fill_for_export,
    holding,
    memory_sidecar,
    minute_clock,
    replaced_files,
)


def _disk_full(*args, **kwargs):
    raise StorageError("No space left on device")


def _clock() -> datetime:
    return datetime(2026, 12, 7, 18, 45, tzinfo=timezone.utc)


def test_an_export_moves_the_memory_with_its_forgotten_notes(
    open_as, memory_file, moved, tmp_path, monkeypatch
):
    memory, kept, _ = fill_for_export(open_as)
    bundle = tmp_path / "kite-backup.tar.gz"
    written = export_memory(bundle, memory_file, clock=_clock)
    assert (written["notes"], written["tombstones"]) == (1, 1)
    monkeypatch.setenv("KITE_HOME", str(moved.path.parent.parent))
    result = import_memory(bundle)
    assert result["path"] == str(moved.path)
    assert (result["notes"], result["tombstones"], result["receipts"]) == (1, 1, 4)
    assert moved.path.read_bytes().startswith(b"SQLite format 3\0")
    assert MemoryFile(moved.path).sidecar.xml_bytes() == MemoryFile(memory_file).sidecar.xml_bytes()
    assert (memory_sidecar(moved.path) / "salt").read_bytes() == (
        memory_sidecar(memory_file) / "salt"
    ).read_bytes()
    there = moved()
    assert [row["id"] for row in there.recall("beacon")["notes"]] == [kept]
    refused = there.remember([NoteInput(FORGOTTEN_TEXT)])["refused"]
    assert [entry["code"] for entry in refused] == ["forgotten"]
    assert there.remember([NoteInput("Atlas uses port 8080.")])["stored"]
    ops = [record["op"] for record in receipt_log.read(there.receipts_path)[0]]
    assert ops == ["remember", "forget", "recall", "import", "recall", "remember", "remember"]
    assert len(MemoryFile(moved.path).sidecar.versions()) == 2


def test_an_export_is_one_private_file_with_a_manifest_of_checksums(open_as, memory_file, tmp_path):
    fill_for_export(open_as)
    bundle = tmp_path / "kite-backup.tar.gz"
    export_memory(bundle, memory_file, clock=_clock)
    assert_private(bundle)
    manifest, files = read_export(bundle)
    with tarfile.open(bundle) as packed:
        assert set(packed.getnames()) == {"manifest.json", "agents.xml", "salt", "receipts.jsonl"}
    assert set(files) == {"agents.xml", "salt", "receipts.jsonl"}
    assert manifest["kind"] == "kite-memory-export" and manifest["bundle"] == 1
    assert (manifest["memory_format"], manifest["fingerprints"]) == (1, 2)
    assert (manifest["notes"], manifest["tombstones"]) == (1, 1)
    assert (manifest["created"], manifest["kite"]) == ("2026-12-07T18:45:00Z", __version__)
    for name, value in files.items():
        assert manifest["files"][name] == {
            "bytes": len(value),
            "sha256": hashlib.sha256(value).hexdigest(),
        }
    with pytest.raises(StorageError, match="already exists"):
        export_memory(bundle, memory_file)


def test_the_export_command_says_what_the_file_holds(kite, tmp_path):
    kite("remember", "Beacon uses port 7070.")
    code, out, _ = kite("memory", "export", str(tmp_path / "backup.tar.gz"))
    assert code == 0 and "exported 1 notes and 0 forgotten notes" in out
    assert "holds the salt and the full text of every note" in out


def test_import_refuses_a_memory_with_notes_unless_told_to_replace_it(
    open_as, memory_file, moved, tmp_path
):
    fill_for_export(open_as)
    bundle = tmp_path / "kite-backup.tar.gz"
    export_memory(bundle, memory_file)
    there = moved()
    there.remember([NoteInput("Lantern builds use the slow linker.")])
    there.forget([there.remember([NoteInput("Lantern ships on Fridays.")])["stored"][0]["id"]])
    before = MemoryFile(moved.path).sidecar.xml_bytes()
    own_salt = (memory_sidecar(moved.path) / "salt").read_bytes()
    with pytest.raises(StorageError, match="already holds 1 notes and 1 forgotten.*never merged"):
        import_memory(bundle, moved.path)
    assert MemoryFile(moved.path).sidecar.xml_bytes() == before
    result = import_memory(bundle, moved.path, replace=True, clock=_clock)
    kept = Path(result["kept"]["path"])
    assert kept == memory_sidecar(moved.path) / "replaced-20261207T184500Z.tar.gz"
    assert result["kept"]["notes"] == 1
    manifest, files = read_export(kept)
    assert (files["agents.xml"], files["salt"], manifest["notes"]) == (before, own_salt, 1)
    assert kept.with_suffix("").with_suffix(".salt").read_bytes() == own_salt
    assert_private(kept)
    assert MemoryFile(moved.path).sidecar.xml_bytes() == MemoryFile(memory_file).sidecar.xml_bytes()
    file = MemoryFile(moved.path)
    (only,) = file.sidecar.versions()
    assert file.sidecar.xml_bytes(only) == file.sidecar.xml_bytes()
    assert [row["text"] for row in moved().recall("beacon port")["notes"]] == [
        "Beacon uses port 7070."
    ]


def test_a_replaced_memory_comes_back_with_its_own_salt(open_as, memory_file, moved, tmp_path):
    fill_for_export(open_as)
    bundle = tmp_path / "kite-backup.tar.gz"
    export_memory(bundle, memory_file)
    there = moved()
    note = there.remember([NoteInput("Lantern ships on Fridays.")])["stored"][0]["id"]
    there.forget([note], reason="private")
    there.remember([NoteInput("Lantern builds use the slow linker.")])
    replaced = MemoryFile(moved.path).sidecar.xml_bytes()
    own_salt = (memory_sidecar(moved.path) / "salt").read_bytes()
    kept = import_memory(bundle, moved.path, replace=True)["kept"]["path"]
    for number in range(4):  # ordinary writes leave the kept memory alone
        moved().remember([NoteInput(f"Beacon runbook step {number} is documented.")])
    assert Path(kept).exists()
    import_memory(kept, moved.path, replace=True)
    assert MemoryFile(moved.path).sidecar.xml_bytes() == replaced
    assert (memory_sidecar(moved.path) / "salt").read_bytes() == own_salt
    again = moved().remember([NoteInput("Lantern ships on Fridays.")])["refused"]
    assert [entry["code"] for entry in again] == ["forgotten"]
    assert moved().remember([NoteInput("Atlas uses port 8080.")])["stored"]


def test_replacing_a_memory_keeps_no_older_copy_of_text_the_export_forgot(
    open_as, memory_file, moved, tmp_path, observer
):
    there = moved()
    (secret,) = (e["id"] for e in there.remember([NoteInput(FORGOTTEN_TEXT)])["stored"])
    there.remember([NoteInput("Lantern builds use the slow linker.")])
    first = export_memory(tmp_path / "first.tar.gz", moved.path)["path"]
    import_memory(first, memory_file)  # another computer forgets the note and exports again
    open_as().forget([secret], reason="private")
    second = export_memory(tmp_path / "second.tar.gz", memory_file)["path"]
    logs = (Path(f"{moved.path}-wal"), Path(f"{moved.path}-shm"))
    with observer(moved.path):
        result = import_memory(second, moved.path, replace=True)
        assert holding(moved.path.parent, b"zircon marigold", including=logs, unpack=True) == [
            Path(result["kept"]["path"]).relative_to(moved.path.parent).as_posix()
        ]
        moved().forget([moved().recall("slow linker")["notes"][0]["id"]])
        assert holding(moved.path.parent, b"zircon marigold", including=logs, unpack=True) == []
    assert replaced_files(moved.path) == []


def test_a_failed_import_leaves_the_memory_and_its_salt_as_they_were(
    open_as, memory_file, moved, tmp_path, monkeypatch
):
    fill_for_export(open_as)
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]
    there = moved()
    note = there.remember([NoteInput("Lantern ships on Fridays.")])["stored"][0]["id"]
    there.forget([note], reason="private")
    before = MemoryFile(moved.path).sidecar.xml_bytes()
    own_salt = (memory_sidecar(moved.path) / "salt").read_bytes()

    def full(self, data):
        raise OSError(28, "No space left on device")

    with monkeypatch.context() as fault:
        fault.setattr(MemorySidecar, "stage", full)
        with pytest.raises(StorageError, match="No space left"):
            import_memory(bundle, moved.path, replace=True)
    assert MemoryFile(moved.path).sidecar.xml_bytes() == before
    assert (memory_sidecar(moved.path) / "salt").read_bytes() == own_salt
    assert moved().remember([NoteInput("Atlas uses port 8080.")])["stored"]


def _replaced_memory(open_as, memory_file, moved, tmp_path):
    """Prepare an export and a destination with a forgotten note."""
    fill_for_export(open_as)
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]
    there = moved()
    note = there.remember([NoteInput("Lantern ships on Fridays.")])["stored"][0]["id"]
    there.forget([note], reason="private")
    there.remember([NoteInput("Lantern builds use the slow linker.")])
    return (
        bundle,
        MemoryFile(moved.path).sidecar.xml_bytes(),
        (memory_sidecar(moved.path) / "salt").read_bytes(),
    )


def _killed_after(monkeypatch, module, name):
    """Interrupt the import after this step."""
    real = getattr(module, name)

    def killed(*args, **kwargs):
        real(*args, **kwargs)
        raise KeyboardInterrupt

    monkeypatch.setattr(module, name, killed)


def test_an_import_cut_short_after_the_salt_stops_writes_until_it_is_undone(
    open_as, memory_file, moved, tmp_path, monkeypatch, kite
):
    bundle, before, own_salt = _replaced_memory(open_as, memory_file, moved, tmp_path)
    with monkeypatch.context() as fault:
        _killed_after(fault, recovery, "_install_salt")
        with pytest.raises(KeyboardInterrupt):
            import_memory(bundle, moved.path, replace=True, clock=_clock)
    assert MemoryFile(moved.path).sidecar.xml_bytes() == before
    with pytest.raises(StorageError, match="cut short") as raised:
        moved().remember([NoteInput("Atlas uses port 8080.")])
    rollback = memory_sidecar(moved.path) / "replaced-20261207T184500Z.tar.gz"
    back = f"kite memory import --replace {rollback} --memory {moved.path}"
    assert back in str(raised.value) and str(bundle) in str(raised.value)
    assert any("cut short" in problem for problem in check_memory(moved.path)["problems"])
    code, _, err = kite("memory", "repair", "--memory", str(moved.path))
    assert code == 1 and back in err
    assert main(back.split()[1:]) == 0
    assert MemoryFile(moved.path).sidecar.xml_bytes() == before
    assert (memory_sidecar(moved.path) / "salt").read_bytes() == own_salt
    again = moved().remember([NoteInput("Lantern ships on Fridays.")])["refused"]
    assert [entry["code"] for entry in again] == ["forgotten"]
    assert moved().remember([NoteInput("Atlas uses port 8080.")])["stored"]


@pytest.mark.parametrize("step", ["_install_salt", "install", "merge"])
def test_running_an_import_cut_short_again_finishes_it_and_keeps_the_first_copy(
    open_as, memory_file, moved, tmp_path, monkeypatch, step
):
    bundle, before, own_salt = _replaced_memory(open_as, memory_file, moved, tmp_path)
    target = {"_install_salt": recovery, "install": MemoryFile, "merge": receipt_log}[step]
    with monkeypatch.context() as fault:
        _killed_after(fault, target, step)
        with pytest.raises(KeyboardInterrupt):
            import_memory(bundle, moved.path, replace=True, clock=_clock)
    result = import_memory(bundle, moved.path, replace=True)
    assert (
        result["resumed"]
        and MemoryFile(moved.path).sidecar.xml_bytes()
        == MemoryFile(memory_file).sidecar.xml_bytes()
    )
    (kept,) = memory_sidecar(moved.path).glob("replaced-*.tar.gz")
    assert Path(result["kept"]["path"]) == kept
    _, files = read_export(kept)
    assert (files["agents.xml"], files["salt"]) == (before, own_salt)
    assert not (memory_sidecar(moved.path) / "import.json").exists()
    records, incomplete = receipt_log.read(moved().receipts_path)
    assert not incomplete and sum(row["op"] == "import" for row in records) == 1
    assert moved().remember([NoteInput("Atlas uses port 8080.")])["stored"]


def test_an_import_that_fails_before_its_copy_is_kept_removes_nothing(
    open_as, memory_file, moved, tmp_path, monkeypatch
):
    bundle, before, own_salt = _replaced_memory(open_as, memory_file, moved, tmp_path)
    moved.path.write_text("<codebook", "utf-8")  # only the snapshots hold the memory now
    snapshots = [path.read_bytes() for path in MemoryFile(moved.path).sidecar.versions()]
    real = backups.keep

    def full(file, data, name):
        if name.endswith(".tar.gz"):
            raise StorageError("No space left on device")
        return real(file, data, name)

    with monkeypatch.context() as fault:
        fault.setattr(backups, "keep", full)
        with pytest.raises(StorageError, match="No space left"):
            import_memory(bundle, moved.path, replace=True)
    assert [path.read_bytes() for path in MemoryFile(moved.path).sidecar.versions()] == snapshots
    assert not (memory_sidecar(moved.path) / "import.json").exists()
    assert repair_memory(moved.path)["state"] == "restored"
    assert MemoryFile(moved.path).sidecar.xml_bytes() == before


def test_a_memory_whose_snapshots_only_a_lost_salt_matches_is_not_replaced(
    open_as, memory_file, moved, tmp_path
):
    bundle, before, _ = _replaced_memory(open_as, memory_file, moved, tmp_path)
    moved.path.unlink()
    (memory_sidecar(moved.path) / "salt").unlink()
    with pytest.raises(StorageError, match="newest snapshot that loads.*--drop-fingerprints"):
        import_memory(bundle, moved.path, replace=True)
    assert len(MemoryFile(moved.path).sidecar.versions()) == 2
    assert repair_memory(moved.path, drop_fingerprints=True)["state"] == "restored"
    result = import_memory(bundle, moved.path, replace=True)
    _, files = read_export(Path(result["kept"]["path"]))
    assert b"slow linker" in files["agents.xml"] and "salt" not in files


def test_a_memory_that_fails_validation_is_kept_through_its_newest_good_snapshot(
    open_as, memory_file, moved, tmp_path
):
    bundle, before, own_salt = _replaced_memory(open_as, memory_file, moved, tmp_path)
    with closing(sqlite3.connect(moved.path, isolation_level=None)) as db:
        db.execute("UPDATE notes SET text=?", ("runbook " * 500,))
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    invalid = moved.path.read_bytes()
    result = import_memory(bundle, moved.path, replace=True, clock=_clock)
    assert Path(result["damaged"]).read_bytes() == invalid
    _, files = read_export(Path(result["kept"]["path"]))
    assert (files["agents.xml"], files["salt"]) == (before, own_salt)
    import_memory(result["kept"]["path"], moved.path, replace=True)
    assert MemoryFile(moved.path).sidecar.xml_bytes() == before


def test_import_removes_the_staged_copy_a_killed_writer_left(open_as, memory_file, moved, tmp_path):
    bundle, before, _ = _replaced_memory(open_as, memory_file, moved, tmp_path)
    left = memory_sidecar(moved.path) / "staging-k1ll3d00.xml"
    left.write_bytes(before)
    import_memory(bundle, moved.path, replace=True)
    assert not left.exists()
    assert holding(memory_sidecar(moved.path), b"slow linker", unpack=True) == [
        path.name for path in memory_sidecar(moved.path).glob("replaced-*.tar.gz")
    ]


def test_an_empty_memory_takes_an_export_without_replace(open_as, memory_file, moved, tmp_path):
    fill_for_export(open_as)
    bundle = tmp_path / "kite-backup.tar.gz"
    export_memory(bundle, memory_file)
    moved().overview()
    moved.path.parent.mkdir(parents=True, exist_ok=True)
    assert import_memory(bundle, moved.path)["notes"] == 1


def test_a_missing_file_with_snapshots_needs_replace(open_as, memory_file, moved, tmp_path):
    fill_for_export(open_as)
    bundle = tmp_path / "kite-backup.tar.gz"
    export_memory(bundle, memory_file)
    moved().remember([NoteInput("Lantern ships on Fridays.")])
    moved.path.unlink()
    with pytest.raises(StorageError, match="missing while its snapshots remain"):
        import_memory(bundle, moved.path)
    assert import_memory(bundle, moved.path, replace=True)["notes"] == 1


@pytest.mark.parametrize("state", ["damaged", "missing"])
def test_import_keeps_a_damaged_memory_it_replaces_with_its_salt(
    open_as, memory_file, moved, tmp_path, state
):
    fill_for_export(open_as)
    bundle = tmp_path / "kite-backup.tar.gz"
    export_memory(bundle, memory_file)
    there = moved()
    note = there.remember([NoteInput("Lantern ships on Fridays.")])["stored"][0]["id"]
    there.forget([note], reason="private")
    good = MemoryFile(moved.path).sidecar.xml_bytes()
    own_salt = (memory_sidecar(moved.path) / "salt").read_bytes()
    if state == "damaged":
        moved.path.write_text("<codebook", "utf-8")
    else:
        moved.path.unlink()
    result = import_memory(bundle, moved.path, replace=True, clock=_clock)
    if state == "damaged":
        assert Path(result["damaged"]).read_text("utf-8") == "<codebook"
    else:
        assert "damaged" not in result
    _, files = read_export(Path(result["kept"]["path"]))
    assert (files["agents.xml"], files["salt"]) == (good, own_salt)
    assert (memory_sidecar(moved.path) / "replaced-20261207T184500Z.salt").read_bytes() == own_salt


def test_the_readable_export_lists_every_note_in_full(open_as, memory_file, tmp_path):
    memory = open_as()
    for start in range(0, 60, 20):
        memory.remember([NoteInput(f"Beacon runbook step {n}.") for n in range(start, start + 20)])
    quote = "Mira said her dentist appointment is on Friday."
    memory.remember([NoteInput(quote, speaker="other", source="standup notes", topics=["demo"])])
    (held,) = open_as("claude-code").recall("health")["notes"]
    assert (held["action"], held["held"]) == ("summary", "ask")
    out = tmp_path / "notes.jsonl"
    assert export_notes(out, memory_file) == {"path": str(out), "notes": 61}
    rows = [json.loads(line) for line in out.read_text("utf-8").splitlines()]
    assert len(rows) == 61 and rows[0]["text"] == "Beacon runbook step 0."
    assert (rows[-1]["text"], rows[-1]["source"], rows[-1]["topics"]) == (
        quote,
        "standup notes",
        ["demo"],
    )
    assert rows[-1]["speaker"] == "other" and rows[-1]["project"] == memory.project.id
    assert_private(out)


def test_the_import_command_refuses_and_names_replace(kite, tmp_path, memory_file):
    kite("remember", "Beacon uses port 7070.")
    bundle = tmp_path / "backup.tar.gz"
    kite("memory", "export", str(bundle))
    kite("remember", "Lantern ships on Fridays.")
    code, _, err = kite("memory", "import", str(bundle))
    assert code == 1 and "--replace" in err and "never merged" in err
    code, out, _ = kite("memory", "import", str(bundle), "--replace")
    assert code == 0 and "kept the previous memory, with 2 notes, at" in out
    (kept,) = memory_sidecar(memory_file).glob("replaced-*.tar.gz")
    back = f"kite memory import --replace {kept} --memory {memory_file} --home {memory_file.parent.parent}"
    assert f"to go back to it, run: {back}." in out


def test_an_export_never_replaces_a_file_that_appears_meanwhile(
    open_as, memory_file, tmp_path, monkeypatch
):
    fill_for_export(open_as)
    target = tmp_path / "kite-backup.tar.gz"
    real_open = _platform.open_file

    def raced(path, *args, **kwargs):
        if Path(path) == target:
            target.write_bytes(b"the other export")
        return real_open(path, *args, **kwargs)

    with monkeypatch.context() as fault:
        fault.setattr(_platform, "open_file", raced)
        with pytest.raises(StorageError, match="already exists"):
            export_memory(target, memory_file)
    assert target.read_bytes() == b"the other export"
    assert sorted(path.name for path in tmp_path.iterdir() if path.name.startswith(".")) == []


def test_an_export_is_written_only_at_its_path(open_as, memory_file, tmp_path, monkeypatch):
    fill_for_export(open_as)
    folder = tmp_path / "backups"
    folder.mkdir()
    target = folder / "kite-backup.tar.gz"
    seen, real_fsync = [], os.fsync

    def watched(descriptor):
        seen.append(sorted(os.listdir(folder)))
        return real_fsync(descriptor)

    with monkeypatch.context() as fault:
        fault.setattr(os, "fsync", watched)
        export_memory(target, memory_file)
    assert [target.name] in seen and all(set(names) <= {target.name} for names in seen)
    data = target.read_bytes()
    cut = tmp_path / "cut.tar.gz"  # what a crash while writing leaves behind
    cut.write_bytes(data[: len(data) // 2])
    with pytest.raises(StorageError, match="cannot read the export"):
        read_export(cut)


def test_an_export_that_cannot_be_written_whole_leaves_nothing(
    open_as, memory_file, tmp_path, monkeypatch
):
    fill_for_export(open_as)
    folder = tmp_path / "backups"
    folder.mkdir()
    real_fsync = os.fsync

    def full(descriptor):
        if os.listdir(folder):
            raise OSError(errno.ENOSPC, "No space left on device")
        return real_fsync(descriptor)

    with monkeypatch.context() as fault:
        fault.setattr(os, "fsync", full)
        with pytest.raises(StorageError, match="No space left"):
            export_memory(folder / "kite-backup.tar.gz", memory_file)
    assert list(folder.iterdir()) == []
    with pytest.raises(StorageError, match="already exists"):
        archive._create_new(memory_file, b"x")


def test_an_export_refuses_a_memory_whose_salt_is_lost(open_as, memory_file, tmp_path):
    fill_for_export(open_as)
    (memory_sidecar(memory_file) / "salt").unlink()
    with pytest.raises(StorageError, match="salt file .* is missing.*--drop-fingerprints"):
        export_memory(tmp_path / "kite-backup.tar.gz", memory_file)
    assert not (tmp_path / "kite-backup.tar.gz").exists()


@pytest.mark.usefixtures("private_parent")
def test_an_export_made_under_other_policy_rules_is_imported_only_when_accepted(
    open_as, memory_file, moved, tmp_path, write_policy, kite
):
    rule = {"id": "codex-none", "if": {"agent": "codex"}, "then": "withhold"}
    write_policy({"extends": "kite-default@0.1", "rules": {"read": [rule]}})
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]
    manifest, files = read_export(Path(bundle))
    assert files["policy.json"] == (memory_file.parent.parent / "policy.json").read_bytes()
    assert re.fullmatch(r"[0-9a-f]{64}", manifest["policy"])
    other = moved.path.parent.parent
    with pytest.raises(
        StorageError, match="its policy.json sets other read rules.*--accept-policy"
    ):
        import_memory(bundle, moved.path, other)
    assert not moved.path.exists() and not (memory_sidecar(moved.path) / "import.json").exists()
    events: list[str] = []
    real = MemoryFile.install

    def install(self, *args, **kwargs):
        events.append("install")
        return real(self, *args, **kwargs)

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(MemoryFile, "install", install)
        result = import_memory(bundle, moved.path, other, accept_policy=True, warn=events.append)
    assert result["policy"] == {"same": False, "carried": True, "accepted": True}
    assert "other policy rules" in events[0] and events[1:] == ["install"]
    again = export_memory(tmp_path / "again.tar.gz", memory_file)["path"]
    same = import_memory(again, tmp_path / "same.xml")
    assert "policy" not in same
    code, _, err = kite("memory", "import", str(bundle), "--memory", str(tmp_path / "cli.xml"))
    assert code == 0 and "policy" not in err
    far = tmp_path / "far.xml"
    where = ["--memory", str(far), "--home", str(tmp_path / "far-home")]
    code, _, err = kite("memory", "import", str(bundle), *where)
    assert code == 1 and "--accept-policy" in err and "kite policy check --home" in err
    assert "copy the file into" in err
    assert not far.exists() and not far.with_suffix(".sqlite3").exists()

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(MemoryFile, "install", _disk_full)
        code, _, err = kite("memory", "import", str(bundle), *where, "--accept-policy")
    assert code == 1 and 0 <= err.index("other policy rules") < err.index("No space left")
    record = MemoryFile(far).sidecar.pending_import()
    here = archive.current_policy(tmp_path / "far-home")[0]
    assert record["accepted_policy"] == {"export": manifest["policy"], "here": here}
    assert "--accept-policy" in MemoryFile(far).sidecar.pending_message(record)
    code, out, _ = kite("memory", "import", str(bundle), *where)
    assert code == 0 and "finished an import that was cut short" in out


def test_the_policy_refusal_prints_an_extract_command_that_runs_as_shown(tmp_path):
    origin = tmp_path / "My Exports" / "kite backup.tar.gz"
    message = policy_refusal(
        origin, "its policy.json sets other read rules", True, tmp_path, archive.POLICY_FILE
    )
    command = shell.command_line(["tar", "-xzf", str(origin), "policy.json"])
    assert f"with {command}, check them" in message
    if sys.platform == "win32":
        assert command == f"tar -xzf '{origin}' policy.json"
    else:
        assert shlex.split(command) == ["tar", "-xzf", str(origin), "policy.json"]


@FAKES
def test_windows_exports_are_private_at_creation(open_as, tmp_path, monkeypatch, kite):
    with simulated(monkeypatch) as fake:
        open_as().remember([NoteInput("Beacon uses port 7070.")])
        for name, extra in (("kite-backup.tar.gz", ()), ("notes.jsonl", ("--jsonl",))):
            code, _, err = kite("memory", "export", str(tmp_path / name), *extra)
            assert code == 0 and err == ""
            created = [
                call for call in fake.named("CreateFileW") if call[1] == str(tmp_path / name)
            ]
            assert [call[4] for call in created] == [1]  # CREATE_NEW: never over a file
            assert fake.dacl(tmp_path / name) == f"D:P(A;;FA;;;{fake.user})"


def test_review_waits_for_the_usage_history_of_imported_notes(memory_file, moved, tmp_path, demo):
    bundle = _old_note_with_recent_receipts(memory_file, tmp_path, demo)
    other = moved.path.parent.parent
    _opened(moved.path, other, demo, datetime(2026, 5, 1, tzinfo=timezone.utc)).overview()
    import_memory(bundle, moved.path, other, replace=True)
    soon = _opened(moved.path, other, demo, datetime(2026, 12, 15, tzinfo=timezone.utc))
    assert [row["why"] for row in soon.review()["notes"]] == []
    later = _opened(moved.path, other, demo, datetime(2027, 3, 1, tzinfo=timezone.utc))
    assert [row["why"] for row in later.review()["notes"]] == ["unused"]


@pytest.mark.parametrize("step", ["kill", "full"])
def test_going_back_to_a_kept_copy_keeps_it_until_the_memory_is_back(
    open_as, memory_file, moved, tmp_path, monkeypatch, step
):
    bundle, before, own_salt = _replaced_memory(open_as, memory_file, moved, tmp_path)
    kept = Path(import_memory(bundle, moved.path, replace=True, accept_policy=True)["kept"]["path"])
    with monkeypatch.context() as fault:
        if step == "kill":
            _killed_after(fault, MemorySidecar, "drop_versions")
        else:
            populate = store_module.populate

            def full(*args, **kwargs):
                populate(*args, **kwargs)
                raise OSError(errno.ENOSPC, "No space left on device")

            fault.setattr(store_module, "populate", full)
        with pytest.raises((KeyboardInterrupt, StorageError)):
            import_memory(kept, moved.path, replace=True)
    assert read_export(kept)[1]["agents.xml"] == before
    assert MemoryFile(moved.path).sidecar.xml_bytes() == MemoryFile(memory_file).sidecar.xml_bytes()
    assert Path(MemoryFile(moved.path).sidecar.pending_import()["source"]) == kept
    result = import_memory(kept, moved.path, replace=True)
    assert result["resumed"] and MemoryFile(moved.path).sidecar.xml_bytes() == before
    assert (memory_sidecar(moved.path) / "salt").read_bytes() == own_salt
    assert (
        read_export(Path(result["kept"]["path"]))[1]["agents.xml"]
        == MemoryFile(memory_file).sidecar.xml_bytes()
    )
    assert kept.exists()


def test_going_back_from_an_import_cut_short_says_so(
    open_as, memory_file, moved, tmp_path, monkeypatch, capsys
):
    bundle, before, _ = _replaced_memory(open_as, memory_file, moved, tmp_path)

    with monkeypatch.context() as fault:
        fault.setattr(receipt_log, "merge", _disk_full)
        with pytest.raises(StorageError, match="imported, but No space left.*To go back"):
            import_memory(bundle, moved.path, replace=True, clock=_clock)
    rollback = (
        memory_sidecar(moved.path) / MemoryFile(moved.path).sidecar.pending_import()["rollback"]
    )
    assert main(["memory", "import", "--replace", str(rollback), "--memory", str(moved.path)]) == 0
    out = capsys.readouterr().out
    assert "went back to the memory" in out and "kept the previous memory" not in out
    assert MemoryFile(moved.path).sidecar.xml_bytes() == before


def test_an_import_into_an_empty_memory_cut_short_finishes_when_run_again(
    open_as, memory_file, moved, tmp_path, monkeypatch
):
    fill_for_export(open_as)
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]

    with monkeypatch.context() as fault:
        fault.setattr(receipt_log, "merge", _disk_full)
        with pytest.raises(StorageError, match="imported, but No space left") as raised:
            import_memory(bundle, moved.path)
    assert f"To finish it, run: kite memory import {bundle} --memory {moved.path}" in str(
        raised.value
    )
    with pytest.raises(StorageError, match="cut short"):
        moved().remember([NoteInput("Atlas uses port 8080.")])
    result = import_memory(bundle, moved.path)
    assert result["resumed"] and "kept" not in result
    ops = [record["op"] for record in receipt_log.read(moved().receipts_path)[0]]
    assert ops == ["remember", "forget", "recall", "import"]
    assert not (memory_sidecar(moved.path) / "import.json").exists()
    assert moved().remember([NoteInput("Atlas uses port 8080.")])["stored"]


def test_imports_in_one_second_have_distinct_receipts(open_as, memory_file, moved, tmp_path):
    memory = open_as()
    for index in (1, 2):
        memory.remember([NoteInput(f"Beacon runbook step {index}.")])
        bundle = tmp_path / f"backup-{index}.tar.gz"
        export_memory(bundle, memory_file, clock=_clock)
        assert import_memory(bundle, moved.path, replace=True, clock=_clock)["notes"] == index
    records, incomplete = receipt_log.read(moved().receipts_path)
    assert not incomplete and sum(row["op"] == "import" for row in records) == 2


def test_replacing_a_memory_with_the_export_it_already_is_keeps_every_copy(
    open_as, memory_file, moved, tmp_path, kite
):
    bundle, before, _ = _replaced_memory(open_as, memory_file, moved, tmp_path)
    kept = Path(import_memory(bundle, moved.path, replace=True, accept_policy=True)["kept"]["path"])
    installed = MemoryFile(moved.path).sidecar.xml_bytes()
    result = import_memory(bundle, moved.path, replace=True)
    assert result["unchanged"] and "kept" not in result and not result["resumed"]
    records, incomplete = receipt_log.read(moved().receipts_path)
    assert not incomplete and sum(row["op"] == "import" for row in records) == 1
    assert MemoryFile(moved.path).sidecar.xml_bytes() == installed and kept.exists()
    assert read_export(kept)[1]["agents.xml"] == before
    assert result["earlier"]["path"] == str(kept)
    code, out, _ = kite("memory", "import", "--replace", str(bundle), "--memory", str(moved.path))
    assert code == 0 and "already holds this export, so nothing was replaced" in out
    assert f"to go back to it, run: kite memory import --replace {kept} --memory" in out


def test_a_retry_over_a_saltless_export_keeps_the_memory_it_replaced(
    open_as, memory_file, moved, tmp_path
):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    (memory_sidecar(memory_file) / "salt").unlink()  # nothing forgotten needs it
    bundle = export_memory(tmp_path / "saltless.tar.gz", memory_file)["path"]
    assert "salt" not in read_export(Path(bundle))[1]
    there = moved()
    note = there.remember([NoteInput("Lantern ships on Fridays.")])["stored"][0]["id"]
    there.forget([note], reason="private")
    original = MemoryFile(moved.path).sidecar.xml_bytes()
    own_salt = (memory_sidecar(moved.path) / "salt").read_bytes()
    kept = Path(import_memory(bundle, moved.path, replace=True, accept_policy=True)["kept"]["path"])
    assert (
        memory_sidecar(moved.path) / "salt"
    ).read_bytes() == own_salt  # kept: it serves the export
    names = replaced_files(moved.path)
    for replace in (True, False):
        again = import_memory(bundle, moved.path, replace=replace)
        assert again["unchanged"] and again["earlier"]["path"] == str(kept)
    assert replaced_files(moved.path) == names
    assert read_export(kept)[1]["agents.xml"] == original


def test_an_import_cut_short_is_finished_only_with_its_own_export(
    open_as, memory_file, moved, tmp_path, monkeypatch
):
    memory = open_as()
    secret = memory.remember([NoteInput(FORGOTTEN_TEXT)])["stored"][0]["id"]
    memory.remember([NoteInput("Beacon uses port 7070.")])
    first = export_memory(tmp_path / "first.tar.gz", memory_file)["path"]
    memory.forget([secret], reason="private")
    later = export_memory(tmp_path / "later.tar.gz", memory_file)["path"]

    with monkeypatch.context() as fault:
        fault.setattr(receipt_log, "merge", _disk_full)
        with pytest.raises(StorageError, match="imported, but No space left"):
            import_memory(first, moved.path)
    before = MemoryFile(moved.path).sidecar.xml_bytes()
    for replace in (False, True):
        with pytest.raises(StorageError, match="is not the export that an import cut short") as no:
            import_memory(later, moved.path, replace=replace)
        assert f"To finish it, run: kite memory import {first} --memory {moved.path}" in str(
            no.value
        )
    assert MemoryFile(moved.path).sidecar.xml_bytes() == before
    record = MemoryFile(moved.path).sidecar.pending_import()
    assert record["archive"] == hashlib.sha256(Path(first).read_bytes()).hexdigest()
    copy = tmp_path / "copy.tar.gz"
    copy.write_bytes(Path(first).read_bytes())
    assert import_memory(copy, moved.path)["resumed"]
    result = import_memory(later, moved.path, replace=True)
    assert holding(memory_sidecar(moved.path), b"zircon marigold", unpack=True) == [
        Path(result["kept"]["path"]).name
    ]


@pytest.mark.parametrize("problem", ["unreadable", "newer"])
def test_a_snapshot_that_cannot_be_checked_stops_a_replace_and_a_repair(
    open_as, memory_file, moved, tmp_path, monkeypatch, problem
):
    bundle, _, _ = _replaced_memory(open_as, memory_file, moved, tmp_path)
    moved().remember([NoteInput("Lantern docs live in the wiki.")])
    file = MemoryFile(moved.path)
    newest = file.sidecar.versions()[0]
    names = [path.name for path in file.sidecar.versions()]
    moved.path.unlink()
    with monkeypatch.context() as fault:
        if problem == "newer":
            with closing(sqlite3.connect(newest, isolation_level=None)) as db:
                assert db.execute("UPDATE meta SET value='2' WHERE key='format'").rowcount == 1
            expected = "newer version of KITE"
        else:
            real = sqlite3.connect

            def unreadable(path, *args, **kwargs):
                if str(path).partition("?")[0] == database._uri(newest):
                    raise sqlite3.OperationalError("unable to open database file")
                return real(path, *args, **kwargs)

            fault.setattr(sqlite3, "connect", unreadable)
            expected = "unable to open database file"
        with pytest.raises(StorageError, match=f"{expected}.*nothing was replaced"):
            import_memory(bundle, moved.path, replace=True)
        with pytest.raises(StorageError, match=f"{expected}.*nothing was replaced"):
            repair_memory(moved.path)
    assert [path.name for path in file.sidecar.versions()] == names and not moved.path.exists()
    assert (
        replaced_files(moved.path) == []
        and not (memory_sidecar(moved.path) / "import.json").exists()
    )


def test_a_damaged_memory_without_snapshots_is_replaced_and_kept_as_a_damaged_copy(
    open_as, memory_file, moved, tmp_path
):
    bundle, _, own_salt = _replaced_memory(open_as, memory_file, moved, tmp_path)
    for snapshot in MemoryFile(moved.path).sidecar.versions():
        snapshot.unlink()
    moved.path.write_text("<codebook", "utf-8")
    result = import_memory(bundle, moved.path, replace=True, clock=_clock)
    assert "kept" not in result and Path(result["damaged"]).read_text("utf-8") == "<codebook"
    assert (memory_sidecar(moved.path) / "replaced-20261207T184500Z.salt").read_bytes() == own_salt
    assert MemoryFile(moved.path).sidecar.xml_bytes() == MemoryFile(memory_file).sidecar.xml_bytes()


def _opened(path: Path, home: Path, demo, start: datetime) -> AgentMemory:
    clock = minute_clock(start)

    return AgentMemory(path, caller=Caller.agent("codex"), project=demo, home=home, clock=clock)


def _old_note_with_recent_receipts(memory_file: Path, tmp_path: Path, demo) -> str:
    """An export of a year-old note whose receipts reach back only to 2026-11-20."""
    home = memory_file.parent.parent
    day = datetime(2025, 11, 1, tzinfo=timezone.utc)
    _opened(memory_file, home, demo, day).remember([NoteInput("Beacon uses port 7070.")])
    for log in memory_sidecar(memory_file).glob("receipts*.jsonl"):
        log.unlink()  # the old computer kept only its recent receipts
    _opened(memory_file, home, demo, datetime(2026, 11, 20, tzinfo=timezone.utc)).overview()
    return export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]


def test_unchanged_import_preserves_usage_gap(memory_file, home, tmp_path, demo, monkeypatch):
    monkeypatch.setattr(receipt_log, "ROTATE_BYTES", 500)
    old = _opened(memory_file, home, demo, _clock() - timedelta(days=100))
    old.remember([NoteInput("The amber lamp is offline.")])
    bundle = export_memory(tmp_path / "old.tar.gz", memory_file)["path"]
    recent = _opened(memory_file, home, demo, _clock() - timedelta(days=1))
    assert recent.recall("amber")["notes"]
    for _ in range(10):
        recent.recall("unrelated")
    used, floor = receipts.usage(receipt_log.read(recent.receipts_path)[0])
    assert not used and floor is not None
    for _ in range(2):
        assert import_memory(bundle, memory_file, clock=_clock)["unchanged"]
        assert check_memory(memory_file, clock=_clock)["unused"] == []
        assert receipts.usage(receipt_log.read(recent.receipts_path)[0])[1] >= floor


def test_imports_with_equal_timestamps_use_later_history_start(memory_file, moved, tmp_path, demo):
    folder = tmp_path / "earlier"
    first = folder / "memory" / "agents.sqlite3"
    old = _opened(first, folder, demo, _clock() - timedelta(days=100))
    old.remember([NoteInput("The amber lamp is offline.")])
    longer = export_memory(tmp_path / "longer.tar.gz", first, folder)["path"]
    shorter = _old_note_with_recent_receipts(memory_file, tmp_path, demo)
    import_memory(longer, moved.path, clock=_clock)
    import_memory(shorter, moved.path, replace=True, clock=_clock)
    assert check_memory(moved.path, clock=_clock)["unused"] == []
    reader = _opened(moved.path, moved.path.parent.parent, demo, _clock())
    assert reader.review()["usage_since"].startswith("2026-11-20")


def test_a_second_move_keeps_how_far_back_the_use_of_notes_is_known(
    memory_file, moved, tmp_path, demo
):
    bundle = _old_note_with_recent_receipts(memory_file, tmp_path, demo)
    middle = moved.path.parent.parent
    _opened(moved.path, middle, demo, datetime(2026, 5, 1, tzinfo=timezone.utc)).overview()
    import_memory(bundle, moved.path, middle, replace=True)
    second = export_memory(tmp_path / "second.tar.gz", moved.path, middle)["path"]
    last = tmp_path / "last-home" / "memory" / "agents.sqlite3"
    _opened(last, last.parent.parent, demo, datetime(2026, 3, 1, tzinfo=timezone.utc)).overview()
    import_memory(second, last, last.parent.parent, replace=True)
    soon = _opened(last, last.parent.parent, demo, datetime(2026, 12, 15, tzinfo=timezone.utc))
    assert [row["why"] for row in soon.review()["notes"]] == []
    later = _opened(last, last.parent.parent, demo, datetime(2027, 3, 1, tzinfo=timezone.utc))
    assert [row["why"] for row in later.review()["notes"]] == ["unused"]


def test_review_waits_for_imported_notes_while_their_import_is_cut_short(
    memory_file, moved, tmp_path, demo, monkeypatch
):
    bundle = _old_note_with_recent_receipts(memory_file, tmp_path, demo)
    other = moved.path.parent.parent
    _opened(moved.path, other, demo, datetime(2025, 1, 1, tzinfo=timezone.utc)).overview()
    with monkeypatch.context() as fault:
        _killed_after(fault, MemoryFile, "install")
        with pytest.raises(KeyboardInterrupt):
            import_memory(bundle, moved.path, other)
    soon = _opened(moved.path, other, demo, datetime(2026, 12, 15, tzinfo=timezone.utc))
    assert [row["text"] for row in soon.review()["notes"]] == []


def test_the_readable_export_waits_for_an_import_cut_short(
    open_as, memory_file, moved, tmp_path, monkeypatch
):
    bundle, _, _ = _replaced_memory(open_as, memory_file, moved, tmp_path)
    with monkeypatch.context() as fault:
        _killed_after(fault, MemoryFile, "install")
        with pytest.raises(KeyboardInterrupt):
            import_memory(bundle, moved.path, replace=True)
    with pytest.raises(StorageError, match="cut short"):
        export_notes(tmp_path / "notes.jsonl", moved.path)
    assert not (tmp_path / "notes.jsonl").exists()


def test_resumed_undo_has_one_receipt_per_direction(
    open_as, memory_file, moved, tmp_path, monkeypatch
):
    bundle, before, _ = _replaced_memory(open_as, memory_file, moved, tmp_path)
    with monkeypatch.context() as patch:
        _killed_after(patch, receipt_log, "merge")
        with pytest.raises(KeyboardInterrupt):
            import_memory(bundle, moved.path, replace=True, clock=_clock)
        file = MemoryFile(moved.path)
        undo = file.sidecar.directory / file.sidecar.pending_import()["rollback"]
        with pytest.raises(KeyboardInterrupt):
            import_memory(
                undo, moved.path, replace=True, clock=lambda: _clock() + timedelta(days=1)
            )
    import_memory(undo, moved.path, replace=True, clock=lambda: _clock() + timedelta(days=2))
    assert file.sidecar.xml_bytes() == before and file.sidecar.pending_import() is None
    records, incomplete = receipt_log.read(file.sidecar.receipts)
    assert not incomplete
    assert sum(row["op"] == "import" for row in records) == 2


@pytest.mark.skipif(os.name == "nt", reason="POSIX export path errors")
def test_export_handles_invalid_parent_and_overlong_name(kite, tmp_path):
    parent = tmp_path / "plain"
    parent.touch()
    assert kite("remember", "The lighthouse uses blue glass.")[0] == 0
    for target in (parent / "out.tar.gz", tmp_path / ("a" * 300)):
        code, _, message = kite("memory", "export", str(target))
        assert code == 1 and str(tmp_path) in message
    link = tmp_path / "dangling"
    link.symlink_to(tmp_path / "missing")
    assert kite("memory", "export", str(link))[0] == 1
    assert link.is_symlink() and not link.exists()


def test_interrupted_import_commands_preserve_external_home(
    open_as, memory_file, moved, tmp_path, monkeypatch, kite
):
    bundle, _, _ = _replaced_memory(open_as, memory_file, moved, tmp_path)
    home = tmp_path / "separate home"
    target = ["--memory", str(moved.path), "--home", str(home)]
    with monkeypatch.context() as fault:
        _killed_after(fault, recovery, "_install_salt")
        with pytest.raises(KeyboardInterrupt):
            import_memory(bundle, moved.path, home, replace=True)
    file = MemoryFile(moved.path, home=home)
    record = file.sidecar.pending_import()
    rollback = file.sidecar.directory / record["rollback"]
    message = file.sidecar.pending_message(record)
    assert file.sidecar.repair_command == shell.command_line(["kite", "memory", "repair", *target])
    for source in (bundle, rollback):
        assert (
            shell.command_line(["kite", "memory", "import", "--replace", str(source), *target])
            in message
        )
    code, out, _ = kite("memory", "import", "--replace", str(bundle), *target)
    assert code == 0
    assert (
        shell.command_line(["kite", "memory", "import", "--replace", str(rollback), *target]) in out
    )
