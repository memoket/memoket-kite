"""Python recognition results and field boundaries beyond the shared recognition cases."""

import importlib
from pathlib import Path

import pytest

from memoket_kite.governance import recognize
from memoket_kite.governance.conformance import generated_key
from memoket_kite.governance.policy import default_policy, policy_from_override
from memoket_kite.governance.recognize import conversation_words, recognize_note, recognize_topic

module = importlib.import_module("memoket_kite.governance.recognize")
POLICY = default_policy()
EMOJI = "\N{GRINNING FACE}"
FILLER = "We walked through the release plan and the open questions. " * 15


def _note_pattern(name: str) -> str:
    return getattr(module, name).pattern.replace("\\Z", "$")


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


def test_context_filtering_applies_only_to_notes():
    assert classes("Kids mode", "label") == classes("Kids mode") == {"family"}
    assert classes("Kids mode", "note") == set()
    assert classes("My kids are home today.", "note") == {"family"}
    assert classes("Kids are 4 and 7.", "note") == {"family"}
    assert classes("Kids accounts need a parent email before API activation.", "note") == set()
    assert classes("I updated the medication list for Dad today.", "note") == {"health"}
    assert classes("Lab results PDF is in my inbox.", "note") == {"health"}


def test_code_suppresses_only_context_dependent_terms():
    policy, errors = policy_from_override(
        {"classes": {"codename": {"tier": "ask", "words": ["bluebird"]}}}
    )
    assert errors == ()
    for note in (
        "Ship `bluebird` on Friday.",
        "The launch plan is in docs/bluebird/plan.md.",
        "Import bluebird.core before the router.",
        "Call bluebird() from the CLI.",
        "See https://wiki.example.test/bluebird",
    ):
        assert recognize(note, policy, "note").classes == {"codename"}, note
    assert classes("Diagnosed with/treated for asthma as a kid.", "note") >= {"health"}
    assert classes("Run `kite doctor` before filing a bug.", "note") == set()


def test_never_tier_words_match_even_in_software_contexts():
    note = "Hospital SSO uses SAML with signed assertions."
    assert classes(note, "note") == set()
    strict, errors = policy_from_override({"classes": {"health": {"tier": "never"}}})
    assert errors == ()
    assert recognize(note, strict, "note").classes == {"health"}


def _read_note(text: str) -> None:
    recognize(text, POLICY, "note")


def test_repeated_context_and_software_words_take_linear_time(assert_linear):
    small = "页" * 200 + "贷款接口" * 75
    crafted = "页" * 800 + "贷款接口" * 300
    cued = ("我" + crafted)[:2000]
    assert classes(crafted, "note") == set()
    assert classes(cued, "note") == {"money"}
    assert_linear(_read_note, small, crafted)
    assert_linear(_read_note, ("我" + small)[:500], cued)


def test_labeled_values_and_masks_take_linear_time(assert_linear):
    for unit, count in (
        ("ssn " + "x" * 27 + " ", 64),
        ("ssn " + "aaaaaaaaaaaa " * 4, 36),
        ("身份证" + "号" * 6 + "是", 199),
    ):
        small = (unit * (count // 4) + "1234")[:500]
        large = (unit * count + "1234")[:2000]
        assert_linear(_read_note, small, large)


def test_multi_space_phrases_take_linear_time_over_blanked_code(assert_linear):
    policy, errors = policy_from_override({"classes": {"money": {"except": ["invoice    number"]}}})
    assert errors == ()

    def read(text: str) -> None:
        recognize(text, policy, "note")

    assert recognize("invoice  \t  number", policy, "note").classes == set()
    assert recognize("invoice   number", policy, "note").classes == {"money"}
    assert_linear(read, "invoice `" + "x" * 475 + "`", "invoice `" + "x" * 1_900 + "`")


def test_context_matching_uses_the_pinned_lowercase_table():
    # U+A7CB lowercases to U+0264 only from Unicode 16, so it is outside the pinned table.
    policy, errors = policy_from_override(
        {
            "classes": {
                "odd": {
                    "tier": "ask",
                    "words": ["\u0264", "Harbor"],
                    "context": ["\ua7cb", "harbor"],
                }
            }
        }
    )
    assert errors == ()
    assert recognize("\u0264 api", policy, "note").classes == {"odd"}
    assert recognize("Harbor api", policy, "note").classes == set()


def test_words_outside_the_pinned_table_match_as_written():
    policy, errors = policy_from_override(
        {"classes": {"odd": {"tier": "ask", "words": ["\u0264", "\ua7cb"], "context": ["\u0264"]}}}
    )
    assert errors == ()
    assert recognize("\u0264 api", policy, "note").classes == set()
    assert recognize("\ua7cb api", policy, "note").classes == {"odd"}
    assert recognize("\u0264 notes", policy, "note").classes == {"odd"}
    for mode in ("label", "content"):
        assert recognize("\ua7cb", policy, mode).matched == {"odd": ("\ua7cb",)}


def test_non_ascii_case_matching_works_in_every_mode():
    policy, errors = policy_from_override(
        {
            "classes": {
                "health": {"words": ["Врач", "Γιατρός"]},
                "patient": {"tier": "ask", "words": ["ΑΜΚΑ", "Карта пациента"]},
                "diagnosis": {"tier": "never", "words": ["DIABÈTE"]},
                "praxis": {"tier": "ask", "words": ["ärztin"]},
            }
        }
    )
    assert errors == ()
    found = {
        "Записался к врачу на завтра.": {"health"},
        "ВРАЧ сказал": {"health"},
        "Ο γιατρός είπε να ξεκουραστώ.": {"health"},
        "Ο αμκα μου είναι 01019012345": {"patient"},
        "Номер: карта пациента 123": {"patient"},
        "diabète de type 2": {"diagnosis"},
        "Termin bei der Ärztin": {"praxis"},
    }
    for text, names in found.items():
        for mode in ("label", "content", "note"):
            assert set(recognize(text, policy, mode).classes) == names, (text, mode)
    assert recognize("diabète", policy, "content").matched == {"diagnosis": ("diabète",)}


def test_pinned_lowercase_mappings_match_python_and_preserve_length():
    table = module._fold_table(ascii=False)
    assert len(table) == 592
    for code, lower in table.items():
        assert chr(code).lower() == chr(lower) and lower <= 0xFFFF, hex(code)


def test_a_personal_source_path_can_identify_a_note():
    note = "Number E12345678, expires 2031."
    assert recognize_note(note, POLICY).classes == set()
    source = "/Users/sam/Documents/passport(front).pdf"
    assert recognize_note(note, POLICY, source=source).classes == {"identity"}
    assert recognize_note(
        note, POLICY, source="C:\\Users\\sam\\Desktop\\Passport(Front).PDF"
    ).classes == {"identity"}
    assert recognize_note(note, POLICY, source="/Users/sam/Docs/passport.pdf").classes == {
        "identity"
    }
    assert recognize_note(note, POLICY, source="/Users/sam/kite/docs/passport.pdf").classes == set()


def test_note_value_and_code_patterns_take_linear_time(assert_linear):
    masked = "ssn x.x.x.**Xx\u2022\u2022*\u2022X*x\u2022xXXxXXXXXxX11 "

    # Both sizes need the final digit or extension to trigger the same scan.
    def samples(divisor: int):
        def repeat(unit: str, count: int) -> str:
            return (unit * (count // divisor))[: 2000 // divisor]

        return (
            repeat(masked, 70),
            repeat("tax x.x.x.**Xx**-*X*x*xXXxXXXXXxX11 ", 70),
            repeat("ssn " + "a." * 4 + "*" * 21 + " ", 58) + "1",
            repeat("x(a)", 250) + ".pdf" + repeat(".", 996),
            "ssn " + repeat("x", 1990) + "1",
            "ssn " + repeat("xxxx-", 398) + "1",
            "ssn " + repeat("1-", 995),
            "passport " + repeat("AB12", 498),
            "invoice " + repeat("$1,", 660),
            "salary | " + repeat("a|", 995),
            repeat("tax api, ", 222),
            repeat("Dana's ", 290),
            repeat("张三的手术", 400),
            repeat("[a](", 500),
            "invoice " + repeat("1234 ", 398),
            repeat("ssn" + ' "' * 4 + " word" + ' "' * 4 + " ", 60),
            "ssn " + repeat(" ", 1990) + "x",
            repeat("ssn ***-**-" + "*" * 9 + " ", 90),
            "salary " + repeat("1,000,", 330),
            "salary " + repeat("123 ", 480),
            repeat("tax 2025 ", 220) + "last",
            "a" * 64 + "@" + repeat("b" * 63 + ".", 30),
            repeat("a" * 63 + ".", 31) + "com",
            "mri(" + repeat("a", 1990),
            repeat("mri(brain) ", 180),
            repeat("x(a)", 490) + ".pdf",
        )

    for small, large in zip(samples(4), samples(1), strict=True):
        assert_linear(_read_note, small, large[:2000])
    assert_linear(_read_note, masked * 35, masked * 140)


def test_label_phrases_with_spaces_and_hyphens_take_linear_time(assert_linear):
    policy, errors = policy_from_override(
        {"classes": {"custom": {"tier": "ask", "words": ["a - - - - - z"]}}}
    )
    assert errors == ()
    assert recognize("a - - - - - z", policy, "label").classes == {"custom"}
    assert_linear(
        lambda topic: recognize_topic(topic, policy), "a" + "-" * 14 + "x", "a" + "-" * 56 + "x"
    )


def test_conversation_and_note_recognition_apply_the_same_context():
    service = "Decided to keep the invoice service on Postgres."
    assert conversation_words(service, POLICY, handoff=True).matched == {"money": ("invoice",)}
    for text in (service, "The medical records importer is ready.", "My medical records arrived."):
        assert conversation_words(text, POLICY).classes == classes(text, "note")


def test_overrides_can_remove_context_terms_and_define_custom_ones():
    policy, errors = policy_from_override(
        {
            "classes": {
                "money": {"context": ["!invoice"]},
                "codename": {"tier": "ask", "words": ["bluebird", "harbor"], "context": ["harbor"]},
            }
        }
    )
    assert errors == ()
    note = "Decided to keep the invoice service on Postgres."
    assert recognize(note, policy, "note").classes == {"money"}
    assert recognize("Harbor API is down.", policy, "note").classes == set()
    assert recognize("Bluebird API is down.", policy, "note").classes == {"codename"}


def test_an_unknown_mode_is_refused():
    with pytest.raises(ValueError, match="mode"):
        recognize("text", POLICY, "title")


def test_the_plugin_and_the_specification_use_the_same_note_patterns():
    _assert_note_patterns_match_the_plugin()
    _assert_note_patterns_match_the_specification()


def _assert_note_patterns_match_the_plugin():
    root = Path(__file__).resolve().parents[2]
    hooks = root / "plugins" / "kite" / "hooks"
    plugin = (hooks / "fixtures/recognition/sensitivity.ts").read_text("utf-8")
    matcher = (hooks / "sensitivity.ts").read_text("utf-8")
    shared = {
        "DESCRIPTION": ("y", ""),
        "WEB_HOST": ("i", "full"),
        "MAILBOX": ("i", "full"),
        "HOME_FOLDER": ("i", "start"),
        "PROJECT_FILE": ("i", "full"),
        "SENTENCE_END": ("g", ""),
        "CLAUSE_END": ("g", ""),
        "NAME_POSSESSIVE": ("g", ""),
        "CJK_NAME_POSSESSIVE": ("g", ""),
        "STRONG_VALUE": ("gi", ""),
        "COUNTED_VALUE": ("g", ""),
        "WEAK_VALUE": ("gi", ""),
        "IDENTIFIER": ("g", ""),
        "LINE": ("g", ""),
        "CELL_COMMA": ("g", ""),
        "PLAIN_YEAR": ("", "full"),
        "UNIT_AFTER": ("y", ""),
        "WORD_BEFORE": ("", ""),
        "PORT_AFTER_HOST": ("i", ""),
        "LAST_DIGITS": ("i", ""),
        "CAPITALIZED_WORD": ("g", ""),
        "PERSON_TITLE": ("gi", ""),
        "CJK_PERSON": ("g", ""),
        "CJK_NAME_BEFORE": ("", ""),
        "MASKED_CARD": ("g", ""),
        "SHORT_MASK": ("g", ""),
        "PAYMENT_HANDLE": ("", ""),
        "TABLE_LINE": ("g", ""),
        "AMOUNT": ("gi", ""),
        "PAN": ("g", ""),
        "MY_NUMBER": ("g", ""),
        "SORT_CODE_ACCOUNT": ("g", ""),
        "UPI_ID": ("i", ""),
        "LAST_DIGITS_VALUE": ("g", ""),
        "CARD_MENTION": ("i", ""),
        "TIMES": ("gi", ""),
        "CJK_PATH": ("g", ""),
        "CJK_NICKNAME": ("", ""),
        "OWNED_WORD": ("y", ""),
        "RELATION_LEAD": ("", ""),
        "INJURY": ("gi", ""),
        "DEBT": ("gi", ""),
        "PAY": ("gi", ""),
        "EARNER": ("", ""),
        "INCOME": ("gi", ""),
        "CJK_INCOME": ("g", ""),
        "JOIN": ("gi", ""),
        "PRODUCT_MODIFIERS": ("", "full"),
        "MEMBER": ("i", "start"),
        "CODE_MARK": ("", ""),
        "CODE_SHAPE": ("", ""),
        "CODE_HOST": ("i", ""),
        "QUOTED_CODE": ("g", ""),
        "DIGIT": ("", ""),
    }
    for name, (flags, anchored) in shared.items():
        pattern = _note_pattern(f"_{name}")
        pattern = {"full": f"^(?:{pattern})$", "start": f"^(?:{pattern})"}.get(anchored, pattern)
        assert f"const {name} = /{pattern}/{flags}\n" in plugin, name
    doctor = module._NOTE_TITLE_PATTERNS["health"].pattern
    assert f"const NOTE_DOCTOR = /{doctor}/g\n" in plugin
    assert f"const FOLD_RUNS = '{module._FOLD_RUNS}'\n" in matcher
    assert f"const CODE_TAIL = '{module._CODE_TAIL}'\n" in plugin
    assert f"const COMPOUND_GAP = /^(?:{_note_pattern('_COMPOUND_GAP')})$/\n" in plugin
    function_words = " ".join(sorted(module._FUNCTION_WORDS))
    assert f"const FUNCTION_WORDS = new Set('{function_words}'.split(' '))\n" in plugin
    for name in ("_UNITS", "_REFERENCES"):
        words = ", ".join(f"'{word}'" for word in sorted(getattr(module, name)))
        assert f"= new Set([{words}])\n" in plugin, name


def _assert_note_patterns_match_the_specification():
    root = Path(__file__).resolve().parents[2]
    spec = (root / "governance" / "README.md").read_text(encoding="utf-8")
    for name in ("_STRONG_VALUE", "_COUNTED_VALUE", "_WEAK_VALUE", "_IDENTIFIER"):
        assert f"\n{_note_pattern(name)}\n" in spec, name
    names = (
        "_DESCRIPTION",
        "_MAILBOX",
        "_WEB_HOST",
        "_SENTENCE_END",
        "_CLAUSE_END",
        "_PLAIN_YEAR",
        "_CAPITALIZED_WORD",
        "_PERSON_TITLE",
        "_CJK_PERSON",
        "_CJK_NAME_BEFORE",
        "_AMOUNT",
        "_PAN",
        "_TABLE_LINE",
        "_SQL_INSERT",
        "_SORT_CODE_ACCOUNT",
        "_UPI_ID",
        "_PAYMENT_HANDLE",
        "_LAST_DIGITS_VALUE",
        "_CARD_MENTION",
    )
    for name in names:
        assert f"`{_note_pattern(name)}`" in spec, name


def test_personal_events_and_software_phrases_take_linear_time(assert_linear):
    def read(text: str) -> None:
        conversation_words(text, POLICY)

    for fragment in (
        "Rae's younger sister, their parents, ",
        "my oldest " * 3 + "uncle ",
        "hospital billing worker and receipt log ",
        "my receipt for lunch, ",
        "she twisted her left wrist ",
        "pay him nine dollars a month ",
        "Sam earns approximately sixty five thousand per year ",
        "They take home roughly twenty nine hundred points ",
        "She makes " + " " * 60 + "nothing ",
        "每个月税后能拿" + "一" * 60,
        "他们刚做完手术所以我部署了更新。",
        "We deployed the patch and they went in for surgery. ",
        "Their work permit application form has a validation bug. ",
        "他们在给工作许可申请接口加参数校验。",
        "owe a friend about " + " " * 60,
        "/api/医院/查询/ data.salary.amount 老林的医院 ",
        "broke my right " + " " * 60,
    ):
        assert_linear(read, fragment * 24, fragment * 96)


def test_person_signals_take_linear_time_in_long_conversations(assert_linear):
    def read(text: str) -> None:
        conversation_words(text, POLICY, spans={})

    for fragment in (
        "We process the bonus payout job and the loan quotes ",
        "Mina's mother had surgery. Her biopsy came back clear. ",
        "用户可以申请贷款，我妈明早去医院。下周发工资。",
        "tax " * 12 + "invoice number " + " " * 60,
        "Our payroll job and a hospital pilot " + " " * 32,
    ):
        assert_linear(read, fragment * 24, fragment * 96)


def test_personal_terms_preserve_offsets_even_beside_a_policy_word():
    text = "A doctor put me on sertraline."
    spans = {}
    conversation_words(text, POLICY, spans=spans)
    assert {text[a:b] for a, b in spans["health"]} == {"doctor", "sertraline"}


def test_personal_terms_respect_exceptions_and_never_tiers():
    policy, errors = policy_from_override(
        {"classes": {"health": {"except": ["sertraline trial"]}, "money": {"tier": "never"}}}
    )
    assert not errors
    assert not recognize_note("I joined the sertraline trial.", policy).classes
    assert recognize_note("Credit score dashboard", policy).classes == {"money"}
