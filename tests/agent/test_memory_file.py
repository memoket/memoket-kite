"""Durable agent writes, independent readers and governed KITE exports."""

from __future__ import annotations

import errno
import hashlib
import io
import json
import multiprocessing
import os
import sqlite3
import sys
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path

import pytest

from memoket_kite import ConfigurationError, StorageError, _durable, _platform
from memoket_kite.agent import PERSON, AgentMemory, Caller, NoteInput, open_memory
from memoket_kite.agent import memory as memory_module
from memoket_kite.agent.storage.files import memory_location
from memoket_kite.agent.storage.notes import codebook
from memoket_kite.agent.storage.store import MemoryFile
from memoket_kite.core.algebra import Store
from tests.fake_windows import FAKES, simulated

from .helpers import (
    file_mode,
    memory_sidecar,
    on_lock_contention,
    pause,
    paused_process,
    receipt_ops,
    track_fsync,
)

POSIX = pytest.mark.skipif(sys.platform == "win32", reason="POSIX file modes")


def test_the_memory_file_comes_from_the_flag_then_kite_memory_then_the_home(
    home, tmp_path, monkeypatch
):
    assert memory_location() == home / "memory" / "agents.sqlite3"
    assert (
        memory_location(home=tmp_path / "elsewhere") == tmp_path / "elsewhere/memory/agents.sqlite3"
    )
    monkeypatch.setenv("KITE_MEMORY", str(tmp_path / "team.xml"))
    assert memory_location() == tmp_path / "team.xml"
    assert memory_location(tmp_path / "flag.xml") == tmp_path / "flag.xml"


def test_a_relative_kite_home_is_refused(home, demo, monkeypatch, tmp_path):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("KITE_HOME", "kite-home")
    with pytest.raises(ConfigurationError, match="KITE_HOME is the relative path 'kite-home'"):
        memory_location()
    with pytest.raises(ConfigurationError, match="absolute path"):
        AgentMemory(home / "memory" / "agents.xml", caller=Caller.agent("codex"), project=demo)
    with pytest.raises(ConfigurationError, match="absolute path"):
        open_memory(Caller.agent("codex"), memory=tmp_path / "team.xml", project=demo.root)
    assert not (tmp_path / "kite-home").exists()


@POSIX
def test_the_first_write_creates_and_flushes_private_folders_and_files(
    open_as, home, memory_file, monkeypatch
):
    synced = track_fsync(monkeypatch)
    open_as().remember([NoteInput("The beacon service listens on port 7070.")])
    sidecar = memory_sidecar(memory_file)
    for folder in (home.parent, home, memory_file.parent, sidecar):
        assert folder.stat().st_ino in synced, folder.name
    for folder in (home, memory_file.parent, sidecar):
        assert file_mode(folder) == 0o700
    for file in (memory_file, sidecar / "lock", sidecar / "salt", sidecar / "receipts.jsonl"):
        assert file_mode(file) == 0o600


@POSIX
def test_a_folder_the_person_chose_for_the_memory_keeps_its_mode(home, demo, tmp_path):
    team = tmp_path / "team"
    team.mkdir()
    team.chmod(0o755)
    memory = AgentMemory(team / "agents.xml", caller=Caller.agent("codex"), project=demo, home=home)
    memory.remember([NoteInput("The beacon service listens on port 7070.")])
    assert (file_mode(team), file_mode(memory.path)) == (0o755, 0o600)


@POSIX
@pytest.mark.parametrize("duplicate", [True, False])
def test_writes_restore_private_modes_even_on_a_retry(open_as, memory_file, duplicate):
    memory = open_as()
    note = NoteInput("The beacon service listens on port 7070.")
    memory.remember([note])
    sidecar = memory_sidecar(memory_file)
    folders = (memory_file.parent, sidecar)
    files = (memory_file, sidecar / "lock", sidecar / "salt", sidecar / "receipts.jsonl")
    for path in folders:
        path.chmod(0o755)
    for path in files:
        path.chmod(0o644)
    result = memory.remember([note if duplicate else NoteInput("Beacon caches for a minute.")])
    assert result["stored"][0].get("existing", False) == duplicate
    assert all(file_mode(path) == 0o700 for path in folders)
    assert all(file_mode(path) == 0o600 for path in files)


def test_reading_before_the_first_write_creates_no_memory(open_as, memory_file):
    assert open_as().recall("beacon")["notes"] == []
    assert not memory_file.exists()


def test_export_uses_one_session_per_note(open_as, exported_xml, demo):
    result = open_as().remember(
        [
            NoteInput(
                "Ship the beacon release on Thursdays.",
                kind="decision",
                topics=["release", "beacon"],
                source="file:docs/release.md",
            ),
            NoteInput("Keep commits small.", kind="preference", scope="everywhere"),
        ]
    )
    exported = exported_xml()
    root = ET.parse(exported).getroot()
    assert root.get("governed") == "kite-policy/0.1"
    sessions = root.findall("timeline/session")
    assert [s.get("id") + "F1" for s in sessions] == [entry["id"] for entry in result["stored"]]
    assert all(len(s.findall("fact")) == 1 for s in sessions)
    session = sessions[0]
    assert session.get("title") == "demo" and session.get("project") == demo.id
    first, second = root.iterfind("timeline/session/fact")
    assert first.get("kind") == "plan" and first.get("note") == "decision"
    assert second.get("kind") == "preference" and second.get("scope") == "everywhere"
    assert session.find(f"line[@id='{first.get('src')}']").text == "file:docs/release.md"
    topics = {t.get("code"): t.get("parents") for t in root.iterfind("vocab/topic")}
    assert topics == {"notes": "", "release": "notes", "beacon": "notes"}

    store, _ = Store.load([str(exported)], allow_governed=True)
    assert store.facts[first.get("id")].text == "Ship the beacon release on Thursdays."


def test_a_write_that_kite_cannot_load_back_leaves_the_old_file(open_as, memory_file, monkeypatch):
    memory = open_as()
    first = NoteInput("The beacon service listens on port 7070.")
    memory.remember([first])
    file = MemoryFile(memory_file)
    kept = {version.name: version.read_bytes() for version in file.sidecar.versions()}
    before = memory.receipts_path.read_bytes()
    loaded = []

    def refuse(paths, **options):
        loaded.append(len(ET.fromstring(paths[0].getvalue()).findall("timeline/session/fact")))
        raise ValueError("subset refused" if loaded[-1] == 1 else "whole memory refused")

    with monkeypatch.context() as fault:
        fault.setattr(codebook.Store, "load", refuse)
        with pytest.raises(
            StorageError, match="whole memory refused.*previous file is unchanged"
        ) as error:
            memory.remember([NoteInput("A second note that never lands.")])
    assert loaded == [1, 2]
    assert "subset refused" not in str(error.value)
    assert [row["text"] for row in open_as().overview()["notes"]] == [first.text]
    assert memory.receipts_path.read_bytes().startswith(before)
    assert receipt_ops(memory) == ["remember", "overview"]
    assert {version.name: version.read_bytes() for version in file.sidecar.versions()} == kept
    assert not list(memory_sidecar(memory_file).glob("staging-*"))


def test_failed_batch_preserves_notes_and_receipts(open_as, memory_file):
    memory = open_as()
    first = NoteInput("The beacon service listens on port 7070.")
    memory.remember([first])
    before = memory.receipts_path.read_bytes()
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        db.execute(
            """CREATE TRIGGER refuse BEFORE INSERT ON notes WHEN NEW.text = 'Refused.'
               BEGIN SELECT RAISE(ABORT, 'unreadable on purpose'); END"""
        )
    with pytest.raises(StorageError, match="cannot update the memory file .*unreadable on purpose"):
        memory.remember([NoteInput("A second note that never lands."), NoteInput("Refused.")])
    assert memory.receipts_path.read_bytes() == before
    assert [row["text"] for row in open_as().overview()["notes"]] == [first.text]
    assert not list(memory_sidecar(memory_file).glob("staging-*"))


@pytest.mark.parametrize("suffix", ["", "-wal", "-shm", "-journal"])
def test_writes_clean_up_abandoned_staging_files(open_as, memory_file, suffix):
    memory = open_as()
    memory.remember([NoteInput("The beacon service listens on port 7070.")])
    left = memory_sidecar(memory_file) / f"staging-k1ll3d00.xml{suffix}"
    left.write_text("<codebook>a plaintext copy of every note</codebook>", "utf-8")
    memory.forget([memory.recall("beacon")["notes"][0]["id"]])
    assert not left.exists()


@pytest.mark.parametrize("failure", [PermissionError, FileNotFoundError])
def test_a_forget_stops_before_it_commits_when_the_sidecar_cannot_be_listed(
    open_as, memory_file, monkeypatch, failure
):
    memory = open_as()
    memory.remember([NoteInput("The beacon service listens on port 7070.")])
    (note,) = memory.recall("beacon")["notes"]
    left = memory_sidecar(memory_file) / "staging-k1ll3d00.xml"
    left.write_text("<codebook>a plaintext copy of every note</codebook>", "utf-8")
    before = memory_file.read_bytes()
    listing = os.scandir

    def refused(path="."):
        target = memory_sidecar(memory_file)
        if (
            os.path.samestat(os.fstat(path), target.stat())
            if isinstance(path, int)
            else Path(path) == target
        ):
            raise failure(13, "The listing failed", str(path))
        return listing(path)

    monkeypatch.setattr(os, "scandir", refused)
    with pytest.raises(StorageError, match="cannot list the folder"):
        memory.forget([note["id"]])
    assert memory_file.read_bytes() == before and left.exists()


@POSIX
def test_a_forget_flushes_the_removal_of_a_staging_copy_before_it_commits(
    open_as, memory_file, monkeypatch
):
    memory = open_as()
    memory.remember([NoteInput("The beacon service listens on port 7070.")])
    (note,) = memory.recall("beacon")["notes"]
    sidecar = memory_sidecar(memory_file)
    left = sidecar / "staging-k1ll3d00.xml"
    left.write_text("<codebook>a plaintext copy of every note</codebook>", "utf-8")
    real_fsync = os.fsync
    flushed = []

    def flushing(fd):
        if os.path.samestat(os.fstat(fd), sidecar.stat()) and not left.exists():
            if not flushed:
                with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
                    assert db.execute("SELECT id FROM notes").fetchall() == [(note["id"],)]
            flushed.append(True)
        real_fsync(fd)

    monkeypatch.setattr(os, "fsync", flushing)
    memory.forget([note["id"]])
    assert flushed and not left.exists()


@POSIX
def test_a_forget_stops_before_it_commits_when_the_cleanup_cannot_be_flushed(
    open_as, memory_file, monkeypatch
):
    memory = open_as()
    memory.remember([NoteInput("The beacon service listens on port 7070.")])
    (note,) = memory.recall("beacon")["notes"]
    sidecar = memory_sidecar(memory_file)
    left = sidecar / "staging-k1ll3d00.xml"
    left.write_text("<codebook>a copy</codebook>", "utf-8")
    real_fsync = os.fsync

    def failing(fd):
        if os.path.samestat(os.fstat(fd), sidecar.stat()) and not left.exists():
            raise OSError(5, "flush failed")
        real_fsync(fd)

    with monkeypatch.context() as patch:
        patch.setattr(os, "fsync", failing)
        with pytest.raises(StorageError, match="cannot flush the folder"):
            memory.forget([note["id"]])
    assert open_as().recall("beacon")["notes"] == [note]


def test_a_write_leaves_files_in_the_sidecar_that_kite_did_not_stage(open_as, memory_file):
    memory = open_as()
    memory.remember([NoteInput("The beacon service listens on port 7070.")])
    kept = ["staging-notes.txt", "staging-short.xml", "staging-k1ll3d00.xml.bak", "notes.txt"]
    for name in kept:
        (memory_sidecar(memory_file) / name).write_text("someone's file", "utf-8")
    memory.remember([NoteInput("The beacon service restarts at dawn.")])
    assert all((memory_sidecar(memory_file) / name).exists() for name in kept)


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need extra rights on Windows")
def test_a_memory_file_that_is_a_symlink_is_refused_for_writes(open_as, memory_file, tmp_path):
    memory = open_as()
    memory.remember([NoteInput("The beacon service listens on port 7070.")])
    real = tmp_path / "real.sqlite3"
    memory_file.replace(real)
    memory_file.symlink_to(real)
    before = real.read_bytes()
    with pytest.raises(StorageError, match="is a link"):
        memory.remember([NoteInput("The beacon service restarts at dawn.")])
    assert memory_file.is_symlink() and real.read_bytes() == before


@POSIX
@pytest.mark.parametrize("duplicate", [True, False], ids=["unchanged", "changed"])
def test_a_memory_file_that_is_a_symlink_is_refused_before_anything_changes(
    open_as, memory_file, tmp_path, duplicate
):
    memory = open_as()
    note = NoteInput("The beacon service listens on port 7070.")
    memory.remember([note])
    real = tmp_path / "real.sqlite3"
    memory_file.replace(real)
    memory_file.symlink_to(real)
    real.chmod(0o644)
    sidecar = memory_sidecar(memory_file)
    sidecar.chmod(0o755)
    (sidecar / "salt").unlink()
    left = sidecar / "staging-k1ll3d00.xml"
    left.write_text("<codebook>a plaintext copy of every note</codebook>", "utf-8")
    before = real.read_bytes()
    with pytest.raises(StorageError, match="is a link"):
        memory.remember([note if duplicate else NoteInput("The beacon service restarts at dawn.")])
    assert memory_file.is_symlink() and real.read_bytes() == before
    assert file_mode(real) == 0o644 and file_mode(sidecar) == 0o755
    assert left.exists() and not (sidecar / "salt").exists()


def test_reader_sees_writes_from_another_handle(open_as):
    reader = open_as()
    assert reader.recall("beacon")["notes"] == []
    open_as().remember([NoteInput("The beacon service listens on port 7070.")])
    assert [note["text"] for note in reader.recall("beacon")["notes"]] == [
        "The beacon service listens on port 7070."
    ]


@pytest.mark.parametrize("version", [None, "1", "3"])
def test_a_tombstone_of_another_fingerprint_version_stops_every_write(
    open_as, memory_file, version
):
    memory = open_as()
    first = memory.remember([NoteInput("The beacon staging cluster runs in the north region.")])
    memory.forget([first["stored"][0]["id"]], reason="private")
    (kept,) = memory.remember([NoteInput("Beacon uses port 7070.")])["stored"]
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        db.execute("UPDATE tombstones SET v = ?", (version,))
    before = memory_file.read_bytes()
    for write in (
        lambda: memory.remember(
            [NoteInput("The beacon staging cluster runs in the north region.")]
        ),
        lambda: memory.forget([kept["id"]]),
    ):
        with pytest.raises(StorageError, match="not version 2.*writes nothing"):
            write()
    assert memory_file.read_bytes() == before
    assert [note["id"] for note in memory.recall("beacon port")["notes"]] == [kept["id"]]


@POSIX
def test_a_write_to_a_file_without_the_governed_mark_changes_nothing_beside_it(
    open_as, memory_file
):
    memory_file.parent.mkdir(parents=True)
    legacy = memory_file.with_suffix(".xml")
    legacy.write_text("<codebook><timeline/></codebook>", "utf-8")
    legacy.chmod(0o664)
    sidecar = memory_sidecar(memory_file)
    sidecar.mkdir()
    sidecar.chmod(0o770)
    left = sidecar / "staging-k1ll3d00.xml"
    left.write_text("<codebook>another writer's copy</codebook>", "utf-8")
    with pytest.raises(StorageError, match="not a shared agent memory"):
        open_as().remember([NoteInput("The beacon service listens on port 7070.")])
    assert file_mode(legacy) == 0o664 and file_mode(sidecar) == 0o770
    assert sorted(p.name for p in sidecar.iterdir()) == [left.name]


def test_missing_governance_marker_is_rejected(open_as, memory_file):
    memory_file.parent.mkdir(parents=True)
    legacy = memory_file.with_suffix(".xml")
    legacy.write_text("<codebook><timeline/></codebook>", "utf-8")
    with pytest.raises(StorageError, match="not a shared agent memory"):
        open_as().overview()


def test_forget_removes_unused_xml_elements(open_as, exported_xml):
    memory = open_as()
    first = memory.remember(
        [NoteInput("Lantern builds use the slow linker.", topics=["lantern"], source="CI log")]
    )
    second = memory.remember([NoteInput("Beacon builds use the fast linker.", topics=["beacon"])])
    memory.forget([first["stored"][0]["id"]], reason="wrong")

    exported = exported_xml()
    root = ET.parse(exported).getroot()
    assert [s.get("id") for s in root.iterfind("timeline/session")] == [
        second["stored"][0]["id"].rpartition("F")[0]
    ]
    assert root.find("timeline/session/line") is None
    assert {t.get("code") for t in root.iterfind("vocab/topic")} == {"notes", "beacon"}
    Store.load([str(exported)], allow_governed=True)


def test_tombstones_and_receipts_omit_text(open_as, memory_file, exported_xml, observer):
    memory = open_as()
    secret_words = "zircon marigold quokka"
    result = memory.remember(
        [
            NoteInput(
                f"The {secret_words} launch moved to the spring window for everyone.",
                topics=["zircon-launch"],
                source=f"the {secret_words} planning thread said so in plain words",
            )
        ]
    )
    with observer(memory_file):
        memory.recall("zircon marigold")
        memory.forget([result["stored"][0]["id"]], reason="private")
        files = [path for path in memory_file.parent.rglob("*") if path.is_file()]
        assert {Path(f"{memory_file}-wal"), Path(f"{memory_file}-shm")} <= set(files)
        contents = {path: path.read_bytes().lower() for path in files}

    xml = exported_xml().read_text("utf-8")
    receipts = memory_sidecar(memory_file).joinpath("receipts.jsonl").read_text("utf-8")
    for word in (*secret_words.split(), "spring", "planning", "demo"):
        assert word not in xml.lower()
        assert word not in receipts.lower()
        for path, data in contents.items():
            assert word.encode() not in data, path
    gone = ET.fromstring(xml).find("forgotten/gone")
    assert set(gone.attrib) == set(
        "id at by reason v digest prints source-digest source-prints".split()
    )
    assert gone.get("v") == "2"
    assert all(len(gone.get(name)) == 32 for name in ("digest", "source-digest"))
    for name in ("prints", "source-prints"):
        assert all(len(value) == 16 for value in gone.get(name).split())


@pytest.mark.usefixtures("private_parent")
def test_two_memory_files_with_the_same_stem_never_share_receipts_or_salt(tmp_path, home, demo):
    folder = tmp_path / "copies"
    ledger, backup = folder / "ledger.xml", folder / "ledger.backup"
    assert MemoryFile(ledger).sidecar.directory == folder / "ledger.xml.kite"
    assert MemoryFile(backup).sidecar.directory == folder / "ledger.backup.kite"

    def opened(path: Path) -> AgentMemory:
        return AgentMemory(path, caller=Caller.agent("codex"), project=demo, home=home)

    first, second = opened(ledger), opened(backup)
    stored = first.remember([NoteInput("Cranes use brass wheels.")])["stored"]
    first.forget([stored[0]["id"]])
    second.remember([NoteInput("The beacon ship starts on Monday.")])
    assert (receipt_ops(first), receipt_ops(second)) == (["remember", "forget"], ["remember"])

    # Moving the backup and its sidecar away leaves the ledger's salt in place.
    (folder / "ledger.backup.kite").rename(tmp_path / "retired-sidecar")
    backup.rename(tmp_path / "retired-backup")
    assert opened(ledger).remember([NoteInput("The beacon ship starts on Tuesday.")])["stored"]


@pytest.mark.parametrize(
    ("replacement", "message"),
    [
        (None, "salt file .* is missing"),
        (bytes(range(32)), "not the one the forgotten notes"),
        ("no-id", "lacks the salt id"),
    ],
)
def test_forgotten_notes_require_the_original_salt(
    open_as, memory_file, exported_xml, replacement, message
):
    memory = open_as()
    note = NoteInput("The beacon staging cluster runs in the north region.")
    stored = memory.remember([note])["stored"]
    memory.forget([stored[0]["id"]])
    salt = memory_sidecar(memory_file) / "salt"
    key = ET.parse(exported_xml()).getroot().find("forgotten").get("key")
    assert key == hashlib.sha256(salt.read_bytes()).hexdigest()[:16]
    if replacement == "no-id":
        with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
            db.execute("DELETE FROM meta WHERE key = 'salt_key'")
    elif replacement is None:
        salt.unlink()
    else:
        salt.write_bytes(replacement)
    with pytest.raises(StorageError, match=message):
        memory.remember([note])
    assert salt.exists() == (replacement is not None)


def test_without_forgotten_notes_a_lost_salt_is_made_again(open_as, memory_file):
    open_as().remember([NoteInput("The beacon service listens on port 7070.")])
    memory_sidecar(memory_file).joinpath("salt").unlink()
    assert open_as().remember([NoteInput("The beacon cache keeps entries a minute.")])["stored"]


def test_a_damaged_salt_stops_writes_instead_of_weakening_tombstones(open_as, memory_file):
    open_as().remember([NoteInput("The beacon service listens on port 7070.")])
    memory_sidecar(memory_file).joinpath("salt").write_bytes(b"short")
    with pytest.raises(StorageError, match="salt file .* is damaged"):
        open_as().remember([NoteInput("A note after the damage.")])


def test_forgetting_one_fact_preserves_topic_uses_of_other_facts(open_as, memory_file, demo):
    memory_file.parent.mkdir(parents=True)
    legacy = memory_file.with_suffix(".xml")
    legacy.write_text(
        f"""<codebook governed="kite-policy/0.1">
      <vocab>
        <topic code="notes"/>
        <topic code="lantern" parents="notes"><use unit="first"/><use unit="second"/></topic>
        <topic code="beacon" parents="notes"><use unit="first"/></topic>
      </vocab>
      <timeline>
        <session id="first" date="2026-12-04" project="{demo.id}">
          <fact id="firstF1" topics="lantern">Lantern builds slowly.</fact>
          <fact id="firstF2" topics="beacon">Beacon builds quickly.</fact>
        </session>
        <session id="second" date="2026-12-04" project="{demo.id}">
          <fact id="secondF1" topics="lantern">Lantern ships Fridays.</fact>
        </session>
      </timeline>
    </codebook>""",
        "utf-8",
    )
    assert open_as(caller=PERSON).forget(["firstF1"])["forgot"] == ["firstF1"]
    data = MemoryFile(memory_file).sidecar.xml_bytes()
    root = ET.fromstring(data)
    uses = {
        (topic.get("code"), use.get("unit"))
        for topic in root.iterfind("vocab/topic")
        for use in topic.findall("use")
    }
    assert uses == {("lantern", "second"), ("beacon", "first")}
    Store.load([io.BytesIO(data)], allow_governed=True)


def test_forgetting_one_of_two_notes_in_a_session_removes_its_source_line(
    open_as, memory_file, demo, observer
):
    memory_file.parent.mkdir(parents=True)
    legacy = memory_file.with_suffix(".xml")
    legacy.write_text(
        f"""<codebook governed="kite-policy/0.1">
      <vocab><topic code="notes"/></vocab>
      <timeline>
        <session id="first" date="2026-12-04" project="{demo.id}">
          <line id="firstL1">the zircon marigold ticket</line>
          <fact id="firstF1" src="firstL1">Lantern builds slowly.</fact>
          <line id="firstL2">the release calendar</line>
          <fact id="firstF2" src="firstL2">Lantern ships Fridays.</fact>
        </session>
      </timeline>
    </codebook>""",
        "utf-8",
    )
    person = open_as(caller=PERSON)
    assert person.overview()["notes"] == []
    with observer(memory_file):
        assert person.forget(["firstF1"])["forgot"] == ["firstF1"]
        files = [path for path in memory_file.parent.rglob("*") if path.is_file()]
        assert {Path(f"{memory_file}-wal"), Path(f"{memory_file}-shm")} <= set(files)
        for path in files:
            assert b"zircon" not in path.read_bytes(), path
    data = MemoryFile(memory_file).sidecar.xml_bytes()
    assert [line.text for line in ET.fromstring(data).iter("line")] == ["the release calendar"]
    assert [note.source for note in MemoryFile(memory_file).snapshot().notes] == [
        "the release calendar"
    ]


def test_a_note_without_a_recorded_speaker_loads_and_reads_as_someone_elses_words(
    open_as, memory_file, demo, exported_xml
):
    memory_file.parent.mkdir(parents=True)
    legacy = memory_file.with_suffix(".xml")
    legacy.write_text(
        f"""<codebook governed="kite-policy/0.1">
      <vocab><topic code="notes"/></vocab>
      <timeline>
        <session id="first" date="2026-12-04" project="{demo.id}" title="demo">
          <fact id="firstF1" by="codex" origin="agent" speaker="agent">Lantern builds slowly.</fact>
          <fact id="firstF2" by="codex" origin="agent">Lantern ships Fridays.</fact>
        </session>
      </timeline>
    </codebook>""",
        "utf-8",
    )
    rows = {row["id"]: row for row in open_as("claude-code").overview()["notes"]}
    assert rows["firstF1"]["action"] == "share" and "speaker" not in rows["firstF1"]
    unknown = rows["firstF2"]
    assert (unknown["speaker"], unknown["action"], unknown["rule"]) == (
        "other",
        "share",
        "kite.read.default",
    )
    assert unknown["text"] == "Lantern ships Fridays."
    result = open_as().remember([NoteInput("Lantern needs a new icon.", speaker="other")])
    (new,) = [entry["id"] for entry in result["stored"]]
    exported = exported_xml()
    root = ET.parse(exported).getroot()
    assert root.get("format") == str(codebook.FORMAT) == "1"
    speakers = {fact.get("id"): fact.get("speaker") for fact in root.iter("fact")}
    assert speakers == {"firstF1": "agent", "firstF2": "other", new: "other"}
    Store.load([str(exported)], allow_governed=True)


def _writer_locked(descriptor: int) -> bool:
    """Probe the writer lock without blocking."""
    if os.name == "nt":
        import msvcrt

        try:
            msvcrt.locking(descriptor, msvcrt.LK_NBLCK, 1)
        except OSError as error:
            assert error.errno in (errno.EACCES, errno.EDEADLK)
            return True
        msvcrt.locking(descriptor, msvcrt.LK_UNLCK, 1)
    else:
        import fcntl

        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        fcntl.flock(descriptor, fcntl.LOCK_UN)
    return False


def test_writes_append_receipts_under_the_writer_lock_and_reads_do_not(
    open_as, memory_file, monkeypatch
):
    held = {}
    real_append = memory_module.receipt_log.append

    def checking(path, receipt, at):
        with (memory_sidecar(memory_file) / "lock").open("r+b") as lock:
            held[receipt.op] = _writer_locked(lock.fileno())
        real_append(path, receipt, at)

    monkeypatch.setattr(memory_module.receipt_log, "append", checking)
    memory = open_as()
    (stored,) = memory.remember([NoteInput("The beacon service listens on port 7070.")])["stored"]
    memory.recall("beacon")
    memory.overview()
    memory.review()
    memory.forget([stored["id"]])
    assert held == {
        "remember": True,
        "recall": False,
        "overview": False,
        "review": False,
        "forget": True,
    }


def test_a_read_completes_while_a_writer_holds_the_lock(open_as, memory_file):
    memory = open_as()
    memory.remember([NoteInput("The beacon service listens on port 7070.")])
    with (
        ThreadPoolExecutor(max_workers=1) as pool,
        MemoryFile(memory_file).locked(),
        closing(sqlite3.connect(memory_file, isolation_level=None)) as writer,
        on_lock_contention(lambda: pytest.fail("recall waited for the writer lock")),
    ):
        writer.execute("BEGIN IMMEDIATE")
        writer.execute("UPDATE notes SET text = 'An uncommitted change.'")
        answer = pool.submit(memory.recall, "beacon").result()
        writer.execute("ROLLBACK")
    assert [row["text"] for row in answer["notes"]] == ["The beacon service listens on port 7070."]
    assert receipt_ops(memory) == ["remember", "recall"]


def test_a_receipt_cut_off_by_a_killed_writer_is_dropped_before_the_next_one(open_as):
    memory = open_as()
    memory.remember([NoteInput("The beacon service listens on port 7070.")])
    with memory.receipts_path.open("ab") as handle:
        handle.write(b'{"at":"2026-12-05T08:30:00Z","agent":"co')
    memory.recall("beacon")
    lines = memory.receipts_path.read_bytes().split(b"\n")
    assert lines.pop() == b""
    assert [json.loads(line)["op"] for line in lines] == ["remember", "recall"]


@FAKES
def test_windows_locks_wait_for_byte_zero_then_release_it(tmp_path, monkeypatch):
    with simulated(monkeypatch) as fake:
        with MemoryFile(tmp_path / "shared.xml", own_folder=True).locked():
            ((_, handle, *taken),) = fake.named("LockFileEx")
            assert taken == [_platform.LOCKFILE_EXCLUSIVE_LOCK, 0, 1, 0, 0, 0]
            assert fake.named("UnlockFileEx") == []
        ((_, released, *freed),) = fake.named("UnlockFileEx")
        assert released == handle and freed == [0, 1, 0, 0, 0]
        lock = tmp_path / "shared.xml.kite" / "lock"
        assert fake.dacl(lock) == f"D:P(A;;FA;;;{fake.user})"


def _take_lock(path, channel):
    with _durable.exclusive_lock(path):
        pause(channel)


def test_kernel_releases_the_lock_after_process_exit(tmp_path):
    lock = tmp_path / "lock"
    with paused_process(_take_lock, lock) as (owner, _):

        def stop_owner():
            owner.terminate()
            owner.join()

        with _durable.exclusive_lock(lock, wait=stop_owner):
            assert owner.exitcode


def _write_notes(memory_file, home, project, agent, start):
    memory = AgentMemory(memory_file, caller=Caller.agent(agent), project=project, home=home)
    start.wait(timeout=30)
    for number in range(60):
        note = NoteInput(f"Writer {agent} recorded lighthouse reading number {number}.")
        assert memory.remember([note])["stored"]


def test_concurrent_initial_writers_share_one_salt_and_keep_all_notes(
    memory_file, home, demo, exported_xml
):
    ctx = multiprocessing.get_context("spawn")
    agents = [f"writer-{i}" for i in range(8)]
    start = ctx.Barrier(len(agents))
    writers = [
        ctx.Process(target=_write_notes, args=(memory_file, home, demo, agent, start))
        for agent in agents
    ]
    for process in writers:
        process.start()
    try:
        for process in writers:
            process.join(timeout=120)
            assert process.exitcode == 0
    finally:
        for process in writers:
            if process.is_alive():
                process.kill()
                process.join()

    exported = exported_xml()
    notes = ET.parse(exported).findall("timeline/session/fact")
    assert len(notes) == 480 == len({note.get("id") for note in notes})
    assert {(note.get("by"), note.text) for note in notes} == {
        (agent, f"Writer {agent} recorded lighthouse reading number {number}.")
        for agent in agents
        for number in range(60)
    }
    assert len((memory_sidecar(memory_file) / "salt").read_bytes()) == 32
    Store.load([str(exported)], allow_governed=True)
