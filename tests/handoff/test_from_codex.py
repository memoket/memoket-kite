"""kite handoff codex-threads and from-codex: a Codex thread read back as a masked packet."""

from __future__ import annotations

import json

from memoket_kite.cli import main
from memoket_kite.governance.conformance import generated_key
from memoket_kite.governance.policy import default_policy
from memoket_kite.handoff import check_from_codex, from_codex
from memoket_kite.handoff.crossing import MASK

THREAD = "7a7a7a7a-0000-4000-8000-000000000003"
KEY = generated_key("anthropic", "from-codex#0")


def user(text: str) -> dict:
    return {"type": "userMessage", "content": [{"type": "text", "text": text}]}


def agent(text: str) -> dict:
    return {"type": "agentMessage", "text": text}


def turn(number: int, *items: dict) -> dict:
    return {
        "id": f"turn-{number}",
        "items": [{"id": f"item-{i + 1}"} | item for i, item in enumerate(items)],
    }


def thread(cwd: str, *turns: dict, **fields: object) -> dict:
    return (
        {"id": THREAD, "cwd": cwd, "updatedAt": 1_796_600_000, "name": None, "preview": ""}
        | {"turns": list(turns)}
        | fields
    )


def run(*arguments: str, capsys) -> tuple[int, str, str]:
    code = main(["handoff", *arguments])
    out, err = capsys.readouterr()
    return code, out, err


def test_the_packet_keeps_speech_and_typed_tool_inputs_without_output(
    codex, project, kite_home, capsys
):
    first = turn(
        1,
        user("Fictional: add a retry to fetch()"),
        {"type": "reasoning", "summary": ["Fictional private reasoning"]},
        {"type": "commandExecution", "command": "rg fetch\nsrc/", "aggregatedOutput": "net.ts:3"},
        {"type": "fileChange", "changes": [{"path": "net.ts", "diff": "+retry"}]},
        {"type": "mcpToolCall", "server": "docs", "tool": "search", "arguments": {"q": "retry"}},
        agent(f"Fictional: added backoff. Set ANTHROPIC_API_KEY={KEY} in CI."),
    )
    second = turn(2, user("Fictional: and a test?"), agent("Fictional: test added."))
    codex.serve(threads=[thread(str(project), first, second, name="Retry in fetch")])
    code, out, _ = run("from-codex", THREAD, "--json", capsys=capsys)
    packet = json.loads(out)
    assert code == 0
    assert packet["text"] == "\n\n".join(
        [
            "User: Fictional: add a retry to fetch()",
            f"Codex: Fictional: added backoff. Set ANTHROPIC_API_KEY={MASK} in CI.",
            "User: Fictional: and a test?",
            "Codex: Fictional: test added.",
        ]
    )
    assert packet["tools"] == [
        {"name": "shell", "input": "rg fetch…"},
        {"name": "edit", "input": "net.ts"},
        {"name": "docs.search", "input": '{"q": "retry"}'},
    ]
    assert {key: packet[key] for key in ("thread", "title", "turns", "omitted", "masked")} == {
        "thread": THREAD,
        "title": "Retry in fetch",
        "turns": 2,
        "omitted": 0,
        "masked": 1,
    }
    assert packet["crossing"] == {
        "to": "Anthropic",
        "secrets": 1,
        "classes": {},
        "items": [{"class": "secret", "label": f"sk-a{MASK}"}],
    }
    assert KEY not in out and "net.ts:3" not in out and "private reasoning" not in out
    (receipt,) = map(json.loads, (kite_home / "handoffs.jsonl").read_text("utf-8").splitlines())
    assert {key: receipt[key] for key in ("direction", "from", "to", "thread", "outcome")} == {
        "direction": "from-codex",
        "from": "codex",
        "to": "Anthropic",
        "thread": THREAD,
        "outcome": "exported",
    }


def test_check_prints_only_what_the_packet_carries_and_keeps_no_receipt(
    codex, project, kite_home, capsys
):
    said = turn(1, user("Fictional: my dentist moved"), agent(f"Fictional: KEY={KEY}"))
    codex.serve(threads=[thread(str(project), said, name="Retry in fetch")])
    code, out, _ = run("from-codex", THREAD, "--check", "--json", capsys=capsys)
    crossing = {
        "to": "Anthropic",
        "secrets": 1,
        "classes": {"health": 1},
        "items": [
            {"class": "secret", "label": f"sk-a{MASK}"},
            {"class": "health", "label": "dentist"},
        ],
    }
    assert (code, json.loads(out)) == (0, crossing)
    assert check_from_codex(THREAD, policy=default_policy()) == crossing
    code, out, _ = run("from-codex", THREAD, "--check", capsys=capsys)
    assert (code, out.splitlines()[0]) == (0, "Goes to Anthropic with this conversation:")
    assert "thread/read" in codex.methods() and not kite_home.exists()


def test_the_newest_turns_are_kept_whole_and_the_older_ones_counted(codex, project, kite_home):
    turns = [
        turn(n, user(f"Fictional question {n}"), agent("Fictional answer " + "x" * 300))
        for n in range(1, 6)
    ]
    codex.serve(threads=[thread(str(project), *turns, preview="Fictional question 1\nmore")])
    packet = from_codex(THREAD, policy=default_policy(), receipts=kite_home / "h.jsonl", budget=900)
    assert (packet["turns"], packet["omitted"]) == (2, 3)
    assert packet["text"].startswith("User: Fictional question 4")
    assert packet["text"].endswith("x" * 300)


def test_a_newest_turn_longer_than_the_budget_keeps_its_end(codex, project, kite_home):
    codex.serve(
        threads=[thread(str(project), turn(1, agent("Fictional " + "y" * 2000 + " the end")))]
    )
    packet = from_codex(THREAD, policy=default_policy(), receipts=kite_home / "h.jsonl", budget=900)
    assert (packet["turns"], packet["omitted"]) == (1, 0)
    assert packet["text"].endswith(" the end")
    assert len(packet["text"]) <= 900


def test_a_bundled_import_note_keeps_its_speech_and_omits_ambiguous_tools(
    codex, project, kite_home
):
    imported = agent(
        "Fictional: listing.\n\n[external_agent_tool_call: Bash]\ncommand: ls api/\n"
        "[/external_agent_tool_call]"
    )
    output = agent(f"[external_agent_tool_result]\nTOKEN={KEY}\n[/external_agent_tool_result]")
    codex.serve(
        threads=[
            thread(
                str(project),
                turn(
                    1, user("Fictional ask"), imported, output, agent("<EXTERNAL SESSION IMPORTED>")
                )
                | {"id": "external-import-turn-1"},
            )
        ]
    )
    packet = from_codex(THREAD, policy=default_policy(), receipts=kite_home / "h.jsonl")
    assert packet["text"] == "User: Fictional ask\n\nCodex: Fictional: listing."
    assert not packet["tools"] and packet["masked"] == 0


def test_codex_threads_lists_titles_and_times_in_a_single_request(codex, project, capsys):
    key = generated_key("github", "from-codex#1")
    mine = [
        thread(str(project), *[turn(n) for n in range(5)], id="a" * 8, name="Older", updatedAt=10),
        thread(
            str(project), turn(1), id="b" * 8, preview=f"Fictional: use {key}\nthen", updatedAt=20
        ),
    ]
    elsewhere = thread("/elsewhere", turn(1), id="c" * 8, updatedAt=30)
    codex.serve(threads=[*mine, elsewhere])
    code, out, _ = run("codex-threads", "--json", capsys=capsys)
    assert (code, json.loads(out)) == (
        0,
        [
            {"id": "b" * 8, "title": f"Fictional: use ghp_{MASK}", "updatedAt": 20},
            {"id": "a" * 8, "title": "Older", "updatedAt": 10},
        ],
    )
    (listed,) = [params for method, params in codex.requests() if method == "thread/list"]
    assert codex.methods() == ["initialize", "thread/list"]
    assert "cwd" not in listed and listed["limit"] == 100


def test_the_list_follows_the_project_into_parents_subfolders_and_worktrees(
    codex, tmp_path, monkeypatch, capsys
):
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.setenv("USERPROFILE", str(tmp_path / "home"))
    workspace = tmp_path / "home" / "work"
    repository = workspace / "app"
    (repository / ".git" / "worktrees" / "fix").mkdir(parents=True)
    (repository / "src").mkdir()
    worktree = repository / ".claude" / "worktrees" / "fix"
    worktree.mkdir(parents=True)
    (worktree / ".git").write_text(f"gitdir: {repository / '.git' / 'worktrees' / 'fix'}\n")
    (repository / ".git" / "worktrees" / "fix" / "commondir").write_text("../..\n")
    (workspace / "other").mkdir()
    monkeypatch.chdir(worktree)
    places = {
        "1": worktree,
        "2": repository,
        "3": workspace,
        "4": repository / "src",
        "5": workspace / "other",
        "6": tmp_path / "home",
        "7": tmp_path / "elsewhere",
    }
    codex.serve(
        threads=[
            thread(str(place), turn(1), id=n * 8, updatedAt=int(n)) for n, place in places.items()
        ]
    )
    code, out, _ = run("codex-threads", "--json", capsys=capsys)
    assert (code, [t["id"] for t in json.loads(out)]) == (0, ["4" * 8, "3" * 8, "2" * 8, "1" * 8])


def test_outside_home_a_parent_is_listed_only_when_it_is_the_same_repository(
    codex, tmp_path, monkeypatch, capsys
):
    (tmp_path / "home").mkdir()
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.setenv("USERPROFILE", str(tmp_path / "home"))
    volume = tmp_path / "volume"
    repository = volume / "work" / "app"
    (repository / ".git").mkdir(parents=True)
    (repository / "src").mkdir()
    monkeypatch.chdir(repository / "src")
    places = {"1": repository / "src", "2": repository, "3": volume / "work", "4": volume}
    codex.serve(
        threads=[
            thread(str(place), turn(1), id=n * 8, updatedAt=int(n)) for n, place in places.items()
        ]
    )
    code, out, _ = run("codex-threads", "--json", capsys=capsys)
    assert (code, [t["id"] for t in json.loads(out)]) == (0, ["2" * 8, "1" * 8])


def test_the_list_reads_a_second_page_only_when_the_first_has_too_few(
    codex, project, tmp_path, capsys
):
    elsewhere = [
        thread(str(tmp_path / "x"), turn(1), id=f"{n:08d}", updatedAt=1000 - n) for n in range(100)
    ]
    mine = [thread(str(project), turn(1), id="b" * 8, updatedAt=1)]
    codex.serve(threads=[*elsewhere, *mine])
    code, out, _ = run("codex-threads", "--json", capsys=capsys)
    assert (code, [t["id"] for t in json.loads(out)]) == (0, ["b" * 8])
    assert codex.methods() == ["initialize", "thread/list", "thread/list"]


def test_from_the_home_folder_only_its_own_conversations_are_listed(
    codex, tmp_path, monkeypatch, capsys
):
    home = tmp_path / "home"
    (home / "app").mkdir(parents=True)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.chdir(home)
    codex.serve(
        threads=[
            thread(str(home), turn(1), id="a" * 8, updatedAt=1),
            thread(str(home / "app"), turn(1), id="b" * 8, updatedAt=2),
        ]
    )
    code, out, _ = run("codex-threads", "--json", capsys=capsys)
    assert (code, [t["id"] for t in json.loads(out)]) == (0, ["a" * 8])


def test_a_title_is_masked_before_it_is_cut_so_no_part_of_a_key_shows(
    codex, project, kite_home, capsys
):
    key = generated_key("github", "from-codex#2")
    words = "Fictional: port the CSV parser, then rotate the deploy token"
    preview = f"{words} {key} today"
    codex.serve(threads=[thread(str(project), turn(1, user("Fictional ask")), preview=preview)])
    code, out, _ = run("codex-threads", "--json", capsys=capsys)
    packet = from_codex(THREAD, policy=default_policy(), receipts=kite_home / "h.jsonl")
    title = f"{words} ghp_{MASK} today"
    assert (code, json.loads(out)[0]["title"], packet["title"]) == (0, title, title)
    assert packet["masked"] == 1
    assert key[:8] not in out + json.dumps(packet)


def test_a_thread_codex_does_not_know_is_an_error(codex, kite_home, capsys):
    code, out, err = run("from-codex", THREAD, capsys=capsys)
    assert (code, out) == (1, "")
    assert err == "kite: Codex did not find this session. Check the conversation and try again.\n"
    assert not (kite_home / "handoffs.jsonl").exists()


def test_an_oversized_turn_keeps_the_instruction_and_reply_with_a_notice(codex, project, kite_home):
    instruction = "Summarize the fictional journal."
    reply = "That concludes the journal."
    budget = 900
    for padding in ("", "🌱" * 700):
        recent = turn(
            2,
            user(instruction + padding),
            agent("🌱" * 1_000 + reply),
            {"type": "fileChange", "changes": [{"path": f"file-{i}.txt"} for i in range(20)]},
        )
        codex.serve(threads=[thread(str(project), turn(1, user("An earlier turn")), recent)])
        packet = from_codex(
            THREAD, policy=default_policy(), receipts=kite_home / "h.jsonl", budget=budget
        )
        first, notice, last = packet["text"].split("\n\n")
        assert first.startswith("User: " + instruction)
        omitted_chars = len(instruction + padding + "🌱" * 1_000 + reply) - len(
            first.removeprefix("User: ") + last.removeprefix("Codex: ")
        )
        assert f"left out {omitted_chars:,} characters of speech" in notice
        assert notice.endswith(" from this turn.]")
        assert ("1 tool entry" in notice) == (packet["tools"] == [])
        assert last.startswith("Codex: ") and last.endswith(reply)
        assert (packet["turns"], packet["omitted"]) == (1, 1)
        appended = [
            f"Continuing a Codex conversation: {packet['title']}",
            "1 earlier turn left out.",
            packet["text"],
            *(f"[tool] {tool['name']}: {tool['input']}" for tool in packet["tools"]),
        ]
        assert len("\n\n".join(appended).encode("utf-16-le")) // 2 <= budget


def test_an_imported_thread_is_named_by_the_title_its_session_carried(tmp_path, monkeypatch):
    from memoket_kite.handoff import codex as codex_module

    monkeypatch.setenv("CODEX_HOME", str(tmp_path))
    ledger = {
        "records": [
            {"imported_thread_id": "AAAA", "title": "Garden plan"},
            {"imported_thread_id": "bbbb", "title": "Cut short at a credential..."},
        ]
    }
    (tmp_path / "external_agent_session_imports.json").write_text(json.dumps(ledger), "utf-8")
    titles = codex_module._imported_titles()
    assert (
        codex_module._named({"id": "aaaa", "preview": "a first message"}, titles)["name"]
        == "Garden plan"
    )
    assert "name" not in codex_module._named({"id": "bbbb"}, titles)
    assert codex_module._named({"id": "aaaa", "name": "Own"}, titles)["name"] == "Own"
