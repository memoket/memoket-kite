"""Version 2 fingerprints use a salted digest of the whole note and its three-unit shingles."""

from __future__ import annotations

import hmac
import re
import unicodedata
from collections.abc import Iterator
from dataclasses import dataclass
from itertools import groupby
from operator import itemgetter

VERSION = 2

_URL = re.compile(r"[A-Za-z][A-Za-z0-9+.-]*://\S+")
_COMMIT = re.compile(r"[0-9A-Fa-f]{7,40}")
_FILE_NAME = re.compile(r".*\.[A-Za-z0-9]{1,10}")

# Han, Hiragana, Katakana (with the prolonged sound mark) and Hangul, where a
# character, not a word, is the unit of text.
_CJK_RANGES = (
    (0x1100, 0x11FF),
    (0x3040, 0x30FF),
    (0x3130, 0x318F),
    (0x31F0, 0x31FF),
    (0x3400, 0x4DBF),
    (0x4E00, 0x9FFF),
    (0xAC00, 0xD7AF),
    (0xF900, 0xFAFF),
    (0xFF66, 0xFF9F),
    (0x20000, 0x3134F),
)


@dataclass(frozen=True)
class Fingerprint:
    digest: str
    prints: frozenset[str]


def _normalized(text: str) -> tuple[str, list[tuple[str, bool]]]:
    normal = unicodedata.normalize("NFKC", text).casefold()
    units = list(_units(normal))
    return " ".join(unit for unit, _ in units) or normal.strip(), units


_WIDE_LETTERS = str.maketrans(
    "ＡＢＣＤＥＦＧＨＩＪＫＬＭＮＯＰＱＲＳＴＵＶＷＸＹＺａｂｃｄｅｆｇｈｉｊｋｌｍｎｏｐｑｒｓｔｕｖｗｘｙｚ",
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz",
)
_WEEKDAY = re.compile(
    r"(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?", re.ASCII | re.I
)


def canonical(text: str) -> str:
    """Normalize plain prose for duplicate detection only."""
    original = prose = text
    if not text.isascii():
        original = unicodedata.normalize("NFC", text)
        prose = unicodedata.normalize("NFC", text.translate(_WIDE_LETTERS))
    if prose.endswith((".", "!")):
        prose = prose[:-1]
    words = [word for word in prose.split(" ") if word]
    if len(words) < 2 or prose.endswith(" ") or not all(map(str.isalpha, words)):
        return original
    first = words[0]
    if not first[0].isascii() or first.lower() in {"may", "will"}:
        return " ".join(words)
    capitals = True
    weekday = False
    for i, word in enumerate(words):
        if _WEEKDAY.fullmatch(word):
            weekday = True
            words[i] = word.lower()
        elif not word.isupper() or (len(word) <= 3 and word not in {"THE", "AND", "FOR"}):
            capitals = False
    if capitals:
        return " ".join(words).capitalize()
    # Capitalization can distinguish names and units.
    if first in {"an", "the", "my", "our", "your", "their", "dr"} or (
        weekday and prose.islower() and len(first) > 2
    ):
        words[0] = first.capitalize()
    return " ".join(words)


def fingerprint(text: str, salt: bytes) -> Fingerprint:
    def mac(value: str, length: int) -> str:
        return hmac.digest(salt, value.encode("utf-8"), "sha256").hex()[:length]

    normalized, units = _normalized(text)
    prints = set()
    # A shingle never spans the boundary between a word and a CJK character.
    for cjk, group in groupby(units, key=itemgetter(1)):
        words = [word for word, _ in group]
        separator = "" if cjk else " "
        for triple in zip(words, words[1:], words[2:]):
            prints.add(mac("run:" + separator.join(triple), 16))
    return Fingerprint(mac("text:" + normalized, 32), frozenset(prints))


def note_fingerprints(text: str, source: str | None, salt: bytes) -> dict[str, Fingerprint]:
    """Remember and forget must exempt the same reusable source references."""
    fields = {"text": fingerprint(text, salt)}
    if source is not None and not is_reference(source):
        fields["source"] = fingerprint(source, salt)
    return fields


def same_text(new: Fingerprint, forgotten: Fingerprint) -> bool:
    """A near match needs three shared prints covering 80% of the smaller set."""
    if new.digest == forgotten.digest:
        return True
    shared = len(new.prints & forgotten.prints)
    smaller = min(len(new.prints), len(forgotten.prints))
    return shared >= 3 and shared >= 0.8 * smaller


def is_reference(source: str) -> bool:
    """Only explicit file references, URLs, paths and commit hashes are exempt."""
    if any(char.isspace() for char in source):
        return False
    if source.startswith("file:") and len(source) > len("file:"):
        return True
    if _URL.fullmatch(source) or _COMMIT.fullmatch(source):
        return True
    if "/" not in source:
        return False
    last = source.rpartition("/")[2]
    return not last or _FILE_NAME.fullmatch(last) is not None


def _units(text: str) -> Iterator[tuple[str, bool]]:
    """The words (letters, digits and their marks) and single CJK characters of `text`."""
    word: list[str] = []
    for char in text:
        point = ord(char)
        if point >= 0x1100 and any(low <= point <= high for low, high in _CJK_RANGES):
            if word:
                yield "".join(word), False
                word = []
            yield char, True
        elif char.isalnum() or (word and unicodedata.category(char).startswith("M")):
            word.append(char)
        elif word:
            yield "".join(word), False
            word = []
    if word:
        yield "".join(word), False
