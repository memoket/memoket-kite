"""The memory file: a governed KITE codebook, written durably under a lock, read without one."""

from __future__ import annotations

import hashlib
import json
import multiprocessing
import os
import stat
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from types import SimpleNamespace

import pytest

from memoket_kite import ConfigurationError, StorageError
from memoket_kite import _durable as durable
from memoket_kite.agent import PERSON, AgentMemory, Caller, NoteInput, open_memory
from memoket_kite.agent import memory as memory_module
from memoket_kite.agent.storage import store as store_module
from memoket_kite.agent.storage.store import MemoryFile, memory_location
from memoket_kite.core.algebra import Store

POSIX = pytest.mark.skipif(sys.platform == "win32", reason="POSIX file modes")


def _mode(path: Path) -> int:
    return stat.S_IMODE(path.stat().st_mode)


def _sidecar(memory_file: Path) -> Path:
    return memory_file.parent / f"{memory_file.name}.kite"


def test_the_memory_file_comes_from_the_flag_then_kite_memory_then_the_home(
    home, tmp_path, monkeypatch
):
    assert memory_location() == home / "memory" / "agents.xml"
    assert memory_location(home=tmp_path / "elsewhere") == tmp_path / "elsewhere/memory/agents.xml"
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
    synced = []
    real_fsync = os.fsync

    def recording(descriptor):
        synced.append(os.fstat(descriptor).st_ino)
        real_fsync(descriptor)

    monkeypatch.setattr(os, "fsync", recording)
    open_as().remember([NoteInput("The beacon service listens on port 7070.")])
    sidecar = _sidecar(memory_file)
    for folder in (home.parent, home, memory_file.parent, sidecar):
        assert folder.stat().st_ino in synced, folder.name
    for folder in (home, memory_file.parent, sidecar):
        assert _mode(folder) == 0o700
    for file in (memory_file, sidecar / "lock", sidecar / "salt", sidecar / "receipts.jsonl"):
        assert _mode(file) == 0o600


@POSIX
def test_a_folder_the_person_chose_for_the_memory_keeps_its_mode(home, demo, tmp_path):
    team = tmp_path / "team"
    team.mkdir()
    team.chmod(0o755)
    memory = AgentMemory(team / "agents.xml", caller=Caller.agent("codex"), project=demo, home=home)
    memory.remember([NoteInput("The beacon service listens on port 7070.")])
    assert (_mode(team), _mode(team / "agents.xml")) == (0o755, 0o600)


@POSIX
@pytest.mark.parametrize("duplicate", [True, False])
def test_writes_restore_private_modes_even_on_a_retry(open_as, memory_file, duplicate):
    memory = open_as()
    note = NoteInput("The beacon service listens on port 7070.")
    memory.remember([note])
    sidecar = _sidecar(memory_file)
    folders = (memory_file.parent, sidecar)
    files = (memory_file, sidecar / "lock", sidecar / "salt", sidecar / "receipts.jsonl")
    for path in folders:
        path.chmod(0o755)
    for path in files:
        path.chmod(0o644)
    result = memory.remember([note if duplicate else NoteInput("Beacon caches for a minute.")])
    assert result["stored"][0].get("existing", False) == duplicate
    assert all(_mode(path) == 0o700 for path in folders)
    assert all(_mode(path) == 0o600 for path in files)


def test_reading_before_the_first_write_creates_no_memory(open_as, memory_file):
    assert open_as().recall("beacon")["notes"] == []
    assert not memory_file.exists()


def test_the_governed_codebook_stores_one_kite_session_per_note(open_as, memory_file, demo):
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
    root = ET.parse(memory_file).getroot()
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

    store, _ = Store.load([str(memory_file)], allow_governed=True)
    assert store.facts[first.get("id")].text == "Ship the beacon release on Thursdays."


def test_a_write_that_kite_cannot_load_back_leaves_the_old_file(open_as, memory_file, monkeypatch):
    memory = open_as()
    memory.remember([NoteInput("The beacon service listens on port 7070.")])
    before = memory_file.read_bytes()

    def refuse(paths, **options):
        raise ValueError("unreadable on purpose")

    monkeypatch.setattr(store_module.Store, "load", refuse)
    with pytest.raises(StorageError, match="previous file is unchanged"):
        memory.remember([NoteInput("A second note that never lands.")])
    assert memory_file.read_bytes() == before
    assert sorted(p.name for p in memory_file.parent.iterdir()) == ["agents.xml", "agents.xml.kite"]
    assert not list(_sidecar(memory_file).glob("staging-*"))


def test_a_staging_copy_left_by_a_killed_writer_is_removed_by_the_next_write(open_as, memory_file):
    memory = open_as()
    memory.remember([NoteInput("The beacon service listens on port 7070.")])
    left = _sidecar(memory_file) / "staging-k1ll3d00.xml"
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
    left = _sidecar(memory_file) / "staging-k1ll3d00.xml"
    left.write_text("<codebook>a plaintext copy of every note</codebook>", "utf-8")
    before = memory_file.read_bytes()
    listing = os.scandir

    def refused(path="."):
        if Path(path) == _sidecar(memory_file):
            raise failure(13, "The listing failed", str(path))
        return listing(path)

    monkeypatch.setattr(os, "scandir", refused)
    with pytest.raises(StorageError, match="cannot list the folder"):
        memory.forget([note["id"]])
    assert memory_file.read_bytes() == before and left.exists()


def test_a_forget_flushes_the_removal_of_a_staging_copy_before_it_commits(
    open_as, memory_file, monkeypatch
):
    memory = open_as()
    memory.remember([NoteInput("The beacon service listens on port 7070.")])
    (note,) = memory.recall("beacon")["notes"]
    sidecar = _sidecar(memory_file)
    left = sidecar / "staging-k1ll3d00.xml"
    left.write_text("<codebook>a plaintext copy of every note</codebook>", "utf-8")
    events: list[tuple[str, Path]] = []
    real_folder, real_replace = durable.fsync_directory, durable._replace

    def flushing(path):
        events.append(("flush", Path(path)))
        real_folder(path)

    def replacing(source, target):
        events.append(("replace", Path(target)))
        real_replace(source, target)

    monkeypatch.setattr(durable, "fsync_directory", flushing)
    monkeypatch.setattr(durable, "_replace", replacing)
    memory.forget([note["id"]])
    assert not left.exists()
    assert events.index(("flush", sidecar)) < events.index(("replace", memory_file))


def test_a_forget_stops_before_it_commits_when_the_cleanup_cannot_be_flushed(
    open_as, memory_file, monkeypatch
):
    memory = open_as()
    memory.remember([NoteInput("The beacon service listens on port 7070.")])
    (note,) = memory.recall("beacon")["notes"]
    sidecar = _sidecar(memory_file)
    (sidecar / "staging-k1ll3d00.xml").write_text("<codebook>a copy</codebook>", "utf-8")
    before = memory_file.read_bytes()
    real_folder = durable.fsync_directory

    def failing(path):
        if Path(path) == sidecar:
            raise OSError(5, "flush failed")
        real_folder(path)

    monkeypatch.setattr(durable, "fsync_directory", failing)
    with pytest.raises(StorageError, match="cannot flush the folder"):
        memory.forget([note["id"]])
    assert memory_file.read_bytes() == before


def test_a_write_leaves_files_in_the_sidecar_that_kite_did_not_stage(open_as, memory_file):
    memory = open_as()
    memory.remember([NoteInput("The beacon service listens on port 7070.")])
    kept = ["staging-notes.txt", "staging-short.xml", "staging-k1ll3d00.xml.bak", "notes.txt"]
    for name in kept:
        (_sidecar(memory_file) / name).write_text("someone's file", "utf-8")
    memory.remember([NoteInput("The beacon service restarts at dawn.")])
    assert all((_sidecar(memory_file) / name).exists() for name in kept)


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need extra rights on Windows")
def test_a_memory_file_that_is_a_symlink_is_refused_for_writes(open_as, memory_file, tmp_path):
    memory = open_as()
    memory.remember([NoteInput("The beacon service listens on port 7070.")])
    real = tmp_path / "real.xml"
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
    real = tmp_path / "real.xml"
    memory_file.replace(real)
    memory_file.symlink_to(real)
    real.chmod(0o644)
    sidecar = _sidecar(memory_file)
    sidecar.chmod(0o755)
    (sidecar / "salt").unlink()
    left = sidecar / "staging-k1ll3d00.xml"
    left.write_text("<codebook>a plaintext copy of every note</codebook>", "utf-8")
    before = real.read_bytes()
    with pytest.raises(StorageError, match="is a link"):
        memory.remember([note if duplicate else NoteInput("The beacon service restarts at dawn.")])
    assert memory_file.is_symlink() and real.read_bytes() == before
    assert _mode(real) == 0o644 and _mode(sidecar) == 0o755
    assert left.exists() and not (sidecar / "salt").exists()


def test_a_reader_sees_a_write_made_through_another_handle(open_as, memory_file):
    reader = MemoryFile(memory_file)
    assert reader.snapshot().notes == ()
    open_as().remember([NoteInput("The beacon service listens on port 7070.")])
    assert [note.text for note in reader.snapshot().notes] == [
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
    xml = memory_file.read_text("utf-8")
    other = "" if version is None else f'v="{version}"'
    memory_file.write_text(xml.replace('v="2"', other), "utf-8")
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
    memory_file.write_text("<codebook><timeline/></codebook>", "utf-8")
    memory_file.chmod(0o664)
    sidecar = _sidecar(memory_file)
    sidecar.mkdir()
    sidecar.chmod(0o770)
    left = sidecar / "staging-k1ll3d00.xml"
    left.write_text("<codebook>another writer's copy</codebook>", "utf-8")
    with pytest.raises(StorageError, match="not a shared agent memory"):
        open_as().remember([NoteInput("The beacon service listens on port 7070.")])
    assert _mode(memory_file) == 0o664 and _mode(sidecar) == 0o770
    assert sorted(p.name for p in sidecar.iterdir()) == [left.name]


def test_a_file_without_the_governed_mark_is_refused(memory_file):
    memory_file.parent.mkdir(parents=True)
    memory_file.write_text("<codebook><timeline/></codebook>", "utf-8")
    with pytest.raises(StorageError, match="not a shared agent memory"):
        MemoryFile(memory_file).snapshot()


def test_forget_removes_the_note_its_line_its_session_and_unused_topics(open_as, memory_file):
    memory = open_as()
    first = memory.remember(
        [NoteInput("Lantern builds use the slow linker.", topics=["lantern"], source="CI log")]
    )
    second = memory.remember([NoteInput("Beacon builds use the fast linker.", topics=["beacon"])])
    memory.forget([first["stored"][0]["id"]], reason="wrong")

    root = ET.parse(memory_file).getroot()
    assert [s.get("id") for s in root.iterfind("timeline/session")] == [
        second["stored"][0]["id"].rpartition("F")[0]
    ]
    assert root.find("timeline/session/line") is None
    assert {t.get("code") for t in root.iterfind("vocab/topic")} == {"notes", "beacon"}
    Store.load([str(memory_file)], allow_governed=True)


def test_tombstones_and_receipts_hold_no_text(open_as, memory_file):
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
    memory.recall("zircon marigold")
    memory.forget([result["stored"][0]["id"]], reason="private")

    xml = memory_file.read_text("utf-8")
    receipts = _sidecar(memory_file).joinpath("receipts.jsonl").read_text("utf-8")
    for word in (*secret_words.split(), "spring", "planning", "demo"):
        assert word not in xml.lower()
        assert word not in receipts.lower()
    gone = ET.fromstring(xml).find("forgotten/gone")
    assert set(gone.attrib) == set(
        "id at by reason v digest prints source-digest source-prints".split()
    )
    assert gone.get("v") == "2"
    assert all(len(gone.get(name)) == 32 for name in ("digest", "source-digest"))
    for name in ("prints", "source-prints"):
        assert all(len(value) == 16 for value in gone.get(name).split())


def test_two_memory_files_with_the_same_stem_never_share_receipts_or_salt(tmp_path, home, demo):
    folder = tmp_path / "copies"
    ledger, backup = folder / "ledger.xml", folder / "ledger.backup"
    assert MemoryFile(ledger).sidecar == folder / "ledger.xml.kite"
    assert MemoryFile(backup).sidecar == folder / "ledger.backup.kite"

    def opened(path: Path) -> AgentMemory:
        return AgentMemory(path, caller=Caller.agent("codex"), project=demo, home=home)

    def ops(memory: AgentMemory) -> list[str]:
        lines = memory.receipts_path.read_text("utf-8").splitlines()
        return [json.loads(line)["op"] for line in lines]

    first, second = opened(ledger), opened(backup)
    stored = first.remember([NoteInput("Cranes use brass wheels.")])["stored"]
    first.forget([stored[0]["id"]])
    second.remember([NoteInput("The beacon ship starts on Monday.")])
    assert (ops(first), ops(second)) == (["remember", "forget"], ["remember"])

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
def test_forgotten_notes_require_the_original_salt(open_as, memory_file, replacement, message):
    memory = open_as()
    note = NoteInput("The beacon staging cluster runs in the north region.")
    stored = memory.remember([note])["stored"]
    memory.forget([stored[0]["id"]])
    salt = _sidecar(memory_file) / "salt"
    key = ET.parse(memory_file).getroot().find("forgotten").get("key")
    assert key == hashlib.sha256(salt.read_bytes()).hexdigest()[:16]
    if replacement == "no-id":
        tree = ET.parse(memory_file)
        del tree.getroot().find("forgotten").attrib["key"]
        tree.write(memory_file)
    elif replacement is None:
        salt.unlink()
    else:
        salt.write_bytes(replacement)
    with pytest.raises(StorageError, match=message):
        memory.remember([note])
    assert salt.exists() == (replacement is not None)


def test_without_forgotten_notes_a_lost_salt_is_made_again(open_as, memory_file):
    open_as().remember([NoteInput("The beacon service listens on port 7070.")])
    _sidecar(memory_file).joinpath("salt").unlink()
    assert open_as().remember([NoteInput("The beacon cache keeps entries a minute.")])["stored"]


def test_a_damaged_salt_stops_writes_instead_of_weakening_tombstones(open_as, memory_file):
    open_as().remember([NoteInput("The beacon service listens on port 7070.")])
    _sidecar(memory_file).joinpath("salt").write_bytes(b"short")
    with pytest.raises(StorageError, match="salt file .* is damaged"):
        open_as().remember([NoteInput("A note after the damage.")])


def test_forgetting_one_fact_preserves_topic_uses_of_other_facts(open_as, memory_file, demo):
    memory_file.parent.mkdir(parents=True)
    memory_file.write_text(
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
    open_as(caller=PERSON).forget(["firstF1"])
    root = ET.parse(memory_file).getroot()
    uses = {
        (topic.get("code"), use.get("unit"))
        for topic in root.iterfind("vocab/topic")
        for use in topic.findall("use")
    }
    assert uses == {("lantern", "second"), ("beacon", "first")}
    Store.load([str(memory_file)], allow_governed=True)


def test_forgetting_one_of_two_notes_in_a_session_removes_its_source_line(
    open_as, memory_file, demo
):
    memory_file.parent.mkdir(parents=True)
    memory_file.write_text(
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
    open_as(caller=PERSON).forget(["firstF1"])
    data = memory_file.read_bytes()
    assert b"zircon" not in data and b"the release calendar" in data
    assert [note.source for note in MemoryFile(memory_file).snapshot().notes] == [
        "the release calendar"
    ]


def test_a_note_without_a_recorded_speaker_loads_and_reads_as_someone_elses_words(
    open_as, memory_file, demo
):
    memory_file.parent.mkdir(parents=True)
    memory_file.write_text(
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
    root = ET.parse(memory_file).getroot()
    assert root.get("format") == str(store_module.FORMAT) == "1"
    speakers = {fact.get("id"): fact.get("speaker") for fact in root.iter("fact")}
    assert speakers == {"firstF1": "agent", "firstF2": None, new: "other"}
    Store.load([str(memory_file)], allow_governed=True)


@POSIX
def test_writes_append_receipts_under_the_writer_lock_and_reads_do_not(
    open_as, memory_file, monkeypatch
):
    import fcntl

    held = {}
    real_append = memory_module.receipts.append

    def checking(path, receipt, at):
        with (_sidecar(memory_file) / "lock").open("r+b") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                held[receipt.op] = True
            else:
                fcntl.flock(lock, fcntl.LOCK_UN)
                held[receipt.op] = False
        real_append(path, receipt, at)

    monkeypatch.setattr(memory_module.receipts, "append", checking)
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
    import threading

    memory = open_as()
    memory.remember([NoteInput("The beacon service listens on port 7070.")])
    answers = []
    reader = threading.Thread(target=lambda: answers.append(memory.recall("beacon")))
    with MemoryFile(memory_file).locked():
        reader.start()
        reader.join(timeout=5)
        finished = not reader.is_alive()
    reader.join()
    assert finished, "recall waited for the writer lock"
    assert [row["text"] for row in answers[0]["notes"]] == [
        "The beacon service listens on port 7070."
    ]
    ops = [json.loads(line)["op"] for line in memory.receipts_path.read_text("utf-8").splitlines()]
    assert ops == ["remember", "recall"]


def test_a_receipt_cut_off_by_a_killed_writer_is_dropped_before_the_next_one(open_as):
    memory = open_as()
    memory.remember([NoteInput("The beacon service listens on port 7070.")])
    with memory.receipts_path.open("ab") as handle:
        handle.write(b'{"at":"2026-12-05T08:30:00Z","agent":"co')
    memory.recall("beacon")
    lines = memory.receipts_path.read_bytes().split(b"\n")
    assert lines.pop() == b""
    assert [json.loads(line)["op"] for line in lines] == ["remember", "recall"]


def test_the_windows_lock_takes_and_releases_byte_zero(tmp_path, monkeypatch):
    calls = []

    def locking(descriptor, mode, size):
        calls.append((mode, size, os.lseek(descriptor, 0, os.SEEK_CUR)))
        os.lseek(descriptor, 5, os.SEEK_SET)

    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setitem(
        sys.modules, "msvcrt", SimpleNamespace(LK_LOCK=1, LK_UNLCK=0, locking=locking)
    )
    with MemoryFile(tmp_path / "shared.xml").locked():
        assert calls == [(1, 1, 0)]
    assert calls == [(1, 1, 0), (0, 1, 0)]


def _write_notes(memory_file, home, project, agent, start):
    memory = AgentMemory(memory_file, caller=Caller.agent(agent), project=project, home=home)
    start.wait(timeout=30)
    for number in range(12):
        note = NoteInput(f"Writer {agent} recorded lighthouse reading number {number}.")
        assert memory.remember([note])["stored"]


def test_two_first_writers_share_one_salt_and_lose_no_notes(memory_file, home, demo):
    ctx = multiprocessing.get_context("spawn")
    start = ctx.Barrier(2)
    writers = [
        ctx.Process(target=_write_notes, args=(memory_file, home, demo, agent, start))
        for agent in ("codex", "claude-code")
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

    notes = MemoryFile(memory_file).snapshot().notes
    assert len(notes) == 24 == len({note.id for note in notes})
    assert {note.by for note in notes} == {"codex", "claude-code"}
    assert len((_sidecar(memory_file) / "salt").read_bytes()) == 32
    Store.load([str(memory_file)], allow_governed=True)
