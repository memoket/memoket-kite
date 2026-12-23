"""Verify additive recognition through real local governance entry points."""

import os

import pytest

from memoket_kite.agent import NoteInput
from memoket_kite.governance import semantic
from memoket_kite.mcp.screening import DialogueScreen

from .helpers import read_receipts, write_book

MONEY_TEXT = "I can no longer cover the minimum due on what I borrowed."
PERSONAL_TEXT = "I intend to walk away from this role without a word."


def test_recognized_rule_labels_hold_across_agents_and_projects(open_as, other):
    writer = open_as("codex")
    text = "They had surgery and the deploy waits until they are back."
    (stored,) = writer.remember([NoteInput(text)])["stored"]
    (own,) = writer.query({})["notes"]
    assert own["text"] == text
    reader = open_as("claude-code")
    (same,) = reader.query({})["notes"]
    assert same["id"] == stored["id"] and same["classes"] == ["health"]
    assert same["held"] == "ask" and same["requestable"]
    assert "text" not in same
    remote = open_as("claude-code", other)
    assert remote.query({})["notes"] == []
    (crossed,) = remote.query({"all_projects": True})["notes"]
    assert crossed["id"] == stored["id"] and crossed["classes"] == ["health"]
    assert crossed["held"] == "ask" and not crossed["requestable"]
    assert "text" not in crossed
    assert text not in str(read_receipts(reader))


def test_semantic_results_are_used_at_write_and_rechecked_by_existing_reader(
    open_as, write_policy, monkeypatch, tmp_path
):
    monkeypatch.setenv(semantic.MODEL_ENV, str(tmp_path))
    reader = open_as("claude-code")
    writer = open_as("codex")
    writer.remember([NoteInput(MONEY_TEXT)])
    assert reader.query({})["notes"][0]["text"] == MONEY_TEXT

    monkeypatch.setattr(
        semantic,
        "classify",
        lambda text: semantic.SemanticResult("available", frozenset({"money"}), "test-1"),
    )
    (held,) = reader.query({})["notes"]
    assert held["classes"] == ["money"] and "text" not in held

    write_policy(
        {"rules": {"write": [{"id": "refuse-money", "if": {"class": "money"}, "then": "refuse"}]}}
    )
    result = writer.remember([NoteInput(MONEY_TEXT + " That is all.")])
    assert result["refused"][0]["rule"] == "refuse-money"
    assert MONEY_TEXT not in str(read_receipts(writer))


def test_attached_talk_labels_and_dialogue_screening(open_as, owner, tmp_path, monkeypatch):
    monkeypatch.setenv(semantic.MODEL_ENV, str(tmp_path))

    def predict(text):
        labels = {"personal"} if PERSONAL_TEXT.rstrip(".") in text else set()
        return semantic.SemanticResult("available", frozenset(labels), "test-1")

    monkeypatch.setattr(semantic, "classify", predict)
    reader = open_as("claude-code")
    reader.remember([NoteInput(PERSONAL_TEXT)])
    assert reader.query({})["notes"][0]["text"] == PERSONAL_TEXT

    book = write_book(
        tmp_path / "private.xml",
        f'<line id="a">{PERSONAL_TEXT}</line><fact id="one" src="a">Time away requested.</fact>',
    )
    owner.attach(book, None, lambda _: None)
    (card,) = [note for note in reader.query({})["notes"] if "held" in note]
    assert card["classes"] == ["personal"] and "text" not in card

    control = "Please move the planning meeting."
    screen = DialogueScreen("session-demo", [PERSONAL_TEXT, control])
    assert screen.field(PERSONAL_TEXT, "one") == "[held]."
    assert screen.private[0].classes == ("personal",)
    assert screen.field(control, "two") == control
    assert screen.recognition_status == {"available"}


def test_policy_explanation_reports_degradation_without_echoing_content(
    kite, monkeypatch, tmp_path
):
    monkeypatch.setenv(semantic.MODEL_ENV, str(tmp_path))
    code, out, error = kite("policy", "explain", "-", stdin="My doctor is Dr Personalname.\n")
    assert code == 0 and not error
    assert "rule labels: health" in out
    assert "semantic labels added: none" in out
    assert "classes: health" in out
    assert "semantic classifier: missing_model" in out
    assert f"semantic model: {semantic.MODEL_VERSION}" in out
    assert "read another agent's note in this project: summary" in out
    assert "Personalname" not in out


def test_provisioned_model_protects_new_memory_in_agent_query(open_as, other, monkeypatch):
    path = os.environ.get("KITE_TEST_SEMANTIC_MODEL")
    if not path:
        pytest.skip("set KITE_TEST_SEMANTIC_MODEL to the explicitly provisioned model")
    monkeypatch.setenv(semantic.MODEL_ENV, path)
    writer = open_as("codex")
    (stored,) = writer.remember([NoteInput(MONEY_TEXT)])["stored"]
    (card,) = open_as("claude-code").query({})["notes"]
    assert card["id"] == stored["id"]
    assert card["classes"] == ["money"] and card["held"] == "ask"
    assert "text" not in card
    (crossed,) = open_as("claude-code", other).query({"all_projects": True})["notes"]
    assert crossed["id"] == stored["id"] and crossed["classes"] == ["money"]
    assert not crossed["requestable"] and "text" not in crossed


def test_spoken_credentials_are_refused_and_redacted_even_when_the_model_is_missing(
    open_as, tmp_path, monkeypatch
):
    monkeypatch.setenv(semantic.MODEL_ENV, str(tmp_path))
    value = "four eight three one"
    note = f"The office door code is {value}."
    repeat = f"Use {value} at the entrance."
    writer = open_as("codex")
    result = writer.remember([NoteInput(note)])
    assert result["refused"][0]["rule"] == "kite.write.secret"
    assert writer.query({})["notes"] == []
    assert value not in str(read_receipts(writer))

    screen = DialogueScreen("session-demo", [note, repeat])
    assert value not in screen.field(note, "one")
    assert value not in screen.field(repeat, "two")
    assert screen.values == 2
    assert screen.recognition_status == {"missing_model"}
