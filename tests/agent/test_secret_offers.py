"""Keychain prompts, placeholders and recovery after failed writes."""

import json
import re
import shlex
from types import SimpleNamespace

import pytest

from memoket_kite.agent.access import keychain, secret_names, secret_offers
from memoket_kite.agent.mcp import create_server
from memoket_kite.agent.operations.writes import SECRET_NOTICE
from memoket_kite.agent.storage import receipt_log
from memoket_kite.agent.storage.notes.edit import Edit
from memoket_kite.errors import StorageError
from memoket_kite.governance.conformance import generated_key

from .helpers import answer_with, assert_absent_from_files, read_receipts

Client = pytest.importorskip("mcp").Client

pytestmark = [pytest.mark.anyio, pytest.mark.usefixtures("backend")]
KEY = generated_key("github", "secret-detection-github#0")
PASSWORD = "juniper-B472"
PIN = "482 913"
PUBLIC = {"text": "Build the release on Tuesday."}


async def _offer(memory, notes, answer="keep", mode="legacy"):
    questions = []

    person = answer_with(questions, answer) if answer else None
    async with Client(create_server(memory), mode=mode, elicitation_callback=person) as client:
        result = await client.call_tool("remember", {"notes": notes})
    assert not result.is_error, result.content
    for secret in (PASSWORD, PIN, KEY):
        assert all(secret not in q.model_dump_json() for q in questions)
        assert secret not in result.content[0].text
    records = read_receipts(memory)
    assert records[-1]["op"] == "remember"
    data = json.loads(result.content[0].text)
    assert records[-1]["refused"] == len(data["refused"])
    return questions, data


@pytest.mark.parametrize("mode", ["legacy", "auto"])
async def test_one_question_covers_secrets_in_text_source_and_topics(
    open_as, home, backend, mode, terminal
):
    memory = open_as()
    notes = [
        {"text": f'🔑 DB_PASSWORD="{PASSWORD}"', "source": f"Door PIN: {PIN}"},
        {"text": "Publish the draft.", "topics": [KEY, "release"]},
        PUBLIC,
    ]
    questions, data = await _offer(memory, notes, mode=mode)
    (question,) = questions
    assert all(
        word in question.message
        for word in (
            "codex",
            "demo",
            "3 secrets",
            "2 notes",
            "system keychain",
            "placeholder",
        )
    )
    assert all(kind in question.message for kind in ("password", "pin", "github"))
    assert "DB_PASSWORD" not in question.message and "Door" not in question.message
    props = question.requested_schema["properties"]
    assert list(props) == ["answer"]
    assert props["answer"]["oneOf"] == [
        {"const": "keep", "title": "Keep"},
        {"const": "no", "title": "Don't keep"},
    ]
    assert not data["refused"] and len(data["stored"]) == 3
    first, second, _ = [row["id"] for row in data["stored"]]
    entries = secret_names.load(home)
    assert len(entries) == len(backend.values) == 3
    names = {value: name for name, value in backend.named.items()}
    assert [row["title"] for row in data["stored"]] == [
        '🔑 DB_PASSWORD="[secret]"',
        "Publish the draft. [secret]",
        PUBLIC["text"],
    ]
    assert set(data["stored"][0]["placeholders"]) == {names[PASSWORD], names[PIN]}
    assert data["stored"][1]["placeholders"] == [names[KEY]]
    assert "placeholders" not in data["stored"][2]
    for value, kind in ((PASSWORD, "password"), (PIN, "pin"), (KEY, "github")):
        assert re.fullmatch(f"codex-{kind}-[a-f0-9]{{4}}", names[value])
        assert_absent_from_files(home, value)
    assert {e.name: e.note for e in entries} == {
        names[PASSWORD]: first,
        names[PIN]: first,
        names[KEY]: second,
    }
    shown = {n["id"]: n for n in open_as("cursor").overview()["notes"]}
    assert (
        shown[first]["text"]
        == f'🔑 DB_PASSWORD="[secret {names[PASSWORD]} in the system keychain]"'
    )
    assert shown[first]["source"] == f"Door PIN: [secret {names[PIN]} in the system keychain]"
    assert (
        shown[second]["text"] == f"Publish the draft. [secret {names[KEY]} in the system keychain]"
    )
    assert shown[second]["topics"] == ["release"]

    code, listed, _ = terminal("secret", "list")
    assert code == 0 and set(listed.splitlines()) == set(backend.named)
    assert terminal("secret", "remove", names[PASSWORD])[0] == 0
    assert names[PASSWORD] not in backend.named
    assert memory.forget([second])["forgot"] == [second]
    assert not any(n["id"] == first for n in memory.overview()["notes"])
    code, listed, _ = terminal("secret", "list")
    assert code == 0
    for value in (PIN, KEY):
        assert backend.named[names[value]] == value
        assert f"{names[value]} (placeholder missing)" in listed


async def test_repeated_spans_across_a_single_note_have_distinct_names(open_as, backend):
    memory = open_as()
    questions, data = await _offer(memory, [{"text": f"Build {KEY} and ship {KEY}."}])
    assert len(questions) == 1 and len(data["stored"]) == 1
    assert list(backend.values.values()) == [KEY, KEY]
    (row,) = memory.overview()["notes"]
    assert all(f"[secret {name} in the system keychain]" in row["text"] for name in backend.named)


@pytest.mark.parametrize("mode", ["legacy", "auto"])
async def test_each_approved_submission_creates_a_new_item_and_placeholder(
    open_as, backend, home, mode
):
    memory = open_as()
    notes = [{"text": f"Door PIN: {PIN}", "source": "demo.md"}, PUBLIC]
    ids = set()
    for _ in range(2):
        questions, data = await _offer(memory, notes, mode=mode)
        assert len(questions) == 1 and not data["refused"]
        secret, ordinary = data["stored"]
        assert not secret.get("existing")
        ids.add(secret["id"])
    assert ordinary["existing"]
    entries = secret_names.load(home)
    assert len(ids) == len(entries) == len(backend.values) == 2
    assert {entry.note for entry in entries} == ids
    assert backend.named == {entry.name: PIN for entry in entries}


@pytest.mark.parametrize("mode", ["legacy", "auto"])
@pytest.mark.parametrize("tool", ["fake-security", "fake-secret-tool"])
async def test_keep_round_trips_the_multiline_body_through_the_adapter(
    open_as, home, monkeypatch, mode, tool
):
    memory = open_as()
    monkeypatch.setattr(keychain, "_SECURITY", "fake-security")
    adapter = keychain.Keychain(memory.path, tool)
    saved = []

    def run(operation, *args, data=b""):
        if operation == "store":
            if tool == "fake-security":
                assert args == ("-i",) and data.count(b"\n") == 1
                data = shlex.split(data.decode("ascii"))[-1].encode("ascii") + b"\n"
            saved.append(data)
            return b""
        assert operation == "read"
        if not saved:
            raise keychain.ItemNotFound("absent")
        return saved[0]

    monkeypatch.setattr(adapter, "_run", run)
    monkeypatch.setattr(keychain, "backend", lambda memory: adapter)
    body = "\n".join(generated_key("generic", f"body-{i}") for i in range(4))
    text = f"-----BEGIN PRIVATE KEY-----\n{body}\n-----END PRIVATE KEY-----"
    questions, data = await _offer(memory, [{"text": text}, PUBLIC], mode=mode)
    (question,) = questions
    assert "private-key" in question.message
    assert len(saved) == 1 and adapter.available()
    assert not data["refused"] and [row["index"] for row in data["stored"]] == [0, 1]
    (entry,) = secret_names.load(home)
    assert entry.note == data["stored"][0]["id"]
    assert secret_names.show(memory._file, entry.name) == body
    rows = {row["id"]: row for row in memory.overview()["notes"]}
    assert rows[entry.note]["text"] == text.replace(
        body, f"[secret {entry.name} in the system keychain]"
    )
    for line in body.splitlines():
        assert line not in question.model_dump_json() and line not in json.dumps(data)
        assert_absent_from_files(home, line)


async def test_mac_command_size_limit_does_not_report_a_keychain_outage(
    open_as, home, monkeypatch, backend
):
    memory = open_as()
    monkeypatch.setattr(keychain, "_SECURITY", "fake-security")
    adapter = keychain.Keychain(memory.path, "fake-security")
    monkeypatch.setattr(adapter, "get", backend.get)
    monkeypatch.setattr(adapter, "_run", lambda *a, **kw: pytest.fail("ran a command"))
    monkeypatch.setattr(keychain, "backend", lambda memory: adapter)
    text = '{"api_key":"' + "雪" * 1100 + '"}'
    _, data = await _offer(memory, [{"text": text}, PUBLIC])
    (row,) = data["refused"]
    assert "length" in row["notice"] and "unavailable" not in row["notice"]
    assert "雪" not in row["notice"] and not secret_names.load(home)
    assert [note["index"] for note in data["stored"]] == [1]


@pytest.mark.parametrize("answer", [None, "no", "decline", "cancel", "always"])
async def test_no_consent_refuses_the_secret_only(open_as, answer, backend, home):
    questions, data = await _offer(open_as(), [{"text": KEY}, PUBLIC], answer=answer)
    assert len(questions) == int(answer is not None)
    assert data["refused"][0]["notice"] == SECRET_NOTICE
    assert "title" not in data["refused"][0]
    assert [row["index"] for row in data["stored"]] == [1]
    assert not backend.values and not secret_names.load(home)


@pytest.mark.parametrize(
    "secrets",
    [
        [f'TOKEN="header {KEY} footer"'],
        [" ".join([KEY] * 4)],
        [KEY, KEY, KEY, KEY],
    ],
)
async def test_ambiguous_or_excessive_spans_are_never_offered(open_as, backend, secrets):
    questions, data = await _offer(open_as(), [PUBLIC, *({"text": s} for s in secrets)])
    assert not questions and not backend.values
    assert len(data["refused"]) == len(secrets)
    assert [row["index"] for row in data["stored"]] == [0]


@pytest.mark.parametrize("failure", ["unavailable", "second put"])
async def test_keychain_failure_keeps_ordinary_notes_and_rolls_back_values(
    open_as, backend, home, failure
):
    put = backend.put
    delete = backend.delete
    attempts, deleted = [], []

    def put_one(name, value):
        attempts.append(name)
        if backend.values:
            raise StorageError("could not put " + value)
        put(name, value)

    def remove(name):
        deleted.append(name)
        delete(name)

    backend.put = put_one
    backend.delete = remove
    backend.enabled = failure != "unavailable"
    memory = open_as()
    _, data = await _offer(memory, [PUBLIC, {"text": f"Stage {KEY} and ship {KEY}."}])
    assert "unavailable" in data["refused"][0]["notice"]
    assert "placeholders" not in json.dumps(data)
    if failure == "second put":
        assert len(set(attempts)) == len(attempts) == 2
        assert backend.put_count == 1 and deleted == attempts[:1]
    else:
        assert not attempts and not deleted
    assert not backend.values and not secret_names.load(home)
    assert [n["text"] for n in memory.overview()["notes"]] == [PUBLIC["text"]]


async def test_kept_values_still_require_a_writable_placeholder(open_as, backend, write_policy):
    write_policy({"rules": {"write": [{"id": "closed", "then": "refuse"}]}})
    _, data = await _offer(open_as(), [{"text": KEY}])
    assert data["refused"][0]["rule"] == "closed" and not backend.values


async def test_a_secret_in_a_new_source_is_not_lost_to_deduplication(open_as, backend, home):
    memory = open_as()
    _, first = await _offer(memory, [PUBLIC])
    _, data = await _offer(memory, [PUBLIC | {"source": KEY}])
    assert "existing" not in data["stored"][0]
    assert "may_supersede" not in data["stored"][0]
    note_id = data["stored"][0]["id"]
    assert note_id != first["stored"][0]["id"]
    (entry,) = secret_names.load(home)
    assert entry.note == note_id and backend.named == {entry.name: KEY}
    rows = {row["id"]: row for row in open_as().overview()["notes"]}
    assert rows[note_id]["source"] == f"[secret {entry.name} in the system keychain]"


async def test_login_placeholders_pass_secret_detection(open_as, backend):
    memory = open_as()
    _, result = await _offer(memory, [{"text": f"Login is sam / {PASSWORD}."}])
    assert not result["refused"]
    (name,) = backend.named
    assert backend.named[name] == PASSWORD
    (row,) = memory.overview()["notes"]
    assert row["text"] == f"Login is sam / [secret {name} in the system keychain]."


async def test_a_copy_of_the_password_in_the_source_blocks_the_offer(open_as, backend):
    memory = open_as()
    questions, result = await _offer(
        memory, [{"text": f"Password: {PASSWORD}", "source": f"Copy of {PASSWORD}"}]
    )
    assert not questions and not backend.values
    assert result["refused"][0]["code"] == "secret" and not memory.overview()["notes"]


@pytest.mark.parametrize("answer", ["keep", "no", "decline", "cancel", None])
async def test_copies_in_other_drafts_are_refused_before_writing_or_echoing(
    open_as, home, backend, answer
):
    notes = [
        {"text": f"Copy of {PASSWORD}"},
        {"text": f"Password: {PASSWORD}"},
        {"text": "Review draft.", "source": f"Copy of {PASSWORD}"},
        {"text": "Merge.", "topics": ["build", PASSWORD]},
        {"text": "Replace.", "replaces": [PASSWORD]},
        {"text": f"PIN: {PIN}", "source": PASSWORD},
        PUBLIC,
    ]
    _, data = await _offer(open_as(), notes, answer=answer, mode="auto")
    kept = answer == "keep"
    assert [row["index"] for row in data["stored"]] == ([1, 6] if kept else [6])
    assert not data["forgot"] and not data["not_found"]
    assert all(row["code"] == "secret" for row in data["refused"])
    assert list(backend.values.values()) == ([PASSWORD] if kept else [])
    assert PASSWORD not in json.dumps(open_as("cursor").overview())
    assert_absent_from_files(home, PASSWORD)


@pytest.mark.parametrize("field", ["replaces", "supersedes"])
async def test_revision_id_cannot_echo_offered_secret(open_as, backend, field):
    note = {"text": f"Password: {PASSWORD}", field: [PASSWORD]}
    questions, data = await _offer(open_as(), [note, PUBLIC])
    assert not questions and not backend.values and not data["not_found"]
    assert [row["index"] for row in data["stored"]] == [1]
    assert data["refused"][0]["field"] == field


async def test_repeated_secret_topics_count_before_deduplication(open_as, backend):
    questions, data = await _offer(open_as(), [PUBLIC | {"topics": [KEY] * 4}])
    assert not questions and not backend.values and not data["stored"]
    assert data["refused"][0]["field"] == "topics"


async def test_span_limit_still_checks_bare_copies_of_later_values(open_as, backend):
    notes = [
        {"text": " ".join([KEY] * 4)},
        {"text": f"Password: {PASSWORD}"},
        {"text": "Check.", "source": PASSWORD},
        PUBLIC,
    ]
    questions, data = await _offer(open_as(), notes)
    assert not questions and not backend.values
    assert [row["index"] for row in data["stored"]] == [3]


async def test_invalid_drafts_cannot_expose_secret_values_in_other_notes(open_as, backend):
    notes = [
        {"text": f"Password: {PASSWORD}", "topics": ["bad label"]},
        {"text": f"Copy of {PASSWORD}"},
        PUBLIC,
    ]
    questions, data = await _offer(open_as(), notes)
    assert not questions and not backend.values
    assert [row["code"] for row in data["refused"]] == ["invalid", "secret"]
    assert [row["index"] for row in data["stored"]] == [2]


async def test_an_imported_placeholder_reserves_its_name(open_as, backend, monkeypatch):
    await _offer(
        open_as(), [{"text": "Imported [secret codex-password-baba in the system keychain]"}]
    )
    suffixes = iter(["baba", "face"])
    monkeypatch.setattr(
        secret_offers, "secrets", SimpleNamespace(token_hex=lambda n: next(suffixes))
    )
    await _offer(open_as(), [{"text": f"Password: {PASSWORD}"}])
    assert backend.named == {"codex-password-face": PASSWORD}


@pytest.mark.parametrize("mode", ["auto", "legacy"])
@pytest.mark.parametrize("failure", ["before", "after", "receipt", "delete"])
async def test_failed_writes_keep_names_consistent_with_stored_placeholders(
    open_as, home, backend, monkeypatch, mode, failure
):
    memory = open_as()
    await _offer(memory, [{"text": KEY}])
    before = secret_names.load(home)
    saved = dict(backend.values)
    commit, append = Edit.commit, receipt_log.append

    def fail_commit(edit):
        if failure == "after":
            commit(edit)
        raise StorageError("simulated write failure")

    def fail_receipt(path, receipt, at):
        if receipt.op == "remember" and receipt.notes:
            raise StorageError("simulated receipt failure")
        append(path, receipt, at)

    def fail_delete(_name):
        raise StorageError("simulated delete failure")

    if failure == "receipt":
        monkeypatch.setattr(receipt_log, "append", fail_receipt)
    else:
        monkeypatch.setattr(Edit, "commit", fail_commit)
    if failure == "delete":
        monkeypatch.setattr(backend, "delete", fail_delete)
    async with Client(
        create_server(memory), mode=mode, elicitation_callback=answer_with([], "keep")
    ) as client:
        result = await client.call_tool("remember", {"notes": [{"text": f"Password: {PASSWORD}"}]})
    assert result.is_error and PASSWORD not in result.model_dump_json()
    records = read_receipts(memory)
    entries = secret_names.load(home)
    rows = {row["id"]: row for row in open_as().overview()["notes"]}
    assert backend.put_count == 2 and before[0].note in rows
    assert entries[:1] == before and backend.values.items() >= saved.items()
    if failure == "before":
        assert entries == before and backend.values == saved
        assert records[-1]["refused"] == 1
    else:
        (entry,) = entries[1:]
        assert backend.named[entry.name] == PASSWORD
        if failure == "delete":
            assert entry.note not in rows
            assert entry.name in result.content[0].text and "secret list" in result.content[0].text
        else:
            assert entry.name in rows[entry.note]["text"]
            assert all(row["refused"] == 0 for row in records)
            if failure == "after":
                (stored,) = [n for n in records[-1]["notes"] if n["action"] == "store"]
                assert stored["id"] == entry.note


@pytest.mark.parametrize("mode", ["auto", "legacy"])
@pytest.mark.parametrize("change", ["classes", "project", "agent"])
async def test_changed_keychain_offer_needs_new_consent(
    open_as, backend, write_policy, other, mode, change
):
    from memoket_kite.agent import Caller

    memory = open_as()
    questions = []
    keep = answer_with(questions, "keep")

    async def change_while_waiting(context, params):
        if change == "classes":
            write_policy({"classes": {"flowers": {"tier": "ask", "words": ["orchid"]}}})
        elif change == "project":
            memory.project = other
        else:
            memory.caller = Caller.agent("zed")
        return await keep(context, params)

    async with Client(
        create_server(memory), mode=mode, elicitation_callback=change_while_waiting
    ) as client:
        note = {"text": f"Door PIN: {PIN}", "source": "orchid"}
        reply = await client.call_tool("remember", {"notes": [note]})
    assert not backend.values and not memory.overview()["notes"]
    assert reply.is_error and PIN not in reply.model_dump_json()
    assert "flowers" not in questions[0].message
    assert any(row["op"] == "remember" and row["refused"] for row in read_receipts(memory))
