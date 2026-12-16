"""Secret spans and differences between Console and note assignments."""

import pytest

from memoket_kite.governance.conformance import KEY_FORMATS, generated_key
from memoket_kite.governance.secrets import (
    find_secrets,
    has_assigned_value,
    holds_note_secret,
    holds_secret,
    looks_random,
)

KEY_FORMAT_NAMES = [name for name in KEY_FORMATS if name != "generic"]
EMOJI = "\N{GRINNING FACE}"


def value(seed: str = "value") -> str:
    """A random-looking value with no format of its own."""
    return generated_key("generic", f"secret-detection-{seed}#0")


@pytest.mark.parametrize("key_format", KEY_FORMAT_NAMES)
def test_a_key_of_every_format_is_found_in_prose(key_format):
    key = generated_key(key_format, f"secret-detection-{key_format}#0")
    assert find_secrets(f"Rotate {key} before Friday.") == [key]


def test_a_key_glued_to_a_word_is_not_a_key():
    key = generated_key("github", "secret-detection-glued#0")
    assert find_secrets(f"x{key}") == []
    assert find_secrets(f"{key}_x") == []


def test_a_character_outside_the_basic_plane_is_a_boundary():
    key = generated_key("github", "secret-detection-astral#0")
    assert find_secrets(f"{EMOJI}{key}{EMOJI}") == [key]


def test_keys_are_reported_once_each_in_order_of_appearance():
    first = generated_key("npm", "secret-detection-first#0")
    second = generated_key("gitlab", "secret-detection-second#0")
    assert find_secrets(f"{second} then {first} then {second}") == [second, first]


def test_a_slack_webhook_is_one_secret():
    url = f"https://hooks.slack.com/services/{value('webhook')}"
    assert find_secrets(f"Post to {url} on deploy.") == [url]


def test_random_parts_must_look_random():
    assert looks_random(value())
    assert not looks_random(value()[:11]), "shorter than 12 characters"
    assert not looks_random("Ab3" + "abcdef" + value()[:20]), "a run of five ascending letters"
    assert not looks_random("x7Y2" * 8), "too few distinct characters"
    assert not looks_random(value(), full="sk-EXAMPLE-" + value()), "a template word in the key"


def test_a_key_with_a_template_word_is_not_a_key():
    key = generated_key("openai", "secret-detection-template#0")
    assert find_secrets(f"Docs show {key}EXAMPLE as the format.") == []


@pytest.mark.parametrize(
    ("newline", "kind", "quote"),
    [("\n", "OPENSSH PRIVATE KEY", ""), ("\\n", "PRIVATE KEY", '"')],
    ids=["plain", "json-string"],
)
def test_a_private_key_block_is_found_by_its_body(newline, kind, quote):
    body = newline.join(value(str(line)) for line in range(3))
    block = f"{quote}-----BEGIN {kind}-----{newline}{body}{newline}-----END {kind}-----{quote}"
    assert find_secrets(block) == [body]


@pytest.mark.parametrize(
    "text",
    [
        "-----BEGIN RSA PRIVATE KEY-----",
        "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----",
        "-----BEGIN PRIVATE KEY-----\nshort\n-----END PRIVATE KEY-----",
    ],
    ids=["marker-alone", "placeholder-body", "short-body"],
)
def test_a_private_key_marker_without_a_real_body_is_not_a_key(text):
    assert find_secrets(text) == []


@pytest.mark.parametrize(
    "template",
    [
        "OPENAI_API_KEY={}",
        "export DB_PASSWORD='{}'",
        "deploy private_key: {}",
        "DATABASE_URL={}",
        'token: "{}"',
        '{{"secret": "{}"}}',
        "DB_PASS={}",
        '{{"clientSecret": "{}"}}',
        '{{"refreshToken": "{}"}}',
        'curl -H "x-api-key: {}" https://api.example.test',
        "Authorization: Bearer {}",
        "Authorization: Basic {}",
        "Authorization: token {}",
        "postgres://app:{}@db.example.test:5432/app",
        "12:  database_url={}",
    ],
)
def test_strong_assignments_and_auth_values_are_secrets_in_both_modes(template):
    text = template.format(value())
    assert has_assigned_value(text)
    assert holds_secret(text)
    assert holds_note_secret(text)


@pytest.mark.parametrize(
    "text",
    [
        "api_key: str",
        "password: null",
        "export OPENAI_API_KEY=${OPENAI_API_KEY}",
        "API_TOKEN=$CI_TOKEN",
        "Set OPENAI_API_KEY=<your-api-key> in .env",
        "Authorization: Bearer <token>",
        "token = config.token",
        "tokenizer=bpe-large",
        "username=alice-1234",
        "Clone https://app@git.example.test/repo",
        "Rotate the API key and the access token.",
    ],
)
def test_types_variables_masks_references_and_plain_words_are_not_values(text):
    assert not has_assigned_value(text)
    assert not holds_secret(text)
    assert not holds_note_secret(text)


def test_assignment_lengths_count_utf16_code_units():
    """A quoted value may run to 400 units; 201 emoji are 402 units, as JavaScript counts."""
    assert has_assigned_value("DB_PASSWORD='" + EMOJI * 200 + "'")
    assert not has_assigned_value("DB_PASSWORD='" + EMOJI * 201 + "'")


def test_a_text_without_keys_or_values_holds_no_secret():
    assert not holds_secret("")
    assert not holds_secret("Merge the parser fix and tag the release.")


def test_a_note_counts_a_key_by_its_format_and_a_short_password():
    assert holds_note_secret(f"Deploy with {generated_key('npm', 'secret-detection-note#0')}.")
    assert holds_note_secret("The staging password: hunter2")
    assert holds_note_secret("DB_PASS=hunter2")
    assert holds_note_secret("SMTP_PASS=hunter2")
    assert holds_note_secret("SECRET_KEY=hunter2")


def test_a_name_whose_only_parts_are_key_dsn_or_pass_alone_needs_a_random_value():
    for name in ("cache_key", "sort_key", "dsn", "pass", "Key"):
        assert holds_note_secret(f"{name}={value(name)}"), name
    for text in ("sort_key: created_at", "cache_key=user:42", "Primary key: user_id"):
        assert holds_secret(text), text
        assert not holds_note_secret(text), text
    # A template word or a reference still keeps a random-looking value out.
    assert not holds_note_secret(f"cache_key={value()}EXAMPLE")


def test_a_weak_name_needs_a_random_value_that_mixes_two_kinds_of_character():
    lower_and_digits = generated_key("openrouter", "secret-detection-two-kinds#0")[9:]
    assert looks_random(lower_and_digits)
    assert holds_note_secret(f"cache_key={lower_and_digits}")
    assert holds_note_secret(f"cache_key={lower_and_digits.upper()}")
    for plain in ("orders-by-customer", "STAGING-REPLICA-NORTH", "407193826501"):
        assert looks_random(plain), plain
        assert holds_secret(f"sort_key: {plain}"), plain
        assert not holds_note_secret(f"sort_key: {plain}"), plain
        # A strong name counts any value.
        assert holds_note_secret(f"api_key: {plain}"), plain


@pytest.mark.parametrize(
    "text",
    [
        "Primary key: user_id",
        "Second pass: tighten the parser.",
        "dsn: replica",
        "OPENAI_API_KEY=your-api-key",
        "Default password: changeme until the first login.",
        '{"apiKey": "process.env.OPENAI_API_KEY"}',
        '{"password": "os.environ[\'DB_PASSWORD\']"}',
        'token: "env.GITHUB_TOKEN"',
        "OPENAI_API_KEY=process.env.OPENAI_KEY_2",
    ],
)
def test_weak_names_template_values_and_references_are_secrets_only_to_the_console(text):
    assert holds_secret(text)
    assert not holds_note_secret(text)


def prose_values() -> dict[str, str]:
    """Values a person might choose, built here so no password sits in the source."""
    return {
        "random": value("prose"),
        "digits": str(4000 + 821),
        "symbol": "lantern" + "#" + "harbor",
        "mixed-case": "Lantern" + "Harbor",
    }


@pytest.mark.parametrize("shape", ["random", "digits", "symbol", "mixed-case"])
@pytest.mark.parametrize(
    "template",
    [
        "The wifi password is {}.",
        "the admin password was {}",
        "Root passcode: {}",
        "The passphrase for the backup disk is {}",
        "The PIN for the lab door is {}.",
        "The staging password is `{}`.",
        "(The guest password is: {})",
        "PASSWORD IS {}",
    ],
)
def test_a_password_said_in_prose_is_a_secret_in_a_note_but_not_to_the_console(template, shape):
    text = template.format(prose_values()[shape])
    assert holds_note_secret(text)
    assert not holds_secret(text)


def test_a_quoted_value_after_a_password_word_counts_whatever_its_shape():
    words = " ".join(["orange", "harbor", "lantern"])
    assert holds_note_secret(f'The backup passphrase is "{words}" until the rotation.')
    assert holds_note_secret(f"The backup passphrase is '{words}'.")
    assert not holds_note_secret("The backup passphrase is " + words)
    assert not holds_note_secret("the password is 'abc'"), "a quoted value needs 4 characters"


@pytest.mark.parametrize(
    "text",
    [
        "The admin password is stored in the team vault.",
        "the password is auto-generated per user",
        "The password is HASHED with a slow function.",
        "The admin password is ${ADMIN_PASSWORD}.",
        "The admin password is $ADMIN_PASSWORD",
        "the password is process.env.DB_PASSWORD",
        "The db password is os.environ['DB_PASSWORD'].",
        "password = bcrypt.hash(raw)",
        "The wifi password is <wifi-password>.",
        "The default password is changeme.",
        "the password is None",
        "The parser version pin is 2.31.0.",
        "The password policy was tightened to 14 characters.",
        "Passwords are rotated every quarter.",
        "Second pass: tighten the parser.",
    ],
)
def test_a_password_word_before_a_plain_word_reference_template_or_code_is_not_a_secret(text):
    assert not holds_note_secret(text)


def test_up_to_four_words_may_sit_between_for_and_the_separator():
    secret = value("for")
    assert holds_note_secret(f"The password for the old staging box is {secret}")
    assert not holds_note_secret(f"The password for the old staging box upstairs here is {secret}")


def test_only_uppercase_pin_accepts_nonnumeric_values_in_prose():
    digits = str(4000 + 821)
    value = "Tr0" + "ub4dor"
    assert holds_note_secret(f"The door PIN is {digits}.")
    assert holds_note_secret(f"The door PIN is {value}.")
    for word in ("pin", "Pin"):
        assert holds_note_secret(f"The door {word} is {digits}."), word
        assert not holds_note_secret(f"The door {word} is {value}."), word


def test_an_unquoted_prose_value_runs_from_4_to_400_utf16_units():
    assert not holds_note_secret("The door PIN is " + str(400 + 82))
    assert holds_note_secret("the password is " + "Ab1" * 133 + "A")
    assert not holds_note_secret("the password is " + "Ab1" * 134)
    # Three astral characters are six units in the Console's count and carry no letter class.
    assert not holds_note_secret("the password is " + EMOJI * 3)


def chosen_passwords() -> list[str]:
    """Passwords a person might choose, built here so none sits in the source."""
    return [
        "Summer" + "-" + str(2000 + 24),
        "Tr0ub4dor" + "-" + str(80 + 8),
        "Qmzr" + str(74) + "x!",
    ]


@pytest.mark.parametrize(
    "ending",
    [
        "",
        ".",
        "!",
        "?",
        ",",
        ";",
        ")",
        ".)",
        "\n",
        ".\n",
        "  \n",
        ", so rotate it.",
        "; see the vault",
        ":",
        ": ask ops",
        '."',
        ".'",
        "]",
        ".\u201d",
    ],
)
def test_an_unquoted_prose_value_counts_when_it_ends_its_clause(ending):
    for password in chosen_passwords():
        text = f"The wifi password is {password}{ending}"
        assert holds_note_secret(text), text
        assert not holds_secret(text), text


@pytest.mark.parametrize(
    "text",
    [
        "The password is AES-256 encrypted at rest.",
        "The password is SHA-256 hashed.",
        "The password is UTF-8 normalized.",
        "The passcode is 6-digit numeric.",
        "The password is 12-character minimum.",
        "The admin password was Reset on Friday.",
        "PIN: Printed on the label.",
        "The password is self.pw2 in the fixture.",
        "password = hashPassword(plain)",
        "password = Settings().db_password",
        "password: Annotated[str, Field(min_length=12)]",
        "password = Secret{raw}",
    ],
)
def test_an_unquoted_prose_value_followed_by_more_words_or_code_is_not_a_secret(text):
    assert not holds_note_secret(text)


def test_a_value_followed_by_more_words_is_not_read_unless_it_is_quoted():
    password = chosen_passwords()[0]
    assert not holds_note_secret(f"The wifi password is {password} until Friday.")
    assert holds_note_secret(f'Ops said "the wifi password is {password}."')
    assert holds_note_secret(f'The wifi password is "{password}" until Friday.')
    # A quoted value counts whatever its shape, so a quoted description is still refused.
    assert holds_note_secret('The password is "SHA-256 hashed".')


@pytest.mark.parametrize(
    "value",
    [
        "MFA-protected",
        "NIST-compliant",
        "HTTPS-only",
        "Vault-managed",
        "1Password-managed",
        "iOS-generated",
        "v2-only",
        "Base64-ENCODED",
        "4-digit",
        "8-chars",
        "256-bit",
        "SHA2-based",
    ],
)
def test_a_hyphen_compound_ending_in_a_describing_word_is_not_a_value(value):
    for word in ("password", "PIN"):
        assert not holds_note_secret(f"The {word} is {value}."), word
    assert holds_note_secret(f'The password is "{value}".'), "a quoted value still counts"


def test_a_hyphen_compound_ending_in_any_other_part_is_still_a_value():
    for password in chosen_passwords()[:2]:
        assert holds_note_secret(f"The wifi password is {password}."), password
    assert holds_note_secret("The wifi password is " + "Lantern" + "-" + "onlyx" + ".")


def test_a_backticked_environment_name_is_a_reference_not_a_value():
    for name in ("DB_PASSWORD", "WIFI_PASS", "ADMIN2"):
        assert not holds_note_secret(f"The password is `{name}` from the env file."), name
        assert not holds_note_secret(f"The password is ` {name} `."), name
        assert holds_note_secret(f'The password is "{name}" from the env file.'), name
    for value in ("Db_Password", "2DB_PASSWORD", "DB-PASSWORD", chosen_passwords()[2]):
        assert holds_note_secret(f"The password is `{value}`."), value


@pytest.mark.parametrize(
    "value",
    ["Pa55word.", "Pa55word?!", "Pa55word", "..x", "a.b:c", "Q9:..!?", "!?", "x" + "." * 3000],
)
def test_a_sentence_end_is_trimmed_from_a_password_as_the_pattern_did(value):
    import re

    assert value.rstrip(".:!?") == re.sub(r"[.:!?]+\Z", "", value)


def test_a_long_run_of_sentence_marks_is_screened_in_linear_time(assert_linear):
    def check(text: str) -> None:
        assert not holds_note_secret(text)

    prefix = "the wifi password is "
    assert_linear(check, prefix + "." * 50_000 + "x y", prefix + "." * 200_000 + "x y")
