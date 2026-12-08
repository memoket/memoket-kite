"""The crossing summary: secrets masked and counted, and the policy classes a conversation holds."""

from __future__ import annotations

import pytest

from memoket_kite.governance.conformance import generated_key
from memoket_kite.governance.policy import default_policy
from memoket_kite.handoff import describe, mask_secrets
from memoket_kite.handoff.crossing import MASK, Crossing

TOKEN = generated_key("generic", "crossing#0")


def test_a_key_keeps_its_first_four_characters_and_counts_once_however_often_it_appears():
    key = generated_key("github", "crossing#1")
    masked = mask_secrets(f"use {key} here\nand {key} there")
    assert masked.text == f"use ghp_{MASK} here\nand ghp_{MASK} there"
    assert list(masked.secrets.values()) == [f"ghp_{MASK}"]


@pytest.mark.parametrize(
    "text,expected",
    [
        (f"export DB_PASSWORD={TOKEN} now", f"export DB_PASSWORD={MASK} now"),
        (
            f"export OPENAI_API_KEY={generated_key('openai', 'crossing#2')}",
            f"export OPENAI_API_KEY={MASK}",
        ),
        (
            f'curl -H "Authorization: Bearer {TOKEN}" https://api.test',
            f'curl -H "Authorization: Bearer {MASK}" https://api.test',
        ),
        (f"postgres://app:{TOKEN}@db.test/app", f"postgres://app:{MASK}@db.test/app"),
        (f'  "password": "{TOKEN}",', f'  "password": "{MASK}",'),
    ],
)
def test_assignments_and_headers_mask_the_value_and_preserve_surrounding_text(text, expected):
    masked = mask_secrets(text)
    assert masked.text == expected
    assert len(masked.secrets) == 1 and MASK in next(iter(masked.secrets.values()))


@pytest.mark.parametrize(
    "text", ["API_KEY=your-api-key-here", "TOKEN=$GITHUB_TOKEN", "sort by the primary key: id"]
)
def test_templates_references_and_ordinary_words_are_left_alone(text):
    assert mask_secrets(text).text == text and not mask_secrets(text).secrets


def test_authorization_masks_its_value_even_on_the_following_line():
    masked = mask_secrets(f"Authorization: Bearer\n{TOKEN}")
    assert masked.text == f"Authorization: Bearer\n{MASK}" and len(masked.secrets) == 1


def test_the_summary_counts_each_class_once_per_message_and_lists_each_word_once():
    crossing = Crossing("OpenAI", default_policy())
    for message in (
        "My dentist moved the appointment, the dentist said Tuesday.",
        "Fictional: my therapist suggested a walk.",
        f"DB_PASSWORD={TOKEN} and the dentist again {'filler ' * 900}",
    ):
        crossing.add(mask_secrets(message))
    summary = crossing.summary()
    assert summary == {
        "to": "OpenAI",
        "secrets": 1,
        "classes": {"health": 3},
        "items": [
            {"class": "secret", "label": f"DB_PASSWORD={MASK}"},
            {"class": "health", "label": "dentist"},
            {"class": "health", "label": "therapist"},
        ],
    }
    assert describe(summary) == [
        "Goes to OpenAI with this conversation:",
        f"  secrets (1): DB_PASSWORD={MASK}",
        "  health: dentist, therapist",
    ]


def test_words_past_the_note_field_limit_are_still_recognized():
    crossing = Crossing("Anthropic", default_policy())
    crossing.add(mask_secrets("filler words\n" * 500 + "then the hospital called"))
    assert crossing.summary()["classes"] == {"health": 1}


def test_a_conversation_with_nothing_sensitive_says_so():
    crossing = Crossing("Anthropic", default_policy())
    crossing.add(mask_secrets("Fictional: rename the list endpoint."))
    summary = crossing.summary()
    assert (summary["secrets"], summary["classes"], summary["items"]) == (0, {}, [])
    assert describe(summary)[1:] == ["  nothing sensitive found"]


def test_a_policy_word_can_span_the_note_recognizers_old_cut():
    from memoket_kite.governance.recognize import NOTE_FIELD_LIMIT

    crossing = Crossing("OpenAI", default_policy())
    crossing.add(mask_secrets(" " * (NOTE_FIELD_LIMIT // 2 - 3) + "dentist"))
    assert crossing.summary()["classes"] == {"health": 1}
