"""Secret spans preserve source offsets and identify the credential type."""

import pytest

from memoket_kite.governance.conformance import KEY_FORMATS, generated_key
from memoket_kite.governance.secrets import (
    assigned_values,
    holds_note_secret,
    note_secret_spans,
)

MARKER = "[secret Agent_1.0-claude-code-private-key-09af in the system keychain]"


@pytest.mark.parametrize("provider", sorted(set(KEY_FORMATS) - {"generic"}))
def test_repeated_keys_keep_both_source_offsets_and_normalize_github_pat(provider):
    key = generated_key(provider, f"secret-detection-{provider}#0")
    text = f"📦 PRIVATE_CUSTOMER_TOKEN={key} and 🔒{key}."
    kind = "github" if provider == "github_pat" else provider
    assert note_secret_spans(text) == [
        (at, at + len(key), kind) for at in (text.index(key), text.rindex(key))
    ]


@pytest.mark.parametrize(
    ("template", "value", "kind"),
    [
        ("password={}", "hunter22", "password"),
        ("The wifi password is {}.", "blueSky24", "password"),
        ("My password is {} and my card", "Hunter2!x9", "password"),
        ('The password for the door is "{}".', "two words 🦋", "password"),
        ("login is sam / {}", "Tr0ub4dor&3", "password"),
        ("login sam / {}", "Tr0ub4dor&3", "password"),
        ("DB_PASSWORD={}", "blueSky24", "password"),
        ("mysql -u app -p{}", "blueSky24", "password"),
        ("redis://:{}@db.example.test", "grocery98", "password"),
        ("otpauth://totp/test?secret={}&period=30", "JBSWY3DPEHPK3PXP", "token"),
        ("postgres://app:{}@db.example.test", "grocery98", "password"),
        ("Authorization: Bearer {}", "a1b2c3d4e5f6", "token"),
        ("Amazon_INTERNAL_ACCOUNT_TOKEN='{}'", "blue sky 🌊", "token"),
        ("密碼：{}。", "Sunflower22", "password"),
        ("密保答案：{}", "小白", "security-answer"),
        ("Mother’s maiden name is {}.", "Smith", "security-answer"),
        ("Security question: City of birth? Answer: {}.", "New York", "security-answer"),
        ('{{"cardPin":"{}"}}', "4831", "pin"),
        ("| name | pin |\n| --- | --- |\n| sam | {} |", "4831", "pin"),
        ("name\tsecurity_answer\nsam\t{}", "Fluffy", "security-answer"),
        ("INSERT INTO users (name, pin) VALUES ('sam', '{}');", "4831", "pin"),
        ("**PIN:** {}", "４８３１", "pin"),
        ("The entry code will be {} until Monday.", "Five oh seven three", "pin"),
        ("PIN for the keypad is {}.", "nine-two-zero-one", "pin"),
        ("验证码是{}。", "七六幺〇八二", "pin"),
        ("密码改成了{}。", "五 三 二 八", "password"),
        ("CVV: {}", "six two seven", "card-code"),
        ("| user | PIN |\n| Ann | {} |", "one three four eight", "pin"),
        ("验证码 {}", "482-913", "pin"),
        ("CVV {}", "123", "card-code"),
        ("卡號 {}", "４５３９ １４８８ ０３４３ ６４６７", "card"),
        ("card {}", "4539 1488 0343 6467 482", "card"),
        ("私鑰 {}", "0x" + "4af22841" * 8, "private-key"),
        ("助记词：{}", "的 一 是 在 不 了 有 和 人 这 中 大 中 的 和", "seed-phrase"),
    ],
)
def test_the_detected_value_is_a_slice_of_the_original_note(template, value, kind):
    text = "🌊 " + template.format(value)
    at = text.index(value)
    assert note_secret_spans(text) == [(at, at + len(value), kind)]
    assert holds_note_secret(text)


def test_json_offsets_refer_to_the_escaped_source():
    value = r"violet\u0020sky"
    text = '{"api_key": "' + value + '"}'
    assert list(assigned_values(text, note=True)) == [("api_key", "violet sky")]
    assert note_secret_spans(text) == [(13, 13 + len(value), "token")]


def test_a_private_key_spans_the_body_including_internal_line_breaks():
    body = "\n".join(generated_key("generic", f"body-{i}") for i in range(4))
    text = f"-----BEGIN PRIVATE KEY-----\n{body}\n-----END PRIVATE KEY-----"
    at = text.index(body)
    assert note_secret_spans(text) == [(at, at + len(body), "private-key")]


def test_whole_seed_phrases_include_words_past_the_twelfth():
    words = "legal winner thank year wave sausage worth useful legal winner thank yellow".split()
    first = " ".join(words * 2)
    second = ", ".join(words * 2)
    text = f"{first}. Recovery phrase: {second}."
    assert note_secret_spans(text) == [
        (0, len(first), "seed-phrase"),
        (text.index(second), len(text) - 1, "seed-phrase"),
    ]


def test_different_overlapping_spans_remain_ambiguous():
    key = generated_key("github", "secret-detection-github#0")
    value = f"header {key} footer"
    text = f'TOKEN="{value}"'
    assert note_secret_spans(text) == [
        (text.index(value), text.index(value) + len(value), "token"),
        (text.index(key), text.index(key) + len(key), "github"),
    ]


def test_templates_and_documented_test_numbers_have_no_secret_spans():
    text = "API_KEY=${API_KEY}; card 4242 4242 4242 4242; PIN entry screen"
    assert note_secret_spans(text) == []
    assert not holds_note_secret(text)


@pytest.mark.parametrize(
    "template",
    [
        'DB_PASSWORD="{}"',
        "The password is '{}'.",
        'The PIN for the lab is "{}".',
        '{{"api_key":"{}"}}',
    ],
)
def test_a_quoted_keychain_reference_must_fill_the_entire_value(template):
    text = template.format(MARKER)
    assert not holds_note_secret(text)
    assert note_secret_spans(text) == []
    for other in (MARKER + " real123", "real123 " + MARKER, MARKER.replace("09af", "bad")):
        assert holds_note_secret(template.format(other))
    assert holds_note_secret(text + " PIN: 1234")


def test_the_keychain_marker_exception_is_limited_to_notes():
    marker = "[secret codex-password-04ab in the system keychain]"
    text = f'PASSWORD="{marker}"'
    assert list(assigned_values(text, note=False)) == [("PASSWORD", marker)]
    assert list(assigned_values(text, note=True)) == []
    assert note_secret_spans(text) == []


@pytest.mark.parametrize("prefix", ["login is sam / ", "DB_PASSWORD=", "mysql -p"])
def test_unquoted_placeholder_must_end_the_password(prefix):
    for suffix in ("", ".", ").", ", then continue", " today", "\n", "。"):
        assert not holds_note_secret(prefix + MARKER + suffix)
    for suffix in ("example1", "_more", "!more", ".more", "密码"):
        text = prefix + MARKER + suffix
        assert holds_note_secret(text)
        assert note_secret_spans(text) == [(len(prefix), len(text), "password")]
    assert holds_note_secret(prefix + MARKER + " PIN: 1234")


def test_unlabelled_password_offsets_exclude_surrounding_prose():
    value = "n7B!Qw4%Zk8s"
    text = "🔒 换成了" + value + "."
    start = text.index(value)
    assert note_secret_spans(text) == [(start, start + len(value), "password")]
    assert note_secret_spans("Support: May42.Test9@example.org") == []


def test_unlabelled_password_scan_grows_linearly(assert_linear):
    for fragment in ("Ya9!" * 20, "Ax9@Q3456.co ", "B6#q4R!x3d* ", "Xx9!" + "a" * 60 + " "):
        assert_linear(holds_note_secret, fragment * 100, fragment * 400)


@pytest.mark.parametrize(
    "text",
    [
        "The tokenizer splits five four three two into four words.",
        "Door code reset endpoint accepts five four three two as separate tokens.",
        "PIN: four to eight digits",
        "PIN is one two three",
        "PIN: one two three fourfold",
        "PIN: one two three four attempts",
        "PIN two zero two four",
        "门禁码是四到六位数字。",
        "门禁码是零零零零。",
        "PIN is " + "eight " * 13,
    ],
)
def test_spoken_codes_need_a_label_and_a_complete_value(text):
    assert not holds_note_secret(text)


def test_spoken_codes_take_linear_time(assert_linear):
    for fragment in (
        "PIN is eight seven six fivefold ",
        "门禁码是六八九四位 ",
        "OTP: " + "one " * 20,
    ):
        assert_linear(holds_note_secret, fragment * 80, fragment * 320)
