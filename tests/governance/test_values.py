"""Recognition of structured values, checksums and labeled credentials."""

import hashlib
import importlib
import json
import re
from functools import partial
from pathlib import Path

import pytest

from memoket_kite.governance import values
from memoket_kite.governance.policy import default_policy
from memoket_kite.governance.recognize import recognize
from memoket_kite.governance.secrets import holds_note_secret, holds_secret

secrets = importlib.import_module("memoket_kite.governance.secrets")
recognize_module = importlib.import_module("memoket_kite.governance.recognize")

ROOT = Path(__file__).resolve().parents[2]
POLICY = default_policy()
SEED = "legal winner thank year wave sausage worth useful legal winner thank yellow"


def _js_re(pattern: str) -> str:
    return pattern.replace("\\Z", "$")


def card(prefix: str, size: int) -> str:
    """Generate a Luhn-valid card number with the requested prefix and length."""
    body = (prefix + "8" * size)[: size - 1]
    return next(body + digit for digit in "0123456789" if values.luhn(body + digit))


def classes(text: str) -> set[str]:
    return set(recognize(text, POLICY, "note").classes)


def test_the_bip39_list_is_the_published_english_list():
    words = json.loads((ROOT / "governance" / "values.json").read_text("utf-8"))["bip39English"]
    listing = "".join(word + "\n" for word in words).encode()
    # The SHA-256 of english.txt in the BIP39 repository.
    assert hashlib.sha256(listing).hexdigest() == (
        "2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda"
    )
    assert len(values.bip39_words()) == 2048


def test_recognition_ignores_bundled_test_cards_even_when_they_pass_luhn():
    cards = values.test_cards()
    assert len(cards) > 150
    assert {"4242424242424242", "4111111111111111", "5555555555554444"} <= cards
    for number in cards:
        assert 13 <= len(number) <= 19 and values.luhn(number), number
        assert list(values.card_numbers(f"card {number}")) == [], number


@pytest.mark.parametrize(
    ("prefix", "size"),
    [
        ("4", 16),
        ("4", 13),
        ("4", 19),
        ("51", 16),
        ("2221", 16),
        ("2720", 16),
        ("34", 15),
        ("37", 15),
        ("6011", 16),
        ("644", 16),
        ("65", 19),
        ("62", 16),
        ("62", 19),
        ("3528", 16),
        ("3589", 19),
        ("36", 14),
        ("300", 14),
        ("38", 16),
        ("50", 13),
        ("67", 19),
    ],
)
def test_valid_cards_match_known_issuers_and_lengths(prefix, size):
    number = card(prefix, size)
    assert list(values.card_numbers(f"card {number}")) == [number]
    assert holds_note_secret(f"card {number}")


@pytest.mark.parametrize(
    ("prefix", "size"),
    [("4", 15), ("51", 15), ("2721", 16), ("34", 16), ("36", 16), ("1", 16), ("7", 16), ("9", 16)],
)
def test_unknown_issuers_and_invalid_card_lengths_fail_even_with_valid_checksums(prefix, size):
    assert list(values.card_numbers(card(prefix, size))) == []


def test_card_numbers_require_valid_grouping_and_boundaries():
    number = card("4539", 16)
    groups = " ".join(number[at : at + 4] for at in range(0, 16, 4))
    assert list(values.card_numbers(groups)) == [number]
    assert list(values.card_numbers(groups.replace(" ", "-"))) == [number]
    wrong = number[:-1] + str((int(number[-1]) + 1) % 10)
    assert list(values.card_numbers(wrong)) == []
    for text in (
        f"x{number}",
        f"{number}x",
        f"1234 {groups}",
        f"{groups} 1234",
        f"{number}.5",
        f"9{number}",
    ):
        assert list(values.card_numbers(text)) == [], text
    for text in (
        f"1 {groups}",
        f"{groups} 1",
        f"{groups} 09/29 482",
        f"{groups} 482",
        f"{number} 0729",
        f"Sam Lee,{number},09/27",
        f"{number}|07/28|482",
        groups.replace(" ", "  "),
        groups.replace(" ", "/"),
    ):
        assert list(values.card_numbers(text)) == [number], text
    nineteen = card("6212", 19)
    grouped = " ".join(nineteen[at : at + 4] for at in range(0, 19, 4))
    assert list(values.card_numbers(grouped)) == [nineteen]
    thirteen = card("4", 13)
    assert list(values.card_numbers(f"GTIN {thirteen}")) == []
    assert list(values.card_numbers(f"Visa {thirteen}")) == [thirteen]
    assert list(values.card_numbers("622101199001011239")) == []


def test_a_resident_id_needs_its_region_date_and_check_digit():
    assert values.resident_ids("11010519491231002X")
    assert values.resident_ids("110105 19491231 002x")
    assert values.resident_ids("身份证 440301199001011234 已复印")
    for text in (
        "110105194912310021",
        "990105194912310026",
        "110105194902300027",
        "110105190002290020",
    ):
        assert not values.resident_ids(text), text
    assert classes("11010519491231002X") == {"identity"}


def test_an_iban_needs_its_country_length_grouping_and_mod_97():
    for text in (
        "DE89 3704 0044 0532 0130 00",
        "DE89370400440532013000",
        "de89370400440532013000",
        "GB82 WEST 1234 5698 7654 32",
        "NL91ABNA0417164300",
        "FR1420041010050500013M02606",
    ):
        assert values.ibans(text), text
    for text in (
        "DE88 3704 0044 0532 0130 00",
        "DE89 3704 0044 0532 0130 0",
        "DE89 3704 0044 0532 0130 001",
        "DE89 37040044 0532 0130 00",
        "XX89 3704 0044 0532 0130 00",
        "xDE89370400440532013000",
    ):
        assert not values.ibans(text), text


def test_a_routing_number_needs_its_checksum_and_an_account_word_in_its_sentence():
    assert list(values.routing_numbers("021000021")) == [0]
    assert list(values.routing_numbers("021000022 131000021 991000021")) == []
    assert classes("Wire to 021000021, checking 12345678.") == {"money"}
    assert classes("Build 021000021 passed.") == set()
    assert classes("Build 021000021 passed. The account is new.") == set()


def test_twelve_bip39_words_in_a_row_are_a_seed_phrase():
    assert values.bip39_run(SEED)
    assert values.bip39_run(SEED.capitalize())
    assert values.bip39_run("\n".join(f"{at}. {word}" for at, word in enumerate(SEED.split(), 1)))
    assert not values.bip39_run(" ".join(SEED.split()[:11]))
    assert not values.bip39_run(SEED.replace("wave", "wave."))
    words = SEED.split()
    for text in (
        ", ".join(words),
        json.dumps(words),
        "\n".join(f"  - {word}" for word in words),
        "\n".join(f"| {at} | {word} |" for at, word in enumerate(words, 1)),
        "-".join(words),
        SEED.upper(),
        SEED.title(),
        " ".join(f"{at:02d} {word}" for at, word in enumerate(words, 1)),
    ):
        assert values.bip39_run(text), text
    assert not values.bip39_run("abandon " * 11 + "about")
    assert not values.bip39_run("test " * 11 + "junk")
    assert not values.bip39_run("you can also use this same file when you need more time")
    assert not values.bip39_run(SEED.replace("wave", "Wave"))
    assert not values.bip39_run(SEED.replace("wave", "waves"))
    assert holds_note_secret(SEED) and not holds_secret(SEED)


@pytest.mark.parametrize(
    "text",
    [
        "pin: 4831",
        "My bank PIN is 4831",
        "PIN 4831",
        "pincode 4831",
        "pin number - 4831",
        "CVV 123",
        "cvc2: 123",
        "card verification code 123",
        "security code 123",
        "passcode 0420",
        "passwd: 0420",
        "My password is Hunter2!x9 and my card",
        "The password for staging was Tr0ub4dor&3 until Monday.",
        "pwd 482913",
        "**Password:** `Tr0ub4dor&3`",
        "OTP: 482913",
        "verification code 482 913",
        "2FA code is 482-913",
        "door code 4821",
        "mother's maiden name is Smith",
        "security question answer: Fluffy",
        "answer to my security question: Rex",
        "支付密码 123456",
        "取款密码是 8888",
        "密碼：Tr0ub4dor&3",
        "wifi密码是 sunflower22。",
        "验证码 482913",
        "安全碼：123",
        "密保答案：小白",
        "My Chase login is sam / Tr0ub4dor&3",
        "账号密码：sam / Tr0ub4dor&3",
        f"seed phrase: {SEED}",
        "mnemonic: " + ", ".join(SEED.split()),
        "助记词：的 一 是 在 不 了 有 和 人 这 中 大",
        "private key: 0x" + "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318",
        "私钥 4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318",
        "5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ",
        "KwDiBf89QgGbjEhKnhXJuH7LrciVrZi3qYjgd9M7rFU73sVHnoWn",
        "pin" + "".join(chr(0xFF00 + ord(c) - 0x20) for c in ":4831"),
    ],
)
def test_notes_treat_credentials_with_matching_labels_as_secrets(text):
    assert holds_note_secret(text)
    assert "secret" in classes(text)


@pytest.mark.parametrize(
    "text",
    [
        "Pin the numpy version to 1.26.4.",
        "pin: 1.26.4",
        "pin react 18",
        "PIN 4 digits",
        "PIN 482",
        "PIN entry screen design uses a 4-digit keypad.",
        "The password is 256-bit.",
        "The password is bcrypt2(value)",
        "password 128 bits",
        "OTP length is 6 digits.",
        "verification code expires after 300 seconds",
        "CVV field accepts 3 or 4 digits.",
        "pwd: /Users/sam/project",
        "Security answers are stored encrypted.",
        "security answer: the name of a pet",
        "mother's maiden name is required",
        "支付密码输入框",
        "密码长度至少 8 位。",
        "验证码 60 秒",
        "密码：hash 后存库",
        "Login is handled by Auth0 / Okta.",
        "Sign-in: Google / GitHub",
        "login: admin/admin",
        "Seed phrase screen shows twelve words in a grid.",
        "Recovery phrase: write it down on paper and keep it somewhere safe and dry tonight",
        "sha256 4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318",
        "PIN_LENGTH=4",
        "Stripe test card 4242 4242 4242 4242 works in staging.",
        "Luhn rejects 4242 4242 4242 4241.",
    ],
)
def test_a_credential_label_alone_does_not_make_a_secret(text):
    assert not holds_note_secret(text), text


def test_value_based_detection_is_specific_to_notes():
    for text in ("pin: 4831", "CVV 123", "card " + card("4539", 16), SEED):
        assert holds_note_secret(text) and not holds_secret(text), text
        assert "secret" not in recognize(text, POLICY, "content").classes


def test_money_labels_count_only_when_a_value_follows_in_their_clause():
    assert recognize("Mastercard ending 4242", POLICY, "note").matched == {"money": ("mastercard",)}
    assert recognize("savings acct #12345678", POLICY, "note").matched == {"money": ("acct #",)}
    assert recognize("A/C 12345678", POLICY, "note").matched == {"money": ("a/c",)}
    for text in (
        "Mastercard logo goes in the footer.",
        "A/C repair is on Friday.",
        "Passport: C01X00T47, used in the visa API test.",
        "IBAN validation rejects lowercase input.",
        "Sample IBAN for tests: XX00 0000 0000 0000",
    ):
        assert "money" not in classes(text), text


ADVERSARIAL = [
    "pin " * 1000,
    "pin:" + " " * 3996,
    "PIN is " * 572,
    "密码" * 2000,
    "密码是" * 1334,
    "验证码：" * 1000,
    "security answer: " + "a" * 3983,
    "cvv " + "1" * 3996,
    "pin " + "1234 " * 800,
    "pin" + '"' * 3997,
    "pin" + ' "*_`' * 1000,
    "login: " + ("a" * 64 + " / ") * 60,
    "login: " + "a/" * 1997,
    "login is " + "sam / " * 666,
    "密码：" + "a" * 3997,
    "密码：a " * 1000,
    "4" * 4000,
    "4111 " * 800,
    "4111-" * 800,
    "4111 111111 " * 334,
    "1234 5678 " * 400,
    "DE89" * 1000,
    "DE89 " * 800,
    "DE89 3704 " * 400,
    "DE" + "8" * 3998,
    "021000021 " * 400,
    "account 021000021 " * 223,
    "110105 " * 572,
    "11010519491231002X " * 211,
    ("abandon " * 11 + "x ") * 44,
    "abandon" + " 1." * 1332,
    "a" * 4000,
    "Abandon " * 500,
    "seed phrase " + "a1 " * 1330,
    "mnemonic," * 445,
    "seed phrase: " + "abandon, " * 11 + "x" * 3880,
    "K" * 4000,
    "5H" + "a" * 3998,
    "xprv" + "a" * 3996,
    "5Hue" * 1000,
    "private key " + "a" * 3988,
    "私钥" + "0" * 3998,
    "priv key 0x" * 364,
    "visa 1 " * 572,
    "a/c " * 1000,
    "acct #" * 667,
    "card no." * 500,
    "acct #1 " * 500,
    "Mastercard ending " * 223,
    "security answer: " * 236,
    "密保答案：" * 800,
    "助记词：的 " * 667,
    "支付密码是 " * 667,
    "IBAN " * 800,
    "routing " * 500,
    "a" * 63 + "@" + "b" * 3936,
    "passwd=" * 572,
    "password:" + "." * 3991,
    "pass phrase: " + "." * 1990 + "x y",
    "| pin " * 667,
    "cardPin " * 500,
    "security question: " * 211,
    "Q: born " * 500,
    "mysql " * 667,
    "otpauth://totp/" * 267,
    "backup codes: " * 286,
    "| 1 | abandon |\n" * 250,
    "name,pin\n" * 445,
    "(pin) values (" * 286,
    "Sam surgery deploy " * 211,
    "王总医院后台" * 667,
    "| a | b |\n" * 400,
    "bonus $1 " * 445,
    "PAN ABCPK1234L " * 267,
    "尾号 1234 " * 445,
    "card x1234 " * 364,
    "4539/1488/" * 400,
    "pin for the " * 334,
    "<pin>" * 800,
    "パスワードは " * 667,
    "user: a, pass" * 308,
    "keypair [1," * 364,
    "Salary: 2000/mo " * 250,
    "localhost:" * 400,
    "Priya " * 667,
]


def test_value_patterns_take_linear_time_on_long_inputs(assert_linear):
    note = partial(recognize, policy=POLICY, mode="note")

    for crafted in ADVERSARIAL:
        line = (crafted * 2)[:4000]
        assert len(line) == 4000, crafted[:30]
        assert_linear(note, line[:1000], line)
        # Secret detection must also scale beyond the word matching limit.
        assert_linear(holds_note_secret, line, (crafted * 10)[:20000])

    for prefix in ("|a", "name,pin\nx,1"):
        small, large = (prefix + '"' * (size - len(prefix) - 1) + "z" for size in (1000, 4000))
        assert_linear(note, small, large)


def test_value_scans_do_not_retry_each_suffix(assert_linear):
    # The full recognition cost can hide a slow individual scan.
    for read, prefix, fill, suffix in (
        (recognize_module._UPI_ID.search, "upi", " ", "1"),
        (recognize_module._PAYMENT_HANDLE.search, "支付宝账号", " ", "1"),
        (recognize_module._TABLE_LINE.search, "12345678 ", "a", " acct #"),
        (secrets._LABEL_USER_PASS.search, "user: sam", " ", "none"),
        (secrets._MARKDOWN_RULE.fullmatch, "", "-", "|x"),
    ):
        assert_linear(read, prefix + fill * 1000 + suffix, prefix + fill * 4000 + suffix)

    assert_linear(
        lambda text: recognize_module._Values(text).families, "尾号 1234 " * 62, "尾号 1234 " * 248
    )


def test_value_patterns_match_typescript_and_the_specification():
    _assert_value_patterns_match_typescript()
    _assert_value_patterns_match_the_specification()


def _assert_value_patterns_match_typescript():
    hooks = ROOT / "plugins" / "kite" / "hooks" / "fixtures" / "recognition"
    sources = {
        name: (hooks / f"{name}.ts").read_text("utf-8")
        for name in ("secrets", "values", "sensitivity")
    }
    sources["secret_values"] = (hooks.parents[1] / "secret-values.ts").read_text("utf-8")
    shared = {
        ("secrets", "LABEL_PASSWORD"): (secrets._LABEL_PASSWORD, "gi"),
        ("secrets", "LABEL_DIGITS"): (secrets._LABEL_DIGITS, "gi"),
        ("secrets", "LABEL_DIGITS_SAID"): (secrets._LABEL_DIGITS_SAID, "gi"),
        ("secrets", "LABEL_CARD_CODE"): (secrets._LABEL_CARD_CODE, "gi"),
        ("secrets", "LABEL_ANSWER"): (secrets._LABEL_ANSWER, "gi"),
        ("secrets", "LABEL_QUESTION"): (secrets._LABEL_QUESTION, "gi"),
        ("secrets", "ANSWER_AFTER"): (secrets._ANSWER_AFTER, "gi"),
        ("secret_values", "LABEL_PHRASE"): (secrets._LABEL_PHRASE, "gi"),
        ("secret_values", "LABEL_KEY"): (secrets._LABEL_KEY, "gi"),
        ("secrets", "LABEL_LOGIN"): (secrets._LABEL_LOGIN, "gi"),
        ("secrets", "LABEL_USER_PASS"): (secrets._LABEL_USER_PASS, "gi"),
        ("secrets", "LABEL_CODES"): (secrets._LABEL_CODES, "gi"),
        ("secrets", "LABEL_TOTP"): (secrets._LABEL_TOTP, "gi"),
        ("secret_values", "EXPLICIT"): (secrets._EXPLICIT, "iy"),
        ("secret_values", "IMPLICIT"): (secrets._IMPLICIT, "y"),
        ("secrets", "SPOKEN_LEAD"): (secrets._SPOKEN_LEAD, "iy"),
        ("secrets", "SPOKEN_DIGIT"): (secrets._SPOKEN_DIGIT, "y"),
        ("secret_values", "FOR_WORDS"): (secrets._FOR_WORDS, "iy"),
        ("secrets", "CREDENTIAL_TOKEN"): (secrets._CREDENTIAL_TOKEN, "y"),
        ("secrets", "CREDENTIAL_END"): (secrets._CREDENTIAL_END, "y"),
        ("secrets", "SPACED_END"): (secrets._SPACED_END, "y"),
        ("secrets", "ANSWER_VALUE"): (secrets._ANSWER_VALUE, "y"),
        ("secrets", "NOT_AN_ANSWER_CJK_WORDS"): (secrets._NOT_AN_ANSWER_CJK_WORDS, "y"),
        ("secret_values", "PHRASE_GAP"): (secrets._PHRASE_GAP, "y"),
        ("secret_values", "PHRASE_WORD"): (secrets._PHRASE_WORD, "y"),
        ("secret_values", "KEY_HEX"): (secrets._KEY_HEX, "y"),
        ("secret_values", "KEY_BYTES"): (secrets._KEY_BYTES, "y"),
        ("secret_values", "WALLET_KEY"): (secrets._WALLET_KEY, "g"),
        ("secrets", "LOGIN_PAIR"): (secrets._LOGIN_PAIR, "iy"),
        ("secrets", "PASSWORD_VARIABLE"): (secrets._PASSWORD_VARIABLE, "g"),
        ("secrets", "EMPTY_USERINFO"): (secrets._EMPTY_USERINFO, "i"),
        ("secrets", "MYSQL_PASSWORD"): (secrets._MYSQL_PASSWORD, "g"),
        ("secrets", "OTPAUTH"): (secrets._OTPAUTH, "i"),
        ("secrets", "BASE32"): (secrets._BASE32, "y"),
        ("secrets", "CODE_LIST"): (secrets._CODE_LIST, "y"),
        ("secrets", "CAMEL_NAME"): (secrets._CAMEL_NAME, "g"),
        ("secrets", "TEST_CARD_WORDS"): (secrets._TEST_CARD_WORDS, "i"),
        ("values", "SQL_INSERT"): (values.SQL_INSERT, "gi"),
        ("secrets", "SAID_VALUE"): (secrets._SAID_VALUE, "y"),
        ("secret_values", "CARD_NUMBER"): (values.CARD_NUMBER, "g"),
        ("secret_values", "CARD_WORD"): (values.CARD_WORD, "i"),
        ("values", "TEST_CONTEXT"): (values.TEST_CONTEXT, "i"),
        ("values", "RESIDENT_ID"): (values.RESIDENT_ID, "g"),
        ("values", "IBAN_START"): (values.IBAN_START, "g"),
        ("values", "ROUTING_NUMBER"): (values.ROUTING_NUMBER, "g"),
        ("sensitivity", "ACCOUNT_WORD"): (recognize_module._ACCOUNT_WORD, "gi"),
        ("sensitivity", "NUMBER_AFTER_HASH"): (recognize_module._NUMBER_AFTER_HASH, "y"),
    }
    whole = {
        "TECH_TOKEN": secrets._TECH_TOKEN,
        "PROTOCOL_NAME": secrets._PROTOCOL_NAME,
        "VERSIONED_WORD": secrets._VERSIONED_WORD,
        "MARKDOWN_RULE": secrets._MARKDOWN_RULE,
    }
    for name, pattern in whole.items():
        assert _js_re(pattern.pattern) in sources["secrets"], name
    assert f"const RUN_GAP = /^(?:{values._RUN_GAP.pattern})$/\n" in sources["secret_values"]
    words = " ".join(sorted(values.PROSE_WORDS))
    assert f"const PROSE_WORDS = new Set('{words}'.split(' '))\n" in sources["secret_values"]
    for entries in recognize_module._NOTE_LABELS.values():
        for pattern, kind in entries:
            flags = "gi" if pattern.flags & re.IGNORECASE else "g"
            assert f"[/{_js_re(pattern.pattern)}/{flags}, '{kind}']," in sources["sensitivity"], (
                pattern.pattern[:40]
            )
    for (file, name), (pattern, flags) in shared.items():
        assert f"const {name} = /{_js_re(pattern.pattern)}/{flags}\n" in sources[file], name
    assert f"const DIGITS_END = String.raw`{secrets._DIGITS_END}`\n" in sources["secrets"]
    answers = " ".join(sorted(secrets._NOT_AN_ANSWER))
    assert f"const NOT_AN_ANSWER = new Set('{answers}'.split(' '))\n" in sources["secrets"]
    assert sorted(secrets._NOT_AN_ANSWER_CJK) == sorted(
        sources["secrets"].split("const NOT_AN_ANSWER_CJK = new Set('")[1].split("'")[0]
    )
    lengths = "".join(f"{country}{size}" for country, size in values._IBAN_LENGTHS.items())
    assert lengths in sources["values"].replace("' +\n    '", "").replace(" ", "")
    regions = " ".join(sorted(values._REGIONS))
    assert f"const REGIONS = new Set('{regions}'.split(' '))\n" in sources["secret_values"]


def _assert_value_patterns_match_the_specification():
    spec = (ROOT / "governance" / "README.md").read_text("utf-8")
    labels = [
        pattern for entries in recognize_module._NOTE_LABELS.values() for pattern, _ in entries
    ]
    for pattern in (
        *labels,
        recognize_module._ACCOUNT_WORD,
        secrets._LABEL_PASSWORD,
        secrets._LABEL_DIGITS,
        secrets._LABEL_DIGITS_SAID,
        secrets._LABEL_CARD_CODE,
        secrets._LABEL_ANSWER,
        secrets._LABEL_PHRASE,
        secrets._LABEL_KEY,
        secrets._LABEL_LOGIN,
        secrets._LABEL_USER_PASS,
        secrets._LABEL_CODES,
        secrets._LABEL_TOTP,
    ):
        assert f"\n{_js_re(pattern.pattern)}\n" in spec, pattern.pattern[:40]
    for pattern in (
        secrets._EXPLICIT,
        secrets._LOGIN_PAIR,
        secrets._WALLET_KEY,
        values.CARD_NUMBER,
        values.RESIDENT_ID,
        values.IBAN_START,
        values.ROUTING_NUMBER,
        values.TEST_CONTEXT,
        values.CARD_WORD,
        secrets._LABEL_QUESTION,
        secrets._ANSWER_AFTER,
        secrets._FOR_WORDS,
        secrets._CREDENTIAL_END,
        secrets._KEY_BYTES,
        secrets._CAMEL_NAME,
        secrets._OTPAUTH,
        secrets._PASSWORD_VARIABLE,
        secrets._EMPTY_USERINFO,
        secrets._MYSQL_PASSWORD,
    ):
        assert f"`{_js_re(pattern.pattern)}`" in spec, pattern.pattern[:40]
    assert f"`{secrets._DIGITS_END}`" in spec


@pytest.mark.parametrize(
    ("text", "secret"),
    [
        ("Stripe test card 4242 4242 4242 4242, any future date, CVC 123", False),
        ("Stripe docs: use CVC 123 with test cards", False),
        ("Card no. 4111 1111 1111 1111 exp 09/29 cvv 123", True),
        ("CVV 123", True),
    ],
)
def test_security_codes_are_ignored_in_explicit_test_card_examples(text, secret):
    assert holds_note_secret(text) is secret


@pytest.mark.parametrize(
    ("text", "found"),
    [
        ("Moved Trello card #1234 to Done", set()),
        ("savings acct #12345678", {"money"}),
        ("Mastercard ending 4242", {"money"}),
        ("Maestro test suite has 1200 flows", set()),
        ("make 10k requests per minute", set()),
        ("I make $120k a year", {"salary"}),
        ("PAN ABCPK1234L", {"identity"}),
        ("My Number 776914135271", {"identity"}),
        ("My Number 776914135272", set()),
        ("my number is 555-0100", set()),
    ],
)
def test_labels_require_compatible_values(text, found):
    assert classes(text) == found


@pytest.mark.parametrize(
    ("text", "found"),
    [
        ("Priya out for surgery until the deploy freeze ends", {"health"}),
        ("our CTO is in hospital so the deploy waits", {"health"}),
        ("李工去医院复查期间灰度暂停", {"health"}),
        ("王芳期权的数据走第三方", {"salary"}),
        ("Surgery scheduling module moves to the deploy pipeline", set()),
        ("Sam owns the deploy pipeline and the release checklist.", set()),
    ],
)
def test_named_people_can_make_software_notes_personal(text, found):
    assert classes(text) == found


@pytest.mark.parametrize(
    "text",
    [
        '{"cardPin": "4831"}',
        "| name | pin |\n| --- | --- |\n| sam | 4831 |",
        "name\tsecurity_answer\nsam\tFluffy",
        "INSERT INTO users (name, pin) VALUES ('sam', '4831');",
        "<password>Tr0ub4dor&3</password>",
    ],
)
def test_credential_labels_match_in_structured_data(text):
    assert holds_note_secret(text)
