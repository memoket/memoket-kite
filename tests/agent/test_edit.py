"""Cross-row checks at the boundary between SQLite and the generated codebook."""

import io
import secrets
import sqlite3
from contextlib import closing
from types import SimpleNamespace

import pytest

from memoket_kite import StorageError
from memoket_kite.agent import Caller, NoteInput
from memoket_kite.agent.hosts import shell
from memoket_kite.agent.storage import DamagedMemory, schema
from memoket_kite.agent.storage import database as sql
from memoket_kite.agent.storage.erasure.fingerprint import VERSION
from memoket_kite.agent.storage.maintenance.recovery import export_memory
from memoket_kite.agent.storage.notes import edit as edits
from memoket_kite.agent.storage.notes import rows as note_rows
from memoket_kite.agent.storage.notes.edit import Edit
from memoket_kite.agent.storage.notes.records import Draft
from memoket_kite.core.algebra import Store


@pytest.mark.parametrize(
    "encoding,live,gone",
    [("UTF-16le", "00D800D8", "00D800DC"), ("UTF-16be", "D800D800", "D800DC00")],
)
def test_decoded_note_ids_cannot_overlap_tombstones(
    open_as, memory_file, home, tmp_path, encoding, live, gone
):
    memory = open_as()
    _, other = memory.remember([NoteInput("The oak is tall."), NoteInput("The lamp is red.")])[
        "stored"
    ]
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        dump = "\n".join(db.iterdump())
    memory_file.unlink()
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        db.execute(f"PRAGMA encoding='{encoding}'")
        assert db.execute("PRAGMA journal_mode=WAL").fetchall() == [("wal",)]
        db.executescript(dump)
        db.execute(f"PRAGMA user_version={schema.SCHEMA_VERSION}")
        db.execute(f"UPDATE notes SET id=CAST(X'{live}' AS TEXT) WHERE position=1")
        db.execute(
            f"INSERT INTO tombstones(id,v,reason) VALUES(CAST(X'{gone}' AS TEXT),?,'replaced')",
            (str(VERSION),),
        )
        # SQLite decodes both pairs as the same character, but compares the stored bytes.
        assert (
            db.execute("SELECT id FROM notes WHERE position=1").fetchone()
            == db.execute("SELECT id FROM tombstones").fetchone()
        )
        assert not db.execute("SELECT 1 FROM tombstones JOIN notes USING(id)").fetchall()
        sql.integrity(db, memory_file)
    memory_file.chmod(0o600)
    before = memory._file.sidecar.xml_bytes()
    kept = {v: v.read_bytes() for v in memory._file.sidecar.versions()}
    problem = f"the shared memory file {memory_file} lists a note as forgotten that it still holds"
    hint = f"To restore its newest good snapshot, run: {shell.repair_command(memory_file, home)}"
    for write in (
        lambda: memory.remember([NoteInput("The wind is strong.")]),
        lambda: memory.forget([other["id"]]),
    ):
        with pytest.raises(DamagedMemory) as refusal:
            write()
        assert str(refusal.value) == (
            f"could not write the memory file {memory_file} ({problem}); "
            f"the previous file is unchanged. {hint}"
        )
    with pytest.raises(StorageError) as refusal:
        export_memory(tmp_path / "out.tar.gz", memory_file, home)
    assert str(refusal.value) == f"{problem}. {hint}"
    assert memory._file.sidecar.xml_bytes() == before
    assert {v: v.read_bytes() for v in memory._file.sidecar.versions()} == kept


@pytest.mark.parametrize("adapter", [False, True])
def test_source_ids_must_be_unique(open_as, monkeypatch, adapter):
    memory = open_as()
    memory.remember([NoteInput("The harbour closes on Tuesday.", source="file:calendar.md")])
    with closing(sqlite3.connect(memory.path, isolation_level=None)) as db:
        db.execute("UPDATE notes SET source_id='m20261205aaaaaaL1', session_id='legacy', id='old'")
    before = memory._file.sidecar.xml_bytes()
    monkeypatch.setattr(
        edits, "secrets", SimpleNamespace(choice=lambda letters: "a", token_hex=secrets.token_hex)
    )
    if adapter:

        def blob(number):
            return number.to_bytes(8, "big")

        monkeypatch.setitem(sqlite3.adapters, (int, sqlite3.PrepareProtocol), blob)
        sqlite3.register_adapter(int, blob)
    with pytest.raises(DamagedMemory, match="conflicting Line id: m20261205aaaaaaL1"):
        memory.remember([NoteInput("The ferry leaves at dawn.", source="file:ferry.md")])
    assert memory._file.sidecar.xml_bytes() == before
    assert set(Store.load([io.BytesIO(before)], allow_governed=True)[0].facts) == {"old"}


def _add(edit):
    draft = Draft("fact", "Check the calendar.", (), None, "everywhere", frozenset())
    edit.add(draft, writer=Caller.agent("codex").writer, project=None, at="2026-12-16T08:00:00Z")


@pytest.mark.parametrize(
    "change",
    ["direct", "temporary trigger", "temporary table", "text factory", "external connection"],
)
def test_edits_validate_untracked_changes(open_as, change):
    memory = open_as()
    memory.remember([NoteInput("The harbour closes on Tuesday.")])
    file = memory._file
    before = file.sidecar.xml_bytes()
    spoil = "UPDATE notes SET classes=char(1)"
    with pytest.raises(DamagedMemory, match="not well-formed.*unchanged"):
        if change == "external connection":
            with sql.connection(file.path, write=True) as db:
                root = note_rows.read_header(db, file.path)
                edit = Edit(db, root, b"s" * 32, file, None, None)
                db.execute(spoil)
                _add(edit)
                edit.commit()
        else:
            with file.edit() as edit:
                if change == "direct":
                    edit.db.execute(spoil)
                elif change == "text factory":
                    # A host that trims whitespace can hide a forbidden XML character.
                    edit.db.execute("UPDATE notes SET classes=char(11)")
                    edit.db.text_factory = lambda data: data.decode().strip()
                elif change == "temporary trigger":
                    edit.db.execute(
                        f"CREATE TEMP TRIGGER spoil AFTER INSERT ON main.notes BEGIN "
                        f"{spoil} WHERE position=1; END"
                    )
                _add(edit)
                if change == "temporary table":
                    edit.db.execute("CREATE TEMP TABLE notes AS SELECT * FROM main.notes")
                    edit.db.execute("UPDATE main.notes SET classes=char(1)")
                edit.commit()
    assert file.sidecar.xml_bytes() == before
    assert len(Store.load([io.BytesIO(before)], allow_governed=True)[0].facts) == 1


def test_edits_require_an_active_transaction(open_as):
    memory = open_as()
    memory.remember([NoteInput("The harbour closes on Tuesday.")])
    with memory._file.edit() as edit:
        _add(edit)
        assert edit.commit()
        with pytest.raises(StorageError, match="transaction"):
            _add(edit)
    assert len(memory._file.snapshot().notes) == 2
