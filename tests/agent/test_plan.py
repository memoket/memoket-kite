"""Agent-written plans over the same read view as recall."""

from __future__ import annotations

import pytest

from memoket_kite.agent import NoteError, NoteInput
from memoket_kite.agent.access.reader import SessionScopes
from memoket_kite.agent.operations.recall import PAYLOAD_LIMIT, as_json
from memoket_kite.agent.storage.receipts import usage
from tests.conftest import FIXTURE_CORPUS

from .helpers import note_ids, read_receipts, remember_id, stored_ids, write_book
from .sqlite_helpers import write_legacy


@pytest.fixture
def garden(tmp_path, open_as, owner):
    example = FIXTURE_CORPUS / "codebooks" / "locomo" / "synth-conv.xml"
    path = tmp_path / "garden.xml"
    source = example.read_text(encoding="utf-8").replace('t="2023-05-01"', 't="2022-11"')
    path.write_text(source, encoding="utf-8")
    owner.attach(path, "meetings", lambda preview: None)
    remember_id(owner, "My dentist appointment is on Monday.", topics=["calendar"])
    agent = open_as()
    remember_id(
        agent, "Plant basil on the balcony.", kind="todo", topics=["balcony", "home_garden"]
    )
    remember_id(agent, "Use a larger pot.", topics=["pots"])
    return agent


def test_query_filters_combine(garden):
    where = {
        "part": ["notes", "meetings"],
        "kind": ["fact", "decision"],
        "topics": ["home_garden", "pots"],
        "by": ["meetings"],
        "time": ["2021", "2022-11"],
        "units": ["synth-conv-S1"],
        "who": ["ada"],
        "entities": ["basil"],
        "grep": "PLANTED",
        "grep_all": ["garden$", "synth-conv-S1"],
        "words": "basil",
    }
    (note,) = garden.query({"where": where})["notes"]
    assert note["by"] == "meetings" and note["at"].startswith("2023-05-01")
    assert note_ids(garden.query({"where": {"time": ["2022"]}})) == [note["id"]]
    for field, value in (
        ("part", ["notes"]),
        ("kind", ["todo"]),
        ("classes", ["health"]),
        ("by", ["codex"]),
        ("time", ["2023-05-01"]),
        ("units", ["other-unit"]),
        ("topics", ["home"]),
        ("entities", ["thyme"]),
        ("who", ["bo"]),
        ("grep", "well"),
        ("grep_all", ["garden", "thyme"]),
        ("words", "thyme"),
    ):
        assert garden.query({"where": where | {field: value}})["matched"] == 0, field
    assert garden.query({"where": {"part": ["notes"], "time": ["2026-12-05"]}})["matched"] == 3


def test_query_selects_count_and_lists(garden):
    assert garden.query({"select": "count"}) == {"count": 4, "shared": 3, "summarized": 1}
    assert garden.query({"select": "topics"})["values"] == [
        {"value": "home_garden", "count": 2},
        {"value": "balcony", "count": 1},
        {"value": "pots", "count": 1},
    ]
    assert garden.query({"select": "units"})["values"] == [
        {"value": "synth-conv-S1", "date": "2023-05-01", "count": 1}
    ]
    for select, value in (("who", "ada"), ("entities", "basil"), ("classes", "health")):
        assert garden.query({"select": select})["values"] == [{"value": value, "count": 1}]
    assert garden.query({"where": {"words": "basil"}, "select": "topics"})["values"] == [
        {"value": "home_garden", "count": 2},
        {"value": "balcony", "count": 1},
    ]


def test_query_reads_only_needed_attached_metadata(garden, monkeypatch):
    looked_up = []
    metadata = garden._attached.metadata

    def lookup(key):
        looked_up.append(key)
        return metadata(key)

    monkeypatch.setattr(garden._attached, "metadata", lookup)
    for select in ("notes", "count", "classes", "topics"):
        garden.query({"select": select, "where": {"words": "basil"}})
    assert not looked_up
    where = {"time": ["2022"], "who": ["ada"]}
    assert garden.query({"select": "units", "where": where})["values"]
    assert len(looked_up) == 1


def test_query_released_labels_are_searchable(garden):
    plan = {"where": {"classes": ["health"], "words": "health"}}
    held = garden.query(plan)
    assert held["held"]["count"] == 1 and held["notes"][0]["held"] == "ask"
    once = SessionScopes()
    garden.answer_access(garden.access_request(note_ids(held)), "once", once=once)
    released = garden.query(plan, once=once)
    assert note_ids(released) == note_ids(held)
    assert released["notes"][0]["rule"] == "kite.read.once"
    assert garden.query({"select": "classes"}, once=once)["values"] == [
        {"value": "health", "count": 1}
    ]
    assert "held" in garden.query(plan)


def test_cross_project_queries_record_usage_only_for_returned_notes(open_as, other):
    memory = open_as()
    note_id = remember_id(open_as(project=other), "Try the red switch.", topics=["control"])
    assert memory.query({})["matched"] == 0
    assert memory.query({"select": "count", "all_projects": True})["count"] == 1
    assert not usage(read_receipts(memory)[-1:])[0]
    assert note_ids(memory.query({"all_projects": True})) == [note_id]
    final = read_receipts(memory)[-1]
    assert final["op"] == "query" and note_ids(final) == [note_id]
    assert usage([final])[0] == {note_id: final["at"]}


def test_date_sorts_break_ties_by_commit_order_and_limit_preserves_matched(open_as):
    memory = open_as()
    earlier = remember_id(memory, "Beacon responds to pings.")
    batch = memory.remember([NoteInput("Beacon beacon beacon."), NoteInput("Watch the beacon.")])
    first, second = stored_ids(batch)
    assert note_ids(memory.query({})) == [second, first, earlier]
    words = {"where": {"words": "beacon"}}
    ranked = note_ids(memory.recall("beacon"))
    assert note_ids(memory.query(words)) == ranked and ranked[0] == first
    assert note_ids(memory.query(words | {"sort": "oldest"})) == [earlier, first, second]
    newest = memory.query(words | {"sort": "newest", "limit": 1})
    assert newest["matched"] == 3 and note_ids(newest) == [second]
    assert "omitted" not in newest


@pytest.mark.parametrize("prefix", ["t", "香" * 50])
def test_vocabulary_counts_values_omitted_by_count_or_byte_limits(open_as, prefix):
    memory = open_as()
    notes = [
        NoteInput(f"Plant number {n}.", topics=[f"{prefix}{i:03}" for i in range(n, n + 8)])
        for n in range(0, 208, 8)
    ]
    for batch in (notes[:20], notes[20:]):
        assert len(memory.remember(batch)["stored"]) == len(batch)
    result = memory.query({"select": "topics"})
    size = len(result["values"])
    if prefix == "t":
        assert size == 200
    else:
        assert 0 < size < 200
    assert size + result["omitted"] == 208
    assert len(as_json(result).encode()) <= PAYLOAD_LIMIT


def test_query_note_budget_receipts_only_returned_rows(open_as):
    memory = open_as()
    memory.remember([NoteInput(f"Entry {i} " + "香" * 1900) for i in range(6)])
    result = memory.query({"limit": 5})
    assert 0 < len(result["notes"]) < 5 < result["matched"] == 6
    assert result["omitted"] == 5 - len(result["notes"])
    assert len(as_json(result).encode()) <= PAYLOAD_LIMIT
    assert note_ids(read_receipts(memory)[-1]) == note_ids(result)


@pytest.mark.parametrize(
    "plan,field",
    [
        (None, "plan"),
        ({"hidden_key": True}, "plan"),
        ({"select": "hidden_key"}, "select"),
        ({"sort": "hidden_key"}, "sort"),
        ({"limit": True}, "limit"),
        ({"limit": 51}, "limit"),
        ({"all_projects": 1}, "all_projects"),
        ({"where": []}, "where"),
        ({"where": {"hidden_key": []}}, "where"),
        ({"where": {"time": []}}, "time"),
        ({"where": {"time": ["2023-02-29"]}}, "time"),
        ({"where": {"time": ["２０２６"]}}, "time"),
        ({"where": {"time": ["2025", "２０２５"]}}, "time"),
        ({"where": {"time": ["2025", "2024-11"]}}, "time"),
        ({"where": {"topics": ["t"] * 5}}, "topics"),
        ({"where": {"kind": ["hidden_key"]}}, "kind"),
        ({"where": {"who": ["a"] * 4}}, "who"),
        ({"where": {"part": ["notes"] * 18}}, "part"),
        ({"where": {"units": ["s" * 201]}}, "units"),
        ({"where": {"entities": "basil"}}, "entities"),
        ({"where": {"classes": [1]}}, "classes"),
        ({"where": {"by": [None]}}, "by"),
        ({"where": {"words": "🌱" * 1001}}, "words"),
        ({"where": {"grep": "a" * 501}}, "grep"),
        ({"where": {"grep": "(hidden_key+)+b"}}, "grep is unsafe"),
        ({"where": {"grep": "(?P=hidden_key)"}}, "grep"),
        ({"where": {"grep_all": ["a"] * 5}}, "grep_all"),
        ({"where": {"grep": "a", "grep_all": ["a" * 500] * 4}}, "grep_all"),
    ],
)
def test_query_validation_errors_name_fields_only(open_as, plan, field):
    with pytest.raises(NoteError, match=field) as error:
        open_as().query(plan)
    assert "hidden_key" not in str(error.value)


def test_notes_part_includes_renamed_legacy_notes(memory_file, demo, open_as):
    legacy = memory_file.with_suffix(".xml")
    write_legacy(legacy, demo, key="legacy.F1")
    legacy.chmod(0o600)
    reader = open_as()
    (key,) = note_ids(reader.query({"where": {"part": ["notes"]}}))
    assert "." not in key
    assert note_ids(reader.recall("lighthouse")) == [key]
    assert not reader.query({"where": {"part": ["legacy"]}})["matched"]


@pytest.mark.parametrize("field,limit", [("units", 200), ("entities", 64), ("who", 64)])
def test_vocabulary_omits_unfilterable_values(open_as, owner, tmp_path, field, limit):
    value = "a" * (limit + 1)
    subject = value if field == "who" else "alice"
    entity = value if field == "entities" else "rome"
    session = value if field == "units" else "demo"
    book = write_book(
        tmp_path / "talk.xml",
        f'<fact id="f1" who="{subject}" entities="{entity}">The demo is in Room Three.</fact>',
        session=session,
    )
    owner.attach(book, None, lambda _: None)
    reader = open_as()
    assert reader.query({"select": field}) == {"values": [], "omitted": 1}
    with pytest.raises(NoteError, match=field):
        reader.query({"where": {field: [value]}})


def test_aggregate_receipts_only_tally_rules(open_as, write_policy):
    memory = open_as()
    remember_id(memory, "The demo is on Tuesday.", valid_until="2026-01-01")
    remember_id(open_as("cursor"), "My dentist is here.")
    write_policy(
        {"rules": {"read": [{"id": "private", "if": {"class": "health"}, "then": "withhold"}]}}
    )
    for select in ("count", "classes", "topics", "entities", "units", "who"):
        memory.query({"select": select, "all_projects": True})
        event = read_receipts(memory)[-1]
        assert event["op"] == "query" and event["crossing"]
        assert sum(event["rules"].values()) == 2
        assert not event["notes"]
        assert event.keys() == {"at", "op", "agent", "project", "crossing", "rules", "notes"}
    memory.query({})
    event = read_receipts(memory)[-1]
    assert event["expired"] == event["withheld"] == 1


def test_unit_counts_match_session_filter_across_books(open_as, owner, tmp_path):
    dates = ["2026-03-01", "2026-04-01"]
    for name, date in zip(("minutes", "planning"), dates):
        path = write_book(
            tmp_path / f"{name}.xml",
            '<fact id="f1" t="2026-08">Plan the demo.</fact>',
            session="s1",
            session_date=date,
        )
        owner.attach(path, None, lambda _: None)
    reader = open_as()
    units = reader.query({"select": "units"})["values"]
    assert units == [{"value": "s1", "dates": dates, "count": 2}]
    for unit in units:
        where = {"units": [unit["value"]]}
        assert reader.query({"select": "count", "where": where})["count"] == unit["count"]
    assert reader.query({"where": {"time": ["2026-08"]}})["matched"] == 2
