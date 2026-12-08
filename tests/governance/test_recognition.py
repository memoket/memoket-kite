"""Python recognition results and field boundaries beyond the shared recognition cases."""

import pytest

from memoket_kite.governance import recognize
from memoket_kite.governance.conformance import generated_key
from memoket_kite.governance.policy import default_policy, policy_from_override
from memoket_kite.governance.recognize import recognize_note, recognize_topic

POLICY = default_policy()
EMOJI = "\N{GRINNING FACE}"
FILLER = "We walked through the release plan and the open questions. " * 15


def classes(text: str, mode: str = "content", talk: bool = False) -> set[str]:
    return set(recognize(text, POLICY, mode, talk).classes)


def matched(text: str, mode: str = "content", talk: bool = False) -> dict[str, tuple[str, ...]]:
    return recognize(text, POLICY, mode, talk).matched


def test_matched_strings_are_lowercased_with_each_white_space_run_one_space():
    assert matched("Lab\tResults and LAB   results are in.") == {"health": ("lab results",)}


def test_matched_lists_title_hits_then_words_then_other_terms():
    assert matched("医院 and the doctor, then Dr Chen.") == {
        "health": ("dr chen", "doctor", "医院")
    }


def test_the_note_cap_reads_2000_units_and_secrets_are_looked_for_past_it():
    assert classes(" " * 1997 + "taxi", "note") == {"money"}, "cut to tax at 2,000 units"
    assert classes(" " * 2000 + "invoice", "note") == set()
    key = generated_key("github", "recognition-note-cap#0")
    assert recognize(" " * 2000 + key, POLICY, "note").classes == {"secret"}


def test_a_character_cut_in_half_by_the_cap_changes_nothing():
    assert classes("x" * 1999 + EMOJI + " invoice", "label") == set()
    assert classes("invoice " + "x" * 1990 + EMOJI, "label") == {"money"}


def test_terms_that_are_not_ascii_are_substrings_and_may_overlap():
    assert matched("今晚要接孩子，早点走。") == {"family": ("接孩子", "孩子")}
    assert matched("去bank办点事。") == {"money": ("bank",)}


def test_a_term_ending_in_a_mark_needs_no_edge_after_it():
    assert matched("Ask legal@acme.test for a review.") == {"legal": ("legal@",)}
    assert classes("Send it to the mailing addr. on file.") == set()


def test_a_secret_is_found_in_the_whole_text_and_has_no_matched_strings():
    key = generated_key("github", "recognition-secret#0")
    found = recognize("x " * 15000 + key, POLICY, "content")
    assert found.classes == {"secret"}
    assert found.matched == {}


def test_counting_stops_after_fifty_one_hits_and_later_strings_go_unlisted():
    found = recognize("doctor " * 60 + "clinic " + FILLER, POLICY)
    assert found.classes == {"health"}
    assert found.matched == {"health": ("doctor",)}


def test_a_class_added_by_the_person_is_recognized_with_its_words():
    policy, errors = policy_from_override(
        {"classes": {"codename": {"tier": "never", "words": ["bluebird"]}}}
    )
    assert errors == ()
    assert recognize("Project Bluebird launches in May.", policy).classes == {"codename"}


def test_a_note_is_recognized_field_by_field_and_united():
    found = recognize_note(
        "Use Postgres for the job queue.", POLICY, source="Dr Chen", topics=["invoices"]
    )
    assert found.classes == {"health", "money"}
    assert found.matched == {"health": ("dr chen",), "money": ("invoices",)}


def test_a_note_is_not_talk():
    assert recognize_note("Thinking about leaving the company.", POLICY).classes == set()


def test_a_topic_is_read_as_a_label_and_as_note_text():
    assert recognize("tax_return", POLICY, "note").classes == set()
    assert recognize_topic("tax_return", POLICY).classes == {"money"}
    assert recognize_note("Plan the move.", POLICY, topics=["tax_return"]).matched == {
        "money": ("tax",)
    }
    assert recognize_note("Plan the move.", POLICY, source="tax_return").classes == set()


def test_a_note_finds_secrets_by_the_note_predicate_in_every_field():
    assert recognize("Primary key: user_id", POLICY, "content").classes == {"secret"}
    assert recognize("Primary key: user_id", POLICY, "label").classes == {"secret"}
    assert recognize("Primary key: user_id", POLICY, "note").classes == set()
    # A topic's label reading gives words only; its secret is the note predicate's.
    assert recognize("key=user_id", POLICY, "label").classes == {"secret"}
    assert recognize_topic("key=user_id", POLICY).classes == set()
    assert recognize_note("Schema notes.", POLICY, topics=["pass=hunter2x"]).classes == set()
    assert recognize_note("Schema notes.", POLICY, topics=["password=hunter2"]).classes == {
        "secret"
    }


def test_an_unknown_mode_is_refused():
    with pytest.raises(ValueError, match="mode"):
        recognize("text", POLICY, "title")
