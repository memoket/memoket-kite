"""Compare write validation against a full load using seeded mutations."""

from __future__ import annotations

import ast
import io
import os
import random
import re
import secrets
import shutil
import sqlite3
import xml.etree.ElementTree as ET
from collections import Counter
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

from memoket_kite import StorageError
from memoket_kite.agent import PERSON, AgentMemory, Caller, NoteInput
from memoket_kite.agent.access import grants, secret_names
from memoket_kite.agent.hosts.project import Project
from memoket_kite.agent.storage import database as sql
from memoket_kite.agent.storage import schema
from memoket_kite.agent.storage.accounts import index as access_index
from memoket_kite.agent.storage.accounts.rows import DamagedAccess
from memoket_kite.agent.storage.maintenance.health import check_memory
from memoket_kite.agent.storage.maintenance.recovery import (
    export_memory,
    import_memory,
    repair_memory,
)
from memoket_kite.agent.storage.notes import codebook, records, write_check
from memoket_kite.agent.storage.notes import edit as edits
from memoket_kite.agent.storage.notes import rows as note_rows
from memoket_kite.agent.storage.notes.edit import Edit
from memoket_kite.agent.storage.notes.records import Draft, Writer
from memoket_kite.agent.storage.store import MemoryFile
from memoket_kite.core import algebra, vocab
from memoket_kite.core.algebra import Store
from memoket_kite.governance.policy import PolicySource, policy_fingerprint

from .helpers import minute_clock, remember_id

CASES = int(os.environ.get("KITE_FUZZ_CASES", "400"))
SEED = int(os.environ.get("KITE_FUZZ_SEED", "20261216"))

COLUMNS = (
    "id kind text topics source scope project project_name by at origin speaker trust "
    "classes session_id session_date source_id"
).split()
OPTIONAL = {"source", "project", "project_name", "source_id"}
TOMBSTONE = ("id", "at", "by", "reason", "v", "digest", "prints", "source_digest", "source_prints")

# Sample character categories uniformly so rare XML boundaries get enough coverage.
KINDS = {
    "blank": ["", " ", "\t", "\n", "\r", "\r\n", "\u3000", "\x85", "\u2028", "\xa0"],
    "spaced": [" pad", "pad ", "two words", "tab\tinside", "\u3000pad", "line\nbreak"],
    "control": [f"c{chr(code)}c" for code in range(32)],
    "edge": [
        "\x7f",
        "\x80\x9f",
        "\ufdd0",
        "\ufffd",
        "\ufffe",
        "\uffff",
        "end\uffff",
        "\U0001fffe",
        "\U0010ffff",
        "nul\x00inside",
    ],
    "markup": ["<&>\"']]>", "&amp;#1;", "<?xml?>", "]]>"],
    "long": ["x" * 100_000, "y" * 100_000 + "\x01", "z " * 50_000],
    "date": ["2026-12-01", "2026-02-30", "2026-1-01", "٢٠٢٦-١٢-٠١", "2026-12-01 "],
    "id": ["notes", "release", "m20261201abcdefF1", "legacyL1", "legacyF1", "older"],
    "word": ["中文笔记", "Ünïcödé", "plain", "codex"],
}


def test_write_check_columns_match_the_selected_row():
    fields = [*COLUMNS, "valid_until", "superseded_by", "sources", "sensitive"]
    assert note_rows.ROW_FIELDS.split(", ") == fields
    assert note_rows.ROW_INDEX == {name: i for i, name in enumerate(fields)}
    assert [fields[i] for i in note_rows.CODEBOOK_TEXT] == [
        name for name in COLUMNS if name not in OPTIONAL
    ]
    assert [fields[i] for i in note_rows.NOTE_TEXT] == [
        name for name in COLUMNS[:13] if name not in OPTIONAL
    ]


def _text(rng: random.Random) -> str:
    return rng.choice(rng.choice(list(KINDS.values())))


# SQL literals also exercise malformed text and non-string storage classes.
RAW = [
    "CAST(X'EDA080' AS TEXT)",
    "CAST(X'FF' AS TEXT)",
    "CAST(X'C0AF' AS TEXT)",
    "X''",
    "X'00FF'",
    "CAST('text' AS BLOB)",
    "zeroblob(2)",
    "7",
    "7.5",
    "NULL",
]
DATES = ["2026-02-30", "2026-1-01", "20261201", "٢٠٢٦-١٢-٠١", "2026-12-01 ", "0000-01-01", ""]


def _raises(module, names: set[str]) -> dict[tuple[str, str, int], str]:
    """Index raise statements by function and line, including nested functions."""
    path = Path(module.__file__)
    source = path.read_text("utf-8")
    tree = ast.parse(source)
    found: dict[tuple[str, str, int], str] = {}

    def visit(node, owner):
        for child in ast.iter_child_nodes(node):
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                visit(child, owner or (child.name if child.name in names else None))
            elif isinstance(child, ast.Raise) and owner is not None:
                text = ast.get_source_segment(source, child)
                found[(path.name, owner, child.lineno)] = " ".join(text.split())
            else:
                visit(child, owner)

    visit(tree, None)
    return found


LOADER = {
    **_raises(
        algebra,
        {
            "load",
            "add_session_xml",
            "add_fact",
            "_merge_vocab",
            "_validate_references",
            "codebook_format",
        },
    ),
    **_raises(vocab, {"from_xml"}),
    ("ElementTree.py", "parse", 0): "the XML parser: not well-formed",
}


def _where(error: BaseException) -> tuple[str, str, int] | None:
    """Locate the loader rejection in the traceback."""
    site, tb = None, error.__traceback__
    while tb is not None:
        code = tb.tb_frame.f_code
        name = Path(code.co_filename).name
        if code.co_filename in (algebra.__file__, vocab.__file__):
            site = (name, code.co_name, tb.tb_lineno)
        elif name == "ElementTree.py" and isinstance(error, ET.ParseError):
            return ("ElementTree.py", "parse", 0)
        tb = tb.tb_next
    if site is None:
        return None
    # A nested function of from_xml is reported under it, as `_raises` lists it.
    for key in LOADER:
        if key[0] == site[0] and key[2] == site[2]:
            return key
    return site


UNREACHABLE = {
    "GovernedCodebookError": "the memory loads its codebook with allow_governed=True",
    "unreadable codebook format": "the generated root carries the governed marker",
    "written by a newer version": "the generated root carries the governed marker",
    "conflicting Topic id": "the generated codebook is one shard",
    "conflicting Entity id": "the generated codebook is one shard",
    "conflicting Topic alias": "the generated codebook is one shard",
    "conflicting Entity alias": "the generated codebook is one shard",
    "Instance id must be non-empty": "the generated codebook has no instances",
    "conflicting Instance id": "the generated codebook has no instances",
    "unknown Fact mention": "the generated codebook has no instances",
    "invalid merged vocabulary": "the memory loads without strict",
    "invalid event time": "the memory loads without strict",
    "unknown Topic": "the memory loads without strict",
    "unknown Entity": "the memory loads without strict",
    "invalid vocabulary": "the memory loads without strict",
    "must be normalized": "the memory loads without strict",
    "conflicting Unit id": "the codebook has one session per session id",
    "code must be non-empty": "topic codes and parents are words of a split, never empty",
    "alias text must": "the generated vocabulary has no aliases",
    "alias target must be non-empty": "the generated vocabulary has no aliases",
    "duplicate {label} alias": "the generated vocabulary has no aliases",
    "duplicate Topic code": "each topic code is generated once",
    "invalid Topic status": "every generated topic is canonical",
    "duplicate Entity code": "the generated vocabulary has no entities",
    "Entity relation type": "the generated vocabulary has no entities",
    "duplicate Entity relation": "the generated vocabulary has no entities",
}


def _unreachable(statement: str) -> str | None:
    return next((why for text, why in UNREACHABLE.items() if text in statement), None)


@pytest.fixture(scope="module")
def template(tmp_path_factory):
    """Seed a migrated memory with multiple authors, scopes, sources and tombstones."""
    root = tmp_path_factory.mktemp("write-check")
    if os.name == "nt":
        from memoket_kite._durable import private_directory

        private_directory(root)
    home, folder = root / "kite-home", root / "demo"
    folder.mkdir()
    project = Project(folder)
    legacy = root / "team" / "agents.xml"
    legacy.parent.mkdir()
    legacy.write_text(
        f"""<codebook id="agents" governed="kite-policy/0.1" format="1">
        <vocab><topic code="notes"/></vocab><timeline>
        <session id="legacy" date="2026-12-04" project="{project.id}" title="demo">
          <line id="legacyL1" who="codex">file:design.md</line>
          <line id="legacyL2" who="claude-code">file:release.md</line>
          <fact id="legacyF1" by="codex" origin="agent" speaker="agent" trust="user"
                src="legacyL1" topics="release beacon" at="2026-12-04T08:00:00Z">The beacon
                release ships on Thursdays.</fact>
          <fact id="legacyF2" by="claude-code" origin="agent" speaker="agent" trust="user"
                src="legacyL2" topics="release" at="2026-12-04T09:00:00Z">Release notes
                live in the wiki.</fact>
          <fact id="legacyF3" by="codex" origin="agent" speaker="agent" trust="user"
                at="2026-12-04T10:00:00Z">The harbor crane lifts containers.</fact>
        </session>
        <session id="older" date="2026-11-30">
          <fact id="olderF1" by="person" origin="user" speaker="user" trust="user"
                note="preference" scope="everywhere" at="2026-11-30T07:00:00Z">Keep commits
                small.</fact>
        </session></timeline></codebook>""",
        "utf-8",
    )
    start = datetime(2026, 12, 5, 8, 0, tzinfo=timezone.utc)
    clock = minute_clock(start)

    def memory(caller):
        return AgentMemory(
            legacy,
            caller=caller,
            project=project,
            home=home,
            clock=clock,
        )

    edits.secrets = SimpleNamespace(choice=random.Random(SEED).choice, token_hex=secrets.token_hex)
    try:
        return _build(memory, project, home)
    finally:
        edits.secrets = secrets


def _build(memory, project, home):
    codex = memory(Caller.agent("codex"))
    codex.overview()
    stored = codex.remember(
        [
            NoteInput("The gateway listens on port 7070.", topics=["release", "gateway"]),
            NoteInput("Deploys run from the CI pipeline.", source="file:ci.md"),
            NoteInput("Use the staging cluster for load tests.", kind="decision"),
            NoteInput("The lighthouse lamp turns at dusk.", source="chat", topics=["notes"]),
            NoteInput("Write the migration notes.", kind="todo", topics=["release"]),
        ]
    )["stored"]
    person = memory(PERSON)
    person.remember([NoteInput("Prefer short reviews.", kind="preference", scope="everywhere")])
    codex.forget([stored[2]["id"]])
    codex.remember([NoteInput("The gateway listens on 8080.", replaces=[stored[0]["id"]])])
    path = codex.path
    file = MemoryFile(path, home=home)
    grants.add(file, "codex", ["health"], project, datetime(2026, 12, 5, tzinfo=timezone.utc))
    entry = secret_names.SecretName(
        access_index.memory_id(path), "build", "missing", "2026-12-05T08:00:00Z"
    )
    secret_names.save(file, [entry])
    with closing(sqlite3.connect(path, isolation_level=None)) as db:
        assert db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall() == [(0, 0, 0)]
        assert db.execute("SELECT count(*) FROM tombstones").fetchone() == (2,)
    policy, errors = PolicySource(home).current()
    assert not errors
    return SimpleNamespace(path=path, home=home, project=project, policy=policy)


def _relaxed(path: Path, column: str, statement: str, arguments=()) -> None:
    """Temporarily relax a column to write values that violate the schema."""
    with closing(sqlite3.connect(path, isolation_level=None)) as db:
        (schema,) = db.execute("SELECT sql FROM sqlite_master WHERE name='notes'").fetchone()
    loose = re.sub(rf"\b{column} TEXT( UNIQUE)?( NOT NULL)?", rf"{column}\1", schema)
    for sql_text in (loose, None, schema):
        with closing(sqlite3.connect(path, isolation_level=None)) as db:
            if sql_text is None:
                db.execute(statement, arguments)
                continue
            db.execute("PRAGMA writable_schema=ON")
            db.execute("UPDATE sqlite_master SET sql=? WHERE name='notes'", (sql_text,))


def _value(rng: random.Random) -> tuple[str, tuple]:
    """An SQL expression and its arguments: a bound string or a value only SQL makes."""
    if rng.random() < 0.3:
        return rng.choice(RAW), ()
    return "?", (_text(rng),)


def _positions(db) -> list[int]:
    return [row[0] for row in db.execute("SELECT position FROM notes ORDER BY position")]


def mutate(path: Path, rng: random.Random) -> str:
    """Apply and describe a mutation outside the public API."""
    with closing(sqlite3.connect(path, isolation_level=None)) as db:
        positions = _positions(db)
        row = rng.choice(positions) if positions else None
        kind = rng.choice(
            [
                "set",
                "set",
                "set",
                "set",
                "copy",
                "blank",
                "pad session",
                "source",
                "date",
                "tombstone",
                "grants",
                "secret_names",
                "meta",
                "project",
                "delete",
                "reorder",
                "superseded",
                "schema",
                "rebuild",
                "damage",
            ]
        )
        if row is None and kind not in ("tombstone", "meta", "project", "schema", "damage"):
            kind = "meta"
        if kind == "set":
            column = rng.choice([*COLUMNS, "superseded_by"])
            expression, arguments = _value(rng)
            statement = f"UPDATE notes SET {column}={expression} WHERE position={row}"
            if expression in ("7", "7.5", "NULL") and column not in (*OPTIONAL, "superseded_by"):
                _relaxed(path, column, statement, arguments)
            else:
                db.execute(statement, arguments)
            return f"set {column} of {row} to {expression} {arguments!r:.40}"
        if kind == "copy":
            column = rng.choice(["session_id", "source_id", "id", "session_date", "source"])
            other = rng.choice(positions)
            db.execute(
                f"UPDATE notes SET {column}=(SELECT {column} FROM notes WHERE position=?) "
                "WHERE position=?",
                (other, row),
            )
            return f"copy {column} of {other} to {row}"
        if kind == "blank":
            column = rng.choice(["id", "session_id", "source_id", "topics", "by"])
            value = rng.choice(KINDS["blank"])
            db.execute(f"UPDATE notes SET {column}=? WHERE position=?", (value, row))
            return f"blank {column} of {row}: {value!r}"
        if kind == "pad session":
            pairs = db.execute(
                """SELECT a.position, b.session_id FROM notes a JOIN notes b
                   ON a.position <> b.position AND a.topics <> '' AND b.topics = a.topics"""
            ).fetchall()
            if not pairs:
                return "pad session: no pair"
            position, session = rng.choice(pairs)
            padded = rng.choice([f" {session}", f"{session} ", f"{session}\u3000", f"\t{session}"])
            db.execute("UPDATE notes SET session_id=? WHERE position=?", (padded, position))
            return f"pad session of {position}"
        if kind == "source":
            change = rng.choice(
                [
                    "UPDATE notes SET source='a source' WHERE position=?",
                    "UPDATE notes SET source=NULL WHERE position=?",
                    "UPDATE notes SET source_id=NULL WHERE position=?",
                    "UPDATE notes SET source_id='nowhere' WHERE position=?",
                    "UPDATE notes SET source_id='two words' WHERE position=?",
                    "UPDATE notes SET source_id=' legacyL1' WHERE position=?",
                    "UPDATE notes SET source_id='legacyL1', source='x' WHERE position=?",
                ]
            )
            db.execute(change, (row,))
            return f"source: {change} {row}"
        if kind == "date":
            day = rng.choice(DATES)
            db.execute("UPDATE notes SET session_date=? WHERE position=?", (day, row))
            return f"date of {row} to {day!r}"
        if kind == "tombstone":
            change = rng.choice(["live id", "empty id", "set", "delete", "raw id", "insert"])
            if change == "live id":
                db.execute(
                    "INSERT OR IGNORE INTO tombstones (id, v) SELECT id, '1' FROM notes "
                    "WHERE position=?",
                    (rng.choice(positions or [0]),),
                )
            elif change == "empty id":
                db.execute("INSERT OR IGNORE INTO tombstones (id, v) VALUES ('', '1')")
            elif change == "raw id":
                expression, arguments = _value(rng)
                if expression != "NULL":
                    db.execute(f"UPDATE tombstones SET id={expression} WHERE rowid=1", arguments)
            elif change == "set":
                column = rng.choice(TOMBSTONE[1:])
                expression, arguments = _value(rng)
                db.execute(f"UPDATE tombstones SET {column}={expression}", arguments)
            elif change == "insert":
                db.execute(
                    "INSERT OR IGNORE INTO tombstones (id, at, by, reason, v) "
                    "VALUES (?, ?, ?, ?, ?)",
                    tuple(_text(rng) for _ in range(5)),
                )
            else:
                db.execute("DELETE FROM tombstones")
            return f"tombstone {change}"
        if kind in ("grants", "secret_names"):
            column = rng.choice([row[1] for row in db.execute(f"PRAGMA table_info({kind})")])
            expression, arguments = _value(rng)
            db.execute(f"UPDATE {kind} SET {column}={expression}", arguments)
            return f"set {kind}.{column} to {expression} {arguments!r:.40}"
        if kind == "meta":
            key = rng.choice(["format", "governed", "memory_id", "salt_key", "policy_fingerprint"])
            if rng.random() < 0.3:
                db.execute("DELETE FROM meta WHERE key=?", (key,))
                return f"delete meta {key}"
            expression, arguments = rng.choice(
                [
                    ("?", ("2",)),
                    ("?", ("x",)),
                    ("?", ("",)),
                    ("?", ("kite-policy/0.2",)),
                    ("?", ("01",)),
                    _value(rng),
                ]
            )
            db.execute(f"UPDATE meta SET value={expression} WHERE key=?", (*arguments, key))
            return f"meta {key} to {expression} {arguments!r:.30}"
        if kind == "project":
            db.execute("DELETE FROM projects")
            return "delete every project"
        if kind == "delete":
            db.execute("DELETE FROM notes WHERE position=?", (row,))
            return f"delete note {row}"
        if kind == "reorder":
            db.execute("UPDATE notes SET position=position+1000 WHERE position=?", (row,))
            return f"move note {row} last"
        if kind == "superseded":
            value = rng.choice(
                [None, "nowhere", *(r[0] for r in db.execute("SELECT id FROM notes"))]
            )
            db.execute("UPDATE notes SET superseded_by=? WHERE position=?", (value, row))
            return f"superseded_by of {row}"
        if kind == "schema":
            statement = rng.choice(
                [
                    "CREATE TRIGGER spoil AFTER INSERT ON notes BEGIN UPDATE notes "
                    "SET text=text||char(1) WHERE position=(SELECT min(position) FROM notes); END",
                    "CREATE TRIGGER harmless AFTER INSERT ON notes BEGIN SELECT 1; END",
                    "CREATE INDEX extra ON notes(text)",
                    "ANALYZE",
                ]
            )
            db.execute(statement)
            return f"schema: {statement[:40]}"
        if kind == "rebuild":
            (schema,) = db.execute("SELECT sql FROM sqlite_master WHERE name='notes'").fetchone()
            db.execute("BEGIN")
            db.execute(schema.replace("notes (", "rebuilt (", 1).replace(" UNIQUE", ""))
            db.execute("INSERT INTO rebuilt SELECT * FROM notes")
            db.execute("DROP TABLE notes")
            db.execute("ALTER TABLE rebuilt RENAME TO notes")
            db.execute("CREATE INDEX notes_project ON notes(project)")
            db.execute("CREATE INDEX notes_session ON notes(session_id)")
            if len(positions) > 1:
                first, second = rng.sample(positions, 2)
                db.execute(
                    "UPDATE notes SET id=(SELECT id FROM notes WHERE position=?) WHERE position=?",
                    (first, second),
                )
            db.execute("COMMIT")
            return "rebuild without UNIQUE"
        values = [r[0] for r in db.execute("SELECT text FROM notes") if isinstance(r[0], str)]
        assert db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall() == [(0, 0, 0)]
    if not values:
        return "damage: no text"
    word = rng.choice(values).encode("utf-8")
    data = bytearray(path.read_bytes())
    at = data.find(word)
    if at < 0 or len(word) < 3:
        return "damage: text not found"
    offset = at + rng.randrange(len(word) - 2)
    patch = rng.choice([b"\x01", b"\x0b", b"\x1f", b"\xff", b"\x00", b"\xef\xbf\xbe"])
    data[offset : offset + len(patch)] = patch
    path.write_bytes(bytes(data))
    return f"damage {patch!r}"


def _maybe(rng: random.Random, clean: str, chance: float = 0.15) -> str:
    return _text(rng) if rng.random() < chance else clean


def change(edit: Edit, db, rng: random.Random, project: Project) -> list[str]:
    """Add, forget or move notes through the edit, with values KITE would not let in."""
    done = []
    for number in range(rng.choice([0, 1, 1, 1, 2, 3])):
        try:
            draft = Draft(
                kind=_maybe(rng, rng.choice(["fact", "decision", "todo", "preference", "lesson"])),
                text=_maybe(rng, f"A fresh note {number} about the beacon."),
                topics=tuple(_maybe(rng, word) for word in rng.choice([(), ("release",), ("a",)])),
                source=rng.choice([None, "file:new.md", _maybe(rng, "chat", 0.5)]),
                scope=_maybe(rng, rng.choice(["project", "everywhere"])),
                classes=frozenset(_maybe(rng, word) for word in rng.choice([(), ("secret",)])),
            )
            writer = Writer(
                by=_maybe(rng, "codex"),
                origin=_maybe(rng, "agent"),
                speaker=_maybe(rng, "agent"),
                trust=_maybe(rng, "user"),
            )
            target = rng.choice(
                [None, project, SimpleNamespace(id=_maybe(rng, "p1", 0.5), name=_text(rng))]
            )
            at = _maybe(rng, "2026-12-16T08:00:00Z", 0.1)
            edit.add(draft, writer=writer, project=target, at=at)
            done.append("add")
        except (sqlite3.Error, ValueError, StorageError) as error:
            done.append(f"add refused: {type(error).__name__}")
    with closing(db.cursor()) as reader:
        reader.row_factory = None
        hosts = reader.execute("SELECT session_id, session_date, source_id FROM notes").fetchall()
    if hosts and rng.random() < 0.15:
        # Allow session and citation collisions that the public API prevents.
        session, day, line = rng.choice(hosts)
        note = records.Note(
            f"joined{rng.randrange(10**6)}",
            "fact",
            _maybe(rng, "A note that joins a session."),
            ("release",),
            rng.choice([None, "file:joined.md"]),
            "project",
            None,
            None,
            "codex",
            "2026-12-16T09:00:00Z",
            "agent",
            "agent",
            "user",
        )
        cited = rng.choice([f"{session}J1", line or "free", _text(rng)])
        try:
            edit._added.append(edits._insert(db, note, "", session, day, cited))
            edit.changed = True
            done.append("join a session")
        except (sqlite3.Error, ValueError) as error:
            done.append(f"join refused: {type(error).__name__}")
    notes = list(edit.snapshot.notes)
    if notes and rng.random() < 0.3:
        gone = rng.sample(notes, rng.choice([1, min(2, len(notes))]))
        try:
            edit.forget(gone, by="codex", at="2026-12-16T08:00:00Z", reason="wrong")
            done.append("forget")
        except (sqlite3.Error, ValueError, StorageError) as error:
            done.append(f"forget refused: {type(error).__name__}")
    if notes and rng.random() < 0.1:
        edit.rebind(rng.sample(notes, 1), project)
        done.append("move")
    return done


def _outcome(call):
    """Return the exception type and message on failure."""
    try:
        call()
    except Exception as error:
        return type(error).__name__, str(error)
    return None


class Tally:
    def __init__(self) -> None:
        self.counts: Counter[str] = Counter()
        self.reached: Counter[tuple[str, str, int]] = Counter()
        self.kite: Counter[str] = Counter()
        self.before: Counter[str] = Counter()
        self.missed: Counter[str] = Counter()


def _generated(db, path) -> bytes:
    root = note_rows.render_codebook(db, path)
    root.set("format", "1")
    return ET.tostring(root, encoding="utf-8", xml_declaration=True)


def _reference(db, path):
    """The full write check, independent of both _validate and sql.integrity."""
    intact = False
    try:
        if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
            raise sql.DamagedMemory(f"the memory file {path} failed SQLite integrity checks")
        if db.execute("PRAGMA foreign_key_check").fetchall():
            raise sql.DamagedMemory(f"the memory file {path} has a broken reference")
        intact = True
        codebook.check_tree(note_rows.render_codebook(db, path), path)
    except DamagedAccess as error:
        return intact, ("DamagedAccess", str(error))
    except sql.DamagedMemory as error:
        return intact, (
            "DamagedMemory",
            f"could not write the memory file {path} ({error}); the previous file is unchanged",
        )
    except Exception as error:
        return intact, (type(error).__name__, str(error))
    return intact, None


class Probe(MemoryFile):
    """Compare the actual validation inside the transaction, then let the write finish."""

    tally: Tally
    case: str

    checked = False
    refused = False

    def _validate(self, db, rows=None, added=()):
        assert db.in_transaction, self.case
        self.checked = True
        self.compare(db, rows, added, "at commit")

    def compare(self, db, rows, added, when: str) -> None:
        """Compare incremental and full validation on the same transaction."""
        tally, path = self.tally, self.path
        fast = rows is not None and rows.loadable_after(db, path, added)
        expected, observed = [], []
        failure = None
        db.set_trace_callback(expected.append)
        try:
            intact, whole = _reference(db, path)
            db.set_trace_callback(observed.append)
            try:
                super()._validate(db, rows, added)
            except Exception as error:
                failure = error
        finally:
            db.set_trace_callback(None)
        # Both PRAGMAs must run first. If either fails, the write must stop there.
        if intact:
            assert observed[:2] == expected[:2], (self.case, observed[:2], expected[:2])
        else:
            assert observed == expected, (self.case, observed, expected)
        written = None if failure is None else (type(failure).__name__, str(failure))
        data: list[bytes] = []
        generated = _outcome(lambda: data.append(_generated(db, path)))
        loaded = generated
        if generated is None:
            try:
                Store.load([io.BytesIO(data[0])], allow_governed=True)
            except (ET.ParseError, ValueError) as error:
                loaded = type(error).__name__, str(error)
                tally.reached[_where(error)] += 1
        if whole is not None:
            tally.kite[_short(whole[1])] += 1
        # The shortcut alone cannot establish database integrity.
        if fast:
            assert loaded is None, (self.case, loaded)
            assert whole is None or not intact, (self.case, whole)
        assert written == whole, (self.case, written, whole)
        state = "intact" if intact else "damaged"
        verdict = "accepts" if fast else "loads all"
        outcome = "refuses" if whole else "accepts"
        tally.counts[f"{when}: {state}, check {verdict}, whole load {outcome}"] += 1
        if intact and not fast and whole is None:
            tally.missed[_why_whole(db, rows)] += 1
        if when == "at commit" and failure is not None:
            self.refused = True
            raise failure


def _why_whole(db, rows) -> str:
    """Explain why a valid database needed a full load."""
    if rows is None:
        return "a full check was required or the edit had no usable row information"
    if not rows.loadable:
        return "a note read at the start falls under a rule stricter than the loader"
    if not schema.kite_schema(db):
        return "the schema is not the one KITE makes"
    return "an added note falls under a stricter rule or shares an id"


def run_case(template, number: int, folder: Path, tally: Tally) -> None:
    rng = random.Random(SEED * 1_000_003 + number)
    case = folder / f"case-{number}"
    case.mkdir()
    path = case / "agents.sqlite3"
    shutil.copyfile(template.path, path)
    path.chmod(0o600)
    steps = []
    for _ in range(rng.choice([0, 1, 1, 1, 2, 2, 3])):
        try:
            steps.append(mutate(path, rng))
        except sqlite3.Error as error:
            steps.append(f"refused by SQLite: {error}"[:60])
    label = f"case {number} (seed {SEED}): {steps}"
    probe = Probe(path, home=template.home)
    probe.sidecar.prepare()
    probe.tally, probe.case = tally, label
    edits.secrets = SimpleNamespace(choice=rng.choice, token_hex=secrets.token_hex)
    try:
        with sql.connection(path, write=True) as db:
            root = note_rows.read_header(db, path)
            before = _outcome(lambda: note_rows.read_snapshot(db, root))
            snapshot: list = []
            after = _outcome(lambda: snapshot.append(write_check.read_edit(db, root)[0]))
            assert after == before, (label, after, before)
            if after is None:
                assert snapshot[0] == note_rows.read_snapshot(db, root), label
            edit = Edit(
                db, root, b"s" * 32, probe, None, policy_fingerprint(template.policy), _owned=True
            )
            steps += change(edit, db, rng, template.project)
            probe.case = f"case {number} (seed {SEED}): {steps}"
            probe.compare(db, edit._rows, edit._added, "after the edit")
            committed = edit.commit()
            assert committed == probe.checked, probe.case
            if committed:
                assert not db.in_transaction and not probe.refused, probe.case
    except StorageError as error:
        assert not probe.checked or probe.refused, (probe.case, error)
        if not probe.checked:
            tally.counts["refused before the check"] += 1
            tally.before[_short(str(error))] += 1
    else:
        if committed:
            versions = probe.sidecar.versions()
            assert versions, probe.case
            for file in [path, *versions]:
                with sql.connection(file, snapshot=file != path) as reopened:
                    assert _reference(reopened, file) == (True, None), (probe.case, file)
            tally.counts["committed and reopened with snapshots"] += 1
        else:
            tally.counts["nothing to commit"] += 1
    finally:
        edits.secrets = secrets
    shutil.rmtree(case)


def _short(message: str) -> str:
    """Group similar failures by ignoring paths and truncating messages."""
    return re.sub(r"(/[^\s();:,']+)+", "<path>", message)[:110]


@pytest.mark.usefixtures("private_parent")
def test_write_validation_matches_full_load(template, tmp_path, capsys):
    tally = Tally()
    for number in range(CASES):
        run_case(template, number, tmp_path, tally)
    reachable = {site: text for site, text in LOADER.items() if _unreachable(text) is None}
    missing = sorted(set(reachable) - set(tally.reached))
    if os.environ.get("KITE_FUZZ_VERBOSE"):
        with capsys.disabled():
            print(f"\nwrite check fuzz: {CASES} cases from seed {SEED}")
            for name, count in sorted(tally.counts.items()):
                print(f"  {count:6d}  {name}")
            print("  loader refusals reached:")
            for site, text in sorted(LOADER.items(), key=lambda item: item[0][2]):
                why = _unreachable(text)
                mark = tally.reached.get(site, 0)
                print(
                    f"    {mark:6d}  {site[1]}:{site[2]}  {text[:70]}"
                    + (f"  [{why}]" if why else "")
                )
            print("  whole loads the check left to the loader, by reason:")
            for why, count in tally.missed.most_common():
                print(f"    {count:6d}  {why}")
            print("  refusals of the whole load:")
            for why, count in tally.kite.most_common():
                print(f"    {count:6d}  {why}")
            print("  refusals before the check:")
            for why, count in tally.before.most_common():
                print(f"    {count:6d}  {why}")
    assert not missing, [LOADER[site] for site in missing]
    assert None not in tally.reached
    accepted = sum(count for name, count in tally.counts.items() if "check accepts" in name)
    assert accepted >= CASES // 5
    assert tally.counts["committed and reopened with snapshots"] > 0


def _carried(text: str) -> bool:
    """Round-trip a value through XML as an attribute and as text."""
    element = ET.Element("fact", note=text)
    element.text = text
    try:
        ET.fromstring(ET.tostring(element, encoding="utf-8"))
    except (ET.ParseError, UnicodeEncodeError):
        return False
    return True


def test_character_check_matches_xml_parser():
    planes = [
        code for code in range(0x10000, 0x110000) if code % 4093 == 0 or code & 0xFFFE == 0xFFFE
    ]
    for code in [*range(0x10000), *planes, 0x10FFFF]:
        assert write_check._xml_characters(chr(code)) == _carried(chr(code)), hex(code)
    assert write_check._xml_characters("plain words and 中文") and not write_check._xml_characters(
        "a\ud800b"
    )


def _database_ids(db):
    return (
        {row[0] for row in db.execute("SELECT id FROM notes")},
        {row[0] for row in db.execute("SELECT id FROM tombstones")},
    )


@pytest.mark.usefixtures("private_parent")
def test_only_incremental_writes_can_skip_full_validation(tmp_path, home, demo, monkeypatch):
    loads, validations = [], []
    original_load = Store.load
    original_validate = MemoryFile._validate

    def load(paths, **options):
        assert options["allow_governed"] is True
        result = original_load(paths, **options)
        root = ET.fromstring(paths[0].getvalue())
        loads.append(
            (
                {f.attrib["id"] for f in root.iter("fact")},
                {g.attrib["id"] for g in root.iter("gone")},
            )
        )
        return result

    def validate(self, db, *args, **kwargs):
        start = len(loads)
        original_validate(self, db, *args, **kwargs)
        assert db.in_transaction
        validations.append((self.path, _database_ids(db), loads[start:]))

    def committed(path, added=None):
        ((destination, ids, checked),) = validations
        validations.clear()
        assert destination == path
        with closing(sqlite3.connect(path, isolation_level=None)) as db:
            assert _database_ids(db) == ids
        assert checked == [ids if added is None else (added, ids[1])]
        return ids

    monkeypatch.setattr(Store, "load", staticmethod(load))
    monkeypatch.setattr(MemoryFile, "_validate", validate)

    legacy = tmp_path / "team" / "agents.xml"
    legacy.parent.mkdir()
    sessions = "".join(
        f'<session id="s{number}" date="2026-12-01" project="{demo.id}" title="demo">'
        f'<fact id="s{number}F1" by="codex" origin="agent" speaker="agent" trust="user" '
        f'at="2026-12-01T08:00:00Z">Moved note {number} about the harbor.</fact></session>'
        for number in range(3)
    )
    legacy.write_text(
        '<codebook id="agents" governed="kite-policy/0.1" format="1"><vocab>'
        f'<topic code="notes"/></vocab><timeline>{sessions}</timeline></codebook>',
        "utf-8",
    )
    memory = AgentMemory(legacy, caller=Caller.agent("codex"), project=demo, home=home)
    memory.overview()
    path = memory.path
    assert committed(path) == ({"s0F1", "s1F1", "s2F1"}, set())

    (note,) = memory.remember([NoteInput("A fourth note about the harbor.")])["stored"]
    committed(path, added={note["id"]})
    memory.forget([note["id"]])
    committed(path, added=set())
    fifth = NoteInput("A fifth note about the harbor.", source="file:harbor.md")
    (new,) = memory.remember([fifth])["stored"]
    exported = committed(path, added={new["id"]})
    assert exported == ({"s0F1", "s1F1", "s2F1", new["id"]}, {note["id"]})

    archive = tmp_path / "memory.tar.gz"
    loads.clear()
    export_memory(archive, path)
    assert loads == [exported]
    loads.clear()
    assert not check_memory(path)["problems"]
    assert loads == [exported]
    loads.clear()
    assert repair_memory(path)["state"] == "whole"
    assert loads == [exported]

    other = tmp_path / "other.sqlite3"
    import_memory(archive, other)
    assert committed(other) == exported
    (extra,) = memory.remember([NoteInput("Another note after the export.")])["stored"]
    committed(path, added={extra["id"]})
    replaced = import_memory(archive, path, replace=True)
    assert "kept" in replaced and not replaced.get("unchanged")
    assert committed(path) == exported
    loads.clear()
    assert import_memory(archive, path, replace=True)["unchanged"]
    assert exported in loads and not validations

    with closing(sqlite3.connect(path, isolation_level=None)) as db:
        db.execute("UPDATE notes SET session_date='2026-02-31'")
    loads.clear()
    assert repair_memory(path)["state"] == "restored"
    assert loads == [exported]
    with closing(sqlite3.connect(path, isolation_level=None)) as db:
        assert _database_ids(db) == exported

    moved = Project(tmp_path / "moved")
    mover = AgentMemory(legacy, caller=PERSON, project=moved, home=home)
    assert set(mover.move_project(demo.id)["moved"]) == exported[0]
    assert committed(path) == exported


def test_revision_columns_match_full_validation(memory_file, home, demo):
    def memory(name):
        return AgentMemory(memory_file, caller=Caller.agent(name), project=demo, home=home)

    first = memory("codex")
    old = remember_id(first, "Ships depart at dawn.")
    new = remember_id(first, "Ships depart at noon.", supersedes=[old], valid_until="2099-12-31")
    remember_id(memory("cursor"), "Ships depart at noon.", source="file:ports.md")
    probe = Probe(memory_file, home=home)
    probe.tally = Tally()
    rng = random.Random(SEED)
    mutations = [
        ("notes", "valid_until", "id", new, ["2028-02-29", "2025-02-29", None]),
        ("notes", "sources", "id", new, ["[]", "[null]", "{}", "null", None]),
        ("notes", "superseded_by", "id", old, [None, old, new, "gone"]),
        ("history", "note_id", "note_id", old, [new, old, "gone"]),
        ("history", "at", "note_id", old, ["2026-08-01T00:00:00Z", "2026-07-32T00:00:00Z"]),
        ("history", "by", "note_id", old, ["cursor", "not a name", None]),
        ("history", "action", "note_id", old, ["supersede", "other"]),
    ]
    for table, column, key, value, samples in mutations:
        for expression, args in [
            *(("?", (text,)) for text in samples),
            *(_value(rng) for _ in range(15)),
        ]:
            probe.case = f"{table}.{column} = {expression} {args!r:.32}"
            with sql.connection(memory_file, write=True) as db:
                try:
                    db.execute(
                        f"UPDATE {table} SET {column}={expression} WHERE {key}=?", (*args, value)
                    )
                except sqlite3.IntegrityError:
                    continue
                probe.compare(db, None, (), "after mutation")
                root = note_rows.read_header(db, memory_file)
                read = _outcome(lambda: note_rows.read_snapshot(db, root))
                edit = _outcome(lambda: write_check.read_edit(db, root))
                assert read == edit, (probe.case, read, edit)
                if read:
                    assert _reference(db, memory_file)[1] is not None
                    continue
                change = Edit(db, root, b"x" * 32, probe, None, None, _owned=True)
                change.add(
                    Draft(
                        "fact",
                        "Tide tables.",
                        (),
                        None,
                        "project",
                        frozenset(),
                        valid_until=rng.choice(["2099-01-01", None, "malformed"]),
                    ),
                    writer=Caller.agent("codex").writer,
                    project=demo,
                    at="2026-12-14T00:00:00Z",
                )
                probe.compare(db, change._rows, change._added, "after insert")
    assert any("check accepts" in name for name in probe.tally.counts)
    assert any("whole load refuses" in name for name in probe.tally.counts)
