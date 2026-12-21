"""Recognize sensitive values by format and checksum."""

from __future__ import annotations

import functools
import json
import re
from collections.abc import Iterator
from importlib import resources
from typing import TypedDict

# Normalization must preserve offsets for redaction.
VALUE_CHARS = {code: code - 0xFEE0 for code in range(0xFF01, 0xFF5F)} | dict.fromkeys(
    (0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015, 0x2212, 0xFE58, 0xFE63), 0x2D
)


class _ValueData(TypedDict):
    credentialDigits: dict[str, str]
    bip39English: list[str]
    testCards: dict[str, list[str]]
    noteTerms: dict[str, list[str]]
    personRules: dict[str, list[str]]
    givenNames: list[str]
    financialPhrases: list[str]
    kinship: list[str]
    purchaseCues: list[str]
    exampleIbans: list[str]


@functools.cache
def _data() -> _ValueData:
    path = resources.files(__package__) / "data" / "values.json"
    return json.loads(path.read_text(encoding="utf-8"))


def credential_digits() -> dict[str, str]:
    return _data()["credentialDigits"]


@functools.cache
def bip39_words() -> frozenset[str]:
    """The 2048 words of the BIP39 English list."""
    return frozenset(_data()["bip39English"])


@functools.cache
def test_cards() -> frozenset[str]:
    """Card numbers that Stripe, Braintree and Adyen publish for tests."""
    cards = _data()["testCards"]
    return frozenset(number for numbers in cards.values() for number in numbers)


@functools.cache
def given_names() -> frozenset[str]:
    """Return capitalized given names used as personal cues."""
    return frozenset(_data()["givenNames"])


@functools.cache
def note_terms(name: str) -> tuple[str, ...]:
    return tuple(_data()["noteTerms"].get(name, ()))


@functools.cache
def person_rules() -> dict[str, tuple[str, ...]]:
    return {key: tuple(words) for key, words in _data()["personRules"].items()}


@functools.cache
def financial_phrases() -> tuple[str, ...]:
    return tuple(_data()["financialPhrases"])


@functools.cache
def kinship() -> tuple[str, ...]:
    return tuple(_data()["kinship"])


@functools.cache
def purchase_cues() -> tuple[str, ...]:
    return tuple(_data()["purchaseCues"])


@functools.cache
def example_ibans() -> frozenset[str]:
    """Return registry examples in uppercase without spaces."""
    return frozenset(_data()["exampleIbans"])


SQL_INSERT = re.compile(
    r"\(([^()\n]{1,400})\)[ \t]*values[ \t]*\(([^()\n]{1,400})\)", re.IGNORECASE | re.ASCII
)
TEST_CONTEXT = re.compile(
    r"(?<![A-Za-z0-9])(?:tests?|testing|sandbox|staging|fixtures?|mocks?|dummy|samples?"
    r"|examples?|demo|e2e|qa|unit|validators?|validate|validation|asserts?|stripe|braintree"
    r"|adyen)(?![A-Za-z0-9])|测试|測試|テスト|沙箱|校验|校驗|示例|样例|樣例",
    re.IGNORECASE | re.ASCII,
)


# Allow an expiry date or security code after the last group.
CARD_NUMBER = re.compile(
    r"(?<![0-9A-Za-z_.])[0-9]{13,19}(?![0-9A-Za-z_])(?!\.[0-9])"
    r"|(?<![0-9A-Za-z_.])(?<![0-9]{4}[ /-])(?<![0-9]{4}  )"
    r"(?:[0-9]{4}(?:(?:[ /-]| {2})[0-9]{4}){3}(?:[ /-]| {2})[0-9]{3}"
    r"|[0-9]{4}(?:(?:[ /-]| {2})[0-9]{4}){2}(?:[ /-]| {2})[0-9]{1,7}"
    r"|[0-9]{4}(?:[ /-]| {2})[0-9]{6}(?:[ /-]| {2})[0-9]{4,5})"
    r"(?![0-9A-Za-z_])(?!\.[0-9])(?!(?:[ /-]| {2})[0-9]{4}(?![0-9]))",
    re.ASCII,
)
_GROUP_MARKS = str.maketrans("", "", " -/")
# Product codes can pass Luhn at ambiguous card lengths.
CARD_WORD = re.compile(
    r"(?<![A-Za-z0-9])(?:(?:bank|credit|debit|prepaid)?cards?|cc|visa|master[ \t-]?card|amex"
    r"|american[ \t]express|discover|jcb|diners|maestro|union[ \t-]?pay|cvv2?|cvc2?|pan"
    r"|exp(?:iry|ires|iration)?)(?![A-Za-z0-9])|卡|カード",
    re.IGNORECASE | re.ASCII,
)
_ALWAYS_CARD = frozenset((15, 16, 19))


def luhn(digits: str) -> bool:
    """Whether a string of ASCII digits passes the Luhn check."""
    total = 0
    for at, char in enumerate(reversed(digits)):
        value = ord(char) - 48
        if at % 2:
            value = value * 2 - 9 if value > 4 else value * 2
        total += value
    return total % 10 == 0


def _issuer(digits: str) -> bool:
    """Check the card issuer prefix and length."""
    size = len(digits)
    two, three, four = int(digits[:2]), int(digits[:3]), int(digits[:4])
    if digits[0] == "4":
        return size in (13, 16, 19)
    if 51 <= two <= 55 or 2221 <= four <= 2720:
        return size == 16
    if two in (34, 37):
        return size == 15
    if digits.startswith("6011") or 644 <= three <= 649 or two in (62, 65):
        return 16 <= size <= 19
    if 3528 <= four <= 3589:
        return 16 <= size <= 19
    if two == 36:
        return size == 14
    if 300 <= three <= 305 or four == 3095 or two in (38, 39):
        return 14 <= size <= 19
    if two in (50, 56, 57, 58, 63, 67):
        return 13 <= size <= 19
    return False


def _accepted_cards(view: str) -> Iterator[tuple[re.Match[str], str]]:
    """Yield card numbers that pass issuer and checksum checks, excluding test values."""
    worded: bool | None = None
    for hit in CARD_NUMBER.finditer(view):
        digits = hit.group().translate(_GROUP_MARKS)
        # A fifth group can be a security code.
        candidates = (digits, digits[:16]) if len(hit.group()) - len(digits) == 4 else (digits,)
        for number in candidates:
            if not _issuer(number) or not luhn(number):
                continue
            if number in test_cards() or (len(number) == 18 and resident_id(number)):
                break
            if len(number) not in _ALWAYS_CARD:
                if worded is None:
                    worded = CARD_WORD.search(view) is not None
                if not worded:
                    continue
            yield hit, number
            break


def card_matches(view: str) -> Iterator[re.Match[str]]:
    """Yield the full source match, including any fifth group."""
    for hit, _ in _accepted_cards(view):
        yield hit


def card_numbers(view: str) -> Iterator[str]:
    """The digits of each card number, without group separators."""
    for _, number in _accepted_cards(view):
        yield number


def published_card_spans(view: str) -> list[tuple[int, int]]:
    """Return the source spans of published test card numbers."""
    return [
        hit.span()
        for hit in CARD_NUMBER.finditer(view)
        if hit.group().translate(_GROUP_MARKS) in test_cards()
    ]


RESIDENT_ID = re.compile(
    r"(?<![0-9A-Za-z_])[1-9][0-9]{5} ?(?:18|19|20)[0-9]{2}(?:0[1-9]|1[0-2])"
    r"(?:0[1-9]|[12][0-9]|3[01]) ?[0-9]{3}[0-9Xx](?![0-9A-Za-z_])",
    re.ASCII,
)
_REGIONS = frozenset(
    "11 12 13 14 15 21 22 23 31 32 33 34 35 36 37 41 42 43 44 45 46 50 51 52 53 54"
    " 61 62 63 64 65 71 81 82 83 91".split()
)
_ID_WEIGHTS = (7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2)
_MONTH_DAYS = (31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)


def resident_id(text: str) -> bool:
    """Validate the region, birth date and check digit of a Chinese resident ID."""
    digits = text.replace(" ", "")
    if len(digits) != 18 or digits[:2] not in _REGIONS:
        return False
    year, month, day = int(digits[6:10]), int(digits[10:12]), int(digits[12:14])
    leap = year % 4 == 0 and (year % 100 != 0 or year % 400 == 0)
    if not 1 <= month <= 12 or not 1 <= day <= _MONTH_DAYS[month - 1]:
        return False
    if month == 2 and day == 29 and not leap:
        return False
    total = sum(int(char) * weight for char, weight in zip(digits, _ID_WEIGHTS))
    return "10X98765432"[total % 11] == digits[17].upper()


def resident_ids(view: str) -> bool:
    """Whether `view` holds a Chinese resident ID."""
    return any(resident_id(hit.group()) for hit in RESIDENT_ID.finditer(view))


IBAN_START = re.compile(r"(?<![A-Za-z0-9])[A-Za-z]{2}[0-9]{2}", re.ASCII)
_IBAN_LENGTHS = dict(
    (entry[:2], int(entry[2:]))
    for entry in (
        "AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BI27 BR29 BY28 CH21 CR22 CY28 CZ24 DE22"
        " DJ27 DK18 DO28 EE20 EG29 ES24 FI18 FK18 FO18 FR27 GB22 GE22 GI23 GL18 GR27 GT28 HN28"
        " HR21 HU28 IE22 IL23 IQ23 IS26 IT27 JO30 KW30 KZ20 LB28 LC32 LI21 LT20 LU20 LV21 LY25"
        " MC27 MD24 ME22 MK19 MN20 MR27 MT31 MU30 NI28 NL18 NO15 OM23 PK24 PL28 PS29 PT25 QA29"
        " RO24 RS22 RU33 SA24 SC31 SD18 SE24 SI19 SK24 SM27 SO23 ST25 SV28 TL23 TN24 TR26 UA29"
        " VA22 VG24 XK20 YE30"
    ).split()
)
_ALNUM = frozenset("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz")


def _iban_end(view: str, start: int) -> int:
    """Return the end of a valid IBAN at `start`, or -1."""
    country = view[start : start + 2].upper()
    length = _IBAN_LENGTHS.get(country)
    if length is None:
        return -1
    spaced = view[start + 4 : start + 5] == " "
    chars = [view[start : start + 4].upper()]
    at = start + 4
    for count in range(4, length):
        if spaced and count % 4 == 0:
            if view[at : at + 1] != " ":
                return -1
            at += 1
        char = view[at : at + 1]
        if char not in _ALNUM:
            return -1
        chars.append(char.upper())
        at += 1
    if view[at : at + 1] in _ALNUM:
        return -1
    text = "".join(chars)
    remainder = 0
    for char in text[4:] + text[:4]:
        value = ord(char) - 48 if char <= "9" else ord(char) - 55
        remainder = (remainder * (100 if value > 9 else 10) + value) % 97
    return at if remainder == 1 else -1


def _iban_spans(view: str) -> Iterator[tuple[int, int]]:
    for hit in IBAN_START.finditer(view):
        end = _iban_end(view, hit.start())
        if end >= 0:
            yield hit.start(), end


def _example_iban(text: str) -> bool:
    return text.replace(" ", "").upper() in example_ibans()


def ibans(view: str, examples: bool = True) -> bool:
    """Check for a valid IBAN, optionally ignoring registry examples."""
    return any(examples or not _example_iban(view[start:end]) for start, end in _iban_spans(view))


def example_iban_spans(view: str) -> list[tuple[int, int]]:
    """Return the source spans of registry examples."""
    return [(start, end) for start, end in _iban_spans(view) if _example_iban(view[start:end])]


ROUTING_NUMBER = re.compile(
    r"(?<![0-9A-Za-z_.,-])(?:0[0-9]|1[0-2]|2[1-9]|3[0-2]|6[1-9]|7[0-2]|80)[0-9]{7}"
    r"(?![0-9A-Za-z_])(?![.,][0-9])",
    re.ASCII,
)


def routing_numbers(view: str) -> Iterator[int]:
    """Yield the start of each US routing number that passes the ABA checksum."""
    for hit in ROUTING_NUMBER.finditer(view):
        d = [ord(char) - 48 for char in hit.group()]
        if (3 * (d[0] + d[3] + d[6]) + 7 * (d[1] + d[4] + d[7]) + d[2] + d[5] + d[8]) % 10 == 0:
            yield hit.start()


_LETTER_RUN = re.compile(r"[A-Za-z]+", re.ASCII)
_RUN_GAP = re.compile(r"(?:[\t\n\v\f\r ,;|+\x22\x27()\[\]{}-]|[0-9]{1,2}[.):]?)*", re.ASCII)
PROSE_WORDS = frozenset(
    "about above across again all almost alone already also always among another any around"
    " away because before behind below between can come during either else enough few file"
    " find first give good great have into just keep know like little long make more much"
    " must need never next now off often old once one only other over own people place put"
    " rather right same say since soon still such sure that then there they thing this time"
    " two under until upon use very want way what when where will you".split()
)


def phrase_words(words: list[str], labeled: bool) -> bool:
    """Reject repetitive test vectors and unlabeled runs of common words."""
    if len(set(words)) < 8:
        return False
    return labeled or sum(word in PROSE_WORDS for word in words) <= 4


def _word_case(word: str) -> str:
    if word.islower():
        return "lower"
    if word.isupper():
        return "upper"
    return "title" if word.istitle() else ""


def bip39_spans(view: str, least: int = 12) -> Iterator[tuple[int, int]]:
    """Yield the bounds of each consistently cased BIP39 phrase."""
    words = bip39_words()
    row: list[str] = []
    case, first, last = "", 0, 0
    accepted = False
    for run in _LETTER_RUN.finditer(view):
        word = run.group()
        start = run.start()
        lower = word.lower()
        kind = _word_case(word) if lower in words else ""
        if (
            kind
            and row
            and (kind == case or (case == "first" and kind in ("lower", "title")))
            and start - last <= 16
            and _RUN_GAP.fullmatch(view, last, start)
        ):
            case = kind
        else:
            if accepted:
                yield first, last
            accepted = False
            row = []
            if not kind:
                continue
            first = start
            # A capitalized first word may introduce a lowercase phrase.
            case = "first" if kind == "title" else kind
        row.append(lower)
        last = run.end()
        if not accepted and len(row) >= least and phrase_words(row[-least:], labeled=False):
            accepted = True
    if accepted:
        yield first, last


def bip39_run(view: str, least: int = 12) -> bool:
    """Whether `view` holds a run of at least `least` BIP39 English words."""
    return any(bip39_spans(view, least))
