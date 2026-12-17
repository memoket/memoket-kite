"""Access requests across tasks, projects and sessions."""

import json
from collections import Counter
from contextlib import AsyncExitStack
from datetime import timedelta

import pytest

from memoket_kite.agent import PERSON, NoteInput
from memoket_kite.agent.access import grants
from memoket_kite.agent.hosts.project import Project
from memoket_kite.agent.mcp import create_server

from .helpers import anyio_backend as anyio_backend
from .helpers import write_book

sdk = pytest.importorskip("mcp")
Client, types = sdk.Client, sdk.types

pytestmark = pytest.mark.anyio
AGENTS = ("codex", "claude-code")
SERVICES = (
    "gateway auth search billing storage metrics alerts queue worker "
    "catalog profiles reports archive images exports mailer scheduler notifications"
).split()
RULE = {"once": "kite.read.once", "always": "kite.read.granted"}


def _service_notes(service, index):
    return [
        {"text": f"{service} listens on port {8000 + index} in staging."},
        {"text": f"Canary {service} in one region first.", "kind": "decision"},
        {"text": f"Check {service} latency after rollout.", "kind": "todo"},
    ]


def _save(owner, private, text, marker, kind="fact"):
    """Mark private fields so disclosure checks can identify partial matches."""
    n = len(private)
    note = NoteInput(text, kind, [f"folio-{n}"], source=f"file:sealed-{n}.txt")
    (saved,) = owner.remember([note])["stored"]
    assert marker in text
    private[saved["id"]] = note, (marker, f"sealed-{n}", f"folio-{n}")
    return saved["id"]


def _check_fragments(serialized, private, allowed):
    for key, (_, fragments) in private.items():
        if key not in allowed:
            assert all(part not in serialized for part in fragments)


def _check_cards(payload, private, allowed):
    rows = payload.get("notes", []) + payload.get("review", {}).get("notes", [])
    for row in rows:
        key = row["id"]
        if "held" in row or row["action"] == "summary":
            assert not {"text", "source", "topics"}.intersection(row)
            _check_fragments(json.dumps(row), private, {})
        if key not in private:
            continue
        if key not in allowed:
            assert row["held"] == "ask"
            continue
        note, _ = private[key]
        assert row["rule"] == RULE[allowed[key]]
        assert row["text"] == note.text
        assert row["source"] == note.source and row["topics"] == note.topics


class Session:
    """Track decisions for one agent and project."""

    def __init__(self, memory, mode, private):
        self.memory = memory
        self.private = private
        self.questions = Counter()
        self.calls = Counter()
        self.allowed = {}
        self.decisions = {}
        self.client = Client(create_server(memory), mode=mode, elicitation_callback=self.person)

    async def person(self, _context, params):
        label, ids, reason, answer = self.pending
        message = params.message
        assert self.memory.caller.name in message and self.memory.project.name in message
        assert reason in message and label in message and f"{len(ids)} note" in message
        _check_fragments(params.model_dump_json(), self.private, {})
        self.questions[label] += 1
        self.decisions[label] = answer
        if answer in RULE:
            self.allowed.update(dict.fromkeys(ids, answer))
        return types.ElicitResult(action="accept", content={"answer": answer})

    async def call(self, tool, **arguments):
        self.calls[tool] += 1
        result = await self.client.call_tool(tool, arguments)
        _check_fragments(result.model_dump_json(), self.private, self.allowed)
        assert not result.is_error
        (content,) = result.content
        payload = json.loads(content.text)
        _check_cards(payload, self.private, self.allowed)
        return payload

    async def task(self, label, ids, query, reason, answer):
        if isinstance(query, dict):
            read = await self.call("query", plan=query)
        else:
            read = await self.call("recall", query=query)
        rows = [row for row in read["notes"] if row["id"] in ids]
        assert {row["id"] for row in rows} == set(ids)
        prior = self.decisions.get(label)
        if prior in RULE:
            assert all(row["rule"] == RULE[prior] for row in rows)
            return
        assert all(row["held"] == "ask" and label in row["classes"] for row in rows)
        self.pending = label, ids, reason, answer
        result = await self.call("request_access", ids=ids, reason=reason)
        assert self.questions[label] == 1
        if prior == "no":
            assert result == {"granted": False, "how": "declined earlier in this session"}
        elif answer == "no":
            assert result == {"granted": False}
        else:
            assert result["granted"] and {row["id"] for row in result["notes"]} == set(ids)


@pytest.mark.parametrize("mode", ["auto", "legacy"])
@pytest.mark.parametrize("attached", [False, True])
async def test_only_tasks_that_need_held_notes_prompt_for_access(open_as, mode, attached, tmp_path):
    private = {}
    codex, claude = [Session(open_as(agent), mode, private) for agent in AGENTS]
    async with codex.client, claude.client:
        for i, service in enumerate(SERVICES):
            notes = _service_notes(service, i)
            saved = await (codex, claude)[i % 2].call("remember", notes=notes)
            assert len(saved["stored"]) == 3

        owner = open_as(caller=PERSON)
        invoices = [
            _save(owner, private, "My invoice for build runners is $375.", "runners is $375"),
            _save(owner, private, "My invoice for object storage is $126.", "storage is $126"),
        ]
        visit = _save(
            owner,
            private,
            "My dentist appointment moved to Monday.",
            "dentist appointment",
        )
        past = open_as(caller=PERSON)
        past._clock = lambda: owner._clock() - timedelta(days=35)
        scan = _save(past, private, "Reschedule my MRI booked for Friday.", "MRI booked", "todo")
        _save(owner, private, "My salary review with Mira is on Tuesday.", "with Mira")
        _save(owner, private, "I have school pickup on Thursday.", "school pickup")

        if attached:
            owner.interactive = True
            book = write_book(
                tmp_path / "team.xml",
                '<line id="a">My son has a field trip.</line>'
                '<fact id="family" src="a">Reserve seat number twelve.</fact>'
                '<fact id="health">My dentist is at the waterfront.</fact>',
            )
            owner.attach(book, "team", lambda _: None)
            for note in owner.recall("team")["notes"]:
                if note["by"] == "team":
                    private[note["id"]] = (
                        NoteInput(note["text"], source=note["source"]),
                        (note["text"],),
                    )

        for session in (codex, claude):
            overview = await session.call("overview")
            assert overview["totals"]["shared"] == 54
            assert overview["held"]["count"] == 6
            assert any(row["id"] == scan for row in overview["review"]["notes"])
            assert set(overview["held"]["classes"]) == {"family", "health", "money", "salary"}
            for service in SERVICES:
                plan = await session.call("recall", query=service)
                assert "held" not in plan and len(plan["notes"]) == 3
            assert not session.questions

        for _ in range(2):
            await codex.task(
                "money", invoices, "money invoice", "Estimate release costs.", "always"
            )
        assert (await claude.call("overview"))["held"]["count"] == 6
        await claude.task("health", [visit], "health", "Find a rollout window.", "no")
        await claude.task("health", [scan], "health", "Plan backup coverage.", "no")
        assert codex.questions == {"money": 1} and claude.questions == {"health": 1}
        assert codex.calls["recall"] == claude.calls["recall"] == 20
        assert codex.calls["request_access"] == 1 and claude.calls["request_access"] == 2
        if attached:
            for session in (codex, claude):
                for label in ("health", "family"):
                    plan = {"where": {"part": ["team"], "classes": [label]}}
                    (card,) = (await session.call("query", plan=plan))["notes"]
                    for _ in range(2):
                        await session.task(label, [card["id"]], plan, "Plan the trip.", "no")
            assert codex.questions == {"money": 1, "health": 1, "family": 1}
            assert claude.questions == {"health": 1, "family": 1}


COSTS = ("cloud", "money")
TERMS = ("vendor", "legal")
REBATES = ("vendor", "money")
PAY = ("staffing", "salary")
LEAVE = ("staffing", "health")
NOTES = {
    COSTS: [
        (
            "My invoice for build runners is $375, including 20 extra hours and a 5% discount.",
            "20 extra hours",
        ),
        (
            "My invoice for object storage is $126 with 12 TB exported and a $24 credit.",
            "12 TB exported",
        ),
    ],
    TERMS: [
        (
            "My signed contract requires 30 days notice, 60 days retention, 99.9% uptime and a 7 day cure period.",
            "99.9% uptime",
        )
    ],
    REBATES: [
        (
            "My December invoice has a $30 rebate above 400 units, a $10 late fee and net 15 terms.",
            "$30 rebate",
        )
    ],
    PAY: [
        (
            "My salary is $6500 paid monthly with a 5% annual bonus, a $300 cap and a prorated first month.",
            "$6500 paid",
        )
    ],
    LEAVE: [
        (
            "My medical leave starts Monday at 10:00 and lasts 3 working days, with an afternoon handoff on Thursday.",
            "Monday at 10:00",
        )
    ],
}
CHECKS = {
    COSTS: [
        ("billing", "reconcile the runner subtotal"),
        ("exports", "check storage usage against the statement"),
        ("reports", "compare discounts and credits"),
        ("metrics", "set a budget alert for the combined cost"),
    ],
    TERMS: [
        ("alerts", "schedule the notice reminder"),
        ("archive", "verify the retention deadline"),
        ("gateway", "set the availability target"),
        ("scheduler", "confirm the cure period"),
    ],
    REBATES: [
        ("catalog", "check the rebate threshold"),
        ("reports", "test the rebate amount"),
        ("billing", "verify the late fee"),
        ("mailer", "compute the due date"),
    ],
    PAY: [
        ("worker", "calculate the monthly amount"),
        ("reports", "verify bonus rounding"),
        ("billing", "test the cap"),
        ("scheduler", "check first month proration"),
    ],
    LEAVE: [
        ("worker", "plan shift coverage"),
        ("scheduler", "calculate the return date"),
        ("alerts", "time the handoff reminder"),
        ("mailer", "check the coverage notice"),
    ],
}


def _answer(mix, agent, group, phase):
    if mix == "standing":
        return "always" if group in (COSTS, TERMS) else "no"
    if mix == "balanced" or (agent == "claude-code" and (mix != "late" or phase == 3)):
        return {COSTS: "always", LEAVE: "no"}.get(group, "once")
    return "once"


def _seed_projects(open_as, tmp_path, mode, names, notes, project_of):
    services, private, ids, sessions = {}, {}, {}, {}
    for name in names:
        project = Project(tmp_path / name)
        project.root.mkdir()
        owner = open_as(project=project, caller=PERSON)
        local = [group for group in notes if project_of(group) == name]
        needed = [service for group in local for service, _ in CHECKS[group]]
        if len(names) == 1:
            needed.extend(SERVICES)
        services[name] = list(dict.fromkeys(needed))[:18]
        for i, service in enumerate(services[name]):
            drafts = _service_notes(f"{name} {service}", i)
            saved = owner.remember([NoteInput(**draft) for draft in drafts])
            assert len(saved["stored"]) == 3
        for group in local:
            ids[group] = [_save(owner, private, text, marker) for text, marker in notes[group]]
        for agent in AGENTS:
            sessions[agent, name] = Session(open_as(agent, project), mode, private)

    assert sum(map(len, services.values())) * 3 == 54 and len(private) == 6
    return services, private, ids, sessions


@pytest.mark.parametrize("mode", ["auto", "legacy"])
@pytest.mark.parametrize(
    "projects, groups, repeats, mix, expected, requests",
    [
        (1, (COSTS, LEAVE), 2, "release", (1, 1, 1), 3),
        (3, (COSTS, TERMS, PAY, LEAVE), 2, "standing", (0, 4, 4), 12),
        (3, (COSTS, TERMS, PAY, LEAVE), 2, "balanced", (4, 2, 2), 10),
        (3, (COSTS, TERMS, PAY, LEAVE), 2, "mixed", (6, 1, 1), 9),
        (3, tuple(CHECKS), 4, "busy", (8, 1, 1), 13),
        (3, tuple(CHECKS), 4, "late", (10, 0, 0), 10),
    ],
    ids=["invoices", "standing", "balanced", "mixed", "busy", "late"],
)
async def test_each_agent_prompts_once_per_class_and_project(
    open_as, tmp_path, home, mode, projects, groups, repeats, mix, expected, requests
):
    names = ["monorepo"] if projects == 1 else ["cloud", "vendor", "staffing"]

    def project_of(group):
        return names[0] if projects == 1 else group[0]

    notes = NOTES.copy()
    if projects == 1:
        del notes[REBATES]
        notes[LEAVE] = [
            *notes[LEAVE],
            ("My dentist appointment lasts until noon on Friday.", "until noon"),
        ]
        costs, leave = groups
        tasks = [(phase, costs, 0) for phase in range(repeats)]
        tasks.extend([(2, costs, 1), (0, leave, 1)])
    else:
        tasks = [
            (phase, group, i) for phase in range(repeats) for group in groups for i in range(2)
        ]

    services, private, ids, sessions = _seed_projects(
        open_as, tmp_path, mode, names, notes, project_of
    )
    async with AsyncExitStack() as stack:
        for (_, name), session in sessions.items():
            await stack.enter_async_context(session.client)
            overview = await session.call("overview")
            assert overview["held"]["count"] == sum(
                len(ids[g]) for g in ids if project_of(g) == name
            )

        for i in range(40 - len(tasks)):
            turn, project_index = divmod(i, projects)
            cycle, role = divmod(turn, len(AGENTS))
            name, agent = names[project_index], AGENTS[role]
            service = services[name][cycle % len(services[name])]
            read = await sessions[agent, name].call("recall", query=service)
            assert "held" not in read and len(read["notes"]) == 3

        scopes = set()
        for phase, group, role in tasks:
            agent, name, label = AGENTS[role], project_of(group), group[1]
            service, check = CHECKS[group][phase]
            term = {"money": "invoice", "legal": "contract"}.get(label, "")
            query = f"{service} {label} {term}".strip()
            reason = ("Review the patch to " if role else "Implement a check to ") + check + "."
            answer = _answer(mix, agent, group, phase)
            await sessions[agent, name].task(label, ids[group], query, reason, answer)
            scopes.add((agent, name, label))

        answers = Counter()
        for (agent, name), session in sessions.items():
            assert session.questions == {
                label: 1 for who, where, label in scopes if (who, where) == (agent, name)
            }
            answers.update(session.decisions.values())
        assert (answers["once"], answers["always"], answers["no"]) == expected
        assert sum(s.calls["recall"] for s in sessions.values()) == 40
        assert sum(s.calls["request_access"] for s in sessions.values()) == requests
        assert len(grants.load(home)) == answers["always"]

    for (agent, name), session in sessions.items():
        fresh = Session(open_as(agent, session.memory.project), mode, private)
        fresh.allowed = {key: how for key, how in session.allowed.items() if how == "always"}
        async with fresh.client:
            await fresh.call("overview")
            for group in notes:
                label = group[1]
                if project_of(group) == name and session.decisions.get(label) == "once":
                    await fresh.task(label, ids[group], label, "Check the next release.", "no")
