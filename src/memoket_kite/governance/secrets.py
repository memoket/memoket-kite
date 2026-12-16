"""Recognize key formats and assignments with the same UTF-16 rules as the Console."""

from __future__ import annotations

import json
import math
import re
from collections import Counter
from collections.abc import Callable, Iterator

from memoket_kite.governance._jstext import SPACE, SPACE_CHARS, from_utf16_view, js_trim, utf16_view

# Words that mark a value copied from documentation or a template.
_PLACEHOLDER = re.compile(
    r"example|sample|dummy|placeholder|your[_-]?|xxxx|redacted|changeme|change[_-]me|fake"
    r"|insert|replace[_-]?me|\.\.\.|<|>|\{\{",
    re.IGNORECASE | re.ASCII,
)


def _entropy(text: str) -> float:
    """Match JavaScript's entropy: count code points, divide by UTF-16 length."""
    bits = 0.0
    for count in Counter(from_utf16_view(text)).values():
        share = count / len(text)
        bits -= share * math.log2(share)
    return bits


def _has_run(text: str, length: int) -> bool:
    """Whether `text` holds `length` equal, ascending or descending characters in a row."""
    same = up = down = 1
    for before, after in zip(text, text[1:]):
        a, b = ord(before), ord(after)
        same = same + 1 if b == a else 1
        up = up + 1 if b == a + 1 else 1
        down = down + 1 if b == a - 1 else 1
        if same >= length or up >= length or down >= length:
            return True
    return False


def looks_random(body: str, full: str | None = None) -> bool:
    """Check the full key for template words and its body for spread and repeated runs."""
    if len(body) < 12:
        return False
    if _PLACEHOLDER.search(body if full is None else full):
        return False
    if _has_run(body, 5):
        return False
    if len(set(from_utf16_view(body))) < min(10, math.ceil(len(body) / 2)):
        return False
    return _entropy(body) >= (3.0 if len(body) <= 20 else 3.5)


def _kinds(text: str) -> int:
    """How many of uppercase letters, lowercase letters and digits `text` holds."""
    return sum(1 for kind in ("[A-Z]", "[a-z]", "[0-9]") if re.search(kind, text))


def _bounded(core: str) -> re.Pattern[str]:
    """`core` as group 1, with no key character directly before or after it."""
    return re.compile(f"(?:^|[^A-Za-z0-9_-])({core})(?![A-Za-z0-9_-])")


_ANTHROPIC_PREFIX = re.compile(r"^(api|admin|oat|sid)[0-9][0-9]-")
# A vendor's versioned prefix (`sk-or-v1-`, `sk-xx-v2-`) comes before the random part.
_OPENAI_PREFIX = re.compile(r"^sk-(?:proj-|svcacct-|admin-|None-|[a-z]{2,12}-v[0-9]{1,2}-)?")


def _anthropic(key: str) -> bool:
    body = key[7:]
    return _kinds(body) == 3 and looks_random(_ANTHROPIC_PREFIX.sub("", body, count=1), key)


def _openai(key: str) -> bool:
    body = _OPENAI_PREFIX.sub("", key, count=1)
    if len(body) < 32:
        return False
    is_hex = (
        re.fullmatch("[a-f0-9]+", body) and re.search("[0-9]", body) and re.search("[a-z]", body)
    )
    return bool(_kinds(body) == 3 or is_hex) and looks_random(body, key)


def _aws(key: str) -> bool:
    body = key[4:]
    return (
        not _PLACEHOLDER.search(key)
        and not _has_run(body, 5)
        and len(set(body)) >= 8
        and _entropy(body) >= 3.0
    )


def _slack(key: str) -> bool:
    body = key[5:]
    return (
        len(body) >= 20
        and bool(re.search("[0-9]", body))
        and looks_random(body.replace("-", ""), key)
    )


def _slack_webhook(url: str) -> bool:
    last = url.rsplit("/", 1)[-1]
    return len(last) >= 16 and looks_random(last, url)


def _random_after(prefix_length: int) -> Callable[[str], bool]:
    """A check that the part after a fixed prefix looks random."""
    return lambda key: looks_random(key[prefix_length:], key)


_FORMATS = (
    (_bounded(r"sk-ant-[A-Za-z0-9_-]{32,}"), _anthropic),
    (_bounded(r"sk-or-v1-[0-9a-f]{64}"), _random_after(9)),
    (
        _bounded(r"sk-(?!ant-)(?:proj-|svcacct-|admin-|None-)?[A-Za-z0-9_-]{20,}"),
        _openai,
    ),
    (_bounded(r"(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}"), _random_after(4)),
    (_bounded(r"github_pat_[A-Za-z0-9_]{60,}"), _random_after(11)),
    (_bounded(r"(?:AKIA|ASIA)[A-Z0-9]{16}"), _aws),
    (_bounded(r"xox[abposr]-[A-Za-z0-9-]{10,}"), _slack),
    (_bounded(r"AIza[0-9A-Za-z_-]{35}"), _random_after(4)),
    (_bounded(r"(?:sk|rk)_live_[0-9A-Za-z]{24,}"), _random_after(8)),
    (
        re.compile(
            r"(https://hooks\.slack\.com/(?:services|workflows|triggers)/[A-Za-z0-9_/-]{20,})"
        ),
        _slack_webhook,
    ),
    (_bounded(r"glpat-[A-Za-z0-9_-]{20,}"), _random_after(6)),
    (_bounded(r"npm_[A-Za-z0-9]{36}"), _random_after(4)),
)

_KEY_BLOCK_HEADER = re.compile(r"-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY( BLOCK)?-----")
_BASE64 = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=")
_BODY_GAPS = frozenset("\n\r \t:,-")
_KEY_BLOCK_PLACEHOLDER = re.compile(r"\.\.\.|xxxx|example", re.IGNORECASE | re.ASCII)


def _key_block_spans(text: str) -> Iterator[tuple[int, int]]:
    """Private key blocks: the body between the header and the footer."""
    for header in _KEY_BLOCK_HEADER.finditer(text):
        start = header.end()
        marker = text.find("-----", start)
        closed = marker != -1 and text.startswith("-----END", marker)
        stop = min(len(text) if marker == -1 else marker, start + 65536)
        first = end = start
        sample: list[str] = []
        index = start
        while index < stop:
            char = text[index]
            if char == "\\" and text[index + 1 : index + 2] in ("n", "r"):
                index += 2
                continue
            if char in _BASE64:
                if not sample:
                    first = index
                end = index + 1
                if len(sample) < 4096:
                    sample.append(char)
            elif sample and not closed and char not in _BODY_GAPS:
                # Without a footer, a quote or other non-body character ends the key.
                break
            index += 1
        if len(sample) >= 64 and not _KEY_BLOCK_PLACEHOLDER.search(text[first:end]):
            if _entropy("".join(sample)) >= 4.5:
                yield first, end


def find_secrets(text: str) -> list[str]:
    """Return distinct keys in reading order. Prefer the longest match at each start."""
    view = utf16_view(text)
    spans = list(_key_block_spans(view))
    for pattern, accepts in _FORMATS:
        spans.extend(match.span(1) for match in pattern.finditer(view) if accepts(match.group(1)))

    keys = {}
    last_end = 0
    for start, end in sorted(spans, key=lambda span: (span[0], -span[1])):
        if start >= last_end:
            keys[from_utf16_view(view[start:end])] = None
            last_end = end
    return list(keys)


_SECRET_NAME = re.compile(
    r"(^|[_-])(api[_-]?key|access[_-]?key|secret|secret[_-]?key|token|auth[_-]?token"
    r"|access[_-]?token|refresh[_-]?token|passw(or)?d|passwd|pass|credentials?|private[_-]?key"
    r"|session[_-]?key|(gh|github|gitlab)[_-]?pat|dsn|key|database[_-]?url)($|[_-])",
    re.IGNORECASE | re.ASCII,
)

_NOT_A_VALUE = re.compile(
    r"(true|false|null|none|undefined|nil|yes|no|string|number|boolean|bool|str|int|integer"
    r"|float|any|unknown|object|bytes|optional|required|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|<[^>]*>"
    r"|\*+|\u2022+)[?;,]?",
    re.IGNORECASE | re.ASCII,
)

# Where a name may start: a line start, a separator, a grep prefix (`12:`), a diff
# marker (`+`, `-`), a Read line number with its arrow or white space.
_NAME_LEAD = rf"(?:^|[\n;{{,(:+\-\u2192]|{SPACE})(?:export{SPACE}+)?"
_NAME = r"(?P<name>[A-Za-z_][A-Za-z0-9_.-]{1,80})"
_JS_DOT = r"[^\n\r\u2028\u2029]"

_ASSIGNMENTS = (
    # NAME="value", NAME: 'value' (quoted, one line).
    re.compile(
        rf"{_NAME_LEAD}{_NAME}{SPACE}*(?:=|:){SPACE}*(?P<quote>[\"'])"
        r"(?P<value>[^\"'\r\n]{1,400})(?P=quote)"
    ),
    # "name": "value" (JSON).
    re.compile(
        rf"\"{_NAME}\"{SPACE}*:{SPACE}*\""
        rf"(?P<value>(?:[^\"\\\n]|\\{_JS_DOT}){{1,2000}})\""
    ),
    # "Name: value" inside quotes, a header as curl's `-H "x-api-key: K"` gives it.
    re.compile(
        r"(?P<quote>[\"'])[ \t]*(?P<name>[A-Za-z][A-Za-z0-9_.-]{1,80})[ \t]*:[ \t]*"
        r"(?P<value>[^\"'\r\n]{4,400}?)[ \t]*(?P=quote)"
    ),
)
# NAME=value, NAME: value (bare: one word, not a call or an expression).
_BARE_ASSIGNMENT = re.compile(
    rf"{_NAME_LEAD}{_NAME}[ \t]*(?:=|:)[ \t]*"
    rf"(?P<value>[^{SPACE_CHARS}\"'`(){{}}\[\];,]{{4,400}})(?=\Z|[{SPACE_CHARS};,])"
)
_MEMBER_ACCESS = re.compile(r"[A-Za-z_$][A-Za-z0-9_$]*\.[A-Za-z_$]")
# Authorization: Bearer <token>, token <token>, Basic <b64>.
_AUTHORIZATION = re.compile(
    rf"(?:\b(?:Bearer|Basic)|Authorization:{SPACE}*token){SPACE}+([A-Za-z0-9._~+/=-]{{12,}})",
    re.ASCII,
)
# scheme://user:password@host
_USERINFO = re.compile(
    rf"(?:^|[^a-z0-9+.-])[a-z][a-z0-9+.-]{{0,15}}://[^{SPACE_CHARS}:@/]{{1,256}}"
    rf":([^{SPACE_CHARS}@/]{{3,256}})@",
    re.IGNORECASE | re.ASCII,
)


# Secret-like parts that also name other things in prose and code: a primary or
# sort key, a DSN field. `pass` is one only as the whole name (a test pass);
# inside a longer name (`DB_PASS`) it is a password.
_WEAK_PARTS = frozenset({"key", "dsn"})

# A value that names where the secret lives rather than holding it.
_ENV_REFERENCE = re.compile(
    r"process\.env\.[A-Za-z_$][A-Za-z0-9_$]*|os\.environ\[[^\]]+\]|env\.[A-Za-z_][A-Za-z0-9_]*"
    r"|\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*",
    re.ASCII,
)


def _has_strong_part(snake: str) -> bool:
    """Inspect overlapping parts so both names in key_secret are considered."""
    for start in range(len(snake)):
        match = _SECRET_NAME.match(snake, start)
        if match is None:
            continue
        part = match.group(2)
        if part in _WEAK_PARTS or (part == "pass" and snake == "pass"):
            continue
        return True
    return False


def _assignments(view: str) -> Iterator[tuple[str, str, bool]]:
    """Each name and the value `view` gives it, in every assignment shape the Console reads."""
    for pattern in _ASSIGNMENTS:
        for match in pattern.finditer(view):
            yield match["name"], match["value"], pattern is _ASSIGNMENTS[1]
    for match in _BARE_ASSIGNMENT.finditer(view):
        value = match["value"]
        if _MEMBER_ACCESS.match(value) and not re.search("[0-9]", value):
            continue
        yield match["name"], value, False


def assigned_values(text: str, *, note: bool) -> Iterator[tuple[str, str]]:
    """Yield each credential name and its full value using the Console's assignment rules."""
    view = utf16_view(text)
    for name, raw, quoted_json in _assignments(view):
        value = js_trim(raw)
        snake = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", name).lower()
        if len(value) < 4 or _NOT_A_VALUE.fullmatch(value) or not _SECRET_NAME.search(snake):
            continue
        if note and (_PLACEHOLDER.search(value) or _ENV_REFERENCE.fullmatch(value)):
            continue
        if not note or _has_strong_part(snake) or (looks_random(value) and _kinds(value) >= 2):
            value = from_utf16_view(value)
            if quoted_json and "\\" in value:
                try:
                    value = json.loads('"' + value + '"')
                except ValueError:
                    pass  # Incomplete JSON can still contain an actual credential.
            yield name, value
    for match in _AUTHORIZATION.finditer(view):
        if not _NOT_A_VALUE.fullmatch(match[1]):
            yield "Authorization", from_utf16_view(match[1])
    for match in _USERINFO.finditer(view):
        yield "password", from_utf16_view(match[1])


def has_assigned_value(text: str) -> bool:
    """Check assignments, authorization headers and URL credentials with Console rules."""
    return any(assigned_values(text, note=False))


def holds_secret(text: str) -> bool:
    return bool(find_secrets(text)) or has_assigned_value(text)


# People say a password in a sentence instead of assigning it: "the wifi password is X",
# "the PIN for the lab door: X". The word list is short on purpose; `pass` alone is a test pass.
_PROSE_PASSWORD = re.compile(
    r"(?<![A-Za-z0-9])(pass(?:word|code|phrase)|pin)(?![A-Za-z0-9])"
    rf"(?:[ \t]+for(?:[ \t]+[^{SPACE_CHARS}:=]+){{1,4}}?)?"
    r"(?:[ \t]+(?:is|was)(?:[ \t]*:)?[ \t]+|[ \t]*[:=][ \t]*)"
    r"(?:([\"'`])([^\"'`\r\n]*)\2"
    rf"|([^{SPACE_CHARS}\"'`(){{}}\[\];,]+))",
    re.IGNORECASE | re.ASCII,
)
# Every ASCII punctuation mark but `-` and `_`, which join plain words (auto-generated, per_user).
_SYMBOL = re.compile(r"[!\"#$%&'()*+,./:;<=>?@\[\\\]^`{|}~]")
# The marks that end a sentence; trimmed from the end of a value in linear time.
_SENTENCE_END = ".:!?"
# A password someone gives ends its clause. When more of the sentence follows ("SHA-256
# hashed", "self.pw2 in the fixture") or a call or index does, the words describe it or are code.
# Closing quotes and brackets end a clause too, as when a note quotes what someone said.
_CLAUSE_END = re.compile(rf"[ \t]*(?:[\r\n]|\Z)|[.,;:!?)\]\"'\u201d\u2019]+(?:{SPACE}|\Z)")
# Hyphen compounds that say how a password is kept or sized ("MFA-protected", "4-digit");
# chosen passwords rarely end in these words, so a short list costs little recall.
_DESCRIBED = re.compile(
    r"-(?:only|protected|compliant|managed|generated|encrypted|hashed|encoded|enabled|based"
    r"|free|safe|length|digits?|chars?|characters?|bits?|bytes?)\Z",
    re.IGNORECASE | re.ASCII,
)
# Backticks around an environment variable's name point to where the password lives.
_ENV_NAME = re.compile(r"[A-Z][A-Z0-9_]*")


def _proves_password(value: str, *, quoted: bool) -> bool:
    """Whether the value after a password word in prose is more than an ordinary word."""
    if not 4 <= len(value) <= 400:
        return False
    if (
        _NOT_A_VALUE.fullmatch(value)
        or _PLACEHOLDER.search(value)
        or _ENV_REFERENCE.fullmatch(value)
    ):
        return False
    if quoted:
        return True
    # `bcrypt.hash` in `password = bcrypt.hash(raw)` is code, not a value.
    if _MEMBER_ACCESS.match(value) and not re.search("[0-9]", value):
        return False
    if _DESCRIBED.search(value):
        return False
    return bool(
        re.search("[0-9]", value)
        or _SYMBOL.search(value)
        or (re.search("[A-Z]", value) and re.search("[a-z]", value))
    )


def _holds_prose_password(view: str) -> bool:
    """Whether a password word in the UTF-16 view is followed by a value that counts."""
    for match in _PROSE_PASSWORD.finditer(view):
        # Lowercase pin is the version pin of code notes; the personal number is written PIN.
        if match[1].lower() == "pin" and match[1] != "PIN":
            continue
        if match[3] is not None:
            value = js_trim(match[3])
            if match[2] == "`" and _ENV_NAME.fullmatch(value):
                continue
            if _proves_password(value, quoted=True):
                return True
            continue
        # A sentence's own full stop is not part of the value: "is stored." stays a plain word.
        value = match[4].rstrip(_SENTENCE_END)
        if not _CLAUSE_END.match(view, match.start(4) + len(value)):
            continue
        if _proves_password(value, quoted=False):
            return True
    return False


def holds_note_secret(text: str) -> bool:
    """Ignore templates and environment references. Weak names need mixed, random values.

    A password word followed by `is`, `was`, `:` or `=` counts when its value is quoted
    or ends its clause and is not a plain word, so "the wifi password is <value>." is a
    secret in a note while "the password is SHA-256 hashed." is not.
    """
    return (
        bool(find_secrets(text))
        or _holds_prose_password(utf16_view(text))
        or any(assigned_values(text, note=True))
    )
