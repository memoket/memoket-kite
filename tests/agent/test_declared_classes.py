"""Sensitivity declared by the writer of a note."""

import json
import sqlite3
from contextlib import closing

import pytest

from memoket_kite import StorageError
from memoket_kite.agent import PERSON, NoteInput
from memoket_kite.agent.access.reader import SessionScopes
from memoket_kite.agent.mcp import create_server
from memoket_kite.agent.storage.maintenance.archive import read_export
from memoket_kite.agent.storage.maintenance.recovery import (
    export_memory,
    export_notes,
    import_memory,
    repair_memory,
)
from memoket_kite.governance.policy import default_policy

from .helpers import assert_absent_from_files, read_receipts, remember_id, secret_refusal

TEXT = "Move the demo to Friday."
PRIVATE = "Move the demo, Dan's scan is that morning."
CUSTOM = {"tier": "ask", "words": ["orchid"], "talkOnly": True, "context": ["orchid"]}


@pytest.mark.anyio
async def test_remember_schema_and_individual_refusals(open_as, home, write_policy):
    sdk = pytest.importorskip("mcp")
    write_policy({"classes": {"garden": CUSTOM}})
    unknown = "do-not-repeat-this"
    notes = [
        {"text": TEXT, "sensitive": [unknown]},
        {"text": TEXT, "sensitive": ["family"] * 9},
        {"text": TEXT, "sensitive": [23]},
        {"text": TEXT, "sensitive": ["garden"] * 8},
        {"text": "Cut the release."},
    ]
    async with sdk.Client(create_server(open_as())) as client:
        tools = {tool.name: tool for tool in (await client.list_tools()).tools}
        field = tools["remember"].input_schema["$defs"]["Note"]["properties"]["sensitive"]
        assert field["maxItems"] == 8 and field["items"]["type"] == "string"
        assert '"out Thursday, the scan is that morning" is health.' in field["description"]
        answer = await client.call_tool("remember", {"notes": notes})
    assert unknown not in answer.content[0].text
    result = json.loads(answer.content[0].text)
    assert [item["index"] for item in result["stored"]] == [3, 4]
    assert [item["index"] for item in result["refused"]] == [0, 1, 2]
    for refusal in result["refused"]:
        assert (refusal["code"], refusal["field"]) == ("invalid", "sensitive")
        assert all(name in refusal["notice"] for name in (*default_policy().classes, "garden"))
    assert_absent_from_files(home, unknown)
    assert open_as("zed").overview()["totals"]["classes"] == {"garden": 1}


def test_invalid_sensitive_types_and_names(open_as):
    values = ["health", None, [None], [[]], ["Health"], ["health", ""]]
    result = open_as().remember([NoteInput(TEXT, sensitive=value) for value in values])
    assert [row["field"] for row in result["refused"]] == ["sensitive"] * len(values)


def test_never_declarations_refuse_without_keychain_offers(open_as, write_policy):
    write_policy({"classes": {"garden": CUSTOM | {"tier": "never"}}})
    memory = open_as()
    notes = [
        NoteInput(TEXT, sensitive=["secret"]),
        NoteInput("DB_PASSWORD=juniper-B472", sensitive=["secret"]),
        NoteInput("Ship today.", sensitive=["garden"]),
    ]
    assert memory.secret_offer(notes) is None
    result = memory.remember(notes)
    assert not result["stored"]
    assert result["refused"] == [
        secret_refusal(0, "sensitive"),
        secret_refusal(1, "sensitive"),
        {"index": 2, "field": "sensitive", "code": "never", "rule": "kite.write.secret"},
    ]


def test_own_rule_filters_counts_and_review(memory_as, other, clock):
    writer, reader = memory_as(), memory_as("zed")
    key = remember_id(writer, PRIVATE, kind="todo", sensitive=["health", "personal"])
    assert writer.history(key)["notes"][0]["rule"] == "kite.read.own"
    cross = memory_as(project=other).history(key, all_projects=True)["notes"][0]
    assert cross["held"] == "ask" and not cross["requestable"]
    clock.advance(days=40)
    overview = reader.overview()
    assert overview["totals"]["classes"] == {"health": 1, "personal": 1}
    for result in (overview, overview["review"], reader.review(), reader.recall("health")):
        (card,) = result["notes"]
        assert card["classes"] == ["health", "personal"] and "text" not in card
    assert reader.query({"where": {"classes": ["personal"]}, "select": "count"}) == {
        "count": 1,
        "shared": 0,
        "summarized": 1,
    }
    assert reader.query({"select": "classes"})["values"] == [
        {"value": name, "count": 1} for name in ("health", "personal")
    ]


def test_recognition_and_declarations_need_one_permission(open_as, owner):
    writer, reader = open_as("cursor"), open_as()
    key = remember_id(
        writer, TEXT, source="My dentist appointment is tomorrow.", sensitive=["salary"]
    )
    request = reader.access_request([key])
    assert request.classes == ("health", "salary")
    assert request.card_classes == ((key, request.classes),)
    once = SessionScopes(classes={frozenset({"health"})})
    owner.add_grant("codex", ["salary"])
    assert reader.history(key, once=once)["notes"][0]["held"] == "ask"
    assert reader.answer_access(request, "once", once=once)["granted"]
    plan = {"where": {"classes": ["salary"]}}
    assert reader.query(plan, once=once)["notes"][0]["rule"] == "kite.read.once"
    owner.add_grant("codex", ["health", "salary"])
    assert reader.query(plan)["notes"][0]["rule"] == "kite.read.granted"
    remember_id(writer, TEXT, sensitive=["legal"])
    assert reader.history(key, once=once)["notes"][0]["held"] == "ask"


def test_declaration_cannot_bypass_ordered_rules(open_as, write_policy):
    allow = {"id": "public", "if": {"class": "garden"}}
    block = {"id": "private", "if": {"class": "health"}}
    rules = {
        "read": [allow | {"then": "share"}, block | {"then": "withhold"}],
        "write": [
            allow | {"id": "save", "then": "store"},
            block | {"id": "stop", "then": "refuse"},
        ],
    }
    policy = {"classes": {"garden": CUSTOM}, "rules": rules}
    write_policy(policy)
    writer = open_as()
    draft = NoteInput("My dentist appointment is tomorrow.", sensitive=["garden"])
    assert writer.remember([draft])["refused"][0]["rule"] == "stop"
    declared = NoteInput(TEXT, sensitive=["garden", "health"])
    assert writer.remember([declared])["refused"][0]["rule"] == "stop"
    del rules["write"]
    write_policy(policy)
    for note in (draft, declared):
        key = remember_id(writer, note.text, sensitive=note.sensitive)
        assert not writer.history(key)["notes"]


@pytest.mark.parametrize("original", [{"sensitive": ["launch"]}, {"source": "The orchid plan"}])
def test_retry_checks_the_stored_contribution(open_as, write_policy, original):
    rule = {"id": "no-mix", "if": {"class": "launch", "tier": "ask"}, "then": "refuse"}
    launch = {"tier": "task", "words": ["orchid"]}
    write_policy({"classes": {"launch": launch}, "rules": {"write": [rule]}})
    writer = open_as()
    remember_id(writer, TEXT, **original)
    before = writer._file.snapshot()
    result = writer.remember([NoteInput(TEXT, sensitive=["health"])])
    assert not result["stored"] and result["refused"][0]["rule"] == "no-mix"
    assert writer._file.snapshot() == before


def test_retry_adds_classes_despite_a_forgotten_source(open_as, write_policy):
    first, second = open_as(), open_as("cursor")
    source = "The plan says the demo moves to Friday for everyone."
    key = remember_id(first, TEXT, source=source)
    assert remember_id(second, TEXT, source=source) == key
    first.forget([key], reason="private")
    assert remember_id(second, TEXT, source=source) == key
    stop = {"id": "stop", "if": {"class": "health"}, "then": "refuse"}
    write_policy({"rules": {"write": [stop]}})
    result = second.remember([NoteInput(TEXT, source=source, sensitive=["health"])])
    assert not result["stored"] and result["refused"][0]["rule"] == "stop"
    write_policy({})
    assert remember_id(second, TEXT, source=source, sensitive=["health"]) == key
    assert second._file.snapshot().notes[0].sensitive == ("health",)


def test_removed_class_stays_held_after_policy_reload(open_as, write_policy):
    write_policy({"classes": {"garden": CUSTOM}})
    writer, reader = open_as(), open_as("zed")
    key = remember_id(writer, TEXT, sensitive=["garden"])
    assert reader.access_request([key]).classes == ("garden",)
    write_policy({})
    assert reader.history(key)["notes"][0]["classes"] == ["garden"]
    assert reader.access_request([key]).classes == ("garden",)
    (refusal,) = writer.remember([NoteInput(TEXT, sensitive=["garden"])])["refused"]
    assert refusal["code"] == "invalid"
    write_policy({"classes": {"garden": CUSTOM | {"tier": "never"}}})
    assert not writer.history(key)["notes"]


def test_retries_tighten_only_the_callers_contribution(open_as):
    first, second, reader = open_as(), open_as("zed"), open_as("cursor")
    key = remember_id(first, TEXT)
    draft = NoteInput(TEXT, sensitive=["family"])
    retry = NoteInput(TEXT, sensitive=["legal"])
    merged, existing = second.remember([draft, retry])["stored"]
    assert merged["merged"] and existing == {"index": 1, "id": key, "existing": True}
    assert reader.access_request([key]).classes == ("family", "legal")
    assert remember_id(first, TEXT, sensitive=["money"]) == key
    assert read_receipts(first)[-1]["notes"] == [
        {"id": key, "action": "existing", "rule": "kite.write.default"}
    ]
    assert remember_id(second, TEXT, sensitive=["family"]) == key
    assert reader.access_request([key]).classes == ("family", "legal", "money")
    assert first.forget([key])["withdrawn"] == [key]
    assert reader.access_request([key]).classes == ("family", "legal")
    assert second.history(key)["notes"][0]["rule"] == "kite.read.own"


def test_held_match_does_not_reveal_another_writers_declarations(open_as, moved):
    replies = []
    for make, names in ((open_as, ["family"]), (moved, ["family", "health"])):
        held = remember_id(make("cursor"), TEXT, sensitive=names)
        reader = make()
        draft = NoteInput(TEXT, sensitive=["health"])
        result = reader.remember([draft, draft], include_titles=True)
        key = result["stored"][0]["id"]
        assert key != held and held not in json.dumps(result)
        assert reader.access_request([held]).classes == tuple(names)
        replies.append(json.dumps(result).replace(key, "new"))
    assert replies[0] == replies[1]


def test_archive_format_tracks_each_contributor(open_as, exported_xml):
    first, second = open_as(), open_as("zed")
    old = remember_id(first, "Move the demo to Thursday.")
    key = remember_id(first, TEXT, supersedes=[old])
    assert remember_id(second, TEXT) == key
    plain = exported_xml().read_bytes()
    assert b'format="1"' in plain and b"sensitive" not in plain
    assert remember_id(second, TEXT, sensitive=["health"]) == key
    assert b'format="2"' in exported_xml().read_bytes()
    second.forget([key])
    assert b'format="1"' in exported_xml().read_bytes()
    assert remember_id(first, TEXT, sensitive=["health"]) == key
    assert b'format="2"' in exported_xml().read_bytes()


def test_declared_classes_survive_history_repair_and_exports(
    open_as, memory_file, home, tmp_path, moved
):
    first = open_as()
    key = remember_id(first, TEXT)
    assert remember_id(open_as("cursor"), TEXT, sensitive=["salary"]) == key
    assert remember_id(first, TEXT, sensitive=["legal"]) == key
    head = remember_id(first, "Move the demo to Monday.", supersedes=[key], sensitive=["health"])
    memory_file.unlink()
    assert repair_memory(memory_file, home)["state"] == "restored"
    archive, lines = tmp_path / "backup.tar.gz", tmp_path / "notes.jsonl"
    export_memory(archive, memory_file, home)
    assert read_export(archive)[0]["memory_format"] == 2
    export_notes(lines, memory_file, home)
    old, new = map(json.loads, lines.read_text().splitlines())
    assert old["sensitive"] == ["legal"] and old["sources"][0]["sensitive"] == ["salary"]
    assert new["sensitive"] == ["health"]
    import_memory(archive, moved.path, moved().home)
    previous, current = moved("zed").history(head)["notes"]
    assert previous["classes"] == ["legal", "salary"] and previous["superseded_by"] == head
    assert current["classes"] == ["health"]
    (moved().home / "policy.json").write_text('{"classes":{"salary":{"tier":"never"}}}')
    with pytest.raises(StorageError, match="kite.write.secret"):
        import_memory(archive, moved.path, moved().home, accept_policy=True)


def test_project_move_and_dotted_id_migration(open_as, other, demo, memory_file):
    remember_id(open_as(), TEXT, sensitive=["health"])
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        db.execute("UPDATE notes SET id='early.id'")
    target = open_as(project=other, caller=PERSON)
    (key,) = target.move_project(demo.id)["moved"]
    assert "." not in key
    assert open_as("zed", project=other).history(key)["notes"][0]["classes"] == ["health"]


def test_cli_repeatable_sensitive(kite, open_as, capsys):
    with pytest.raises(SystemExit) as stopped:
        kite("remember", "--help")
    assert stopped.value.code == 0 and "--sensitive" in capsys.readouterr().out
    code, _, _ = kite("remember", TEXT, "--sensitive", "legal", "--sensitive", "family")
    assert code == 0
    assert open_as().overview()["notes"][0]["classes"] == ["family", "legal"]
    assert kite("remember", TEXT, "--sensitive", "health")[0] == 0
    assert [row["classes"] for row in open_as().overview()["notes"]] == [
        ["health"],
        ["family", "legal"],
    ]
    code, _, error = kite("remember", TEXT, "--sensitive", "unlisted")
    assert code == 1 and "health" in error and "unlisted" not in error


def test_retry_cannot_override_a_hold_with_an_ordered_allow_rule(open_as, write_policy):
    rules = [
        {"id": "allow", "if": {"class": "money"}, "then": "share"},
        {"id": "combined", "if": {"class": "release", "tier": "ask"}, "then": "withhold"},
    ]
    write_policy({"classes": {"release": CUSTOM | {"tier": "task"}}, "rules": {"read": rules}})
    writer = open_as()
    key = remember_id(writer, TEXT, sensitive=["release", "health"])
    assert not writer.history(key)["notes"]
    reader = open_as("zed")
    held = remember_id(writer, PRIVATE, sensitive=["health"])
    assert reader.history(held)["notes"][0]["held"] == "ask"
    assert remember_id(writer, PRIVATE, sensitive=["money"]) == held
    assert reader.history(held)["notes"][0]["held"] == "ask"


def test_same_batch_retry_tightens_new_note(open_as):
    notes = [NoteInput(TEXT, sensitive=names) for names in ([], ["legal"], ["money"], [])]
    first, *retries = open_as().remember(notes)["stored"]
    assert all(row["id"] == first["id"] and row["existing"] for row in retries)
    assert open_as("zed").access_request([first["id"]]).classes == ("legal", "money")


def test_session_declaration_never_changes_another_writer(open_as):
    key = remember_id(open_as("zed"), TEXT, sensitive=["health"])
    reader = open_as()
    once = SessionScopes(classes={frozenset({"health"})})
    retry = NoteInput(TEXT, sensitive=["family"])
    (saved,) = reader.remember([retry], once=once)["stored"]
    assert saved["id"] != key
    assert reader.access_request([key]).classes == ("health",)
    assert open_as("zed").access_request([saved["id"]]).classes == ("family",)


def test_unrepresentable_stored_class_falls_back_to_personal(open_as, memory_file):
    key = remember_id(open_as(), TEXT, sensitive=["health"])
    with closing(sqlite3.connect(memory_file, isolation_level=None)) as db:
        db.execute("UPDATE notes SET sensitive='old.class'")
    assert open_as("zed").access_request([key]).classes == ("personal",)
