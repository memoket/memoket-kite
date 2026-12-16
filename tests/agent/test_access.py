"""Access changes apply to running agents, local receipts and terminal reads."""

import json
import os
import sys
import tarfile
from contextlib import ExitStack
from datetime import datetime, timedelta, timezone
from select import select

import pytest

from memoket_kite.agent import PERSON, AgentMemory, Caller, NoteError, NoteInput, open_memory
from memoket_kite.agent.access import grants
from memoket_kite.agent.storage import receipt_log
from memoket_kite.agent.storage.maintenance.health import check_memory
from memoket_kite.agent.storage.maintenance.recovery import export_memory, import_memory
from memoket_kite.cli import main

from .helpers import read_receipts
from .helpers import terminal as terminal

NOW = datetime(2026, 12, 5, tzinfo=timezone.utc)
PRIVATE = "My dentist moved the visit to Friday."


def test_one_live_grant_must_cover_every_deciding_class(open_as, home, demo, other):
    note = NoteInput(
        "My salary is $120000 and my dentist is Dana.", source="chat", topics=["clinic"]
    )
    writer = open_as("cursor")
    writer.remember([note])
    assert writer.overview()["notes"][0]["rule"] == "kite.read.own"
    reader = open_as()
    for name in ("health", "salary"):
        grants.add(home, "codex", [name], demo, NOW)
    for agent, project in (("cursor", demo), ("codex", other)):
        grants.add(home, agent, ["health", "salary"], project, NOW)
    (held,) = reader.overview()["notes"]
    assert held["held"] == "ask" and held["classes"] == ["health", "salary"]
    assert reader.recall("dentist")["notes"] == []
    grant = grants.add(home, "codex", ["health", "salary"], demo, NOW)
    (shown,) = reader.recall("dentist")["notes"]
    assert shown["rule"] == "kite.read.granted" and shown["text"] == note.text
    assert not {"held", "classes", "grant"}.intersection(shown)
    record = read_receipts(reader)[-1]
    assert record["notes"] == [
        {"id": held["id"], "rule": shown["rule"], "action": "share", "grant": grant.id}
    ]
    assert note.text not in json.dumps(record)
    assert reader.remember([note])["stored"][0]["existing"]
    assert read_receipts(reader)[-1]["notes"][0]["grant"] == grant.id
    (crossed,) = open_as(project=other).recall("health", all_projects=True)["notes"]
    assert held["requestable"] is True and crossed == held | {"requestable": False}
    assert open_as("cursor", project=other).recall("health", all_projects=True)["notes"] == [
        crossed
    ]
    grants.revoke(home, grant.id, NOW)
    assert reader.overview()["notes"] == [held]


def test_only_deciding_classes_count_and_a_stale_grant_never_overrides_policy(
    home, demo, open_as, write_policy
):
    open_as("cursor").remember([NoteInput("My MRI moved to Friday. Salary review.")])
    reader = open_as()
    grants.add(home, "codex", ["health"], demo, NOW)

    def rule(when, then):
        write_policy(
            {
                "extends": "kite-default@0.1",
                "rules": {"read": [{"id": "mine", "if": when, "then": then}]},
            }
        )

    rule({"class": "health"}, "ask")
    assert reader.overview()["notes"][0]["rule"] == "kite.read.granted"
    rule({"class": "health"}, "summary")
    (row,) = reader.overview()["notes"]
    assert row["rule"] == "mine" and "held" not in row and "text" not in row
    rule({"agent": "codex"}, "ask")
    assert reader.overview()["notes"][0]["held"] == "ask"
    rule({"class": "health"}, "withhold")
    assert reader.overview()["notes"] == []
    write_policy({"classes": {"health": {"tier": "never"}}})
    assert reader.overview()["notes"] == []
    assert open_as("cursor").overview()["notes"] == []
    assert open_memory(PERSON, project=demo.root, interactive=True).overview()["notes"] == []


def test_grants_expire_in_open_memory_and_a_damaged_file_gives_no_access(
    home, demo, memory_file, open_as, terminal
):
    open_as("cursor").remember([NoteInput(PRIVATE, kind="todo")])
    now = NOW + timedelta(days=60)
    reader = AgentMemory(
        memory_file, home=home, caller=Caller.agent("codex"), project=demo, clock=lambda: now
    )
    grant = grants.add(home, "codex", ["health"], demo, NOW)
    assert reader.review()["notes"][0]["rule"] == "kite.read.granted"
    assert read_receipts(reader)[-1]["notes"][0]["grant"] == grant.id
    now = NOW + timedelta(days=182)
    assert reader.review()["notes"][0]["held"] == "ask"
    now = NOW + timedelta(days=60)
    (home / "grants.json").write_text("{")
    assert reader.recall("dentist")["notes"] == []
    code, out, _ = terminal("memory", "check", "--json")
    assert code == 1 and "grants.json" in json.loads(out)["problems"][0]


@pytest.mark.parametrize("stdin,stdout", [(True, False), (False, True), (False, False)])
def test_redirecting_either_stream_blocks_grant_and_revoke(terminal, home, stdin, stdout):
    for command in (
        ("add", "--agent", "codex", "--class", "health"),
        ("revoke", "--all"),
        ("revoke", "g-0123456789ab"),
    ):
        code, out, err = terminal("grants", *command, stdin=stdin, stdout=stdout)
        assert code == 1 and not out and len(err.splitlines()) == 1 and "terminal" in err
    assert not home.exists()


def test_export_includes_grant_receipts_but_excludes_live_grants(
    terminal, home, demo, other, tmp_path
):
    assert terminal("grants", stdout=False)[:2] == (0, "no live grants\n")
    terminal("remember", PRIVATE)
    reader = open_memory(Caller.agent("codex"))
    assert reader.recall("dentist")["notes"] == []

    def add(project):
        code, out, err = terminal(
            "grants",
            "add",
            "--agent",
            "codex",
            "--class",
            "health",
            "--class",
            "salary",
            "--project",
            str(project.root),
            "--home",
            str(home),
        )
        assert code == 0 and not err
        return out.split()[1]

    first, second = add(demo), add(other)
    listing = terminal("grants", stdin=False)[1]
    assert first in listing and second in listing and "health, salary" in listing
    assert grants.load(home)[0].expires in listing
    assert reader.recall("dentist")["notes"][0]["text"] == PRIVATE
    assert terminal("grants", "revoke", second)[0] == 0
    assert terminal("grants", "revoke", second)[0] == 1
    assert [e.id for e in grants.load(home)] == [first]
    records = read_receipts(reader)
    issued, _, withdrawn = [r for r in records if r["op"] in ("grant", "revoke")]
    assert issued["project"] == demo.id and issued["grant"] == first
    assert withdrawn["project"] == other.id and withdrawn["grant"] == second
    for row in (issued, withdrawn):
        assert (
            row["agent"] == "codex"
            and row["classes"] == ["health", "salary"]
            and row["how"] == "cli"
        )
    assert first in terminal("receipts")[1]
    assert check_memory(home=home)["problems"] == []
    archive = tmp_path / "copy.tar.gz"
    export_memory(archive)
    with tarfile.open(archive) as tar:
        assert "grants.json" not in tar.getnames()
    destination = tmp_path / "destination"
    assert import_memory(archive, home=destination)["receipts_skipped"] == 0
    assert not (destination / "grants.json").exists() and not grants.load(destination)
    imported = open_memory(Caller.agent("codex"), home=destination)
    assert issued in read_receipts(imported)
    assert imported.overview()["notes"][0]["held"] == "ask"
    assert check_memory(home=destination)["problems"] == []
    assert terminal("grants", "revoke", "--all")[0] == 0
    assert reader.recall("dentist")["notes"] == []


def test_cli_shows_personal_notes_only_with_two_terminal_streams(terminal, write_policy):
    owner = open_memory(PERSON)
    owner._clock = lambda: datetime.now(timezone.utc) - timedelta(days=60)
    owner.remember([NoteInput(PRIVATE, kind="todo")])
    write_policy(
        {
            "extends": "kite-default@0.1",
            "rules": {
                "read": [
                    {
                        "id": "allow-user",
                        "if": {"agent": "user", "class": "salary"},
                        "then": "share",
                    }
                ]
            },
        }
    )
    assert "extends kite-default@0.2" in terminal("policy", "check")[1]
    assert terminal("grants", "add", "--agent", "cli", "--class", "health")[0] == 0
    assert open_memory(Caller.agent("cli")).overview()["notes"][0]["rule"] == "kite.read.granted"
    for args in (("recall", "demo"), ("overview",), ("memory", "review")):
        for stdin, stdout in ((True, False), (False, True), (False, False), (True, True)):
            code, out, err = terminal(*args, "--json", stdin=stdin, stdout=stdout)
            assert code == 0 and not err
            (row,) = json.loads(out)["notes"]
            if stdin and stdout:
                assert row["text"] == PRIVATE and row["rule"] == "kite.read.person"
            else:
                assert row["held"] == "ask" and PRIVATE not in out
    write_policy(
        {"rules": {"read": [{"id": "allow-user", "if": {"agent": "user"}, "then": "share"}]}}
    )
    assert not owner.recall("dentist")["notes"]
    assert terminal("recall", "dentist", stdout=False)[1] == "no matching notes\n"
    assert PRIVATE in terminal("recall", "dentist")[1]


def test_interactive_agents_and_invalid_grant_inputs_cannot_create_grants(terminal, home):
    open_memory(PERSON).remember([NoteInput(PRIVATE)])
    agent = open_memory(Caller.agent("codex"), interactive=True)
    assert agent.overview()["notes"][0]["held"] == "ask"
    with pytest.raises(NoteError):
        agent.add_grant("codex", ["health"])
    for name, cls in (("user", "health"), ("agent", "unknown"), ("codex", "secret")):
        assert terminal("grants", "add", "--agent", name, "--class", cls)[0] == 1
    assert not grants.load(home)


def test_failed_grant_receipt_does_not_leave_permission(terminal, home, monkeypatch):
    from memoket_kite import StorageError

    def broken(*args):
        raise StorageError("cannot append a receipt")

    monkeypatch.setattr(receipt_log, "append", broken)
    assert terminal("grants", "add", "--agent", "codex", "--class", "health")[0] == 1
    assert not grants.load(home)


@pytest.fixture(
    params=[(True, False), (False, True), (False, False)], ids=["stdout", "stdin", "both"]
)
def piped(request, monkeypatch, capsys):
    """Run the CLI with actual pipes and a terminal on any unredirected stream."""
    tty_in, tty_out = request.param
    with ExitStack() as stack:
        if tty_in:
            master, source = os.openpty()
            stack.callback(os.close, master)
        else:
            source, writer = os.pipe()
            os.close(writer)
        stdin = stack.enter_context(os.fdopen(source))
        reader, sink = os.openpty() if tty_out else os.pipe()
        output = stack.enter_context(os.fdopen(reader, "rb", buffering=0))
        os.set_blocking(reader, False)
        stdout = stack.enter_context(os.fdopen(sink, "w"))

        def run(*args):
            with monkeypatch.context() as streams:
                streams.setattr(sys, "stdin", stdin)
                streams.setattr(sys, "stdout", stdout)
                assert (sys.stdin.isatty(), sys.stdout.isatty()) == request.param
                try:
                    code = main(args)
                except SystemExit as error:
                    code = error.code
                stdout.flush()
            if code == 0:
                assert select([output], [], [], 1)[0]
            return code, (output.read() or b"").decode(), capsys.readouterr().err

        yield run


@pytest.mark.skipif(not hasattr(os, "openpty"), reason="requires a pseudo-terminal")
def test_piped_commands_keep_cli_identity_and_ignore_grants(
    piped, monkeypatch, tmp_path, home, demo, other, write_policy
):
    monkeypatch.chdir(demo.root)
    for name, value in {
        "HOME": str(tmp_path),
        "KITE_HOME": "~/kite-home",
        "KITE_MEMORY": "~/kite-home/memory/agent notes.xml",
        "CLAUDE_PROJECT_DIR": str(other.root),
        "KITE_PROJECT_DIR": str(other.root),
        "COPILOT_SESSION_CWD": str(other.root),
        "CLAUDE_CONFIG_DIR": str(tmp_path / "Claude Profile"),
        "CODEX_HOME": str(tmp_path / "Codex Profile"),
        "KITE_CODEX": str(tmp_path / "Codex Agent"),
        "KITE_AGENT": "atlas",
        "KITE_AGENT_NAME": "atlas",
        "KITE_CALLER": "user",
        "KITE_INTERACTIVE": "1",
        "USER": "atlas",
        "LOGNAME": "user",
    }.items():
        monkeypatch.setenv(name, value)

    hold = {"id": "hold-cli", "if": {"agent": "cli", "class": "health"}, "then": "ask"}
    write_policy({"rules": {"read": [hold]}})
    open_memory(Caller.agent("atlas")).remember([NoteInput(PRIVATE)])
    grant = open_memory(PERSON, interactive=True).add_grant("cli", ["health"])
    assert open_memory(Caller.agent("cli")).recall("demo")["notes"][0]["text"] == PRIVATE

    recall = ("recall", "demo", "--json")
    code, out, err = piped(*recall)
    assert code == 0 and not err and PRIVATE not in out
    (card,) = json.loads(out)["notes"]
    assert card["rule"] == "hold-cli" and card["held"] == "ask" and "text" not in card
    add = ("grants", "add", "--agent", "atlas", "--class", "health")
    revoke = ("grants", "revoke", grant.id)
    for command in (add, revoke):
        code, out, err = piped(*command)
        assert code == 1 and not out and "terminal" in err and len(err.splitlines()) == 1

    for command in (recall, add, revoke):
        flags = [
            "--caller=user",
            "--as=atlas",
            "--as-agent=atlas",
            "--agent-name=atlas",
            "--identity=atlas",
            "--by=atlas",
            "--person",
            "--user",
            "--interactive",
        ]
        if command != add:  # On add, --agent names the grantee.
            flags.append("--agent=atlas")
        for flag in flags:
            code, out, err = piped(*command, flag)
            assert code == 2 and not out and flag in err and PRIVATE not in err
    assert grants.load(home) == [grant]
