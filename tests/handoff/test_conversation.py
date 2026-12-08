"""The exact fields that cross, including titles and the importer's own real-format notes."""

import json
from pathlib import Path

import pytest

from memoket_kite.governance.conformance import generated_key
from memoket_kite.governance.policy import default_policy
from memoket_kite.handoff import from_codex, to_codex
from memoket_kite.handoff.conversation import read_transcript
from memoket_kite.handoff.crossing import MASK

THREAD = "7a7a7a7a-0000-4000-8000-000000000041"
FIXTURE = Path(__file__).resolve().parents[2] / "plugins/kite/hooks/fixtures/imported-thread.ts"


def source(tmp_path, rows):
    path = tmp_path / "5e55e55e-0000-4000-8000-000000000041.jsonl"
    path.write_text("".join(json.dumps(row) + "\n" for row in rows))
    return path


def export(codex, project, kite_home, turns, budget=40_000, **fields):
    for turn in turns:
        for index, item in enumerate(turn["items"]):
            item.setdefault("id", f"{turn['id']}-item-{index}")
    thread = {"id": THREAD, "cwd": str(project), "turns": turns, **fields}
    codex.serve(threads=[thread])
    return from_codex(
        THREAD, policy=default_policy(), receipts=kite_home / "h.jsonl", budget=budget
    )


@pytest.mark.parametrize(
    "kind,field", [("custom-title", "customTitle"), ("ai-title", "aiTitle"), ("user", None)]
)
def test_each_source_of_a_display_title_is_checked_before_codex_shortens_it(
    codex, tmp_path, kite_home, kind, field
):
    key = generated_key("github", "fictional-title")
    title = "x" * 60 + " " + key
    rows = [{"type": "user", "message": {"content": title if field is None else "Read the report"}}]
    if field:
        rows.append({"type": kind, field: title})
    path = source(tmp_path, rows)
    codex.serve(sessions=[{"path": str(path), "title": title[:76]}], target=THREAD)
    result = to_codex(
        path,
        policy=default_policy(),
        receipts=kite_home / "h.jsonl",
        confirm=lambda summary: True,
        open_thread=False,
    )
    assert result["crossing"]["secrets"] == 1
    assert result["title"] == "x" * 60 + " ghp_" + MASK


def test_a_message_holding_a_literal_unicode_line_separator_is_read_whole(tmp_path):
    text = "Fictional: the dentist moved\u2028to Tuesday\u2029and\x85again"
    path = tmp_path / "5e55e55e-0000-4000-8000-000000000042.jsonl"
    row = {"type": "user", "message": {"content": text}}
    path.write_text(json.dumps(row, ensure_ascii=False) + "\n", "utf-8")
    assert read_transcript(path).messages == [[(text, None)]]


def test_keys_crossing_the_importers_output_cut_are_found_in_the_full_field(
    codex, tmp_path, kite_home
):
    key = generated_key("github", "fixture-cut")
    path = source(
        tmp_path,
        [
            {"type": "user", "message": {"content": "Review"}},
            {
                "type": "user",
                "message": {"content": [{"type": "tool_result", "content": "x " * 1994 + key}]},
            },
        ],
    )
    codex.serve(sessions=[{"path": str(path), "title": "Review"}], target=THREAD)
    result = to_codex(
        path,
        policy=default_policy(),
        receipts=kite_home / "h.jsonl",
        confirm=lambda s: True,
        open_thread=False,
    )
    assert result["crossing"]["secrets"] == 1


def test_imported_results_and_ambiguous_calls_stay_out_of_the_typed_packet(
    codex, project, kite_home
):
    fixture = json.loads(FIXTURE.read_text().split("export const importedThread = ", 1)[1])
    packet = export(codex, project, kite_home, fixture["turns"])
    assert packet["text"] == fixture["expected"]["text"]
    assert packet["tools"] == fixture["expected"]["tools"]


def test_assignments_mask_repetitions_in_titles_messages_and_tools_even_when_discovered_late(
    codex, project, kite_home
):
    value = generated_key("generic", "fixture-repeat")
    key = generated_key("github", "fixture-tool-cut")
    turns = [
        {
            "id": "first",
            "items": [
                {
                    "type": "userMessage",
                    "content": [{"type": "text", "text": f"Keep {value} private"}],
                },
                {"type": "commandExecution", "command": "x " * 52 + key + "\npassword=" + value},
            ],
        }
    ]
    packet = export(codex, project, kite_home, turns, name=f"Discuss {value}")
    assert value not in json.dumps(packet)
    assert key[:10] not in json.dumps(packet)
    assert packet["masked"] == 2
    assert packet["tools"][0]["input"].startswith("x " * 52 + "ghp_")


def test_secrets_that_only_occur_in_omitted_text_are_not_counted(codex, project, kite_home):
    key = generated_key("github", "fictional-old-text")
    packet = export(
        codex,
        project,
        kite_home,
        [{"id": "new", "items": [{"type": "agentMessage", "text": key + " abc" * 700}]}],
        budget=300,
    )
    assert packet["masked"] == 0
    assert MASK not in packet["text"]


def test_a_mask_in_the_same_field_does_not_hide_a_fresh_assignment_from_the_count(
    codex, project, kite_home
):
    value = generated_key("generic", "fictional-new-value")
    packet = export(
        codex,
        project,
        kite_home,
        [
            {
                "id": "new",
                "items": [
                    {
                        "type": "agentMessage",
                        "text": f"Already hidden {MASK} then password={value}; repeated {value}",
                    }
                ],
            }
        ],
    )
    assert packet["masked"] == 1
    assert value not in str(packet)


def test_an_assignment_in_excluded_tool_output_masks_its_echo_in_retained_words(
    codex, project, kite_home
):
    value = generated_key("generic", "fictional-output-repeat")
    result = export(
        codex,
        project,
        kite_home,
        [
            {
                "id": "first",
                "items": [
                    {
                        "type": "commandExecution",
                        "command": "inspect report",
                        "aggregatedOutput": f"password={value}",
                    },
                    {"type": "agentMessage", "text": f"Found {value} in the report"},
                ],
            }
        ],
        name=f"Report for {value}",
    )
    assert result["masked"] == 1 and value not in str(result)
    assert "password=" not in result["text"]


def test_a_malformed_imported_call_is_omitted_even_if_its_first_line_looks_real(
    codex, project, kite_home
):
    text = "[external_agent_tool_call: Read]\nfile: agenda.txt\nstray fields\n[/external_agent_tool_call]"
    packet = export(
        codex,
        project,
        kite_home,
        [
            {
                "id": "external-import-turn-1",
                "items": [{"id": "item-1", "type": "agentMessage", "text": text}],
            }
        ],
    )
    assert packet["tools"] == [] and packet["text"] == ""


def test_the_source_masks_pane_labels_and_already_shortened_key_fragments(tmp_path):
    from memoket_kite.handoff.conversation import read_transcript

    value = generated_key("generic", "fictional-calendar")
    key = generated_key("github", "fictional-calendar-key")
    path = source(
        tmp_path, [{"type": "user", "message": {"content": f"password={value}; use {key}"}}]
    )
    labels = [f"Planning {value}", f"Calendar {key[:18]}…", f"Assignment password={value}"]
    _, summary, labels = read_transcript(path).crossing("OpenAI", default_policy(), labels)
    assert summary["secrets"] == 2
    assert value not in str(labels) and key[:10] not in str(labels)
    assert labels[0] == f"Planning {MASK}"


def test_an_escaped_json_tool_argument_and_its_plain_echo_share_one_mask(codex, project, kite_home):
    value = generated_key("generic", "fictional-escaped") + '"quoted'
    packet = export(
        codex,
        project,
        kite_home,
        [
            {
                "id": "one",
                "items": [
                    {"type": "dynamicToolCall", "tool": "lookup", "arguments": {"password": value}},
                    {"type": "agentMessage", "text": f"Value was {value}"},
                ],
            }
        ],
    )
    assert packet["masked"] == 1 and value not in packet["text"]
    assert value.split('"')[0] not in str(packet)


def test_the_list_recovers_a_shortened_import_title_from_the_full_preview():
    from memoket_kite.handoff.conversation import list_title

    key = generated_key("github", "fictional-import-preview")
    full = "Plan " * 14 + key + " tonight"
    for ending in ("...", "…", ""):
        title = list_title({"name": full[:80] + ending, "preview": full})
        assert title == ("Plan " * 14 + "ghp_" + MASK)[:80]
    assert list_title({"name": full[:80] + "…"}) == "Conversation from Codex"


def test_the_thread_list_masks_a_value_named_in_another_field():
    from memoket_kite.handoff.conversation import list_title

    value = generated_key("generic", "fictional-list-assignment")
    assert (
        list_title({"name": "Plan for " + value, "preview": "password=" + value})
        == "Plan for " + MASK
    )


def test_native_and_noncanonical_items_cannot_create_calls_in_an_imported_turn(
    codex, project, kite_home
):
    fixture = json.loads(FIXTURE.read_text().split("export const importedThread = ", 1)[1])
    call = fixture["turns"][0]["items"][1] | {"phase": "commentary", "delivery": "quoted"}
    fake = {"type": "commandExecution", "id": "item-3", "command": "read agenda.txt"}
    result = export(
        codex, project, kite_home, [{"id": "external-import-turn-1", "items": [call, fake]}]
    )
    assert result["tools"] == [] and result["text"] == ""


def test_a_recognized_term_in_a_card_label_cannot_reveal_a_masked_value(tmp_path):
    from memoket_kite.handoff.conversation import read_transcript

    value = "dent" + "ist"
    path = source(
        tmp_path, [{"type": "user", "message": {"content": "Visit the DENTIST. password=" + value}}]
    )
    _, summary, _ = read_transcript(path).crossing("OpenAI", default_policy())
    assert summary["classes"] == {"health": 1}
    assert all(value not in row["label"] for row in summary["items"])


def test_the_budget_covers_the_complete_message_appended_for_a_tool_only_thread(
    codex, project, kite_home
):
    # Use the same envelope and line separators as Claude Code's packet formatter.
    calls = [{"type": "commandExecution", "command": "echo one"} for _ in range(200)]
    budget = 3_000
    result = export(codex, project, kite_home, [{"id": "recent", "items": calls}], budget=budget)
    appended = [f"Continuing a Codex conversation: {result['title']}"]
    appended += [f"[tool] {tool['name']}: {tool['input']}" for tool in result["tools"]]
    assert len("\n\n".join(appended)) <= budget
    assert 0 < len(result["tools"]) < len(calls)


@pytest.mark.parametrize("origin", ["dynamic result", "file diff", "unknown result"])
def test_a_dropped_result_masks_every_copy_in_the_prepared_packet(
    codex, project, kite_home, origin
):
    value = generated_key("generic", "fictional-output-only")
    result = {
        "dynamic result": {
            "type": "dynamicToolCall",
            "tool": "lookup",
            "arguments": {},
            "contentItems": [{"type": "inputText", "text": "password=" + value}],
        },
        "file diff": {
            "type": "fileChange",
            "changes": [{"path": "report.txt", "diff": "+password=" + value}],
        },
        "unknown result": {
            "type": "newToolResult",
            "attachments": [{"fields": {"password": value}}],
        },
    }[origin]
    packet = export(
        codex,
        project,
        kite_home,
        [
            {
                "id": "first",
                "items": [
                    {"type": "userMessage", "content": [{"type": "text", "text": "Find " + value}]},
                    {"type": "commandExecution", "command": "inspect " + value},
                    {"type": "agentMessage", "text": "Found " + value},
                    result,
                ],
            },
        ],
        name="Report for " + value,
    )
    assert packet["title"] == "Report for " + MASK
    assert packet["text"] == f"User: Find {MASK}\n\nCodex: Found {MASK}"
    assert packet["tools"][0] == {"name": "shell", "input": "inspect " + MASK}
    assert packet["masked"] == packet["crossing"]["secrets"] == 1
    assert value not in str(packet)


def test_a_nested_claude_tool_result_masks_the_title_and_card_labels(tmp_path):
    from memoket_kite.handoff.conversation import read_transcript

    value = generated_key("generic", "fictional-result-metadata")
    path = source(
        tmp_path,
        [
            {"type": "custom-title", "customTitle": "Discuss " + value},
            {
                "type": "user",
                "message": {
                    "content": [
                        {"type": "tool_result", "content": [], "details": {"password": value}}
                    ]
                },
            },
        ],
    )
    title, crossing, labels = read_transcript(path).crossing(
        "OpenAI", default_policy(), ["File " + value]
    )
    assert title == "Discuss " + MASK
    assert labels == ["File " + MASK]
    assert crossing["secrets"] == 1
