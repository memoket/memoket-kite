"""Visibility invariants for MCP replies, approvals, plan evaluation and receipts."""

import json
import secrets
from itertools import product
from random import Random
from typing import get_args

import pytest

from memoket_kite.agent import PERSON, AgentMemory, Caller, NoteInput
from memoket_kite.agent.mcp import create_server
from memoket_kite.agent.operations import plan, recall

from .helpers import answer_with, note_ids, remember_id, write_book

sdk = pytest.importorskip("mcp")
pytestmark = pytest.mark.anyio

PRIVATE = ("fact", "line", "topic", "entity", "alias", "name", "who", "speaker", "session")
LINES = {
    "health": "My dentist is downtown.",
    "family": "My son came home.",
    "money": "My rent goes up in June.",
    "personal": "I am resigning.",
}
SIMILAR = "The warehouse team will pack the instrument cases in the morning."
DRAFTS = (SIMILAR, "Standup moved to Friday.")
HELD_COUNT = 2 * len(LINES)
EVENTS = {"beacon": "2022-04-08", "canary": "2023-10-19"}
RANKED_WORDS = "agenda meetings health salary"
UNKNOWN = ("unknown.~0123456789abcdef", "legacy.0123456789abcdef")


def _hidden(path, token, count=HELD_COUNT):
    vocab, sessions = [], []
    for i, line in enumerate((list(LINES.values()) * 2)[:count]):
        fields = {name: f"{name}{token}{i}" for name in PRIVATE}
        opening = {0: SIMILAR, 1: "Standup is on Monday."}.get(i, "Check the schedule.")
        text = f"{opening} {fields['fact']} " + "detail " * 260
        vocab.append(
            f'<entity code="{fields["entity"]}" name="{fields["name"]}">'
            f"<alias>{fields['alias']}</alias></entity>"
        )
        sessions.append(
            f'<session id="{fields["session"]}" date="2025-02-01">'
            f'<line id="a{i}" who="{fields["speaker"]}">{line} {fields["line"]}</line>'
            f'<fact id="f{i}" src="a{i}" topics="{fields["topic"]}" who="{fields["who"]}" '
            f'entities="{fields["entity"]}" t="{EVENTS[token]}">{text}</fact></session>'
        )
    path.write_text(
        f"<codebook><vocab>{''.join(vocab)}</vocab>"
        f"<timeline>{''.join(sessions)}</timeline></codebook>",
        encoding="utf-8",
    )
    return path


@pytest.fixture
def memory(open_as, owner, tmp_path):
    path = _hidden(tmp_path / "pathcanary.xml", "canary", 1)
    owner.attach(path, "meetings", lambda _: None)
    owner.remember([NoteInput("Prepare public agenda", topics=["schedule"], source="calendar")])
    return open_as()


def _check_canaries(text):
    for field, suffix in product((*PRIVATE, "path"), EVENTS):
        assert field + suffix not in text
    for date in EVENTS.values():
        assert date not in text


def _memory(home, demo, project, token, clock, monkeypatch):
    # Fix the inputs to id generation so even grants and writes compare as raw bytes.
    rng = Random(42)
    monkeypatch.setattr(secrets, "choice", rng.choice)
    monkeypatch.setattr(secrets, "token_hex", lambda n: rng.randbytes(n).hex())
    path = home / "memory" / "agents.sqlite3"
    home.mkdir()
    owner = AgentMemory(path, caller=PERSON, project=demo, home=home, clock=clock, interactive=True)
    private = _hidden(home / f"path{token}.xml", token)
    shared = write_book(
        home / "agenda.xml",
        '<fact id="s" kind="preference" topics="schedule" entities="london" who="bo">'
        "Prefer a morning agenda.</fact>",
    )
    previews = []
    owner.attach(private, "meetings", previews.append)
    assert previews[0]["held"] == dict.fromkeys(LINES, 2)
    owner.attach(shared, "briefs", previews.append)
    # This gives where.classes a positive shared match without granting any held class.
    (salary,) = owner.remember([NoteInput("Review my salary on Friday.", kind="decision")])[
        "stored"
    ]
    owner.add_grant("codex", ["salary"])
    memory = AgentMemory(
        path, caller=Caller.agent("codex"), project=project, home=home, clock=clock
    )
    *held, public = owner._attached.notes(demo, False)
    assert len(held) == HELD_COUNT
    assert {owner._attached.metadata(n.id).event_time for n in held} == {EVENTS[token]}
    return memory, held, (public.id, salary["id"])


def _filters():
    # Each entry gives the held probe, the shared probe and the number of matching cards.
    values = {
        "part": ("meetings", "briefs", HELD_COUNT),
        "kind": ("fact", "preference", HELD_COUNT),
        "classes": ("health", "salary", 2),
        "by": ("meetings", "briefs", HELD_COUNT),
        "time": ("2025", "2026-02", HELD_COUNT),
        "topics": ("topiccanary0", "schedule", 0),
        "entities": ("entitycanary0", "london", 0),
        "who": ("whocanary0", "bo", 0),
        "units": ("sessioncanary0", "team-call", 0),
        "words": ("factcanary0", "agenda", 0),
        "grep": ("factcanary0", "agenda", 0),
        "grep_all": ("factcanary0", "agenda", 0),
    }
    yield {}, HELD_COUNT, 1, 1
    yield {"words": RANKED_WORDS}, HELD_COUNT, 1, 1
    for date in EVENTS.values():
        yield {"time": [date[:4]]}, 0, 0, 0
    yield {"part": ["meetings"], "time": list(EVENTS.values())}, 0, 0, 0
    yield {"classes": ["health"], "time": ["2025-02-01"], "part": ["meetings"]}, 2, 0, 0
    yield (
        {
            "topics": ["topiccanary0", "schedule"],
            "entities": ["entitycanary0", "london"],
            "who": ["whocanary0", "bo"],
            "units": ["sessioncanary0", "team-call"],
        },
        0,
        1,
        0,
    )
    yield {"grep": "factcanary0|agenda", "grep_all": ["morning", "linecanary0|agenda"]}, 0, 1, 0
    for field, (private, public, matches) in values.items():
        absent = {"time": "1999", "kind": "lesson"}.get(field, "absent")
        for probe, cards, shared in ((private, matches, 0), (public, 0, 1), (absent, 0, 0)):
            value = probe if field in ("words", "grep") else [probe]
            if field == "grep_all":
                value.append("morning")
            granted = int(field == "classes" and shared)
            yield {field: value}, cards, shared - granted, granted


async def _queries(call, local, orders):
    positive, ranked = set(), {}
    scopes = (False,) if local else (False, True)
    for crossing, select, sort, (where, cards, public, granted) in product(
        scopes, get_args(plan.Select), get_args(plan.Sort), _filters()
    ):
        query = {"where": where, "select": select, "sort": sort, "limit": 20}
        if crossing:
            query["all_projects"] = True
        answer = await call("query", {"plan": query})
        if crossing:
            # The salary grant only applies in the attached project.
            cards += granted
            granted = 0
        elif not local:
            cards = public = granted = 0
        shared = public + granted
        total = cards + shared
        if select == "notes":
            assert answer["matched"] == len(answer["notes"]) == total, query
            assert answer.get("held", {}).get("count", 0) == cards
            cards_in_reply = [row for row in answer["notes"] if row["action"] != "share"]
            assert len(cards_in_reply) == cards
            assert all(row["requestable"] == local for row in cards_in_reply)
            if total and len(where) == 1:
                positive.update(where)
                if where.get("words") == RANKED_WORDS:
                    ranked[sort] = note_ids(answer)
        elif select == "count":
            assert answer == {
                "count": total,
                "shared": shared,
                "summarized": cards,
            }, query
        else:
            expected = cards + granted if select == "classes" else public
            assert sum(v["count"] for v in answer["values"]) == expected, query

    assert positive == plan.LIST_LIMITS.keys() | {"words", "grep"}
    assert ranked == orders

    if local:
        query = {"all_projects": True, "where": {"part": ["meetings"]}}
        reply = await call("query", {"plan": query})
        assert len(reply["notes"]) == HELD_COUNT
        assert all(row["requestable"] for row in reply["notes"])


async def _invalid_plans(call):
    for bad in (
        {"factcanary0": 1},
        {"where": {"entitycanary0": ["linecanary0"]}},
        {"where": {"topics": [{"aliascanary0": True}]}},
        {"where": {"grep": "(a+)+factcanary0"}},
        {"where": {"kind": ["plan"]}},
        {"limit": "4"},
        {"all_projects": 1},
        {"where": {"who": ["a"] * 4}},
    ):
        await call("query", {"plan": bad}, invalid=True)


def _normalized_release(result, held, receipt, event_date):
    assert len(result.content) == 1
    text = result.content[0].text
    assert len(text.encode()) <= 16_384
    answer = json.loads(text)
    assert text == recall.as_json(answer)
    rows = answer["notes"]
    assert answer["granted"] and 0 < len(rows) < len(held)
    assert answer["omitted"] == len(held) - len(rows)
    assert receipt["op"] == "grant" and receipt["how"] == "once"
    assert note_ids(receipt) == note_ids(answer)
    for row, note in zip(rows, held):
        assert row["id"] == note.id and row["rule"] == "kite.read.once"
        assert row.pop("text") == note.text
        assert row.pop("topics") == list(note.topics)
        suffix = note.topics[0].removeprefix("topic")
        assert row.pop("source") == (
            f"session{suffix} on 2025-02-01; subject who{suffix}; "
            f"about {event_date}; entities entity{suffix}"
        )
    normalized = result.model_copy(deep=True)
    normalized.content[0].text = recall.as_json(answer)
    return normalized


async def _reads(call, ids, shared, local):
    public, salary = shared
    oldest = [*ids, salary, public]
    health = [ids[len(LINES)], ids[0]]
    ranked = [salary, *health, public, *(key for key in reversed(ids) if key not in health)]
    orders = {"relevance": ranked, "oldest": oldest, "newest": oldest[::-1]}
    overview = await call("overview", {})
    assert overview["totals"]["summarized"] == (HELD_COUNT if local else 0)
    assert overview["totals"]["shared"] == (2 if local else 0)
    for words, matches in (
        ("health", 2),
        ("meetings", HELD_COUNT),
        ("agenda", 1),
        ("factcanary0", 0),
        ("linecanary0", 0),
        ("whocanary0", 0),
        ("", 0),
    ):
        reply = await call("recall", {"query": words}, invalid=not words)
        if words:
            assert len(reply["notes"]) == (matches if local else 0)
    assert not (await call("recall", {"query": "factcanary0", "all_projects": True}))["notes"]
    crossed = await call("history", {"note_id": ids[0], "all_projects": True})
    assert crossed["notes"][0]["requestable"] == local
    limited = await call("recall", {"query": RANKED_WORDS, "limit": 4, "all_projects": not local})
    assert note_ids(limited) == ranked[:4]
    assert limited["held_matches"] == HELD_COUNT + int(not local)
    assert limited["held"]["count"] == (2 if local else 3)
    await _queries(call, local, orders)
    await _invalid_plans(call)


async def _mutations(call, first_held, public, local):
    for target in (first_held, public, *UNKNOWN):
        reply = await call("history", {"note_id": target})
        assert note_ids(reply) == ([target] if local and target not in UNKNOWN else [])
        assert (await call("forget", {"ids": [target]}))["read_only"] == [target]
        for field in ("replaces", "supersedes"):
            draft = {"text": "Change time", field: [target]}
            reply = await call("remember", {"notes": [draft]})
            assert not reply["stored"] and reply["refused"][0]["code"] == "read_only"
    for draft in DRAFTS:
        reply = await call("remember", {"notes": [{"text": draft}]})
        (stored,) = reply["stored"]
        assert stored.keys() == {"index", "id", "title"}
        assert stored["title"] == draft


async def _approvals(memory, request, held, local, event_date, capture):
    ids = request["ids"]
    for answer in ("no", "once"):
        prompts = []
        async with sdk.Client(
            create_server(memory), mode="legacy", elicitation_callback=answer_with(prompts, answer)
        ) as asking:
            result = await asking.call_tool("request_access", request)
            assert not result.is_error
            assert len(prompts) == int(local)
            for prompt in prompts:
                capture(prompt)
                assert "held notes" in prompt.message
            if local and answer == "once":
                receipt = json.loads(memory.receipts_path.read_bytes().splitlines()[-1])
                result = _normalized_release(result, held, receipt, event_date)
            else:
                refusal = (
                    {"granted": False} if local else {"granted": False, "not_requestable": ids}
                )
                assert json.loads(result.content[0].text) == refusal
            capture(result)


async def _observations(memory, held, shared, local, event_date):
    responses = []
    ids = [note.id for note in held]
    request = {"ids": ids, "reason": "Check availability."}

    def capture(item):
        text = item.model_dump_json()
        _check_canaries(text)
        responses.append(text.encode())

    async with sdk.Client(create_server(memory)) as client:

        async def call(tool, arguments, *, invalid=False):
            result = await client.call_tool(tool, arguments)
            capture(result)
            assert result.is_error == invalid, (tool, arguments, result)
            return None if invalid else json.loads(result.content[0].text)

        await _reads(call, ids, shared, local)
        await _mutations(call, ids[0], shared[0], local)
        fallback = await call("request_access", request)
        if local:
            assert not fallback["granted"] and "held notes" in fallback["how"]
        else:
            assert fallback == {"granted": False, "not_requestable": ids}

    await _approvals(memory, request, held, local, event_date, capture)
    log = memory.receipts_path.read_bytes()
    _check_canaries(log.decode())
    return responses, log


@pytest.mark.parametrize("local", [True, False], ids=["attached", "other"])
async def test_held_content_is_indistinguishable(
    tmp_path, demo, other, clock, monkeypatch, backend, local
):
    observations = []
    assert len(set(EVENTS.values())) == 2
    for token in EVENTS:
        memory, held, shared = _memory(
            tmp_path / token, demo, demo if local else other, token, lambda: clock.now, monkeypatch
        )
        observations.append(await _observations(memory, held, shared, local, EVENTS[token]))
    assert observations[0] == observations[1]


def test_hint_drafts_match_the_same_text_in_writable_notes(
    tmp_path, demo, clock, monkeypatch, backend
):
    memory, held, _ = _memory(
        tmp_path / "canary", demo, demo, "canary", lambda: clock.now, monkeypatch
    )
    for note, draft in zip(held, DRAFTS):
        target = remember_id(memory, note.text)
        (stored,) = memory.remember([NoteInput(draft)])["stored"]
        assert stored.get("similar") == ([target] if draft == SIMILAR else None)
        assert [match["id"] for match in stored["may_supersede"]] == [target]


def test_cards_match_only_visible_fields(memory):
    where = {
        "part": ["meetings"],
        "by": ["meetings"],
        "time": ["2025-02"],
        "classes": ["health"],
        "kind": ["fact"],
    }
    (row,) = memory.query({"where": where})["notes"]
    assert row["held"] == "ask"
    for field, code in (
        ("topics", "topiccanary0"),
        ("units", "sessioncanary0"),
        ("who", "whocanary0"),
        ("entities", "entitycanary0"),
    ):
        assert memory.query({"where": {field: [code]}}) == memory.query(
            {"where": {field: ["absent"]}}
        )


def test_grep_and_bm25_never_read_held_text(memory, monkeypatch):
    searched, bags, metadata = [], [], []

    class Matcher:
        def search(self, text):
            searched.append(text)
            return False

    def bag(row):
        bags.append(row)
        return recall.terms_for(row)

    def track_metadata(key):
        metadata.append(key)

    monkeypatch.setattr(plan, "compile_pattern", lambda text: Matcher())
    monkeypatch.setattr(memory._cache, "bag", bag)
    monkeypatch.setattr(memory._attached, "metadata", track_metadata)
    memory.query({"where": {"grep": "canary"}})
    memory.query({"where": {"words": "canary"}})
    assert not memory.query({"select": "units", "where": {"time": ["2025"]}})["values"]
    memory.recall("canary")
    assert searched == ["Prepare public agenda", "calendar"]
    assert any(row.get("held") == "ask" for row in bags)
    assert not metadata
    _check_canaries(json.dumps(bags))


async def test_query_schema_declares_read_only_and_constrains_plan_fields(memory):
    async with sdk.Client(create_server(memory, read_only=True)) as client:
        tools = {item.name: item for item in (await client.list_tools()).tools}
        assert tools["query"].annotations.read_only_hint
        schema = tools["query"].input_schema["$defs"]
        assert all(schema[key]["additionalProperties"] is False for key in ("Plan", "Where"))
        where = schema["Where"]["properties"]
        assert where["topics"]["maxItems"] == 4 and where["who"]["maxItems"] == 3
        assert where["grep"]["maxLength"] == 500 and where["units"]["maxItems"] == 20
        assert "units" in schema["Plan"]["properties"]["select"]["enum"]
