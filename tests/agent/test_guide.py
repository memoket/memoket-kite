"""Run the commands and examples printed in the user guides."""

from __future__ import annotations

import io
import json
import re
import sys
from pathlib import Path

import pytest

from memoket_kite.agent.hosts.catalog import AGENTS
from memoket_kite.agent.mcp import SERVER_NAME
from memoket_kite.agent.notes import MAX_QUERY, NoteInput
from memoket_kite.agent.operations.recall import PAYLOAD_LIMIT, TOTALS_LIMIT
from memoket_kite.agent.storage.erasure.fingerprint import is_reference
from memoket_kite.cli import main
from memoket_kite.governance.conformance import generated_key

from .helpers import terminal as terminal
from .helpers import write_book

DOCS = Path(__file__).parents[2] / "docs"
GUIDE = (DOCS / "agent-memory.md").read_text("utf-8")


def _shown(command: str) -> list[str]:
    output = GUIDE.split(f"$ {command}\n", 1)[1]
    return output.split("```", 1)[0].split("\n$ ", 1)[0].splitlines()


@pytest.mark.parametrize(
    "host,remove,variable",
    [
        ("claude", "claude mcp remove --scope user kite_memory", "CLAUDE_CONFIG_DIR"),
        ("codex", "codex mcp remove kite_memory", "CODEX_HOME"),
    ],
)
@pytest.mark.skipif(sys.platform == "win32", reason="the guide shows POSIX paths and quoting")
def test_the_guide_installs_and_removes_each_host(host, remove, variable, monkeypatch, capsys):
    for name in ("KITE_HOME", "KITE_MEMORY", variable):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(Path, "home", lambda: Path("/home/you"))
    monkeypatch.setattr(
        "memoket_kite.agent.hosts.agents.kite_executable", lambda: Path("/path/to/kite")
    )
    # The guide shows the bare command, as for a host found on PATH.
    monkeypatch.setattr("memoket_kite.agent.hosts.catalog.host_command", lambda machine, name: None)
    monkeypatch.setattr(
        "subprocess.run", lambda *a, **kw: pytest.fail("--print ran a host command")
    )
    assert main(["setup", host, "--print"]) == 0
    assert capsys.readouterr().out.splitlines() == _shown(f"kite setup {host} --print")
    assert remove in GUIDE


@pytest.mark.skipif(sys.platform == "win32", reason="the guide shows POSIX paths and quoting")
def test_the_guide_shows_a_settings_file_agent(monkeypatch, capsys):
    for name in ("KITE_HOME", "KITE_MEMORY"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(Path, "home", lambda: Path("/home/you"))
    monkeypatch.setattr(
        "memoket_kite.agent.hosts.agents.kite_executable", lambda: Path("/path/to/kite")
    )
    assert main(["setup", "cursor", "--print"]) == 0
    assert capsys.readouterr().out.splitlines() == _shown("kite setup cursor --print")


def _removal() -> str:
    return GUIDE.split("## Remove it\n", 1)[1].split("\n## ", 1)[0]


def test_the_guide_removes_a_skill_folder_only_when_no_connected_agent_reads_it():
    section = " ".join(_removal().split())
    assert "Delete a skill folder only when no connected agent reads the same folder." in section
    assert "A link or a shared profile folder makes two agents read one folder" in section
    for folder in ("~/.claude/skills", "~/.agents/skills/kite-memory", "~/.copilot/skills"):
        assert f"`{folder}" in section
    for variable in ("CLAUDE_CONFIG_DIR", "COPILOT_HOME"):
        assert f"`{variable}`" in section
    prose = " ".join(GUIDE.split())
    assert "including comments outside the KITE entry" in prose
    assert "comments inside it included" in prose


def test_pasting_the_removal_commands_deletes_no_skill_folder():
    blocks = re.findall(r"```bash\n(.*?)```", _removal(), re.S)
    commands = [line.split()[0] for block in blocks for line in block.splitlines() if line.strip()]
    assert commands and not {"rm", "rmdir"} & set(commands)


def test_the_connection_check_names_the_server_as_each_agent_lists_it():
    section = GUIDE.split("### Check the connection\n", 1)[1]
    prose = " ".join(section.split("From your project folder", 1)[0].split())
    for agent in AGENTS:
        if agent.server != SERVER_NAME:
            assert f"`{agent.server}` in {agent.label}" in prose


def test_the_guide_adds_the_marketplace_by_hand_only_when_none_from_kite_is_listed():
    prose = " ".join(GUIDE.split())
    assert (
        "Skip adding the marketplace only when `claude plugin marketplace list` or "
        "`codex plugin marketplace list` shows a `memoket` marketplace that comes from "
        "`memoket/memoket-kite`."
    ) in prose


def test_the_guide_documents_the_read_and_privacy_limits():
    prose = " ".join(GUIDE.split())
    for phrase in (
        f"{MAX_QUERY:,} UTF-16 units",
        f"{TOTALS_LIMIT} most frequent topics",
        f"{PAYLOAD_LIMIT:,} bytes of UTF-8, including totals",
        "counted under `omitted`",
        "SDK rejects the whole call",
        "absolute path or a path starting with `~/`",
        "skips an incomplete final line",
        "`governed` marker in the same read that loads it",
    ):
        assert phrase in prose


def test_the_documented_batch_result_matches_a_write_with_a_refusal_and_retry(open_as):
    examples = re.findall(r"```json\n(.*?)\n```", GUIDE, re.S)
    example = next(block for block in examples if '"stored"' in block)
    note = NoteInput("Cut releases from main on Thursdays.")
    secret = generated_key("stripe", "guide#0")
    result = open_as().remember([note, NoteInput("Release plan.", source=secret), note])
    sample_id = json.loads(example)["stored"][0]["id"]
    assert result == json.loads(example.replace(sample_id, result["stored"][0]["id"]))


def test_write_refusal_guide_includes_read_only_references(open_as):
    reader = open_as()
    codes = GUIDE.split("A memory refusal names", 1)[1].split(") and rule", 1)[0]
    for field in ("replaces", "supersedes"):
        draft = NoteInput("Update the schedule.", **{field: ["minutes.~0123456789abcdef"]})
        (refusal,) = reader.remember([draft])["refused"]
        assert f"`{refusal['code']}`" in codes


def test_the_documented_sources_can_be_reused_after_forget():
    for source in (
        "file:src/app.py",
        "https://example.com/runbook",
        "src/app.py",
        "src/beacon/",
        "3f2a9c1",
    ):
        assert f"`{source}`" in GUIDE
        assert is_reference(source)
    assert not is_reference("发布前一定要跑测试")


def test_the_guide_shows_what_policy_explain_prints(home, capsys, monkeypatch):
    text = "Salary review moved to Friday"
    monkeypatch.setattr("sys.stdin", io.StringIO(text + "\n"))
    assert main(["policy", "explain", "-"]) == 0
    assert capsys.readouterr().out.splitlines() == _shown(f'echo "{text}" | kite policy explain -')


def test_the_guide_shows_what_receipts_prints(home, capsys):
    calls = [
        ("08:12:03", "codex", "recall", {"withheld": 1}, ["share"]),
        ("08:14:40", "claude-code", "remember", {"refused": 1}, ["store", "existing"]),
        ("08:15:02", "claude-code", "recall", {"crossing": True}, ["share", "share", "summary"]),
    ]
    path = home / "memory" / "agents.xml.kite" / "receipts.jsonl"
    path.parent.mkdir(parents=True)
    with path.open("w", encoding="utf-8") as handle:
        for time, agent, op, counts, actions in calls:
            record = {
                "at": f"2026-12-05T{time}Z",
                "agent": agent,
                "op": op,
                "project": "a1b2c3d4e5f6",
            }
            notes = [{"action": action} for action in actions]
            handle.write(json.dumps(record | counts | {"notes": notes}) + "\n")
    assert main(["receipts", "--last", "3"]) == 0
    assert capsys.readouterr().out.splitlines() == _shown("kite receipts --last 3")


def test_the_documented_api_examples_use_the_exported_interfaces(home, demo, monkeypatch):
    from memoket_kite import agent, governance

    api = (DOCS / "api.md").read_text("utf-8").split("## Shared agent memory\n", 1)[1]
    agent_section, policy_section = api.split("## Memory policy")
    monkeypatch.chdir(demo.root)
    for module, section in ((agent, agent_section), (governance, policy_section)):
        for name in module.__all__:
            assert re.search(rf"\b{name}\b", section), name
        example = section.split("```python\n", 1)[1].split("```", 1)[0]
        context = {}
        exec(compile(example, "<api.md>", "exec"), context)
        if module is agent:
            assert context["memory"].recall("Thursday")["notes"]
        else:
            assert context["decision"].action == "summary"


def test_the_api_reference_and_guide_name_exported_python_types():
    import memoket_kite
    from memoket_kite import agent, governance

    exports = set(memoket_kite.__all__ + agent.__all__ + governance.__all__)
    for doc in ((DOCS / "api.md").read_text("utf-8"), GUIDE):
        names = re.findall(r"`([A-Z][a-zA-Z0-9]+)(?=[`.(])", doc)
        assert set(names) <= exports


def test_handoff_guide_shows_setup_and_conversation_commands():
    section = (
        (DOCS / "handoff.md").read_text("utf-8").split("## Setup\n", 1)[1].split("\n## ", 1)[0]
    )
    commands = section.splitlines()
    for command in (
        "kite setup claude",
        "/plugin marketplace add memoket/memoket-kite",
        "/plugin install kite@memoket",
    ):
        assert command in commands
    guide = (DOCS / "handoff.md").read_text("utf-8")
    for command in ("/kite codex", "kite handoff codex-threads", "/kite continue THREAD"):
        assert f"`{command}`" in guide


def test_api_reference_names_the_default_database(tmp_path, monkeypatch):
    from memoket_kite.agent.storage.files import memory_location

    monkeypatch.delenv("KITE_MEMORY", raising=False)
    reference = (DOCS / "api.md").read_text("utf-8")
    default = memory_location(home=tmp_path)
    assert default == tmp_path / "memory" / "agents.sqlite3"
    assert "location defaults to `$KITE_MEMORY` or\n`$KITE_HOME/memory/agents.sqlite3`" in reference
    assert "$KITE_HOME/memory/agents.xml" not in reference


def test_erase_guide_detaches_memory_before_removing_registry(
    home, tmp_path, terminal, open_as, monkeypatch
):
    book = write_book(tmp_path / "minutes.xml", '<fact id="1">The bus leaves at noon.</fact>')
    monkeypatch.setattr("sys.stdin.readline", lambda: "y\n")
    assert terminal("memory", "attach", str(book))[0] == 0
    marker = tmp_path / "minutes.xml.kite" / "attached"
    assert marker.exists() and open_as().overview()["notes"]
    instructions = _removal().split("To erase the shared memory", 1)[1]
    commands = re.findall(r"`kite (memory (?:attached|detach NAME))`", instructions)
    assert commands == ["memory attached", "memory detach NAME"]
    assert "minutes" in terminal(*commands[0].split())[1]
    assert terminal(*commands[1].replace("NAME", "minutes").split())[0] == 0
    for name in ("attached.json", "attached.json.lock"):
        assert f"| `{name}` |" in GUIDE and f"`{name}`" in instructions
        (home / name).unlink()
    assert book.is_file() and not marker.exists()
    assert not open_as().overview()["notes"]


def test_overview_guide_distinguishes_source_order_from_dates(open_as, owner, tmp_path):
    sessions = "".join(
        f'<session id="s{n}" date="2026-01-{n:02d}"><fact id="f{n}">Update {n}.</fact></session>'
        for n in range(9, 0, -1)
    )
    path = tmp_path / "minutes.xml"
    path.write_text(f"<codebook><vocab/><timeline>{sessions}</timeline></codebook>", "utf-8")
    owner.attach(path, None, lambda _: None)
    reader = open_as()
    dates = [row["at"][:10] for row in reader.overview()["notes"]]
    assert dates == [f"2026-01-{day:02d}" for day in range(1, 9)]
    assert reader.query({"sort": "newest"})["notes"][0]["at"].startswith("2026-01-09")
    description = next(line for line in GUIDE.splitlines() if line.startswith("| `overview`"))
    assert (
        "stored notes followed by read-only notes" in description
        and "reverse source order" in description
    )
    assert '`"sort": "newest"`' in description


def test_query_guide_distinguishes_unknown_topics_and_invalid_kinds(open_as):
    from memoket_kite.agent import NoteError
    from memoket_kite.agent.notes import NOTE_KINDS

    reader = open_as()
    assert reader.query({"where": {"topics": ["plan"]}})["matched"] == 0
    with pytest.raises(NoteError, match="kind"):
        reader.query({"where": {"kind": ["plan"]}})
    section = GUIDE.split("### Query with a plan", 1)[1].split("###", 1)[0]
    assert "Unknown codes that meet the field limits match nothing" in " ".join(section.split())
    assert all(f"`{kind}`" in section for kind in NOTE_KINDS)


def test_query_guide_explains_merged_note_filters(open_as):
    note = "Plan the winter meetup."
    reader = open_as()
    first = reader.remember([NoteInput(note, source="file:first.md")])["stored"][0]
    second = open_as("cursor").remember([NoteInput(note, source="file:marigold.md")])["stored"][0]
    assert first["id"] == second["id"]
    for word in ("marigold", "cursor"):
        assert reader.query({"where": {"words": word}})["matched"] == 1
    for where in ({"by": ["cursor"]}, {"grep": "marigold"}, {"grep_all": ["marigold"]}):
        assert reader.query({"where": where})["matched"] == 0
    section = " ".join(GUIDE.split("### Query with a plan", 1)[1].split("###", 1)[0].split())
    assert "`by` matches the original writer" in section
    assert "`grep` and `grep_all` search the shared text and the original source" in section
    assert "`words` also searches all visible contributors" in section


def test_guide_describes_current_setup_and_evaluation():
    assert not re.search(r"earlier KITE|legacy server", GUIDE, re.I)
    assert "[evaluation server](mcp.md#engine-evaluation)" in GUIDE
