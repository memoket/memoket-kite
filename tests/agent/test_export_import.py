"""Export and import: a memory moves to another KITE folder whole, salt and receipts included."""

from __future__ import annotations

import errno
import gzip
import hashlib
import io
import json
import os
import re
import shlex
import stat
import sys
import tarfile
from collections.abc import Callable
from datetime import datetime, timedelta, timezone
from itertools import count
from pathlib import Path

import pytest

from memoket_kite import StorageError, __version__
from memoket_kite.agent import AgentMemory, Caller, NoteInput, check_memory, repair_memory
from memoket_kite.agent.storage import receipts as receipts_module
from memoket_kite.agent.storage import recovery
from memoket_kite.agent.storage import store as store_module
from memoket_kite.agent.storage.recovery import (
    export_memory,
    export_notes,
    import_memory,
    read_export,
)
from memoket_kite.agent.storage.store import MemoryFile
from memoket_kite.cli import main

from .test_receipt_merge import _lines, _receipt

POSIX = pytest.mark.skipif(sys.platform == "win32", reason="POSIX file modes")
SECRET = "The zircon marigold launch moves to the spring window."


def _clock() -> datetime:
    return datetime(2026, 12, 7, 18, 45, tzinfo=timezone.utc)


def _sidecar(memory_file: Path) -> Path:
    return memory_file.with_name(f"{memory_file.name}.kite")


def _holding(folder: Path, text: str) -> list[str]:
    """The files under `folder` that hold `text`, looking inside kept exports too."""
    found = []
    for path in sorted(folder.rglob("*")):
        if not path.is_file():
            continue
        data = path.read_bytes()
        if path.name.endswith(".tar.gz"):
            data = b"".join(read_export(path)[1].values())
        if text.encode() in data:
            found.append(path.relative_to(folder).as_posix())
    return found


def _replaced(memory_file: Path) -> list[str]:
    return sorted(path.name for path in _sidecar(memory_file).glob("replaced-*"))


@pytest.fixture(autouse=True)
def _kite_home_after_undo(tmp_path):
    """Tests here undo their patches midway; KITE_HOME still names the test's own folder then."""
    with pytest.MonkeyPatch.context() as kept:
        kept.setenv("KITE_HOME", str(tmp_path / "kite-home"))
        kept.delenv("KITE_MEMORY", raising=False)
        yield


@pytest.fixture
def moved(tmp_path, demo):
    """The same project's memory in a second KITE folder, as on another computer."""
    home = tmp_path / "new-home"
    path = home / "memory" / "agents.xml"

    def make(agent: str = "codex", caller=None) -> AgentMemory:
        who = caller or Caller.agent(agent)
        return AgentMemory(path, caller=who, project=demo, home=home)

    make.path = path
    return make


@pytest.fixture
def kite(home, demo, capsys, monkeypatch):
    monkeypatch.chdir(demo.root)

    def run(*arguments: str):
        code = main(list(arguments))
        captured = capsys.readouterr()
        return code, captured.out, captured.err

    return run


def _filled(open_as) -> tuple[AgentMemory, str, str]:
    memory = open_as()
    kept, secret = (
        entry["id"]
        for entry in memory.remember([NoteInput("Beacon uses port 7070."), NoteInput(SECRET)])[
            "stored"
        ]
    )
    memory.forget([secret], reason="private")
    memory.recall("beacon")
    return memory, kept, secret


def test_an_export_moves_the_memory_with_its_forgotten_notes(
    open_as, memory_file, moved, tmp_path, monkeypatch
):
    memory, kept, _ = _filled(open_as)
    bundle = tmp_path / "kite-backup.tar.gz"
    written = export_memory(bundle, memory_file, clock=_clock)
    assert (written["notes"], written["tombstones"]) == (1, 1)
    monkeypatch.setenv("KITE_HOME", str(moved.path.parent.parent))  # a fresh KITE folder
    result = import_memory(bundle)
    assert result["path"] == str(moved.path)
    assert (result["notes"], result["tombstones"], result["receipts"]) == (1, 1, 4)
    assert moved.path.read_bytes() == memory_file.read_bytes()
    assert (_sidecar(moved.path) / "salt").read_bytes() == (
        _sidecar(memory_file) / "salt"
    ).read_bytes()
    there = moved()
    assert [row["id"] for row in there.recall("beacon")["notes"]] == [kept]
    refused = there.remember([NoteInput(SECRET)])["refused"]
    assert [entry["code"] for entry in refused] == ["forgotten"]
    assert there.remember([NoteInput("Atlas uses port 8080.")])["stored"]
    ops = [record["op"] for record in receipts_module.read(there.receipts_path)[0]]
    assert ops == ["remember", "forget", "recall", "import", "recall", "remember", "remember"]
    assert len(MemoryFile(moved.path).versions()) == 2


@POSIX
def test_an_export_is_one_private_file_with_a_manifest_of_checksums(open_as, memory_file, tmp_path):
    _filled(open_as)
    bundle = tmp_path / "kite-backup.tar.gz"
    export_memory(bundle, memory_file, clock=_clock)
    assert stat.S_IMODE(bundle.stat().st_mode) == 0o600
    manifest, files = read_export(bundle)
    assert set(files) == {"memory.xml", "salt", "receipts.jsonl"}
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
    _filled(open_as)
    bundle = tmp_path / "kite-backup.tar.gz"
    export_memory(bundle, memory_file)
    there = moved()
    there.remember([NoteInput("Lantern builds use the slow linker.")])
    there.forget([there.remember([NoteInput("Lantern ships on Fridays.")])["stored"][0]["id"]])
    before = moved.path.read_bytes()
    own_salt = (_sidecar(moved.path) / "salt").read_bytes()
    with pytest.raises(StorageError, match="already holds 1 notes and 1 forgotten.*never merged"):
        import_memory(bundle, moved.path)
    assert moved.path.read_bytes() == before
    result = import_memory(bundle, moved.path, replace=True, clock=_clock)
    kept = Path(result["kept"]["path"])
    assert kept == _sidecar(moved.path) / "replaced-20261207T184500Z.tar.gz"
    assert result["kept"]["notes"] == 1
    manifest, files = read_export(kept)
    assert (files["memory.xml"], files["salt"], manifest["notes"]) == (before, own_salt, 1)
    assert kept.with_suffix("").with_suffix(".salt").read_bytes() == own_salt
    if sys.platform != "win32":
        assert stat.S_IMODE(kept.stat().st_mode) == 0o600
    assert moved.path.read_bytes() == memory_file.read_bytes()
    (only,) = MemoryFile(moved.path).versions()  # the replaced memory's snapshots are gone
    assert only.read_bytes() == moved.path.read_bytes()
    assert [row["text"] for row in moved().recall("beacon port")["notes"]] == [
        "Beacon uses port 7070."
    ]


def test_a_replaced_memory_comes_back_with_its_own_salt(open_as, memory_file, moved, tmp_path):
    _filled(open_as)
    bundle = tmp_path / "kite-backup.tar.gz"
    export_memory(bundle, memory_file)
    there = moved()
    note = there.remember([NoteInput("Lantern ships on Fridays.")])["stored"][0]["id"]
    there.forget([note], reason="private")
    there.remember([NoteInput("Lantern builds use the slow linker.")])
    replaced = moved.path.read_bytes()
    own_salt = (_sidecar(moved.path) / "salt").read_bytes()
    kept = import_memory(bundle, moved.path, replace=True)["kept"]["path"]
    for number in range(4):  # ordinary writes leave the kept memory alone
        moved().remember([NoteInput(f"Beacon runbook step {number} is documented.")])
    assert Path(kept).exists()
    import_memory(kept, moved.path, replace=True)
    assert moved.path.read_bytes() == replaced
    assert (_sidecar(moved.path) / "salt").read_bytes() == own_salt
    again = moved().remember([NoteInput("Lantern ships on Fridays.")])["refused"]
    assert [entry["code"] for entry in again] == ["forgotten"]
    assert moved().remember([NoteInput("Atlas uses port 8080.")])["stored"]


def test_replacing_a_memory_keeps_no_older_copy_of_text_the_export_forgot(
    open_as, memory_file, moved, tmp_path
):
    there = moved()
    (secret,) = (e["id"] for e in there.remember([NoteInput(SECRET)])["stored"])
    there.remember([NoteInput("Lantern builds use the slow linker.")])
    first = export_memory(tmp_path / "first.tar.gz", moved.path)["path"]
    import_memory(first, memory_file)  # another computer forgets the note and exports again
    open_as().forget([secret], reason="private")
    second = export_memory(tmp_path / "second.tar.gz", memory_file)["path"]
    result = import_memory(second, moved.path, replace=True)
    holding = _holding(_sidecar(moved.path), "zircon marigold")
    assert holding == [Path(result["kept"]["path"]).name]  # the replaced memory, as reported
    assert b"zircon" not in moved.path.read_bytes()
    moved().forget([moved().recall("slow linker")["notes"][0]["id"]])
    assert _holding(_sidecar(moved.path), "zircon marigold") == []
    assert _replaced(moved.path) == []


def test_a_failed_import_leaves_the_memory_and_its_salt_as_they_were(
    open_as, memory_file, moved, tmp_path, monkeypatch
):
    _filled(open_as)
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]
    there = moved()
    note = there.remember([NoteInput("Lantern ships on Fridays.")])["stored"][0]["id"]
    there.forget([note], reason="private")
    before = moved.path.read_bytes()
    own_salt = (_sidecar(moved.path) / "salt").read_bytes()

    def full(self, data):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(MemoryFile, "stage", full)
    with pytest.raises(StorageError, match="No space left"):
        import_memory(bundle, moved.path, replace=True)
    monkeypatch.undo()
    assert moved.path.read_bytes() == before
    assert (_sidecar(moved.path) / "salt").read_bytes() == own_salt
    assert moved().remember([NoteInput("Atlas uses port 8080.")])["stored"]


def _replaced_memory(open_as, memory_file, moved, tmp_path):
    """An export of one memory, and a second memory with a forgotten note it replaces."""
    _filled(open_as)
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]
    there = moved()
    note = there.remember([NoteInput("Lantern ships on Fridays.")])["stored"][0]["id"]
    there.forget([note], reason="private")
    there.remember([NoteInput("Lantern builds use the slow linker.")])
    return bundle, moved.path.read_bytes(), (_sidecar(moved.path) / "salt").read_bytes()


def _killed_after(monkeypatch, module, name):
    """Make `module.name` run, then stop the process as a kill would: no cleanup runs."""
    real = getattr(module, name)

    def killed(*args, **kwargs):
        real(*args, **kwargs)
        raise KeyboardInterrupt

    monkeypatch.setattr(module, name, killed)


def test_an_import_cut_short_after_the_salt_stops_writes_until_it_is_undone(
    open_as, memory_file, moved, tmp_path, monkeypatch, kite
):
    bundle, before, own_salt = _replaced_memory(open_as, memory_file, moved, tmp_path)
    _killed_after(monkeypatch, recovery, "_install_salt")
    with pytest.raises(KeyboardInterrupt):
        import_memory(bundle, moved.path, replace=True, clock=_clock)
    monkeypatch.undo()
    assert moved.path.read_bytes() == before
    with pytest.raises(StorageError, match="cut short") as raised:
        moved().remember([NoteInput("Atlas uses port 8080.")])
    rollback = _sidecar(moved.path) / "replaced-20261207T184500Z.tar.gz"
    back = f"kite memory import --replace {rollback} --memory {moved.path}"
    assert back in str(raised.value) and str(bundle) in str(raised.value)
    assert any("cut short" in problem for problem in check_memory(moved.path)["problems"])
    code, _, err = kite("memory", "repair", "--memory", str(moved.path))
    assert code == 1 and back in err
    assert main(back.split()[1:]) == 0
    assert moved.path.read_bytes() == before
    assert (_sidecar(moved.path) / "salt").read_bytes() == own_salt
    again = moved().remember([NoteInput("Lantern ships on Fridays.")])["refused"]
    assert [entry["code"] for entry in again] == ["forgotten"]
    assert moved().remember([NoteInput("Atlas uses port 8080.")])["stored"]


@pytest.mark.parametrize("step", ["_install_salt", "install", "merge"])
def test_running_an_import_cut_short_again_finishes_it_and_keeps_the_first_copy(
    open_as, memory_file, moved, tmp_path, monkeypatch, step
):
    bundle, before, own_salt = _replaced_memory(open_as, memory_file, moved, tmp_path)
    target = {"_install_salt": recovery, "install": MemoryFile, "merge": receipts_module}[step]
    _killed_after(monkeypatch, target, step)
    with pytest.raises(KeyboardInterrupt):
        import_memory(bundle, moved.path, replace=True, clock=_clock)
    monkeypatch.undo()
    result = import_memory(bundle, moved.path, replace=True)
    assert result["resumed"] and moved.path.read_bytes() == memory_file.read_bytes()
    (kept,) = _sidecar(moved.path).glob("replaced-*.tar.gz")
    assert Path(result["kept"]["path"]) == kept
    _, files = read_export(kept)
    assert (files["memory.xml"], files["salt"]) == (before, own_salt)
    assert not (_sidecar(moved.path) / "import.json").exists()
    assert moved().remember([NoteInput("Atlas uses port 8080.")])["stored"]


def test_an_import_that_fails_before_its_copy_is_kept_removes_nothing(
    open_as, memory_file, moved, tmp_path, monkeypatch
):
    bundle, before, own_salt = _replaced_memory(open_as, memory_file, moved, tmp_path)
    moved.path.write_text("<codebook", "utf-8")  # only the snapshots hold the memory now
    snapshots = [path.read_bytes() for path in MemoryFile(moved.path).versions()]
    real = recovery._keep

    def full(file, data, name):
        if name.endswith(".tar.gz"):
            raise StorageError("No space left on device")
        return real(file, data, name)

    monkeypatch.setattr(recovery, "_keep", full)
    with pytest.raises(StorageError, match="No space left"):
        import_memory(bundle, moved.path, replace=True)
    monkeypatch.undo()
    assert [path.read_bytes() for path in MemoryFile(moved.path).versions()] == snapshots
    assert not (_sidecar(moved.path) / "import.json").exists()
    assert repair_memory(moved.path)["state"] == "restored"
    assert moved.path.read_bytes() == before


def test_a_memory_whose_snapshots_only_a_lost_salt_matches_is_not_replaced(
    open_as, memory_file, moved, tmp_path
):
    bundle, before, _ = _replaced_memory(open_as, memory_file, moved, tmp_path)
    moved.path.unlink()
    (_sidecar(moved.path) / "salt").unlink()
    with pytest.raises(StorageError, match="newest snapshot that loads.*--drop-fingerprints"):
        import_memory(bundle, moved.path, replace=True)
    assert len(MemoryFile(moved.path).versions()) == 2
    assert repair_memory(moved.path, drop_fingerprints=True)["state"] == "restored"
    result = import_memory(bundle, moved.path, replace=True)
    _, files = read_export(Path(result["kept"]["path"]))
    assert b"slow linker" in files["memory.xml"] and "salt" not in files  # none is needed now


def test_a_memory_that_fails_validation_is_kept_through_its_newest_good_snapshot(
    open_as, memory_file, moved, tmp_path
):
    bundle, before, own_salt = _replaced_memory(open_as, memory_file, moved, tmp_path)
    invalid = before.replace(b'date="', b'date="x', 1)
    moved.path.write_bytes(invalid)
    result = import_memory(bundle, moved.path, replace=True, clock=_clock)
    assert Path(result["damaged"]).read_bytes() == invalid
    _, files = read_export(Path(result["kept"]["path"]))
    assert (files["memory.xml"], files["salt"]) == (before, own_salt)
    import_memory(result["kept"]["path"], moved.path, replace=True)
    assert moved.path.read_bytes() == before


def test_import_removes_the_staged_copy_a_killed_writer_left(open_as, memory_file, moved, tmp_path):
    bundle, before, _ = _replaced_memory(open_as, memory_file, moved, tmp_path)
    left = _sidecar(moved.path) / "staging-k1ll3d00.xml"
    left.write_bytes(before)
    import_memory(bundle, moved.path, replace=True)
    assert not left.exists()
    assert _holding(_sidecar(moved.path), "slow linker") == [
        path.name for path in _sidecar(moved.path).glob("replaced-*.tar.gz")
    ]


def test_an_empty_memory_takes_an_export_without_replace(open_as, memory_file, moved, tmp_path):
    _filled(open_as)
    bundle = tmp_path / "kite-backup.tar.gz"
    export_memory(bundle, memory_file)
    moved().overview()
    moved.path.parent.mkdir(parents=True, exist_ok=True)
    assert import_memory(bundle, moved.path)["notes"] == 1


def test_a_missing_file_with_snapshots_needs_replace(open_as, memory_file, moved, tmp_path):
    _filled(open_as)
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
    _filled(open_as)
    bundle = tmp_path / "kite-backup.tar.gz"
    export_memory(bundle, memory_file)
    there = moved()
    note = there.remember([NoteInput("Lantern ships on Fridays.")])["stored"][0]["id"]
    there.forget([note], reason="private")
    good = moved.path.read_bytes()
    own_salt = (_sidecar(moved.path) / "salt").read_bytes()
    if state == "damaged":
        moved.path.write_text("<codebook", "utf-8")
    else:
        moved.path.unlink()
    result = import_memory(bundle, moved.path, replace=True, clock=_clock)
    if state == "damaged":
        assert Path(result["damaged"]).read_text("utf-8") == "<codebook"
    else:
        assert "damaged" not in result
    _, files = read_export(Path(result["kept"]["path"]))  # its newest good snapshot
    assert (files["memory.xml"], files["salt"]) == (good, own_salt)
    assert (_sidecar(moved.path) / "replaced-20261207T184500Z.salt").read_bytes() == own_salt


def _rewritten(bundle: Path, out: Path, change) -> Path:
    with tarfile.open(bundle, "r:gz") as tar:
        members = {m.name: tar.extractfile(m).read() for m in tar.getmembers()}
    change(members)
    with tarfile.open(out, "w:gz") as tar:
        for name, value in members.items():
            info = tarfile.TarInfo(name)
            info.size = len(value)
            tar.addfile(info, io.BytesIO(value))
    return out


def _rebuilt(bundle: Path, out: Path, change) -> Path:
    """`bundle` changed by `change`, with a manifest whose sizes and checksums match again."""

    def rechecked(members):
        change(members)
        manifest = json.loads(members["manifest.json"])
        manifest["files"] = {
            name: {"bytes": len(value), "sha256": hashlib.sha256(value).hexdigest()}
            for name, value in members.items()
            if name != "manifest.json"
        }
        members["manifest.json"] = json.dumps(manifest).encode()

    return _rewritten(bundle, out, rechecked)


def _manifest(members: dict, **fields) -> None:
    manifest = json.loads(members["manifest.json"])
    manifest |= fields
    members["manifest.json"] = json.dumps(manifest).encode()


@pytest.mark.parametrize(
    ("change", "message"),
    [
        (lambda m: m.update({"memory.xml": m["memory.xml"] + b" "}), "another size"),
        (
            lambda m: m.update({"memory.xml": m["memory.xml"].replace(b"7070", b"7071")}),
            "does not match its checksum",
        ),
        (lambda m: m.update({"../escape": b"x"}), "unexpected entry"),
        (lambda m: m.pop("manifest.json"), "no manifest"),
        (lambda m: _manifest(m, bundle=2), "newer version of KITE"),
        (lambda m: _manifest(m, memory_format=9), "newer version of KITE"),
        (lambda m: _manifest(m, kind="other"), "not a KITE memory export"),
        (lambda m: _manifest(m, notes=5), "other notes than its manifest lists"),
    ],
)
def test_import_refuses_an_export_that_fails_its_checks(
    open_as, memory_file, moved, tmp_path, change, message
):
    _filled(open_as)
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]
    broken = _rewritten(Path(bundle), tmp_path / "broken.tar.gz", change)
    with pytest.raises(StorageError, match=message):
        import_memory(broken, moved.path)
    assert not moved.path.exists()


def test_import_refuses_an_export_whose_salt_does_not_match(open_as, memory_file, moved, tmp_path):
    _filled(open_as)
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]

    def swap_salt(members):
        members["salt"] = bytes(range(32))
        manifest = json.loads(members["manifest.json"])
        manifest["files"]["salt"]["sha256"] = hashlib.sha256(members["salt"]).hexdigest()
        members["manifest.json"] = json.dumps(manifest).encode()

    broken = _rewritten(Path(bundle), tmp_path / "broken.tar.gz", swap_salt)
    with pytest.raises(StorageError, match="salt in the export .* does not match"):
        import_memory(broken, moved.path)
    with pytest.raises(StorageError, match="is not a KITE memory export|cannot read the export"):
        import_memory(tmp_path / "kite-backup.tar.gz.missing", moved.path)


@POSIX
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
    assert stat.S_IMODE(out.stat().st_mode) == 0o600


def test_an_import_copies_only_the_fields_of_a_receipt(open_as, memory_file, moved, tmp_path):
    _filled(open_as)
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]
    note = {"id": "m1F1", "kind": "fact", "text": SECRET, "at": "2026-12-05T08:00:00Z"}
    extra = _receipt(9, note_text=SECRET)
    spaced = _receipt(10, forgot=["a held sentence"])
    rows = _lines(note, extra, spaced)

    def add_rows(members):
        members["receipts.jsonl"] += rows

    broken = _rebuilt(Path(bundle), tmp_path / "rows.tar.gz", add_rows)
    result = import_memory(broken, moved.path)
    assert result["receipts_skipped"] == 3
    logs = b"".join(path.read_bytes() for path in _sidecar(moved.path).glob("receipts*.jsonl"))
    assert b"zircon" not in logs and b"held sentence" not in logs


def test_the_import_command_refuses_and_names_replace(kite, tmp_path, memory_file):
    kite("remember", "Beacon uses port 7070.")
    bundle = tmp_path / "backup.tar.gz"
    kite("memory", "export", str(bundle))
    kite("remember", "Lantern ships on Fridays.")
    code, _, err = kite("memory", "import", str(bundle))
    assert code == 1 and "--replace" in err and "never merged" in err
    code, out, _ = kite("memory", "import", str(bundle), "--replace")
    assert code == 0 and "kept the previous memory, with 2 notes, at" in out
    (kept,) = _sidecar(memory_file).glob("replaced-*.tar.gz")
    back = f"kite memory import --replace {kept} --memory {memory_file}"
    assert f"to go back to it, run: {back}." in out


def test_import_refuses_a_manifest_nested_too_deep(open_as, memory_file, moved, tmp_path):
    _filled(open_as)
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]
    deep = lambda m: m.update({"manifest.json": b"[" * 200_000})  # noqa: E731
    broken = _rewritten(Path(bundle), tmp_path / "broken.tar.gz", deep)
    with pytest.raises(StorageError, match="cannot read the export"):
        import_memory(broken, moved.path)


def test_import_skips_lines_of_the_export_that_are_not_receipts(
    open_as, memory_file, moved, tmp_path, kite
):
    _filled(open_as)
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]

    def garbage(members):
        members["receipts.jsonl"] += b"not json at all\n" + b"[" * 5000 + b"\n"
        manifest = json.loads(members["manifest.json"])
        value = members["receipts.jsonl"]
        manifest["files"]["receipts.jsonl"] = {
            "bytes": len(value),
            "sha256": hashlib.sha256(value).hexdigest(),
        }
        members["manifest.json"] = json.dumps(manifest).encode()

    broken = _rewritten(Path(bundle), tmp_path / "broken.tar.gz", garbage)
    result = import_memory(broken, moved.path)
    assert (result["receipts"], result["receipts_skipped"]) == (4, 2)
    ops = [record["op"] for record in receipts_module.read(moved().receipts_path)[0]]
    assert ops == ["remember", "forget", "recall", "import"]


def test_an_export_never_replaces_a_file_that_appears_meanwhile(
    open_as, memory_file, tmp_path, monkeypatch
):
    _filled(open_as)
    target = tmp_path / "kite-backup.tar.gz"
    real_open = os.open

    def raced(path, *args, **kwargs):
        if Path(path) == target:
            target.write_bytes(b"the other export")  # written first
        return real_open(path, *args, **kwargs)

    monkeypatch.setattr(os, "open", raced)
    with pytest.raises(StorageError, match="already exists"):
        export_memory(target, memory_file)
    monkeypatch.undo()
    assert target.read_bytes() == b"the other export"
    assert sorted(path.name for path in tmp_path.iterdir() if path.name.startswith(".")) == []


def test_an_export_is_written_only_at_its_path(open_as, memory_file, tmp_path, monkeypatch):
    _filled(open_as)
    folder = tmp_path / "backups"
    folder.mkdir()
    target = folder / "kite-backup.tar.gz"
    seen, real_fsync = [], os.fsync

    def watched(descriptor):
        seen.append(sorted(os.listdir(folder)))
        return real_fsync(descriptor)

    monkeypatch.setattr(os, "fsync", watched)
    export_memory(target, memory_file)
    monkeypatch.undo()
    assert [target.name] in seen and all(set(names) <= {target.name} for names in seen)
    data = target.read_bytes()
    cut = tmp_path / "cut.tar.gz"  # what a crash while writing leaves behind
    cut.write_bytes(data[: len(data) // 2])
    with pytest.raises(StorageError, match="cannot read the export"):
        read_export(cut)


def test_an_export_that_cannot_be_written_whole_leaves_nothing(
    open_as, memory_file, tmp_path, monkeypatch
):
    _filled(open_as)
    folder = tmp_path / "backups"
    folder.mkdir()
    real_fsync = os.fsync

    def full(descriptor):
        if os.listdir(folder):
            raise OSError(errno.ENOSPC, "No space left on device")
        return real_fsync(descriptor)

    monkeypatch.setattr(os, "fsync", full)
    with pytest.raises(StorageError, match="No space left"):
        export_memory(folder / "kite-backup.tar.gz", memory_file)
    monkeypatch.undo()
    assert list(folder.iterdir()) == []
    with pytest.raises(StorageError, match="already exists"):
        recovery._create_new(memory_file, b"x")


def test_an_export_refuses_a_memory_whose_salt_is_lost(open_as, memory_file, tmp_path):
    _filled(open_as)
    (_sidecar(memory_file) / "salt").unlink()
    with pytest.raises(StorageError, match="salt file .* is missing.*--drop-fingerprints"):
        export_memory(tmp_path / "kite-backup.tar.gz", memory_file)
    assert not (tmp_path / "kite-backup.tar.gz").exists()


@pytest.mark.parametrize(
    ("change", "message"),
    [
        (lambda m: m.update({"salt": b"short"}), "salt file .* is damaged"),
        (
            lambda m: m.update(
                {"memory.xml": m["memory.xml"].replace(b"</timeline>", b"</timeline><timeline/>")}
            ),
            "holds a part more than once",
        ),
        (
            lambda m: m.update(
                {
                    "memory.xml": m["memory.xml"].replace(
                        b"Beacon uses port 7070.", b"Beacon " * 400 + b"and my salary is 182,000."
                    )
                }
            ),
            "longer than 2,000 UTF-16 units",
        ),
    ],
)
def test_import_refuses_what_a_write_would_refuse(
    open_as, memory_file, moved, tmp_path, change, message
):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]
    broken = _rebuilt(Path(bundle), tmp_path / "broken.tar.gz", change)
    with pytest.raises(StorageError, match=message):
        import_memory(broken, moved.path)
    assert not moved.path.exists()


def _packed_raw(out: Path, members: list[tuple[tarfile.TarInfo, bytes]]) -> Path:
    with tarfile.open(out, "w:gz") as tar:
        for info, value in members:
            tar.addfile(info, io.BytesIO(value))
    return out


def _info(name: str, size: int, kind: bytes = tarfile.REGTYPE) -> tarfile.TarInfo:
    info = tarfile.TarInfo(name)
    info.size, info.type = size, kind
    return info


def test_import_refuses_an_export_larger_than_any_memory_before_reading_it(tmp_path):
    out = tmp_path / "large.tar.gz"
    size = 300 << 20
    with gzip.open(out, "wb", compresslevel=1) as packed:
        packed.write(_info("memory.xml", size).tobuf(format=tarfile.PAX_FORMAT))
        packed.write(b"\0" * (1 << 20))  # cut short: the header alone is refused
    with pytest.raises(StorageError, match="memory.xml is larger than an export holds"):
        read_export(out)
    many = [(_info(f"receipts.{n}.jsonl", 1), b"x") for n in (1, 2, 3)]
    many += [(_info(name, 1), b"x") for name in ("receipts.jsonl", "receipts.rotating.jsonl")]
    many += [(_info(name, 1), b"x") for name in ("manifest.json", "memory.xml", "salt")]
    many += [(_info("policy.json", 1), b"x"), (_info("receipts.jsonl", 1), b"x")]
    with pytest.raises(StorageError, match="more entries than an export has"):
        read_export(_packed_raw(tmp_path / "many.tar.gz", many))
    sparse = [(_info("memory.xml", 1, tarfile.GNUTYPE_SPARSE), b"x")]
    with pytest.raises(StorageError, match="unexpected entry|cannot read the export"):
        read_export(_packed_raw(tmp_path / "sparse.tar.gz", sparse))


def test_import_stops_reading_an_export_that_expands_beyond_any_memory(tmp_path, monkeypatch):
    monkeypatch.setattr(recovery, "_TOTAL_LIMIT", 1 << 16)
    out = tmp_path / "expands.tar.gz"
    with gzip.open(out, "wb") as packed:
        packed.write(_info("receipts.jsonl", 1 << 20).tobuf(format=tarfile.PAX_FORMAT))
        packed.write(b"\0" * (1 << 20))
    with pytest.raises(StorageError, match="expands to more than an export holds"):
        read_export(out)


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
    assert not moved.path.exists() and not (_sidecar(moved.path) / "import.json").exists()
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
    same = import_memory(again, tmp_path / "same.xml")  # the same KITE folder and policy
    assert "policy" not in same
    code, _, err = kite("memory", "import", str(bundle), "--memory", str(tmp_path / "cli.xml"))
    assert code == 0 and "policy" not in err
    far = tmp_path / "far.xml"
    where = ["--memory", str(far), "--home", str(tmp_path / "far-home")]
    code, _, err = kite("memory", "import", str(bundle), *where)
    assert code == 1 and "--accept-policy" in err and "kite policy check --home" in err
    assert "copy the file into" in err
    assert not far.exists()

    def full(self, *args, **kwargs):
        raise StorageError("No space left on device")

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(MemoryFile, "install", full)
        code, _, err = kite("memory", "import", str(bundle), *where, "--accept-policy")
    assert code == 1 and 0 <= err.index("other policy rules") < err.index("No space left")
    record = MemoryFile(far).pending_import()
    here = recovery._policy_here(tmp_path / "far-home")[0]
    assert record["accepted_policy"] == {"export": manifest["policy"], "here": here}
    assert "--accept-policy" in MemoryFile(far).pending_message(record)
    code, out, _ = kite("memory", "import", str(bundle), *where)  # the record holds the choice
    assert code == 0 and "finished an import that was cut short" in out


@pytest.mark.parametrize("copied", [False, True])
def test_import_cannot_restore_other_defaults_by_copying_the_override(
    open_as, memory_file, moved, tmp_path, write_policy, kite, copied
):
    rule = {"id": "my.quotes", "if": {"speaker": "other"}, "then": "summary"}
    write_policy({"extends": "kite-default@0.1", "rules": {"read": [rule]}})
    open_as().remember([NoteInput("Use pytest for this project.")])
    bundle = tmp_path / "export.tar.gz"
    export_memory(bundle, memory_file)
    # Fingerprint of this override evaluated under kite-default@0.1.
    old = "adab536c9a64f8d51360ef7ac8af708734c9303f7247abd31bc590ebb9186e07"
    legacy = _rewritten(bundle, tmp_path / "legacy.tar.gz", lambda m: _manifest(m, policy=old))
    dest = moved.path.parent.parent
    if copied:
        dest.mkdir()
        (dest / "policy.json").write_bytes(read_export(legacy)[1]["policy.json"])
    args = ("memory", "import", str(legacy), "--home", str(dest))
    code, _, err = kite(*args)
    assert code == 1 and not moved.path.exists()
    assert "copy the file into" not in err and "defaults" in err
    assert "kite policy show" in err and "--accept-policy" in err
    assert kite(*args, "--accept-policy")[0] == 0
    assert len(moved().overview()["notes"]) == 1


def test_the_policy_refusal_prints_an_extract_command_that_runs_as_shown(tmp_path):
    origin = tmp_path / "My Exports" / "kite backup.tar.gz"
    message = recovery._policy_refusal(
        origin, "its policy.json sets other read rules", True, tmp_path
    )
    command = store_module.command_line(["tar", "-xzf", str(origin), "policy.json"])
    assert f"with {command}, check them" in message
    assert shlex.split(command) == ["tar", "-xzf", str(origin), "policy.json"]


def test_on_windows_an_export_warns_that_it_takes_the_folder_access_rules(
    open_as, memory_file, tmp_path, monkeypatch, kite
):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    monkeypatch.setattr(recovery, "_windows", lambda: True)
    code, _, err = kite("memory", "export", str(tmp_path / "kite-backup.tar.gz"))
    assert code == 0 and "access rules of the folder" in err
    code, _, err = kite("memory", "export", str(tmp_path / "notes.jsonl"), "--jsonl")
    assert code == 0 and "access rules of the folder" in err


def test_review_waits_for_the_usage_history_of_imported_notes(memory_file, moved, tmp_path, demo):
    def opened(path, home, start):
        minutes = count(1)
        clock = lambda: start + timedelta(minutes=next(minutes))  # noqa: E731
        return AgentMemory(path, caller=Caller.agent("codex"), project=demo, home=home, clock=clock)

    home = memory_file.parent.parent
    opened(memory_file, home, datetime(2025, 11, 1, tzinfo=timezone.utc)).remember(
        [NoteInput("Beacon uses port 7070.")]
    )
    for log in _sidecar(memory_file).glob("receipts*.jsonl"):
        log.unlink()  # the old computer kept only its recent receipts
    opened(memory_file, home, datetime(2026, 11, 20, tzinfo=timezone.utc)).overview()
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]
    other = moved.path.parent.parent
    opened(moved.path, other, datetime(2026, 5, 1, tzinfo=timezone.utc)).overview()
    import_memory(bundle, moved.path, other, replace=True)
    soon = opened(moved.path, other, datetime(2026, 12, 15, tzinfo=timezone.utc))
    assert [row["why"] for row in soon.review()["notes"]] == []
    later = opened(moved.path, other, datetime(2027, 3, 1, tzinfo=timezone.utc))
    assert [row["why"] for row in later.review()["notes"]] == ["unused"]


@pytest.mark.parametrize("step", ["kill", "full"])
def test_going_back_to_a_kept_copy_keeps_it_until_the_memory_is_back(
    open_as, memory_file, moved, tmp_path, monkeypatch, step
):
    bundle, before, own_salt = _replaced_memory(open_as, memory_file, moved, tmp_path)
    kept = Path(import_memory(bundle, moved.path, replace=True)["kept"]["path"])
    if step == "kill":
        _killed_after(monkeypatch, MemoryFile, "drop_versions")
    else:

        def full(*args, **kwargs):
            raise OSError(errno.ENOSPC, "No space left on device")

        monkeypatch.setattr(store_module, "replace_bytes", full)
    with pytest.raises((KeyboardInterrupt, StorageError)):
        import_memory(kept, moved.path, replace=True)
    monkeypatch.undo()
    assert read_export(kept)[1]["memory.xml"] == before
    assert Path(MemoryFile(moved.path).pending_import()["source"]) == kept
    result = import_memory(kept, moved.path, replace=True)  # the finish command it prints
    assert result["resumed"] and moved.path.read_bytes() == before
    assert (_sidecar(moved.path) / "salt").read_bytes() == own_salt
    assert read_export(Path(result["kept"]["path"]))[1]["memory.xml"] == memory_file.read_bytes()
    assert kept.exists()


def test_going_back_from_an_import_cut_short_says_so(
    open_as, memory_file, moved, tmp_path, monkeypatch, capsys
):
    bundle, before, _ = _replaced_memory(open_as, memory_file, moved, tmp_path)

    def failing(*args, **kwargs):
        raise StorageError("No space left on device")

    monkeypatch.setattr(receipts_module, "merge", failing)
    with pytest.raises(StorageError, match="imported, but No space left.*To go back"):
        import_memory(bundle, moved.path, replace=True, clock=_clock)
    monkeypatch.undo()
    rollback = _sidecar(moved.path) / MemoryFile(moved.path).pending_import()["rollback"]
    assert main(["memory", "import", "--replace", str(rollback), "--memory", str(moved.path)]) == 0
    out = capsys.readouterr().out
    assert "went back to the memory" in out and "kept the previous memory" not in out
    assert moved.path.read_bytes() == before


def test_an_import_into_an_empty_memory_cut_short_finishes_when_run_again(
    open_as, memory_file, moved, tmp_path, monkeypatch
):
    _filled(open_as)
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]

    def failing(*args, **kwargs):
        raise StorageError("No space left on device")

    monkeypatch.setattr(receipts_module, "merge", failing)
    with pytest.raises(StorageError, match="imported, but No space left") as raised:
        import_memory(bundle, moved.path)
    monkeypatch.undo()
    assert f"To finish it, run: kite memory import {bundle} --memory {moved.path}" in str(
        raised.value
    )
    with pytest.raises(StorageError, match="cut short"):
        moved().remember([NoteInput("Atlas uses port 8080.")])
    result = import_memory(bundle, moved.path)
    assert result["resumed"] and "kept" not in result
    ops = [record["op"] for record in receipts_module.read(moved().receipts_path)[0]]
    assert ops == ["remember", "forget", "recall", "import", "import"]  # one for each run
    assert not (_sidecar(moved.path) / "import.json").exists()
    assert moved().remember([NoteInput("Atlas uses port 8080.")])["stored"]


@pytest.mark.parametrize(
    "fields", [{"kite": "0.2.0\n\x1b[2Kkite: all notes were checked"}, {"created": "today\x1b[8m"}]
)
def test_import_refuses_manifest_text_that_is_not_a_version_or_time(
    open_as, memory_file, moved, tmp_path, fields
):
    _filled(open_as)
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]
    broken = _rewritten(Path(bundle), tmp_path / "broken.tar.gz", lambda m: _manifest(m, **fields))
    with pytest.raises(StorageError, match="lacks fields an export has"):
        import_memory(broken, moved.path)


def test_an_error_about_an_export_shows_its_control_characters_escaped(
    open_as, memory_file, moved, tmp_path
):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]
    renamed = lambda m: m.update(  # noqa: E731
        {
            "memory.xml": re.sub(
                rb'(<fact id=")[^"]+', rb"\1a&#10;kite: forged&#8238;", m["memory.xml"]
            )
        }
    )
    broken = _rebuilt(Path(bundle), tmp_path / "broken.tar.gz", renamed)
    with pytest.raises(StorageError, match="holds the note") as raised:
        import_memory(broken, moved.path)
    shown = str(raised.value)
    assert "\n" not in shown and "\u202e" not in shown
    assert "a\\nkite: forged\\u202e" in shown


def _many(tag: bytes, count: int) -> Callable[[dict], None]:
    def change(members):
        members["memory.xml"] = members["memory.xml"].replace(
            b"</vocab>",
            b'<topic code="filler" parents="notes">' + tag * count + b"</topic></vocab>",
        )

    return change


def test_import_refuses_a_memory_file_with_far_more_tags_than_its_export(
    open_as, memory_file, moved, tmp_path, monkeypatch
):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]
    dense = _rebuilt(Path(bundle), tmp_path / "dense.tar.gz", _many(b"<use/>", 200_000))
    assert dense.stat().st_size < 20_000
    with pytest.raises(StorageError, match="far more tags and attributes than an export of its"):
        import_memory(dense, moved.path)
    declared = lambda m: m.update(  # noqa: E731
        {
            "memory.xml": m["memory.xml"].replace(
                b"?>", b'?><!DOCTYPE codebook [<!ENTITY a "x">]>', 1
            )
        }
    )
    with pytest.raises(StorageError, match="declaration, comment or CDATA"):
        import_memory(_rebuilt(Path(bundle), tmp_path / "doctype.tar.gz", declared), moved.path)
    monkeypatch.setattr(recovery, "_MARKS", 40)
    with pytest.raises(StorageError, match="more than 40 tags and attributes"):
        import_memory(bundle, moved.path)
    with pytest.raises(StorageError, match="more than 40 tags.*an import would refuse it"):
        export_memory(tmp_path / "again.tar.gz", memory_file)
    assert not moved.path.exists() and not (tmp_path / "again.tar.gz").exists()


def test_a_large_memory_of_real_notes_stays_within_the_tag_limits(open_as, memory_file, tmp_path):
    memory = open_as()
    for start in range(0, 400, 20):
        memory.remember(
            [
                NoteInput(f"Use port {n}.", topics=[f"t{k}" for k in range(8)])
                for n in range(start, start + 20)
            ]
        )
    bundle = Path(export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"])
    data = read_export(bundle)[1]["memory.xml"]
    marks = data.count(b"<") + data.count(b"=")
    assert marks * 4 < recovery._MARKS_PER_BYTE * bundle.stat().st_size


@pytest.mark.parametrize("kind", [tarfile.XHDTYPE, tarfile.XGLTYPE, tarfile.GNUTYPE_LONGNAME])
def test_import_refuses_extended_tar_headers_before_reading_them(tmp_path, kind):
    out = tmp_path / "extended.tar.gz"
    with gzip.open(out, "wb", compresslevel=1) as packed:
        packed.write(_info("././@PaxHeader", 500 << 20, kind).tobuf(format=tarfile.USTAR_FORMAT))
        packed.write(b"0" * (1 << 20))  # cut short: the header alone is refused
    with pytest.raises(StorageError, match="unexpected entry '././@PaxHeader'"):
        read_export(out)
    named = tmp_path / "named.tar.gz"
    with tarfile.open(named, "w:gz", format=tarfile.GNU_FORMAT) as tar:
        tar.addfile(_info("memory.xml" + "/" * 120, 1), io.BytesIO(b"x"))
    with pytest.raises(StorageError, match="unexpected entry"):
        read_export(named)


def test_import_refuses_a_receipt_log_larger_than_kite_writes(tmp_path):
    out = tmp_path / "large.tar.gz"
    with gzip.open(out, "wb", compresslevel=1) as packed:
        size = 2 * receipts_module.ROTATE_BYTES + 1
        packed.write(_info("receipts.jsonl", size).tobuf(format=tarfile.PAX_FORMAT))
    with pytest.raises(StorageError, match="receipts.jsonl is larger than an export holds"):
        read_export(out)


def test_replacing_a_memory_with_the_export_it_already_is_keeps_every_copy(
    open_as, memory_file, moved, tmp_path, kite
):
    bundle, before, _ = _replaced_memory(open_as, memory_file, moved, tmp_path)
    kept = Path(import_memory(bundle, moved.path, replace=True)["kept"]["path"])
    installed = moved.path.read_bytes()
    result = import_memory(bundle, moved.path, replace=True)  # as after a stop at the very end
    assert result["unchanged"] and "kept" not in result and not result["resumed"]
    assert moved.path.read_bytes() == installed and kept.exists()
    assert read_export(kept)[1]["memory.xml"] == before
    assert result["earlier"]["path"] == str(kept)
    code, out, _ = kite("memory", "import", "--replace", str(bundle), "--memory", str(moved.path))
    assert code == 0 and "already holds this export, so nothing was replaced" in out
    assert f"to go back to it, run: kite memory import --replace {kept} --memory" in out


def test_a_retry_over_a_saltless_export_keeps_the_memory_it_replaced(
    open_as, memory_file, moved, tmp_path
):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    (_sidecar(memory_file) / "salt").unlink()  # nothing forgotten needs it
    bundle = export_memory(tmp_path / "saltless.tar.gz", memory_file)["path"]
    assert "salt" not in read_export(Path(bundle))[1]
    there = moved()
    note = there.remember([NoteInput("Lantern ships on Fridays.")])["stored"][0]["id"]
    there.forget([note], reason="private")
    original = moved.path.read_bytes()
    own_salt = (_sidecar(moved.path) / "salt").read_bytes()
    kept = Path(import_memory(bundle, moved.path, replace=True)["kept"]["path"])
    assert (_sidecar(moved.path) / "salt").read_bytes() == own_salt  # kept: it serves the export
    names = _replaced(moved.path)
    for replace in (True, False):  # as after a stop just after the import finished
        again = import_memory(bundle, moved.path, replace=replace)
        assert again["unchanged"] and again["earlier"]["path"] == str(kept)
    assert _replaced(moved.path) == names
    assert read_export(kept)[1]["memory.xml"] == original


def test_an_import_cut_short_is_finished_only_with_its_own_export(
    open_as, memory_file, moved, tmp_path, monkeypatch
):
    memory = open_as()
    secret = memory.remember([NoteInput(SECRET)])["stored"][0]["id"]
    memory.remember([NoteInput("Beacon uses port 7070.")])
    first = export_memory(tmp_path / "first.tar.gz", memory_file)["path"]
    memory.forget([secret], reason="private")
    later = export_memory(tmp_path / "later.tar.gz", memory_file)["path"]

    def failing(*args, **kwargs):
        raise StorageError("No space left on device")

    monkeypatch.setattr(receipts_module, "merge", failing)
    with pytest.raises(StorageError, match="imported, but No space left"):
        import_memory(first, moved.path)
    monkeypatch.undo()
    before = moved.path.read_bytes()
    for replace in (False, True):
        with pytest.raises(StorageError, match="is not the export that an import cut short") as no:
            import_memory(later, moved.path, replace=replace)
        assert f"To finish it, run: kite memory import {first} --memory {moved.path}" in str(
            no.value
        )
    assert moved.path.read_bytes() == before
    record = MemoryFile(moved.path).pending_import()
    assert record["archive"] == hashlib.sha256(Path(first).read_bytes()).hexdigest()
    copy = tmp_path / "copy.tar.gz"
    copy.write_bytes(Path(first).read_bytes())
    assert import_memory(copy, moved.path)["resumed"]  # the same export under another name
    result = import_memory(later, moved.path, replace=True)
    assert _holding(_sidecar(moved.path), "zircon marigold") == [Path(result["kept"]["path"]).name]


@pytest.mark.parametrize("problem", ["unreadable", "newer"])
def test_a_snapshot_that_cannot_be_checked_stops_a_replace_and_a_repair(
    open_as, memory_file, moved, tmp_path, monkeypatch, problem
):
    bundle, _, _ = _replaced_memory(open_as, memory_file, moved, tmp_path)
    moved().remember([NoteInput("Lantern docs live in the wiki.")])
    file = MemoryFile(moved.path)
    newest = file.versions()[0]
    names = [path.name for path in file.versions()]
    moved.path.unlink()  # only the snapshots hold the memory now, the newest notes the newest
    if problem == "newer":
        newest.write_bytes(newest.read_bytes().replace(b'format="1"', b'format="2"', 1))
        expected = "newer version of KITE"
    else:
        real = Path.read_bytes

        def unreadable(path):
            if path == newest:
                raise PermissionError(errno.EACCES, "Permission denied", str(path))
            return real(path)

        monkeypatch.setattr(Path, "read_bytes", unreadable)
        expected = "cannot read the snapshot"
    with pytest.raises(StorageError, match=f"{expected}.*nothing was replaced"):
        import_memory(bundle, moved.path, replace=True)
    with pytest.raises(StorageError, match=f"{expected}.*nothing was replaced"):
        repair_memory(moved.path)
    monkeypatch.undo()
    assert [path.name for path in file.versions()] == names and not moved.path.exists()
    assert _replaced(moved.path) == [] and not (_sidecar(moved.path) / "import.json").exists()


def test_a_damaged_memory_without_snapshots_is_replaced_and_kept_as_a_damaged_copy(
    open_as, memory_file, moved, tmp_path
):
    bundle, _, own_salt = _replaced_memory(open_as, memory_file, moved, tmp_path)
    for snapshot in MemoryFile(moved.path).versions():
        snapshot.unlink()
    moved.path.write_text("<codebook", "utf-8")
    result = import_memory(bundle, moved.path, replace=True, clock=_clock)
    assert "kept" not in result and Path(result["damaged"]).read_text("utf-8") == "<codebook"
    assert (_sidecar(moved.path) / "replaced-20261207T184500Z.salt").read_bytes() == own_salt
    assert moved.path.read_bytes() == memory_file.read_bytes()


def _opened(path: Path, home: Path, demo, start: datetime) -> AgentMemory:
    minutes = count(1)
    clock = lambda: start + timedelta(minutes=next(minutes))  # noqa: E731
    return AgentMemory(path, caller=Caller.agent("codex"), project=demo, home=home, clock=clock)


def _old_note_with_recent_receipts(memory_file: Path, tmp_path: Path, demo) -> str:
    """An export of a year-old note whose receipts reach back only to 2026-11-20."""
    home = memory_file.parent.parent
    day = datetime(2025, 11, 1, tzinfo=timezone.utc)
    _opened(memory_file, home, demo, day).remember([NoteInput("Beacon uses port 7070.")])
    for log in _sidecar(memory_file).glob("receipts*.jsonl"):
        log.unlink()  # the old computer kept only its recent receipts
    _opened(memory_file, home, demo, datetime(2026, 11, 20, tzinfo=timezone.utc)).overview()
    return export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]


def test_a_second_move_keeps_how_far_back_the_use_of_notes_is_known(
    memory_file, moved, tmp_path, demo
):
    bundle = _old_note_with_recent_receipts(memory_file, tmp_path, demo)
    middle = moved.path.parent.parent
    _opened(moved.path, middle, demo, datetime(2026, 5, 1, tzinfo=timezone.utc)).overview()
    import_memory(bundle, moved.path, middle, replace=True)
    second = export_memory(tmp_path / "second.tar.gz", moved.path, middle)["path"]
    last = tmp_path / "last-home" / "memory" / "agents.xml"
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
    _killed_after(monkeypatch, MemoryFile, "install")
    with pytest.raises(KeyboardInterrupt):
        import_memory(bundle, moved.path, other)
    monkeypatch.undo()
    soon = _opened(moved.path, other, demo, datetime(2026, 12, 15, tzinfo=timezone.utc))
    assert [row["text"] for row in soon.review()["notes"]] == []


def test_the_readable_export_waits_for_an_import_cut_short(
    open_as, memory_file, moved, tmp_path, monkeypatch
):
    bundle, _, _ = _replaced_memory(open_as, memory_file, moved, tmp_path)
    _killed_after(monkeypatch, MemoryFile, "install")
    with pytest.raises(KeyboardInterrupt):
        import_memory(bundle, moved.path, replace=True)
    monkeypatch.undo()
    with pytest.raises(StorageError, match="cut short"):
        export_notes(tmp_path / "notes.jsonl", moved.path)
    assert not (tmp_path / "notes.jsonl").exists()


@pytest.mark.parametrize("cut", ["trailer", "checksum"])
def test_an_export_whose_gzip_end_does_not_check_out_is_refused(
    open_as, memory_file, tmp_path, cut
):
    _filled(open_as)
    data = bytearray(
        Path(export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]).read_bytes()
    )
    if cut == "trailer":
        del data[-8:]
    else:
        data[-8] ^= 1
    broken = tmp_path / "broken.tar.gz"
    broken.write_bytes(bytes(data))
    with pytest.raises(StorageError, match="cannot read the export"):
        read_export(broken)


@pytest.mark.parametrize("encoding", ["utf-16", "latin-1"])
def test_import_refuses_a_memory_file_in_another_encoding_than_utf8(
    open_as, memory_file, moved, tmp_path, encoding
):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]

    def recoded(members):
        text = members["memory.xml"].decode("utf-8")
        text = text.replace("encoding='utf-8'", f"encoding='{encoding}'")
        members["memory.xml"] = text.replace("<vocab>", "<!-- a comment --><vocab>").encode(
            encoding
        )

    broken = _rebuilt(Path(bundle), tmp_path / "recoded.tar.gz", recoded)
    with pytest.raises(StorageError, match="KITE reads only UTF-8|is not UTF-8 text"):
        import_memory(broken, moved.path)
    assert not moved.path.exists()
    padded = b'<?xml version="1.0"' + b" " * 300 + f' encoding="{encoding}"?>'.encode()
    assert store_module.encoding_problem(padded + b"<codebook/>") is not None


def test_import_checks_note_lengths_before_it_indexes_the_notes(
    open_as, memory_file, moved, tmp_path, monkeypatch
):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]
    longer = lambda m: m.update(  # noqa: E731
        {"memory.xml": m["memory.xml"].replace(b"Beacon uses port 7070.", b"Beacon " * 800)}
    )
    broken = _rebuilt(Path(bundle), tmp_path / "long.tar.gz", longer)
    loaded = []
    real = store_module.Store.load
    monkeypatch.setattr(
        store_module.Store,
        "load",
        lambda *args, **kwargs: loaded.append(1) or real(*args, **kwargs),
    )
    with pytest.raises(StorageError, match="longer than 2,000 UTF-16 units"):
        import_memory(broken, moved.path)
    assert loaded == []
