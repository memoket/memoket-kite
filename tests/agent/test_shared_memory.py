"""What the shared memory stores, hands out and forgets, and what it records about each call."""

from __future__ import annotations

import json
import os
import sys

import pytest

from memoket_kite import ConfigurationError, StorageError
from memoket_kite.agent import PERSON, AgentMemory, Caller, NoteError, NoteInput, PolicyFileError
from memoket_kite.agent.memory import POLICY_BROKEN
from memoket_kite.agent.notes import MAX_IDS, NO_PROJECT
from memoket_kite.agent.operations.recall import GUIDANCE, PAYLOAD_LIMIT, TOTALS_LIMIT
from memoket_kite.agent.storage import receipt_log
from memoket_kite.agent.storage.notes import edit as edits
from memoket_kite.governance.conformance import generated_key

from .helpers import (
    HOLD_QUOTES,
    assert_absent_from_files,
    hold_health_notes,
    read_receipts,
    secret_refusal,
    stored_ids,
    track_fsync,
)


def test_a_shared_note_comes_back_whole_in_the_documented_shape(open_as, demo):
    memory = open_as("codex")
    release = NoteInput(
        "Ship the beacon release on Thursdays.",
        kind="decision",
        topics=["release"],
        source="file:docs/release.md",
    )
    (note_id,) = stored_ids(memory.remember([release]))
    found = memory.recall("beacon release")
    assert found["project"] == {"name": "demo", "id": demo.id}
    assert found["guidance"] == GUIDANCE
    (note,) = found["notes"]
    assert note == {
        "id": note_id,
        "kind": "decision",
        "text": "Ship the beacon release on Thursdays.",
        "topics": ["release"],
        "source": "file:docs/release.md",
        "project": "demo",
        "scope": "project",
        "by": "codex",
        "at": "2026-12-05T08:01:00Z",
        "action": "share",
        "rule": "kite.read.own",
    }


def test_a_sensitive_note_is_summarized_without_text_topics_or_source(open_as):
    memory = open_as("codex")
    memory.remember(
        [NoteInput("My dentist moved the visit to Friday.", topics=["visits"], source="chat")]
    )
    (own,) = memory.recall("dentist visit")["notes"]
    assert own["rule"] == "kite.read.own" and own["text"] == "My dentist moved the visit to Friday."
    (note,) = open_as("claude-code").recall("dentist visit health")["notes"]
    assert set(note) == {
        "id",
        "kind",
        "classes",
        "project",
        "by",
        "at",
        "action",
        "rule",
        "held",
        "requestable",
    }
    assert note["requestable"] is True
    assert note["held"] == "ask"
    assert open_as("claude-code").recall("dentist visit")["notes"] == []
    assert note["classes"] == ["health"]
    assert (note["action"], note["rule"]) == ("summary", "kite.read.sensitive")
    assert note["by"] == "codex"


def test_remember_reports_stored_refused_and_replaced_notes(open_as):
    memory = open_as()
    (old,) = stored_ids(memory.remember([NoteInput("Beacon uses port 7070.")]))
    result = memory.remember(
        [
            NoteInput("Beacon uses port 7071 since the proxy moved.", replaces=[old]),
            NoteInput(f"token {generated_key('github', 'shape#0')}"),
        ]
    )
    assert list(result) == ["stored", "refused", "forgot", "not_found"]
    assert result["stored"][0]["index"] == 0
    assert result["refused"] == [secret_refusal(index=1)]
    assert (result["forgot"], result["not_found"]) == ([old], [])


def test_a_refusal_names_the_field_that_decided_it(open_as, write_policy):
    write_policy(
        {
            "classes": {"codename": {"tier": "task", "words": ["bluefin"]}},
            "rules": {
                "write": [
                    {"id": "no-codenames", "if": {"class": "codename"}, "then": "refuse"},
                    {"id": "no-claude", "if": {"agent": "claude-code"}, "then": "refuse"},
                ]
            },
        }
    )
    note = NoteInput("My dentist moved the visit.", source="the bluefin planning thread")
    assert open_as("codex").remember([note])["refused"] == [
        {"index": 0, "field": "source", "code": "policy", "rule": "no-codenames"}
    ]
    plain = NoteInput("My dentist moved the visit to Friday.")
    assert open_as("claude-code").remember([plain])["refused"] == [
        {"index": 0, "field": "note", "code": "policy", "rule": "no-claude"}
    ]


def test_a_custom_class_named_forgotten_is_blamed_on_its_own_field(open_as, write_policy):
    write_policy({"classes": {"forgotten": {"tier": "never", "words": ["violetbeacon"]}}})
    memory = open_as()
    text = "The beacon rollout moved to the north cluster."
    (note_id,) = stored_ids(memory.remember([NoteInput(text)]))
    memory.forget([note_id])
    again = NoteInput(text, source="the violetbeacon planning thread")
    assert memory.remember([again])["refused"] == [
        {"index": 0, "field": "source", "code": "never", "rule": "kite.write.secret"}
    ]


@pytest.mark.parametrize("text", ["Ship the beacon on Thursdays.", "My dentist moved the visit."])
def test_retry_reuses_the_original_note_id_even_when_held(open_as, write_policy, text):
    hold_health_notes(write_policy)
    memory = open_as()
    note = NoteInput(text)
    (first,) = stored_ids(memory.remember([note]))
    again = memory.remember([NoteInput(text.lower().replace(".", "!")), note])
    assert again["stored"] == [
        {"index": 0, "id": first, "existing": True},
        {"index": 1, "id": first, "existing": True},
    ]
    (row,) = memory.overview()["notes"]
    assert row["action"] == ("summary" if "dentist" in text else "share")
    receipt = read_receipts(memory)[-2]
    assert receipt["notes"][0] == {"id": first, "action": "existing", "rule": "kite.write.default"}


def test_only_the_agents_own_notes_in_this_project_count_as_already_stored(open_as, other):
    held = NoteInput("My dentist moved the visit to Friday.")
    (first,) = stored_ids(open_as("codex").remember([held]))
    (by_other_agent,) = open_as("claude-code").remember([held])["stored"]
    assert by_other_agent["id"] != first and "existing" not in by_other_agent
    (in_other,) = stored_ids(open_as(project=other).remember([NoteInput("Beacon uses port 7070.")]))
    (here,) = stored_ids(open_as().remember([NoteInput("Beacon uses port 7070.")]))
    assert here != in_other


def test_the_same_everywhere_preference_from_two_projects_is_two_notes(open_as, other):
    everywhere = {"kind": "preference", "scope": "everywhere"}
    preference = "Prefer units in millimeters."
    here = open_as()
    there = open_as(project=other)
    (first,) = stored_ids(here.remember([NoteInput(preference, source="demo slip", **everywhere)]))
    (older,) = stored_ids(there.remember([NoteInput("Units are undecided.", **everywhere)]))
    result = there.remember(
        [NoteInput(preference, source="other slip", replaces=[older], **everywhere)]
    )
    (stored,) = result["stored"]
    assert "existing" not in stored and stored["id"] not in (first, older)
    assert result["forgot"] == [older]
    notes = there.recall("units millimeters")["notes"]
    assert sorted((n["project"], n["source"]) for n in notes) == [
        ("demo", "demo slip"),
        ("other", "other slip"),
    ]
    retried = there.remember([NoteInput(preference, source="other slip", **everywhere)])
    assert retried["stored"] == [{"index": 0, "id": stored["id"], "existing": True}]


def test_the_person_may_write_the_same_note_twice(open_as):
    person = open_as(caller=PERSON)
    note = NoteInput("Ship the beacon release on Thursdays.")
    assert stored_ids(person.remember([note])) != stored_ids(person.remember([note]))


def test_a_quote_held_by_a_rule_is_stored_apart_from_the_shared_note(open_as, write_policy):
    write_policy({"rules": {"read": [HOLD_QUOTES]}})
    memory = open_as()
    text = "Mira wants the lantern demo moved to Friday."
    (own,) = stored_ids(memory.remember([NoteInput(text)]))
    marked = memory.remember([NoteInput(text, speaker="other", replaces=[own])])
    (quoted,) = stored_ids(marked)
    assert quoted != own and marked["forgot"] == [own]
    retried = memory.remember([NoteInput(text.lower(), speaker="other")])
    assert retried["stored"] == [{"index": 0, "id": quoted, "existing": True}]
    (row,) = memory.overview()["notes"]
    held = {"id": quoted, "action": "summary", "rule": "me.hold-quotes"}
    assert {key: row[key] for key in held} == held and row["speaker"] == "other"
    assert "held" not in row and "text" not in row
    assert read_receipts(memory)[-1]["notes"] == [held]
    (by_other_agent,) = open_as("claude-code").remember([NoteInput(text)])["stored"]
    assert by_other_agent["id"] != quoted and set(by_other_agent) == {"index", "id"}
    assert memory.forget([quoted])["forgot"] == [quoted]


@pytest.mark.parametrize("field", ["text", "source", "topics"])
def test_a_secret_in_any_field_refuses_the_note_without_echoing_it(open_as, field):
    key = generated_key("github", f"field-{field}#0")
    note = {
        "text": NoteInput(f"Deploy with {key}"),
        "source": NoteInput("Deploy steps", source=f"export GITHUB_TOKEN={key}"),
        "topics": NoteInput("Deploy steps", topics=[key]),
    }[field]
    memory = open_as()
    result = memory.remember([note, NoteInput("The deploy runs from main.")])
    assert result["refused"] == [secret_refusal(field=field)]
    assert key not in json.dumps(result)
    assert_absent_from_files(memory.path.parent, key)
    assert [n["text"] for n in memory.recall("deploy")["notes"]] == ["The deploy runs from main."]


def test_a_note_is_screened_by_the_stricter_note_secret_predicate(open_as):
    memory = open_as()
    result = memory.remember(
        [
            NoteInput("Orders use primary key: order_id", topics=["key=order_id"]),
            NoteInput("Copy OPENAI_API_KEY=your-api-key into .env.example first."),
            NoteInput("Staging login uses password: hunter2"),
        ]
    )
    assert [entry["index"] for entry in result["stored"]] == [0, 1]
    assert result["refused"] == [secret_refusal(index=2)]
    assert_absent_from_files(memory.path.parent, "hunter2")


def test_a_password_said_in_prose_is_refused_without_echoing_it(open_as):
    password = generated_key("generic", "prose-password#0")
    memory = open_as()
    result = memory.remember(
        [
            NoteInput(f"The staging wifi password is {password}."),
            NoteInput("The staging wifi password is stored in the team vault."),
        ]
    )
    assert [entry["index"] for entry in result["stored"]] == [1]
    assert result["refused"] == [secret_refusal()]
    assert password not in json.dumps(result)
    assert_absent_from_files(memory.path.parent, password)


SEED = "legal winner thank year wave sausage worth useful legal winner thank yellow"
VALUE_SECRETS = [
    ("creditcard 5425 2334 3010 9903 for the team lunch", "2334 3010"),
    ("CVV 7391 on the back of the Amex", "7391"),
    ("pin: 4831", "4831"),
    ("支付密码 147258", "147258"),
    (f"seed phrase: {SEED}", "sausage worth"),
    ("bitcoin private key 5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ", "CGU8rMjx"),
    ("My Chase login is sam / Tr0ub4dor&3", "Tr0ub4dor"),
]


@pytest.mark.parametrize(("text", "value"), VALUE_SECRETS)
def test_a_secret_value_is_refused_without_echoing_it(open_as, text, value):
    memory = open_as()
    result = memory.remember([NoteInput(text), NoteInput("The deploy runs from main.")])
    assert [entry["index"] for entry in result["stored"]] == [1]
    assert result["refused"] == [secret_refusal()]
    assert value not in json.dumps(result, ensure_ascii=False)
    assert_absent_from_files(memory.path.parent, value)


@pytest.mark.parametrize(("text", "value"), VALUE_SECRETS)
def test_reads_withhold_stored_secrets(open_as, memory_file, observer, text, value):
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070."), NoteInput("Beacon deploys from main.")])
    with observer(memory_file) as db:
        db.execute("UPDATE notes SET text=? WHERE text=?", (text, "Beacon uses port 7070."))
    found = memory.recall("beacon")
    assert [note["text"] for note in found["notes"]] == ["Beacon deploys from main."]
    assert read_receipts(memory)[-1]["withheld"] == 1
    overview = memory.overview()
    for shown in (found, overview):
        assert value not in json.dumps(shown, ensure_ascii=False)
    assert value not in memory.receipts_path.read_text("utf-8")


def test_a_secret_split_by_characters_xml_cannot_hold_is_still_caught(open_as):
    key = generated_key("github", "split#0")
    result = open_as().remember([NoteInput(f"key {key[:10]}\x00{key[10:]}")])
    assert result["refused"][0]["code"] == "secret"


def test_a_custom_never_class_is_refused_with_its_own_code(open_as, write_policy):
    write_policy({"classes": {"codename": {"tier": "never", "words": ["bluefin"]}}})
    result = open_as().remember([NoteInput("Bluefin ships next quarter.")])
    assert result["refused"] == [
        {"index": 0, "field": "text", "code": "never", "rule": "kite.write.secret"}
    ]


@pytest.mark.parametrize(
    "notes,message", [([], "at least one note"), ([NoteInput("x")] * 21, "at most 20")]
)
def test_an_empty_or_oversized_call_is_refused_whole(open_as, notes, message):
    memory = open_as()
    with pytest.raises(NoteError, match=message):
        memory.remember(notes)
    assert not memory.path.exists()


@pytest.mark.parametrize(
    "ids,message",
    [
        ([], "give at least one note id"),
        ("id", "ids must be a list of note ids"),
        (["bad id"], "ids must contain valid note ids from recall or overview"),
        (["n"] * (MAX_IDS + 1), f"ids hold at most {MAX_IDS} note ids"),
    ],
)
def test_access_and_forget_require_valid_note_ids(open_as, ids, message):
    memory = open_as()
    for action in (memory.access_request, memory.forget):
        with pytest.raises(NoteError) as error:
            action(ids)
        assert str(error.value) == message
    assert not memory.path.exists()


ASTRAL = "\U0001f600"  # two UTF-16 units


@pytest.mark.parametrize(
    "note,field",
    [
        (NoteInput("x" * 2001), "text"),
        (NoteInput(ASTRAL * 1000 + "x"), "text"),
        (NoteInput("   "), "text"),
        (NoteInput(["not", "text"]), "text"),
        (NoteInput("ok", source="y" * 2001), "source"),
        (NoteInput("ok", topics=[f"t{n}" for n in range(9)]), "topics"),
        (NoteInput("ok", topics=["t" * 65]), "topics"),
        (NoteInput("ok", topics=[ASTRAL * 33]), "topics"),
        (NoteInput("ok", topics=["two words"]), "topics"),
        (NoteInput("ok", topics="release"), "topics"),
        (NoteInput("ok", kind="rumor"), "kind"),
        (NoteInput("ok", scope="everywhere"), "scope"),
        (NoteInput("ok", speaker="user"), "speaker"),
        (NoteInput("ok", speaker=None), "speaker"),
        (NoteInput("ok", replaces=["not an id"]), "replaces"),
    ],
)
def test_a_note_outside_the_limits_is_refused_on_its_own(open_as, note, field):
    memory = open_as()
    result = memory.remember([NoteInput("Beacon uses port 7070."), note])
    assert result["refused"] == [
        {"index": 1, "field": field, "code": "invalid", "rule": "kite.write.invalid"}
    ]
    assert [entry["index"] for entry in result["stored"]] == [0]
    assert read_receipts(memory)[-1]["rules"]["kite.write.invalid"] == 1


def test_limits_count_utf16_units(open_as):
    result = open_as().remember([NoteInput(ASTRAL * 1000, topics=[ASTRAL * 32])])
    assert result["refused"] == [] and len(result["stored"]) == 1


def test_without_a_project_only_everywhere_preferences_are_kept_and_read(open_as):
    elsewhere = open_as(project=None)
    with pytest.raises(NoteError) as refused:
        elsewhere.remember([NoteInput("Beacon uses port 7070.")])
    assert str(refused.value) == NO_PROJECT
    elsewhere.remember(
        [NoteInput("Prefer short commit subjects.", kind="preference", scope="everywhere")]
    )
    open_as().remember([NoteInput("Beacon commit subjects name the module.")])
    found = elsewhere.recall("commit subjects", all_projects=True)["notes"]
    assert [note["text"] for note in found] == ["Prefer short commit subjects."]


def test_an_agent_name_is_fixed_and_user_is_reserved():
    assert Caller.agent("claude-code").origin == "agent"
    for name in ("user", "", "two words", "-dash", "x" * 65):
        with pytest.raises(ConfigurationError):
            Caller.agent(name)


def test_crossing_projects_returns_their_notes_labeled_and_still_governed(open_as, other):
    there = open_as(project=other)
    there.remember([NoteInput("Lantern deploys from the release branch.")])
    there.remember([NoteInput("Lantern on-call doctor visits are private.")])
    here = open_as()
    assert here.recall("lantern deploys")["notes"] == []
    assert "crossing" not in read_receipts(here)[-1]
    found = here.recall("lantern deploys health", all_projects=True)["notes"]
    assert [(n["action"], n["rule"], n["project"]) for n in found] == [
        ("share", "kite.read.default", "other"),
        ("summary", "kite.read.sensitive", "other"),
    ]
    assert found[0]["text"] == "Lantern deploys from the release branch."
    assert read_receipts(here)[-1]["crossing"] is True


def test_forget_and_replaces_reach_only_this_project_and_everywhere_notes(open_as, other):
    there = open_as(project=other)
    (theirs,) = stored_ids(there.remember([NoteInput("Lantern uses port 9090.")]))
    (pref,) = stored_ids(
        there.remember([NoteInput("Prefer tabs.", kind="preference", scope="everywhere")])
    )
    here = open_as()
    result = here.forget([theirs, pref])
    assert (result["forgot"], result["not_found"]) == ([pref], [theirs])
    replacing = here.remember([NoteInput("Beacon uses port 7070.", replaces=[theirs])])
    assert (replacing["forgot"], replacing["not_found"]) == ([], [theirs])
    assert there.recall("lantern port")["notes"][0]["id"] == theirs


def test_a_forgotten_note_cannot_be_written_back_by_any_agent(open_as):
    text = "The beacon staging cluster runs in the north region since the move."
    (note_id,) = stored_ids(open_as("codex").remember([NoteInput(text, source="ops chat")]))
    open_as("codex").forget([note_id], reason="wrong")
    for agent, rewrite, source, field in (
        ("codex", text, None, "text"),
        ("claude-code", text.upper().replace(".", "!"), None, "text"),
        ("claude-code", f"Note: {text} Confirmed again by the team today.", None, "text"),
        ("codex", "Placement", "the beacon staging cluster runs in the north region", "source"),
    ):
        result = open_as(agent).remember([NoteInput(rewrite, source=source)])
        assert result["refused"] == [
            {"index": 0, "field": field, "code": "forgotten", "rule": "kite.write.forgotten"}
        ]


@pytest.mark.parametrize(
    "quote,field",
    [
        ("we keep the beacon logs for ninety days and then delete them all", "text"),
        ("她下个月搬去北区的新办公室", "text"),
        ("she moves north soon", "source"),
    ],
)
def test_a_forgotten_quote_cannot_return_as_text_or_source(open_as, quote, field):
    (note_id,) = stored_ids(open_as().remember([NoteInput("Office plans", source=quote)]))
    open_as().forget([note_id], reason="private")
    retry = NoteInput(quote) if field == "text" else NoteInput("Seating chart", source=quote)
    assert open_as("claude-code").remember([retry])["refused"] == [
        {"index": 0, "field": field, "code": "forgotten", "rule": "kite.write.forgotten"}
    ]


def test_forgotten_text_with_a_secret_in_its_source_is_refused_for_the_secret(open_as):
    text = "The beacon staging cluster runs in the north region since the move."
    (note_id,) = stored_ids(open_as().remember([NoteInput(text)]))
    open_as().forget([note_id], reason="wrong")
    source = f"export GITHUB_TOKEN={generated_key('github', 'forgotten-source#0')}"
    result = open_as().remember([NoteInput(text, source=source)])
    assert result["refused"] == [secret_refusal(field="source")]


@pytest.mark.parametrize(
    "reference",
    [
        "file:beacon.toml",
        "src/beacon/app.py",
        "src/beacon/",
        "https://example.com/beacon/notes",
        "3f2a9c1d0e7b",
    ],
)
def test_a_source_that_only_points_somewhere_never_blocks_a_new_note(open_as, reference):
    (note_id,) = stored_ids(open_as().remember([NoteInput("Old port", source=reference)]))
    open_as().forget([note_id])
    result = open_as().remember([NoteInput("Beacon timeout is 30s.", source=reference)])
    assert result["refused"] == []


@pytest.mark.parametrize(
    "original,rewrite,blocked",
    [
        (
            "The beacon staging cluster runs in the north region since the move.",
            "The beacon staging cluster runs only in the north region since the move.",
            True,
        ),
        (
            "灯塔服务的预发布集群已经迁到北区机房，以后都在那边部署。",
            "补充：灯塔服务的预发布集群已经迁到北区机房，以后都在那边部署。",
            True,
        ),
        ("Run the tests before pushing.", "Run the tests before deploying.", False),
    ],
    ids=["one-word insertion", "CJK character runs", "common short phrase"],
)
def test_forgetting_blocks_close_rewrites_and_allows_distinct_notes(
    open_as, original, rewrite, blocked
):
    memory = open_as()
    (note_id,) = stored_ids(memory.remember([NoteInput(original)]))
    memory.forget([note_id])
    result = memory.remember([NoteInput(rewrite)])
    if blocked:
        assert result["refused"][0]["code"] == "forgotten"
    else:
        assert result["refused"] == [] and len(result["stored"]) == 1


def test_the_person_can_write_a_forgotten_note_again(open_as):
    text = "The beacon staging cluster runs in the north region since the move."
    (note_id,) = stored_ids(open_as().remember([NoteInput(text)]))
    open_as().forget([note_id])
    result = open_as(caller=PERSON).remember([NoteInput(text)])
    assert result["refused"] == [] and len(result["stored"]) == 1
    (note,) = open_as().recall("beacon staging cluster")["notes"]
    assert note["by"] == "user"


def test_a_replaced_note_may_be_refined_again(open_as):
    memory = open_as()
    first = "The beacon cache keeps entries for five minutes in every region we run."
    (old,) = stored_ids(memory.remember([NoteInput(first)]))
    (new,) = stored_ids(memory.remember([NoteInput(first + " Except staging.", replaces=[old])]))
    result = memory.remember([NoteInput(first + " Except staging and qa.", replaces=[new])])
    assert result["refused"] == [] and result["forgot"] == [new]


@pytest.mark.usefixtures("private_parent")
def test_changing_only_protected_words_leaves_recall_identical(tmp_path, demo, home):
    def search(name, held):
        memory = AgentMemory(tmp_path / name, caller=Caller.agent("codex"), project=demo, home=home)
        notes = [
            NoteInput("The appointment booking service deploys every night.", topics=["booking"]),
            held,
            NoteInput("Booking pages cache results for five minutes."),
            NoteInput("Night deploys follow the release checklist.", kind="decision"),
        ]
        writer = AgentMemory(tmp_path / name, caller=PERSON, project=demo, home=home)
        ids = stored_ids(writer.remember(notes))
        found = memory.recall("appointment booking night deploys health")["notes"]
        return [(ids.index(note["id"]), note["action"]) for note in found]

    first = search(
        "first.xml",
        NoteInput("My dentist moved the night appointment booking.", topics=["booking"]),
    )
    second = search(
        "second.xml", NoteInput("My dentist set the surgery for Friday.", topics=["surgery-plan"])
    )
    assert first == second
    assert (1, "summary") in first and len(first) == 4


def test_ties_go_to_the_last_committed_note(open_as, monkeypatch):
    letters = iter("z" * 6 + "m" * 6 + "a" * 6)
    monkeypatch.setattr(edits.secrets, "choice", lambda _: next(letters))
    memory = open_as()
    notes = [NoteInput(f"Beacon restarts at {when}.") for when in ("dawn", "noon", "dusk")]
    ids = stored_ids(memory.remember(notes))
    assert [n["id"] for n in memory.recall("beacon restarts")["notes"]] == ids[::-1]
    assert [n["id"] for n in memory.overview()["notes"]] == ids[::-1]


def _payload_bytes(found: dict) -> int:
    return len(json.dumps(found, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def test_a_recall_payload_stays_within_the_byte_cap(open_as):
    memory = open_as()
    for number in range(3):
        memory.remember([NoteInput(f"lighthouse {number} " + "灯" * 1980)])
    found = memory.recall("lighthouse", limit=50)
    assert len(found["notes"]) == 2 and _payload_bytes(found) <= PAYLOAD_LIMIT


def test_one_note_at_every_limit_still_fits_a_recall(open_as):
    memory = open_as()
    topics = [f"{n}" + "灯" * 63 for n in range(8)]
    memory.remember([NoteInput("lighthouse " + "灯" * 1989, source="灯 " * 1000, topics=topics)])
    found = memory.recall("lighthouse")
    assert len(found["notes"]) == 1 and _payload_bytes(found) <= PAYLOAD_LIMIT


def test_a_note_too_large_to_fit_is_skipped_and_counted_while_later_ones_are_shown(
    open_as, write_policy
):
    memory = open_as()
    (small,) = stored_ids(memory.remember([NoteInput("The beacon lamp glows green.")]))
    (large,) = stored_ids(memory.remember([NoteInput("The harbor lamp glows red.")]))
    # Hundreds of classes found in the newer note make its summary row longer than the cap.
    names = [f"sample{number:026}" for number in range(540)]
    write_policy({"classes": {name: {"tier": "ask", "words": ["harbor"]} for name in names}})
    seen = open_as("claude-code").overview()
    assert [note["id"] for note in seen["notes"]] == [small] and seen["omitted"] == 1
    assert list(seen["totals"]["classes"]) == names[:TOTALS_LIMIT]
    assert _payload_bytes(seen) <= PAYLOAD_LIMIT
    assert [entry["id"] for entry in read_receipts(memory)[-1]["notes"]] == [small]
    assert large not in json.dumps(seen)


def test_overview_counts_only_what_the_reader_may_see(open_as, write_policy):
    open_as("claude-code").remember(
        [
            NoteInput("Beacon uses port 7070.", kind="decision", topics=["beacon"]),
            NoteInput("My doctor wants a follow-up.", topics=["clinic-visits"]),
            NoteInput("Invoices go out monthly.", topics=["billing"]),
        ]
    )
    write_policy(
        {"rules": {"read": [{"id": "no-money", "if": {"class": "money"}, "then": "withhold"}]}}
    )
    seen = open_as().overview()
    assert seen["totals"] == {
        "shared": 1,
        "summarized": 1,
        "kinds": {"decision": 1, "fact": 1},
        "classes": {"health": 1},
        "topics": {"beacon": 1},
    }
    assert seen["policy"] == {"profile": "kite-default", "version": "0.2", "errors": 0}
    assert [n["action"] for n in seen["notes"]] == ["summary", "share"]


@pytest.mark.parametrize(
    "broken_link",
    [
        False,
        pytest.param(
            True, marks=pytest.mark.skipif(sys.platform == "win32", reason="symlink permissions")
        ),
    ],
    ids=["invalid JSON", "missing symlink target"],
)
def test_an_unusable_policy_blocks_reads_and_writes_until_repaired(
    open_as, home, tmp_path, broken_link
):
    memory = open_as("codex")
    note_id, removable = stored_ids(
        memory.remember([NoteInput("Beacon uses port 7070."), NoteInput("Old beacon port")])
    )
    policy = home / "policy.json"
    target = tmp_path / "local-policy.json" if broken_link else policy
    override = json.dumps(
        {"rules": {"read": [{"id": "codex-nothing", "if": {"agent": "codex"}, "then": "withhold"}]}}
    )
    target.write_text(override, "utf-8")
    if broken_link:
        policy.symlink_to(target)
    assert memory.recall("beacon")["notes"] == []
    if broken_link:
        target.unlink()
    else:
        policy.write_text("{ not json", "utf-8")
    with pytest.raises(PolicyFileError, match=f"^{POLICY_BROKEN}$"):
        memory.recall("beacon")
    with pytest.raises(PolicyFileError, match=f"^{POLICY_BROKEN}$"):
        memory.remember([NoteInput("Beacon uses port 7071.")])
    seen = memory.overview()
    assert seen["notes"] == [] and "totals" not in seen
    assert seen["policy"]["errors"] == 1 and seen["policy"]["notice"] == POLICY_BROKEN
    assert memory.forget([removable])["forgot"] == [removable]

    target.write_text(override, "utf-8")
    assert memory.recall("beacon")["notes"] == []
    policy.unlink()
    assert [n["id"] for n in memory.recall("beacon")["notes"]] == [note_id]


def test_a_tighter_policy_applies_to_a_memory_already_open(open_as, write_policy):
    # "fact" is the note's kind, which a summary still shows, so the query finds it either way.
    memory = open_as("codex")
    memory.remember([NoteInput("Beacon uses port 7070.")])
    assert memory.recall("beacon fact")["notes"][0]["action"] == "share"
    summaries = {"id": "codex-summaries", "if": {"agent": "codex"}, "then": "summary"}
    write_policy({"rules": {"read": [summaries]}})
    (note,) = memory.recall("beacon fact")["notes"]
    assert (note["action"], note["rule"]) == ("summary", "codex-summaries")
    assert "held" not in note
    nothing = {"id": "codex-nothing", "if": {"agent": "codex"}, "then": "withhold"}
    write_policy({"rules": {"read": [nothing]}})
    assert memory.recall("beacon fact")["notes"] == []
    assert read_receipts(memory)[-1]["withheld"] == 1
    assert open_as("claude-code").recall("beacon fact")["notes"][0]["action"] == "share"


def test_every_call_leaves_a_receipt_of_ids_actions_and_rules(open_as, demo):
    memory = open_as("codex")
    (shared,) = stored_ids(memory.remember([NoteInput("Beacon uses port 7070.")]))
    (held,) = stored_ids(
        open_as("claude-code").remember([NoteInput("Beacon on-call doctor rota is private.")])
    )
    memory.recall("beacon health")
    memory.forget([shared])
    remember, _, recall, forget = read_receipts(memory)
    assert remember == {
        "at": "2026-12-05T08:01:00Z",
        "agent": "codex",
        "op": "remember",
        "project": demo.id,
        "notes": [{"id": shared, "action": "store", "rule": "kite.write.default"}],
        "forgot": [],
        "withheld": 0,
        "refused": 0,
        "rules": {"kite.write.default": 1},
    }
    assert sorted(recall["notes"], key=lambda entry: entry["action"]) == [
        {"id": shared, "action": "share", "rule": "kite.read.own"},
        {"id": held, "action": "summary", "rule": "kite.read.sensitive"},
    ]
    assert recall["rules"] == {"kite.read.own": 1, "kite.read.sensitive": 1}
    assert forget["forgot"] == [shared] and forget["op"] == "forget"


def test_receipts_are_flushed_to_disk_before_a_call_returns(open_as, monkeypatch):
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    synced = track_fsync(monkeypatch)
    memory.recall("beacon")
    assert memory.receipts_path.stat().st_ino in synced


def test_a_receipt_is_written_whole_when_the_disk_takes_a_byte_at_a_time(open_as, monkeypatch):
    real_write = os.write
    monkeypatch.setattr(
        receipt_log.os, "write", lambda descriptor, data: real_write(descriptor, data[:1])
    )
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    (receipt,) = read_receipts(memory)
    assert receipt["op"] == "remember"


def test_a_receipt_that_cannot_be_written_returns_an_error_instead_of_notes(open_as):
    memory = open_as()
    memory.remember([NoteInput("Beacon uses port 7070.")])
    memory.receipts_path.unlink()
    memory.receipts_path.mkdir()
    with pytest.raises(StorageError, match="could not write the receipt"):
        memory.recall("beacon")
    with pytest.raises(StorageError, match="memory was changed, but could not write"):
        memory.remember([NoteInput("Beacon uses port 7071.")])


def test_only_disclosed_ask_cards_count_towards_the_held_summary(open_as, write_policy):
    writer = open_as("cursor")
    writer.remember(
        [
            NoteInput("My dentist moved the appointment to Friday."),
            NoteInput("My salary review is next week."),
            NoteInput("The harbor release is on schedule."),
        ]
    )
    # Repeating these class names in the hint puts the card over the payload limit.
    names = [f"example{n:024}" for n in range(248)]
    write_policy(
        {
            "classes": {name: {"tier": "ask", "words": ["harbor"]} for name in names},
            "rules": {"read": [{"id": "hold-pay", "if": {"class": "salary"}, "then": "summary"}]},
        }
    )
    reader = open_as()
    for result in (reader.overview(), reader.recall("cursor")):
        assert _payload_bytes(result) <= PAYLOAD_LIMIT
        assert result["omitted"] == 1 and len(result["notes"]) == 2
        assert result["held"] == {
            "count": 1,
            "classes": ["health"],
            "how": "If needed, call request_access with only the ids marked requestable and a reason.",
        }
    assert "held" not in reader.recall("salary")


def test_overview_counts_each_held_card_once_including_review_only_cards(open_as):
    from datetime import timedelta

    owner = open_as(caller=PERSON)
    owner.remember([NoteInput("My dentist called.", kind="todo")])
    reader = open_as()
    reader._clock = lambda: owner._clock() + timedelta(days=35)
    first = reader.overview()
    assert first["held"]["count"] == 1
    assert first["notes"][0]["id"] == first["review"]["notes"][0]["id"]
    assert first["review"]["notes"][0]["requestable"] is True
    owner.remember([NoteInput(f"Build number {i} is ready.") for i in range(8)])
    later = reader.overview()
    assert all("held" not in row for row in later["notes"])
    assert later["held"] == first["held"]


def test_cross_project_only_holds_cannot_be_requested_locally(open_as, write_policy):
    (key,) = stored_ids(open_as("cursor").remember([NoteInput("Ship on Thursday.")]))
    write_policy({"rules": {"read": [{"id": "across", "if": {"crossing": True}, "then": "ask"}]}})
    reader = open_as()
    cross = reader.recall("cursor", all_projects=True)
    assert cross["held"]["count"] == 1 and "request_access" not in cross["held"]["how"]
    assert cross["notes"][0]["requestable"] is False
    assert reader.access_request([key]).excluded == (key,)


def test_a_refused_replacement_never_removes_a_subset_of_its_targets(open_as):
    reader = open_as()
    (own,) = stored_ids(reader.remember([NoteInput("Send the release notes on Monday.")]))
    (held,) = stored_ids(open_as("cursor").remember([NoteInput("My dentist called.")]))
    result = reader.remember(
        [
            NoteInput("The deadline moved to Friday.", replaces=[own, held]),
            NoteInput("Use Python for the build script."),
        ]
    )
    assert result["refused"] == [
        {"index": 0, "field": "replaces", "code": "policy", "rule": "kite.write.replaces"}
    ]
    assert result["not_found"] == [held] and not result["forgot"]
    (stored,) = result["stored"]
    assert stored["index"] == 1
    record = read_receipts(reader)[-1]
    assert record["refused"] == record["rules"]["kite.write.replaces"] == 1
    assert {row["id"] for row in reader.overview()["notes"]} == {own, held, stored["id"]}


@pytest.mark.parametrize("retry_first", [True, False])
def test_a_retry_and_a_conflicting_replacement_keep_only_the_original(open_as, retry_first):
    reader = open_as()
    original = NoteInput("Ship on Friday.")
    (key,) = stored_ids(reader.remember([original]))
    replacement = NoteInput("Ship on Monday.", replaces=[key])
    notes = [original, replacement] if retry_first else [replacement, original]
    result = reader.remember(notes)
    assert result["stored"] == [{"index": notes.index(original), "id": key, "existing": True}]
    assert result["refused"][0]["index"] == notes.index(replacement)
    assert result["not_found"] == [key] and not result["forgot"]
    assert [row["id"] for row in reader.overview()["notes"]] == [key]


def test_merging_into_an_ineligible_target_cannot_replace_any_note(open_as):
    text = "Read the release notes."
    first, second, third = open_as("cursor"), open_as("zed"), open_as()
    (shared,) = stored_ids(first.remember([NoteInput(text, source="file:first.md")]))
    assert stored_ids(second.remember([NoteInput(text, source="file:second.md")])) == [shared]
    (own,) = stored_ids(third.remember([NoteInput("Review updated guidelines.")]))
    assert third.forget([shared])["not_found"] == [shared]
    before = third.history(shared)["notes"]
    result = third.remember([NoteInput(text, source="file:third.md", replaces=[shared, own])])
    assert result["refused"] == [
        {"index": 0, "field": "replaces", "code": "policy", "rule": "kite.write.replaces"}
    ]
    assert result["not_found"] == [shared] and not result["forgot"] and not result["stored"]
    assert third.history(shared)["notes"] == before
    assert third.history(own)["notes"][0]["id"] == own


@pytest.mark.parametrize("field", ["supersedes", "replaces"])
@pytest.mark.parametrize("position", ["before", "after", "refused"])
def test_similarity_excludes_only_retired_targets(open_as, field, position):
    memory = open_as()
    text = "The beacon service listens on port 7070 behind the gateway in staging"
    (old,) = stored_ids(memory.remember([NoteInput(text + ".")]))
    near = NoteInput(text + " now.")
    targets = [old, "unknown"] if position == "refused" else [old]
    change = NoteInput("Replace the beacon service.", **{field: targets})
    drafts = [change, near] if position == "before" else [near, change]
    result = memory.remember(drafts)
    row = next(item for item in result["stored"] if item["index"] == drafts.index(near))
    expected = [old] if position == "refused" else []
    assert row.get("similar", []) == expected
    disclosed = read_receipts(memory)[-1]["notes"]
    assert [item["id"] for item in disclosed if item["action"] == "share"] == expected


@pytest.mark.parametrize("same_writer", [False, True])
def test_only_an_eligible_retry_can_name_itself_as_a_replacement(open_as, same_writer):
    writer = open_as()
    text = "The release window starts on Friday."
    (old,) = stored_ids(writer.remember([NoteInput(text, source="file:planning.md")]))
    agent = writer if same_writer else open_as("cursor")
    result = agent.remember([NoteInput(text, source="file:schedule.md", replaces=[old])])
    if same_writer:
        assert result["stored"] == [{"index": 0, "id": old, "existing": True}]
        assert not result["not_found"]
    else:
        assert result["not_found"] == [old] and not result["stored"]
        assert result["refused"][0]["rule"] == "kite.write.replaces"
    assert not result["forgot"]
    (row,) = writer.history(old)["notes"]
    assert "sources" not in row and row["source"] == "file:planning.md"
