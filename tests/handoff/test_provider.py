"""The provider a Claude Code conversation goes to in Codex, read from Codex's own config."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from memoket_kite.cli import main
from memoket_kite.governance.policy import default_policy
from memoket_kite.handoff import check_to_codex, to_codex
from memoket_kite.handoff.provider import provider_name

from .test_to_codex import THREAD, found, write_session

CASES = Path(__file__).parents[1] / "fixtures" / "provider-names.json"


@pytest.fixture
def transcript(tmp_path) -> Path:
    return write_session(tmp_path / "home/.claude/projects/-project")


def configure(codex_home: Path, text: str) -> None:
    codex_home.mkdir(parents=True, exist_ok=True)
    (codex_home / "config.toml").write_text(text, "utf-8")


def test_without_a_codex_config_the_conversation_goes_to_openai(codex, codex_home, transcript):
    assert not codex_home.exists()
    assert check_to_codex(transcript, policy=default_policy())["to"] == "OpenAI"


def test_the_selected_profile_names_the_provider_in_the_check_and_the_receipt(
    codex, codex_home, kite_home, transcript, capsys
):
    configure(
        codex_home,
        'model_provider = "openai"\nprofile = "work"\n'
        '[profiles.work]\nmodel_provider = "amazon-bedrock"\n',
    )
    codex.serve(
        sessions=found(transcript),
        target=THREAD,
        config={"profile": "work", "profiles": {"work": {"model_provider": "amazon-bedrock"}}},
    )
    assert main(["handoff", "to-codex", "--transcript", str(transcript), "--check"]) == 0
    assert capsys.readouterr().out.startswith("Goes to Amazon Bedrock with this conversation:")
    result = to_codex(
        transcript,
        policy=default_policy(),
        receipts=kite_home / "handoffs.jsonl",
        confirm=lambda summary: True,
        open_thread=False,
    )
    assert result["crossing"]["to"] == "Amazon Bedrock"
    receipt = json.loads((kite_home / "handoffs.jsonl").read_text("utf-8"))
    assert receipt["to"] == "Amazon Bedrock"


def test_an_endpoint_host_is_shown_but_the_receipt_keeps_no_host(
    codex, codex_home, kite_home, transcript
):
    configure(
        codex_home,
        'model_provider = "gateway"\n[model_providers.gateway]\n'
        'base_url = "https://llm.fictional.example/v1"\n',
    )
    codex.serve(
        sessions=found(transcript),
        target=THREAD,
        config={
            "model_provider": "gateway",
            "model_providers": {"gateway": {"base_url": "https://llm.fictional.example/v1"}},
        },
    )
    result = to_codex(
        transcript,
        policy=default_policy(),
        receipts=kite_home / "handoffs.jsonl",
        confirm=lambda summary: True,
        open_thread=False,
    )
    assert result["crossing"]["to"] == "llm.fictional.example"
    written = (kite_home / "handoffs.jsonl").read_text("utf-8")
    assert json.loads(written)["to"] == "Model provider" and "fictional" not in written


@pytest.mark.parametrize(
    "case", json.loads(CASES.read_text("utf-8"))["cases"], ids=lambda case: case["id"]
)
def test_provider_names_follow_the_cases_the_codex_pane_also_runs(case):
    got = provider_name(case["config"], case.get("modelProvider"), case.get("ossBase"))
    assert got == case["expect"]
