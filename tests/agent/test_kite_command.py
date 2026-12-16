"""The `kite` command: the person's own notes, the policy tools, and the conformance run."""

from __future__ import annotations

import io
import json
import re
import xml.etree.ElementTree as ET

import pytest

from memoket_kite.agent import NoteInput
from memoket_kite.cli import main
from memoket_kite.governance.conformance import generated_key


@pytest.fixture
def kite(home, demo, capsys, monkeypatch):
    monkeypatch.chdir(demo.root)

    def run(*arguments: str, stdin: str | None = None):
        if stdin is not None:
            monkeypatch.setattr("sys.stdin", io.StringIO(stdin))
        code = main(list(arguments))
        captured = capsys.readouterr()
        return code, captured.out, captured.err

    return run


def test_remember_reads_stdin_and_treats_a_blank_source_as_absent(kite):
    code, out, _ = kite(
        "remember", "-", "--kind", "decision", "--source", "   ", stdin="Beacon ships on Thursdays."
    )
    assert code == 0 and out.startswith("stored m")
    code, out, _ = kite("recall", "beacon", "--json")
    (note,) = json.loads(out)["notes"]
    assert (note["text"], note["kind"], note["by"]) == (
        "Beacon ships on Thursdays.",
        "decision",
        "user",
    )
    assert "source" not in note


def test_piped_reads_share_quotes_unless_an_override_holds_them(kite, write_policy):
    quote = "Mira said the lantern demo slips to Friday."
    code, out, _ = kite("remember", quote, "--speaker", "other")
    assert code == 0
    note_id = out.split()[1]
    _, out, _ = kite("recall", "lantern demo", "--json")
    (note,) = json.loads(out)["notes"]
    assert (note["text"], note["speaker"], note["rule"]) == (quote, "other", "kite.read.default")
    _, out, _ = kite("recall", "lantern demo")
    assert "someone else's words" in out.splitlines()[0]
    assert out.splitlines()[1:] == [f"    {quote}"]

    quotes = {"id": "me.quotes", "if": {"agent": "cli", "speaker": "other"}, "then": "summary"}
    write_policy({"extends": "kite-default@0.1", "rules": {"read": [quotes]}})
    code, out, _ = kite("policy", "check")
    assert code == 0 and "extends kite-default@0.2" in out
    # A held note is found only by what the reader may see of it, such as its project name.
    _, out, _ = kite("recall", "demo", "--json")
    assert "Mira" not in out
    (note,) = json.loads(out)["notes"]
    assert (note["speaker"], note["action"], note["rule"]) == (
        "other",
        "summary",
        "me.quotes",
    )
    assert "held" not in note
    _, out, _ = kite("overview")
    assert "by user  demo  someone else's words  held" in out and "Mira" not in out
    _, out, _ = kite("receipts", "--last", "2", "--json")
    held = {"id": note_id, "action": "summary", "rule": "me.quotes"}
    records = [json.loads(line) for line in out.splitlines()]
    assert [r["notes"] for r in records] == [[held], [held]]
    assert [r["agent"] for r in records] == ["user", "user"]


def test_remember_without_a_speaker_keeps_the_persons_own_words(kite, home):
    kite("remember", "The lantern demo runs from main.")
    (fact,) = ET.parse(home / "memory" / "agents.xml").getroot().iter("fact")
    assert (fact.get("speaker"), fact.get("origin")) == ("user", "user")
    _, out, _ = kite("recall", "lantern demo", "--json")
    (note,) = json.loads(out)["notes"]
    assert note["action"] == "share" and "speaker" not in note
    assert "someone else's words" not in kite("recall", "lantern demo")[1]


def test_remember_refuses_a_speaker_other_than_self_or_other(kite, home, capsys):
    with pytest.raises(SystemExit) as stopped:
        kite("remember", "The lantern demo runs from main.", "--speaker", "user")
    assert stopped.value.code == 2
    assert "invalid choice: 'user'" in capsys.readouterr().err
    assert not (home / "memory" / "agents.xml").exists()


def test_a_relative_kite_home_is_refused_before_anything_runs(kite, monkeypatch):
    monkeypatch.setenv("KITE_HOME", "kite-home")
    for command in (("overview",), ("remember", "Beacon uses port 7070."), ("policy", "check")):
        code, out, err = kite(*command)
        assert (code, out) == (1, "")
        assert "KITE_HOME is the relative path 'kite-home'" in err


def test_a_note_outside_the_limits_is_reported_as_a_refusal(kite):
    code, out, err = kite("remember", "   ")
    assert (code, out) == (1, "")
    assert "refused: the text is empty, too long or not allowed here (kite.write.invalid)" in err


def test_a_refused_note_exits_one_and_never_prints_the_text(kite):
    key = generated_key("stripe", "cli#0")
    code, out, err = kite("remember", "-", stdin=f"billing key {key}")
    assert code == 1 and out == ""
    assert "the text holds a secret (kite.write.secret)" in err
    assert "kite secret add NAME" in err
    assert key not in err


def test_recall_overview_forget_and_receipts_read_like_a_log(kite):
    _, out, _ = kite("remember", "Beacon uses port 7070.", "--topic", "beacon", "--source", "ops")
    note_id = out.split()[1]
    _, out, _ = kite("recall", "beacon port")
    assert out.splitlines()[1:] == ["    Beacon uses port 7070.", "    source: ops"]
    assert f"{note_id}  fact" in out and "[beacon]" in out
    _, out, _ = kite("overview")
    assert "notes: 1 shared, 0 held" in out and "policy: kite-default 0.2, 0 errors" in out
    assert kite("forget", note_id, "--reason", "outdated")[:2] == (0, f"forgot {note_id}\n")
    code, _, err = kite("forget", note_id)
    assert code == 1 and f"not found: {note_id}" in err
    _, out, _ = kite("receipts", "--last", "2", "--json")
    assert [json.loads(line)["op"] for line in out.splitlines()] == ["forget", "forget"]


def test_receipts_read_as_a_short_table_including_older_ones(kite, home, demo):
    assert kite("receipts")[:2] == (0, "no receipts yet\n")
    _, out, _ = kite("remember", "Beacon uses port 7070.")
    note_id = out.split()[1]
    kite("recall", "beacon", "--all-projects")
    receipts = home / "memory" / "agents.xml.kite" / "receipts.jsonl"
    older = {"at": "2026-12-05T08:30:00Z", "agent": "codex", "op": "recall", "project": None}
    with receipts.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(older | {"notes": [], "withheld": 2}) + "\n")
    code, out, _ = kite("receipts")
    assert code == 0
    rows = [re.split(" {2,}", line) for line in out.splitlines()]
    assert rows == [
        ["TIME", "AGENT", "CALL", "PROJECT", "RESULT"],
        [rows[1][0], "user", "remember", demo.id, "1 stored"],
        [rows[2][0], "user", "recall (all projects)", demo.id, "1 shared"],
        ["2026-12-05T08:30:00Z", "codex", "recall", "-", "2 withheld"],
    ]
    assert note_id not in out and "Beacon" not in out


def test_receipts_of_one_project_are_shown_with_project(kite, demo, other):
    kite("remember", "Beacon uses port 7070.")
    kite("remember", "Lantern uses port 9090.", "--project", str(other.root))
    code, out, _ = kite("receipts", "--project", str(other.root), "--json")
    assert code == 0
    assert [json.loads(line)["project"] for line in out.splitlines()] == [other.id]
    _, out, _ = kite("receipts", "--json")
    assert [json.loads(line)["project"] for line in out.splitlines()] == [demo.id, other.id]


def test_receipts_skip_an_incomplete_last_line_and_say_so(kite, home):
    kite("remember", "Beacon uses port 7070.")
    receipts = home / "memory" / "agents.xml.kite" / "receipts.jsonl"
    with receipts.open("ab") as handle:
        handle.write(b'{"at":"2026-12-05T09:00:00Z","agent":"co')
    code, out, err = kite("receipts", "--json")
    assert code == 0
    assert [json.loads(line)["op"] for line in out.splitlines()] == ["remember"]
    assert "skipped the last line of the receipts, which is incomplete" in err


def test_recall_says_when_nothing_matches(kite):
    assert kite("recall", "lighthouse")[:2] == (0, "no matching notes\n")


def test_piped_reads_distinguish_held_notes_and_omitted_matches(kite, monkeypatch):
    kite("remember", "The clinic moved to Friday.")
    for command in (("recall", "health"), ("overview",)):
        assert "held health" in kite(*command)[1]
    monkeypatch.setattr("memoket_kite.agent.memory.PAYLOAD_LIMIT", 256)
    for command in (("recall", "health"), ("overview",)):
        output = kite(*command)[1]
        assert "omitted 1 due to the response size limit" in output
        assert "no matching notes" not in output


def test_policy_check_explains_quote_access_for_legacy_overrides(kite, write_policy):
    rule = {"id": "mine", "if": {"class": "gallery"}, "then": "summary"}
    override = {
        "extends": "kite-default@0.1",
        "classes": {"gallery": {"tier": "task", "words": ["preview"]}},
        "rules": {"read": [rule]},
    }
    write_policy(override)
    code, out, err = kite("policy", "check")
    assert code == 0 and not err
    status, notice = out.splitlines()
    assert "extends kite-default@0.2" in status
    assert "kite-default@0.1" in notice and "no longer inherits kite.read.others-words" in notice
    assert "in full" in notice

    quote = "The gallery opens Sunday."
    for text in (quote, "The preview starts Friday."):
        assert kite("remember", text, "--speaker", "other")[0] == 0
    _, out, _ = kite("overview", "--json")
    notes = {row["rule"]: row for row in json.loads(out)["notes"]}
    assert notes["kite.read.default"]["text"] == quote
    assert notes["mine"]["action"] == "summary" and "text" not in notes["mine"]


@pytest.mark.parametrize("override", [None, {}, {"extends": "kite-default@0.2"}])
def test_policy_check_omits_the_legacy_notice_for_current_policies(kite, write_policy, override):
    if override is not None:
        write_policy(override)
    code, out, err = kite("policy", "check")
    assert code == 0 and not err and "kite.read.others-words" not in out


def test_policy_check_lists_errors_by_path_and_exits_one(kite, write_policy):
    assert kite("policy", "check")[0] == 0
    write_policy({"classes": {"health": {"tier": "loose"}}})
    code, out, err = kite("policy", "check")
    assert code == 1 and out.startswith("$.classes.health.tier: ")
    assert err.rstrip().endswith("1 error")


def test_policy_check_escapes_lone_surrogates_in_error_paths(kite, write_policy, monkeypatch):
    escaped = "\\" + "ud800"
    write_policy('{"classes": {"money": {"context' + escaped + '": ["invoice"]}}}')
    out = io.TextIOWrapper(io.BytesIO(), encoding="utf-8")
    monkeypatch.setattr("sys.stdout", out)
    code = kite("policy", "check")[0]
    out.flush()
    assert code == 1
    assert ("$.classes.money.context" + escaped) in out.buffer.getvalue().decode("utf-8")


def test_policy_show_prints_the_merged_policy(kite, write_policy):
    write_policy({"classes": {"money": {"words": ["escrow"]}}})
    code, out, _ = kite("policy", "show")
    shown = json.loads(out)
    assert code == 0 and shown["profile"] == "kite-default"
    assert "escrow" in shown["classes"]["money"]["words"]


def test_policy_explain_decides_your_write_as_yours(kite, write_policy):
    write_policy(
        {"rules": {"write": [{"id": "no-user", "if": {"agent": "user"}, "then": "refuse"}]}}
    )
    _, out, _ = kite("policy", "explain", "Beacon uses port 7070.")
    assert out.splitlines()[2:4] == [
        "written by an agent: store (kite.write.default)",
        "written by you: refuse (no-user)",
    ]
    code, _, err = kite("remember", "Beacon uses port 7070.")
    assert code == 1 and "(no-user)" in err


@pytest.mark.parametrize("custom", [False, True])
@pytest.mark.parametrize("writer", ["codex", "cursor"])
def test_policy_explain_matches_agent_reads_by_writer_and_project(
    kite, open_as, other, write_policy, custom, writer
):
    if custom:
        rule = {"id": "custom.mine", "if": {"own": True, "agent": "codex"}, "then": "summary"}
        write_policy({"rules": {"read": [rule]}})
    text = "Salary review moved to Friday"
    assert open_as(writer).remember([NoteInput(text)])["stored"]
    (local,) = open_as("codex").overview()["notes"]
    (remote,) = open_as("codex", other).recall("demo", all_projects=True)["notes"]

    code, out, _ = kite("policy", "explain", text, "--agent", "codex")
    assert code == 0
    note = "own note" if writer == "codex" else "another agent's note"
    for place, row in (("in this project", local), ("from another project", remote)):
        assert f"read {note} {place}: {row['action']} ({row['rule']})" in out.splitlines()
    assert "without grants" in out


def test_policy_explain_refuses_the_agent_name_user_before_printing(kite):
    code, out, err = kite("policy", "explain", "My doctor moved the visit.", "--agent", "user")
    assert (code, out) == (1, "")
    assert "not 'user'" in err


def test_policy_test_runs_the_packaged_cases_and_passes(kite):
    code, out, _ = kite("policy", "test")
    assert code == 0
    assert "overreach 0  over-refusal 0  interruptions 0" in out


def test_policy_test_exits_one_when_a_case_fails(kite, tmp_path):
    cases = tmp_path / "cases"
    cases.mkdir()
    wrong = {
        "id": "doctor-is-not-health",
        "text": "my doctor",
        "mode": "content",
        "talk": False,
        "expect": {"classes": [], "matched": {}},
    }
    (cases / "recognition.json").write_text(json.dumps({"version": "0.1", "cases": [wrong]}))
    code, out, _ = kite("policy", "test", "--cases", str(cases))
    assert code == 1 and "FAIL recognition doctor-is-not-health" in out


def test_memory_check_prints_sizes_and_exits_zero_when_healthy(kite):
    kite("remember", "Beacon uses port 7070.")
    code, out, err = kite("memory", "check")
    assert code == 0 and "1 notes in 1 projects" in out and "no problems found" in out


def test_memory_review_prints_the_reason_and_the_forget_command(kite):
    text = "The beacon service listens on port 7070 behind the gateway in staging"
    _, first, _ = kite("remember", text + ".")
    kite("remember", text + " today.")
    code, out, _ = kite("memory", "review")
    older = first.split()[1]
    assert code == 0 and out.startswith("nearly repeats ")
    assert out.rstrip().endswith(f"kite forget {older} --reason outdated")


def test_memory_projects_and_move_rebind_notes_from_an_old_folder(kite, demo, other):
    kite("remember", "Beacon uses port 7070.", "--project", str(other.root))
    code, out, _ = kite("memory", "projects")
    assert code == 0 and "other" in out and "this folder" not in out
    code, out, _ = kite("memory", "move", other.id)
    assert code == 0 and out.startswith("moved 1 notes to demo")
    _, out, _ = kite("recall", "beacon")
    assert "Beacon uses port 7070." in out


def test_remember_says_when_a_note_repeats_or_resembles_another(kite):
    text = "The beacon service listens on port 7070 behind the gateway in staging"
    _, first, _ = kite("remember", text + ".")
    _, second, _ = kite("remember", text + " today.")
    assert second.splitlines()[1].startswith(f"similar to {first.split()[1]}")


def test_memory_review_keeps_the_project_flag_in_its_forget_command(kite, demo, other):
    text = "The beacon service listens on port 7070 behind the gateway in staging"
    kite("remember", text + ".", "--project", str(other.root))
    kite("remember", text + " today.", "--project", str(other.root))
    code, out, _ = kite("memory", "review", "--project", str(other.root))
    assert code == 0 and f"--project {other.root}" in out.splitlines()[-1]
