"""Use JavaScript whitespace and UTF-16 offsets for cross-language recognition."""

from __future__ import annotations

from struct import iter_unpack

SPACE_CHARS = r"\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
"""ECMAScript white space as the body of a regex character class."""

SPACE = f"[{SPACE_CHARS}]"
"""One ECMAScript white space character, as a regex."""

_SPACE_SET = (
    "\t\n\v\f\r \u00a0\u1680"
    + "".join(chr(code) for code in range(0x2000, 0x200B))
    + "\u2028\u2029\u202f\u205f\u3000\ufeff"
)

SPACE_SET = frozenset(_SPACE_SET)


def utf16_length(text: str) -> int:
    """Count UTF-16 units to match JavaScript field limits."""
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


def utf16_view(text: str) -> str:
    """Represent every UTF-16 unit as one Python character so regexes and slices count units."""
    if text.isascii() or max(text) <= "\uffff":
        return text
    units = iter_unpack("<H", text.encode("utf-16-le", "surrogatepass"))
    return "".join(chr(unit) for (unit,) in units)


def from_utf16_view(text: str) -> str:
    """Turn a UTF-16 view back into text, keeping a lone surrogate where a cap cut a pair."""
    return text.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "surrogatepass")


def js_trim(text: str) -> str:
    """Strip the same whitespace characters as the Console."""
    return text.strip(_SPACE_SET)
