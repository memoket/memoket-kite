"""Owner access and atomic storage of private entries."""

import os
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from unittest.mock import patch

import pytest

from memoket_kite import StorageError
from memoket_kite._durable import sidecar_folder
from memoket_kite.agent import Caller, NoteError, NoteInput, commands
from memoket_kite.agent.mcp import create_server
from memoket_kite.agent.storage.private import (
    PrivateSentence,
    read_private,
    transaction,
    write_private,
)
from tests.fake_windows import LOOSE, assert_private, windows_environment

from .helpers import anyio_backend as anyio_backend
from .helpers import read_receipts, write_book
from .helpers import terminal as terminal

HEALTH = PrivateSentence("first", "firstL1", ("health",), "My dentist called.", "[held: health]")
FAMILY = PrivateSentence("next", "nextL2", ("family",), "My son\x1b[2J visited.", "[held: family]")


@pytest.fixture
def book(tmp_path):
    return write_book(tmp_path / "team.xml", '<fact id="1">Meet at noon.</fact>')


def test_private_requires_both_terminals_and_lists_sentences(terminal, book):
    write_private(book, [HEALTH])
    write_private(book, [FAMILY])
    command = ("memory", "private", str(book))
    for stdin, stdout in [(True, False), (False, True), (False, False)]:
        code, output, error = terminal(*command, stdin=stdin, stdout=stdout)
        assert code == 1 and not output and "interactive terminal" in error
        assert "dentist" not in error
    code, output, error = terminal(*command)
    assert code == 0, error
    assert output.splitlines()[0].split() == ["SESSION", "LINE", "PLACEHOLDER", "ENTRY"]
    assert [" ".join(row.split()) for row in output.splitlines()[1:]] == [
        "first firstL1 [held: health] My dentist called.",
        r"next nextL2 [held: family] My son\x1b[2J visited.",
    ]


def test_private_store_is_owner_only_and_separate_from_attached_notes(book, owner, open_as):
    folder = sidecar_folder(book)
    write_private(book, [])
    assert not read_private(book) and not folder.exists()
    write_private(book, [HEALTH])
    assert_private(folder, folder=True)
    assert_private(folder / "private.sqlite3")
    if os.name == "posix":
        (folder / "private.sqlite3").chmod(0o644)
    write_private(book, [FAMILY])
    assert_private(folder / "private.sqlite3")
    owner.attach(book, "team", lambda _: None)
    reader = open_as()
    (note,) = reader.overview()["notes"]
    assert note["text"] == "Meet at noon."
    assert not reader.recall("dentist")["notes"]
    assert "dentist" not in str(read_receipts(reader))
    assert read_private(book) == [HEALTH, FAMILY]


def test_private_store_has_an_owner_only_windows_acl(book, monkeypatch):
    folder = sidecar_folder(book)
    with windows_environment(monkeypatch) as windows:
        write_private(book, [HEALTH])
        assert_private(folder, folder=True)
        assert_private(folder / "private.sqlite3")
        if windows:
            windows.set_rules(folder / "private.sqlite3", LOOSE)
        write_private(book, [FAMILY])
        assert_private(folder / "private.sqlite3")
        assert read_private(book) == [HEALTH, FAMILY]


def test_private_store_refuses_an_extra_link(book):
    write_private(book, [HEALTH])
    os.link(sidecar_folder(book) / "private.sqlite3", book.with_suffix(".copy"))
    with pytest.raises(StorageError, match="private entries"):
        write_private(book, [FAMILY])
    with pytest.raises(StorageError, match="private entries"):
        read_private(book)


def test_concurrent_first_private_writes_keep_both_batches(book):
    with ThreadPoolExecutor(max_workers=2) as pool:
        writes = [pool.submit(write_private, book, [row, row]) for row in (HEALTH, FAMILY)]
        for write in writes:
            write.result(timeout=5)
    assert read_private(book) in (
        [HEALTH, HEALTH, FAMILY, FAMILY],
        [FAMILY, FAMILY, HEALTH, HEALTH],
    )


def test_private_batch_rolls_back_without_exposing_errors(book):
    write_private(book, [HEALTH])
    with closing(sqlite3.connect(sidecar_folder(book) / "private.sqlite3")) as db:
        db.execute(
            "CREATE TRIGGER fail BEFORE INSERT ON sentences WHEN NEW.session_id='next' "
            "BEGIN SELECT RAISE(ABORT, 'private detail'); END"
        )
    with pytest.raises(StorageError, match="private entries") as error:
        write_private(book, [HEALTH, FAMILY])
    assert "private detail" not in str(error.value)
    assert read_private(book) == [HEALTH]


@pytest.mark.parametrize("missing", [False, True])
def test_private_lists_no_sentences_when_empty(terminal, book, missing):
    folder = sidecar_folder(book)
    if not missing:
        write_private(book, [HEALTH])
        with closing(sqlite3.connect(folder / "private.sqlite3")) as db:
            db.execute("DELETE FROM sentences")
            db.commit()
    assert terminal("memory", "private", str(book)) == (0, "no private entries\n", "")
    if missing:
        assert not folder.exists()


def test_private_requires_a_person_even_with_terminals(terminal, book, monkeypatch):
    write_private(book, [HEALTH])
    monkeypatch.setattr(commands, "PERSON", Caller.agent("codex"))
    code, output, error = terminal("memory", "private", str(book))
    assert code == 1 and not output and "interactive terminal" in error
    assert HEALTH.original not in error


@pytest.mark.parametrize("damage", ["bytes", "schema", "orphan"])
def test_damaged_private_store_stops_reads_and_writes(book, terminal, damage):
    write_private(book, [HEALTH])
    path = sidecar_folder(book) / "private.sqlite3"
    if damage == "bytes":
        path.write_bytes(b"private detail")
    elif damage == "schema":
        with closing(sqlite3.connect(path)) as db:
            db.execute("ALTER TABLE sentences RENAME COLUMN original TO unrelated")
    else:
        path.unlink()
        path.with_name(path.name + "-journal").write_bytes(bytes.fromhex("d9d505f920a163d7"))
    code, output, error = terminal("memory", "private", str(book))
    assert code == 1 and not output and "Could not read private entries" in error
    assert "private detail" not in error
    with pytest.raises(StorageError, match="Could not save private entries"):
        write_private(book, [FAMILY])
    with pytest.raises(StorageError) as failure:
        with transaction(book):
            pytest.fail("opened a damaged private store")
    assert str(failure.value) == (
        "Could not save private entries. KITE did not call the model provider."
    )
    if damage == "orphan":
        assert not path.exists()


@pytest.mark.parametrize("field", ["classes='{}'", "classes='[1]'", "original=x'4142'"])
def test_damaged_private_row_stops_listing_all_sentences(book, terminal, field):
    write_private(book, [HEALTH, FAMILY])
    with closing(sqlite3.connect(sidecar_folder(book) / "private.sqlite3")) as db:
        db.execute(f"UPDATE sentences SET {field} WHERE rowid=2")
        db.commit()
    code, output, error = terminal("memory", "private", str(book))
    assert code == 1 and not output and "Could not read private entries" in error
    assert HEALTH.original not in error


@pytest.mark.anyio
async def test_agent_tools_never_read_private_sentences(
    book, owner, open_as, caplog, extraction_provider
):
    sdk = pytest.importorskip("mcp")
    write_private(book, [HEALTH])
    reader = open_as()
    original = sqlite3.connect
    reads = []

    def connect(path, *args, **kwargs):
        db = original(path, *args, **kwargs)
        if str(path).startswith((sidecar_folder(book) / "private.sqlite3").as_uri()):

            def authorize(action, table, column, *_):
                if action == sqlite3.SQLITE_READ and table == "sentences":
                    reads.append(column)
                return sqlite3.SQLITE_OK

            db.set_authorizer(authorize)
        return db

    with patch.object(sqlite3, "connect", side_effect=connect) as connections:
        owner.attach(book, "team", lambda _: None)
        (note,) = reader.overview()["notes"]
        arguments = {
            "overview": {},
            "recall": {"query": "noon"},
            "query": {"plan": {}},
            "history": {"note_id": note["id"]},
            "request_access": {"ids": [note["id"]], "reason": "Check the schedule."},
            "remember_conversation": {"messages": [{"role": "Alice", "content": "Meet at noon."}]},
            "remember": {"notes": [{"text": "Meeting at noon."}]},
            "forget": {"ids": [note["id"]]},
        }
        async with sdk.Client(create_server(reader), raise_exceptions=True) as client:
            for tool in (await client.list_tools()).tools:
                connections.reset_mock()
                result = await client.call_tool(tool.name, arguments[tool.name])
                if tool.name != "remember_conversation":
                    assert "private.sqlite3" not in str(connections.call_args_list)
                assert not result.is_error, result.content
                assert "dentist" not in result.model_dump_json()
        assert "dentist" not in caplog.text + str(read_receipts(reader))
        assert not reads


def test_private_batch_refuses_silently_skipped_rows(book):
    write_private(book, [HEALTH])
    with closing(sqlite3.connect(sidecar_folder(book) / "private.sqlite3")) as db:
        db.execute(
            "CREATE TRIGGER skip BEFORE INSERT ON sentences WHEN NEW.session_id='next' "
            "BEGIN SELECT RAISE(IGNORE); END"
        )
    with pytest.raises(StorageError, match="private entries"):
        write_private(book, [HEALTH, FAMILY])
    assert read_private(book) == [HEALTH]


def test_failed_private_publication_leaves_no_rows(book, monkeypatch):
    from memoket_kite.agent.storage import private

    place = private.place

    def failed(*args, **kwargs):
        place(*args, **kwargs)
        raise OSError("directory flush failed")

    monkeypatch.setattr(private, "place", failed)
    with pytest.raises(StorageError, match="private entries"):
        write_private(book, [HEALTH])
    assert not read_private(book)


def test_person_can_forget_private_sessions_and_block_agent_rewrites(
    terminal, book, owner, open_as, tmp_path
):
    from memoket_kite.agent.storage.maintenance.archive import read_export
    from memoket_kite.agent.storage.maintenance.recovery import export_memory

    write_private(book, [HEALTH, FAMILY])
    owner.remember([NoteInput("Ship today.")])
    assert HEALTH.original in terminal("memory", "private", str(book))[1]
    command = ("forget", "--private", str(book), HEALTH.session_id)
    assert terminal(*command, stdout=False)[0] == 1
    assert read_private(book) == [HEALTH, FAMILY]
    with pytest.raises(NoteError, match="interactive terminal"):
        open_as().forget_private(book, [HEALTH.session_id], reason="private")
    archive = tmp_path / "backup.tar.gz"
    export_memory(archive, owner.path, owner.home)
    _, files = read_export(archive)
    assert "private.sqlite3" not in files
    assert all(HEALTH.original.encode() not in data for data in files.values())
    code, output, error = terminal(*command)
    assert code == 0, error
    assert "forgot 1 private entry" in output
    assert read_private(book) == [FAMILY]
    assert HEALTH.original.encode() not in (sidecar_folder(book) / "private.sqlite3").read_bytes()
    events = read_receipts(owner)
    assert [(e["op"], e["private_sentences"]) for e in events[-2:]] == [
        ("private", 2),
        ("forget", 1),
    ]
    assert HEALTH.original not in str(events)
    refused = open_as().remember([NoteInput(HEALTH.original)])["refused"]
    assert refused[0]["code"] == "forgotten"
