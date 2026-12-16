"""Recognize key formats and assignments with the same UTF-16 rules as the Console."""

from __future__ import annotations

import json
import math
import re
from collections import Counter
from collections.abc import Callable, Iterator

from memoket_kite.governance._jstext import SPACE, SPACE_CHARS, from_utf16_view, js_trim, utf16_view
from memoket_kite.governance.values import SQL_INSERT as _SQL_INSERT
from memoket_kite.governance.values import (
    TEST_CONTEXT,
    VALUE_CHARS,
    bip39_run,
    bip39_words,
    card_numbers,
    phrase_words,
    published_card_spans,
)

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
    r"(?<![A-Za-z0-9])(pass(?:word|wd|code|phrase)|pin)(?![A-Za-z0-9])"
    rf"(?:[ \t]+for(?:[ \t]+[^{SPACE_CHARS}:=]+){{1,4}}?)?"
    r"(?:[ \t]+(?:is|was)(?:[ \t]*:)?[ \t]+|[ \t]*[:=][ \t]*)"
    r"(?:([\"'`])([^\"'`\r\n]*)\2"
    rf"|([^{SPACE_CHARS}\"'`(){{}}\[\];,]+))",
    re.IGNORECASE | re.ASCII,
)
_SAID_VALUE = re.compile(
    rf"([\x22\x27`])([^\x22\x27`\r\n]*)\1|([^{SPACE_CHARS}\x22\x27`(){{}}\[\];,<]{{1,401}})",
    re.ASCII,
)
# Every ASCII punctuation mark but `-` and `_`, which join plain words (auto-generated, per_user).
_SYMBOL = re.compile(r"[!\"#$%&'()*+,./:;<=>?@\[\\\]^`{|}~]")
# The marks that end a sentence; trimmed from the end of a value in linear time.
_SENTENCE_END = ".:!?"
# A password someone gives ends its clause. When more of the sentence follows ("SHA-256
# hashed", "self.pw2 in the fixture") or a call or index does, the words describe it or are code.
# Closing quotes and brackets end a clause too, as when a note quotes what someone said.
_CLAUSE_END = re.compile(
    rf"[ \t]*(?:[\r\n]|\Z|\|)|[.,;:!?)\]}}\"'\u201d\u2019]+(?:{SPACE}|\Z)|(?=<\/|&[A-Za-z_]{{1,40}}=)"
)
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


def _said_password(view: str, at: int) -> bool:
    """Check the quoted or unquoted password after a separator."""
    match = _SAID_VALUE.match(view, at)
    if match is None:
        return False
    if match[2] is not None:
        value = js_trim(match[2])
        return not (match[1] == "`" and _ENV_NAME.fullmatch(value)) and _proves_password(
            value, quoted=True
        )
    # A sentence's own full stop is not part of the value: "is stored." stays a plain word.
    value = match[3].rstrip(_SENTENCE_END)
    if not _CLAUSE_END.match(view, match.start(3) + len(value)):
        return False
    return _proves_password(value, quoted=False)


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


_LABEL_PASSWORD = re.compile(
    r"(?<![A-Za-z0-9])(?:pass(?:word|wd|code|phrase)|pass[ \t]phrase|pwd|pw|wi-?fi[ \t_-]?pass|passwort|kennwort"
    r"|mot[ \t]de[ \t]passe|contrase[n\u00f1N\u00d1]a|senha|wachtwoord)(?![A-Za-z0-9])"
    r"|密码|密碼|口令|パスワード",
    re.IGNORECASE | re.ASCII,
)
_LABEL_DIGITS = re.compile(
    r"(?<![A-Za-z0-9])pin(?:码|碼|コード|番号)"
    r"|(?<![A-Za-z0-9])(?:(?:card|atm|debit|bank)?pin(?:[ \t_-]?(?:code|number|no|num))?|otp"
    r"|one[ \t-]time[ \t-](?:code|password|passcode|pin)"
    r"|(?:verification|2fa|mfa|sms|door|gate|alarm|disarm|lock|garage|keypad|entry|access|unlock"
    r"|lockbox|login|log[ \t-]in|sign[ \t-]?in|auth|authentication|authenticator|confirmation)[ \t_-]code"
    r"|(?:your|the|my)(?:[ \t]+[0-9]{1,2}[ \t-]?digit)?[ \t]+code"
    r"|(?:safe|lock|locker|padlock)[ \t]+(?:combination|combo))(?![A-Za-z0-9])"
    r"|验证码|驗證碼|校验码|校驗碼|动态码|動態碼|门禁码|門禁碼|暗証番号|暗証コード|認証コード|確認コード"
    r"|認証番号|確認番号|ワンタイムパスワード",
    re.IGNORECASE | re.ASCII,
)
# Require a separator to distinguish a code from a date in a plan such as `2FA 2024`.
_LABEL_DIGITS_SAID = re.compile(
    r"(?<![A-Za-z0-9])(?:2fa|mfa|2sv|two[ \t-]factor|two[ \t-]step)(?![A-Za-z0-9])",
    re.IGNORECASE | re.ASCII,
)
_LABEL_CARD_CODE = re.compile(
    r"(?<![A-Za-z0-9])(?:(?:card)?(?:cvv2?|cvc2?|cvn|csc)|(?:amex|card)[ \t_-]?cid|security[ \t_-]code"
    r"|card[ \t-]verification[ \t-](?:value|code))(?![A-Za-z0-9])|安全码|安全碼|セキュリティコード",
    re.IGNORECASE | re.ASCII,
)
_LABEL_ANSWER = re.compile(
    r"(?<![A-Za-z0-9])(?:security[ \t_-]?(?:question[ \t_-]?)?answers?|secret[ \t_-]?answers?"
    r"|challenge[ \t_-]answers?|answers?[ \t]to[ \t](?:my|the|your)[ \t]security[ \t]questions?"
    r"|(?:mother|mom|mum)(?:[\x27\u2019]?s)?[ \t_-]maiden[ \t_-]name"
    r"|first[ \t_-]pet(?:[\x27\u2019]?s)?(?:[ \t_-]name)?)(?![A-Za-z0-9])"
    r"|密保答案|密保问题答案|密保問題答案|安全问题答案|安全問題答案|安全提示问题答案|安全提示問題答案"
    r"|密码提示答案|密碼提示答案|秘密の質問の答え",
    re.IGNORECASE | re.ASCII,
)
# A bare Q can introduce any question, so require a familiar security topic.
_LABEL_QUESTION = re.compile(
    r"(?<![A-Za-z0-9])(?:(?:security|secret|challenge)[ \t_-]questions?"
    r"|q(?=[ \t]*:[^\n]{0,80}(?:born|birth|pet|maiden|teacher|nickname|childhood|mascot)))(?![A-Za-z0-9])"
    r"|密保问题|密保問題|安全问题|安全問題|安全提示问题|安全提示問題|秘密の質問",
    re.IGNORECASE | re.ASCII,
)
_ANSWER_AFTER = re.compile(
    r"(?<![A-Za-z0-9])(?:answers?|ans|a(?=[ \t]*:))(?![A-Za-z0-9])|答案|答え",
    re.IGNORECASE | re.ASCII,
)
_LABEL_PHRASE = re.compile(
    r"(?<![A-Za-z0-9])(?:seed(?:[ \t-]?(?:phrase|words?))?"
    r"|(?:secret[ \t-])?recovery[ \t-](?:phrase|words|seed)"
    r"|backup[ \t-](?:phrase|seed|words)|mnemonic(?:[ \t-](?:phrase|words|seed))?"
    r"|(?:wallet|ledger|trezor)[ \t-](?:seed|words|phrase))(?![A-Za-z0-9])"
    r"|助记词|助記詞|种子词|種子詞|恢复短语|恢復短語",
    re.IGNORECASE | re.ASCII,
)
_LABEL_KEY = re.compile(
    r"(?<![A-Za-z0-9])(?:private[ \t_-]?key|priv(?:[ \t_-]?key)?|wallet[ \t_-]key|secret[ \t_-]key"
    r"|(?:signer|signing|metamask|eth|ethereum|solana|account)[ \t_-]?key|key[ \t_-]?pair)(?![A-Za-z0-9])"
    r"|私钥|私鑰|秘密鍵",
    re.IGNORECASE | re.ASCII,
)
_LABEL_LOGIN = re.compile(
    r"(?<![A-Za-z0-9])(?:log[ \t-]?in|sign[ \t-]?in|credentials?|creds|wi-?fi|wlan"
    r"|user(?:name)?[ \t]*(?:\/|and|&)[ \t]*pass(?:word)?)(?![A-Za-z0-9])"
    r"|账号密码|帳號密碼|賬號密碼|账户密码|帳戶密碼|用户名和密码|用戶名和密碼|账号和密码|帳號和密碼"
    r"|用户名密码|用戶名密碼",
    re.IGNORECASE | re.ASCII,
)
_LABEL_USER_PASS = re.compile(
    r"(?<![A-Za-z0-9])(?:user(?:name)?|login|e-?mail|account|uid)[ \t]*[:=][ \t]*[^\t\n\v\f\r ,;]{1,64}"
    r"[ \t]*(?:[,;/][ \t]*)?pass(?![A-Za-z0-9])",
    re.IGNORECASE | re.ASCII,
)
_LABEL_CODES = re.compile(
    r"(?<![A-Za-z0-9])(?:backup|recovery|2fa|mfa|one[ \t-]time|emergency)[ \t_-]codes?(?![A-Za-z0-9])",
    re.IGNORECASE | re.ASCII,
)
_LABEL_TOTP = re.compile(
    r"(?<![A-Za-z0-9])(?:(?:2fa|mfa|totp|otp|authenticator)[ \t_-]?(?:seed|secret|key)|totp)(?![A-Za-z0-9])",
    re.IGNORECASE | re.ASCII,
)
# A separator may straddle Markdown emphasis, table cells or JSON quotes.
_EXPLICIT = re.compile(
    r"[\x22\x27*_`]{0,3}(?:[ \t]{0,8}(?:->|=>|\u2192|[:=|>#]|就?是|为|為|は)"
    r"|[ \t]{1,8}(?:is|was|are)(?:[ \t]{0,8}:)?(?=[ \t])|[ \t]{1,8}-(?=[ \t]))"
    r"(?:[ \t]{0,8}[\x22\x27*_`#(]{1,3}){0,2}[ \t]{0,8}",
    re.IGNORECASE | re.ASCII,
)
_IMPLICIT = re.compile(r"[ \t]{0,3}\(?", re.ASCII)
_FOR_WORDS = re.compile(
    r"[ \t]+(?:for|to|of|on|at|in)(?:[ \t]+[A-Za-z0-9\x27\u2019-]{1,24}){1,4}?"
    r"(?=[ \t]*(?:[:=]|(?:is|was)[ \t]))",
    re.IGNORECASE | re.ASCII,
)
# Counts and version numbers can follow the same labels as numeric codes.
_DIGITS_END = (
    r"(?![0-9A-Za-z_])(?![.,][0-9])(?!-[A-Za-z])"
    r"(?![ \t]{0,2}(?:(?:digits?|chars?|characters?|bits?|bytes?|times|attempts?|tries|retries"
    r"|mins?|minutes?|secs?|seconds?|ms|hours?|hrs?|days?|weeks?|months?|years?|lines?|rows?"
    r"|files?|tests?|users?|items?|requests?|records?|entries|steps?)(?![A-Za-z])"
    r"|%|位|次|秒|分钟|分鐘|小时|小時|天|个|個|字|行|条|條|件|人))"
)
_CREDENTIAL_DIGITS = re.compile(
    r"(?:G-)?(?:[0-9]{3}[ -][0-9]{3}|[0-9]{2}(?:-[0-9]{2}){2,3}|[0-9]{2} [0-9]{2}|[0-9]{4,12})"
    + _DIGITS_END,
    re.IGNORECASE | re.ASCII,
)
_CARD_CODE_DIGITS = re.compile(r"[0-9]{3,12}" + _DIGITS_END, re.IGNORECASE | re.ASCII)
_YEAR = re.compile(r"(?:19|20)[0-9]{2}", re.ASCII)
_CREDENTIAL_TOKEN = re.compile(
    r"[A-Za-z0-9!#$%&*+./:;=?@^_|~-]{1,64}(?![A-Za-z0-9!#$%&*+./:;=?@^_|~-])", re.ASCII
)
_CREDENTIAL_END = re.compile(
    rf"[ \t]*(?:[\r\n]|\Z|\|)|[.,;:!?)\]}}\x22\x27`*\u201d\u2019\u3001\u3002]+(?:{SPACE}|\Z|[^\x00-\x7f])"
    r"|(?=<\/|&[A-Za-z_]{1,40}=)"
)
# A bracket or non-ASCII text can follow a password without punctuation.
_SPACED_END = re.compile(r"[ \t]+(?=[(\[]|[^\x00-\x7f])")
_ANSWER_VALUE = re.compile(
    r"[A-Za-z](?:[A-Za-z-]|\x27(?=[A-Za-z])){0,39}(?:[ \t][A-Za-z](?:[A-Za-z-]|\x27(?=[A-Za-z])){0,39}){0,2}"
    r"(?![A-Za-z0-9])"
    r"|[\u3040-\u30ff\u4e00-\u9fff]{1,20}",
    re.ASCII,
)
_NOT_AN_ANSWER = frozenset(
    "a about all allowed also an and are as at be because been being blank by case"
    " case-insensitive case-sensitive changed characters chars check checked column compare"
    " compared comparison deprecated different disabled empty enabled encoded encrypted false"
    " field fields for form from hash hashed hashing her hidden his how in incorrect input"
    " insensitive invalid is it its kept legacy length lowercase lowercased mandatory masked max"
    " maximum min minimum missing my needed never no none normalised normalized not now null"
    " obsolete of on optional or our plain plaintext prompt question questions remove removed"
    " required reset salted same saved sensitive set shown still stored string supported tbd"
    " text that the their these this those through to too trimmed true unknown unsupported"
    " updated uppercase uppercased used validated verified very via was were what when where"
    " which who why with wrong yes your bcrypt".split()
)
_NOT_AN_ANSWER_CJK = frozenset(
    "什多啥哪怎如错錯对對忘已未不没沒要需可在的是为為也都还還被和与與或必"
)
_NOT_AN_ANSWER_CJK_WORDS = re.compile(
    "统一|統一|选填|選填|可选|可選|转小写|轉小寫|小写|小寫|大写|大寫|加密|哈希|明文|密文|最长|最長|最短"
    "|最多|最少|区分|區分|长度|長度|字段|欄位|格式|校验|校驗|存储|儲存|保存|默认|默認|預設|为空|為空"
)
_PHRASE_GAP = re.compile(r"(?:[\t\n\v\f\r ,;|+\x22\x27()\[\]{}-]|[0-9]{1,2}[.):]?){1,12}", re.ASCII)
_PHRASE_WORD = re.compile(
    r"[A-Za-z]{3,8}(?![A-Za-z0-9])|[\u4e00-\u9fff](?![\u4e00-\u9fff])", re.ASCII
)
_KEY_HEX = re.compile(r"(?:0x)?[0-9A-Fa-f]{64}(?![0-9A-Za-z_])", re.ASCII)
# Solana key files can contain a JSON array of 32 or 64 bytes.
_KEY_BYTES = re.compile(
    r"\[(?:[ \t\r\n]{0,4}[0-9]{1,3}[ \t\r\n]{0,4},){31}"
    r"(?:(?:[ \t\r\n]{0,4}[0-9]{1,3}[ \t\r\n]{0,4},){32})?[ \t\r\n]{0,4}[0-9]{1,3}[ \t\r\n]{0,4}\]",
    re.ASCII,
)
# WIF and extended wallet keys use different Base58 prefixes and lengths.
_WALLET_KEY = re.compile(
    r"(?<![A-Za-z0-9])(?:5[HJK][1-9A-HJ-NP-Za-km-z]{49}|[KL][1-9A-HJ-NP-Za-km-z]{51}"
    r"|[xyzt]prv[1-9A-HJ-NP-Za-km-z]{106,107})(?![A-Za-z0-9])",
    re.ASCII,
)
_LOGIN_PAIR = re.compile(
    r"([A-Za-z0-9][A-Za-z0-9._%+@-]{0,63})(?:[ \t]{0,3}[/|][ \t]{0,3}|[ \t]{1,3}(?:and|&)[ \t]{1,3}|:)"
    r"([A-Za-z0-9!#$%&()*+,./:;<=>?@\[\]^_{|}~-]{4,64})(?![!-~])",
    re.IGNORECASE | re.ASCII,
)
_TECH_TOKEN = re.compile(
    r"sha-?(?:1|2|3|224|256|384|512)|md[45]|aes-?(?:128|192|256)|rsa-?[0-9]{3,4}|ed25519"
    r"|argon2(?:id|i|d)?|bcrypt|scrypt|pbkdf2|utf-?(?:8|16|32)|base(?:32|58|64)|oauth[12]?"
    r"|saml[12]?|fido[12]?|u2f|webauthn|oidc|http[0-9.]*|tlsv?1(?:\.[0-3])?|ssl[23]|v[0-9]+(?:\.[0-9]+)*"
    r"|[0-9.]+(?:ghz|mhz|mbps|gbps)",
    re.IGNORECASE | re.ASCII,
)
_PROTOCOL_NAME = re.compile(r"[a-z]*[A-Z][a-z]*[A-Z][A-Za-z]*[0-9]{1,2}", re.ASCII)
_VERSIONED_WORD = re.compile(
    r"(?:[A-Za-z][A-Za-z0-9]*-)+(?:v?[0-9]{1,2}|(?:19|20)[0-9]{2})", re.ASCII
)
_HTTP_METHOD = frozenset("get post put patch delete head options".split())
_VALUE_END = ".,;:!?)]"
_PASSWORD_VARIABLE = re.compile(
    r"(?<![A-Za-z0-9_])[A-Z0-9_]{0,40}(?:PASSWORD|PASSWD|PWD)[ \t]*=[ \t]*([^\t\n\v\f\r \x22\x27`;,]{4,128})",
    re.ASCII,
)
_EMPTY_USERINFO = re.compile(
    r"(?<![A-Za-z0-9+.-])[a-z][a-z0-9+.-]{0,15}:\/\/:([^\t\n\v\f\r @/]{3,256})@",
    re.IGNORECASE | re.ASCII,
)
# The short password option takes its value without a space.
_MYSQL_PASSWORD = re.compile(
    r"(?<![A-Za-z0-9_-])(?:mysql|mysqldump|mysqladmin|mysqlsh|mariadb)(?:[ \t]+[^\t\n\v\f\r ]{1,80}){0,8}?"
    r"[ \t]+-p([^\t\n\v\f\r \x22\x27-][^\t\n\v\f\r \x22\x27]{2,63})(?![^\t\n\v\f\r ])",
    re.ASCII,
)
_OTPAUTH = re.compile(
    r"otpauth:\/\/[^\t\n\v\f\r ]{0,200}?[?&]secret=([A-Za-z2-7]{16,128})", re.IGNORECASE | re.ASCII
)
_BASE32 = re.compile(
    r"(?:[A-Z2-7]{16,64}|[a-z2-7]{16,64}|[A-Za-z2-7]{4}(?: [A-Za-z2-7]{4}){3,15})(?![A-Za-z0-9])",
    re.ASCII,
)
_CODE_LIST = re.compile(
    r"(?=[A-Za-z0-9-]{0,24}[0-9])[A-Za-z0-9]{4,12}(?:-[A-Za-z0-9]{4,12})?(?![A-Za-z0-9-])", re.ASCII
)
_CAMEL_NAME = re.compile(
    r"(?<![A-Za-z0-9])[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+(?![A-Za-z0-9])", re.ASCII
)
_CAMEL_PARTS = re.compile(r"([a-z0-9])([A-Z])", re.ASCII)
# Treat a security code next to a test card as test data.
_TEST_CARD_WORDS = re.compile(
    r"(?<![A-Za-z0-9])test[ \t_-]?cards?(?![A-Za-z0-9])|测试卡|測試卡|テストカード",
    re.IGNORECASE | re.ASCII,
)
_MARKDOWN_RULE = re.compile(r"[ \t:|]*-[ \t:|-]*", re.ASCII)
_TABLE_COLUMNS = 20
_TABLE_ROWS = 20


def _after_label(view: str, end: int) -> tuple[int, bool]:
    """Return the value offset and whether the label has an explicit separator."""
    explicit = _EXPLICIT.match(view, end)
    if explicit:
        return explicit.end(), True
    words = _FOR_WORDS.match(view, end)
    if words:
        explicit = _EXPLICIT.match(view, words.end())
        if explicit:
            return explicit.end(), True
    implicit = _IMPLICIT.match(view, end)
    return (implicit.end() if implicit else end), False


def _ordinary(value: str) -> bool:
    """Check for placeholders, references and technical terms."""
    return bool(
        _NOT_A_VALUE.fullmatch(value)
        or _PLACEHOLDER.search(value)
        or _ENV_REFERENCE.fullmatch(value)
        or (_MEMBER_ACCESS.match(value) and not re.search("[0-9]", value))
        or _TECH_TOKEN.fullmatch(value)
    )


def _token_at(view: str, at: int) -> tuple[str, bool] | None:
    """Return the token and whether it ends at a space before a bracket or non-ASCII text."""
    token = _CREDENTIAL_TOKEN.match(view, at)
    if token is None:
        return None
    value = token.group().rstrip(_SENTENCE_END + ",;")
    if len(value) < 4:
        return None
    if _CREDENTIAL_END.match(view, at + len(value)):
        return value, False
    return (value, True) if _SPACED_END.match(view, at + len(value)) else None


def _is_mixed(value: str) -> bool:
    """Whether a value holds a letter and a digit or a symbol."""
    return bool(re.search("[A-Za-z]", value)) and bool(
        re.search("[0-9]", value) or _SYMBOL.search(value)
    )


def _digits(view: str, at: int, explicit: bool, pattern: re.Pattern[str]) -> bool:
    """Reject all-zero codes and years without an explicit separator."""
    found = pattern.match(view, at)
    if found is None:
        return False
    if not re.search("[1-9]", found.group()):
        return False
    return explicit or not _YEAR.fullmatch(found.group())


def _password_after(view: str, label: str, end: int) -> bool:
    """Whether a password label that ends at `end` is followed by a password."""
    at, explicit = _after_label(view, end)
    if _digits(view, at, explicit, _CREDENTIAL_DIGITS):
        return True
    if label[0] >= "\u3000" or not explicit:
        found = _token_at(view, at)
        if not found or _ordinary(found[0]):
            return False
        value, spaced = found
        # Only a CJK label with a separator can introduce a plain word.
        if not explicit and _DESCRIBED.search(value):
            return False
        return (explicit and not spaced) or _is_mixed(value)
    # A path after `pwd` is likely shell output.
    if label.lower() == "pwd" and view[at : at + 1] in ("/", "~", "."):
        return False
    # The separator can consume the opening quote.
    if view[at - 1 : at] in ("\x22", "\x27", "`"):
        at -= 1
    return _said_password(view, at)


def _answer(view: str, at: int, explicit: bool) -> bool:
    """Match a short security answer at the end of a clause."""
    found = _ANSWER_VALUE.match(view, at)
    if found is None:
        return False
    if not (_CREDENTIAL_END.match(view, found.end()) or _SPACED_END.match(view, found.end())):
        return False
    words = found.group()
    if words[0] >= "\u3000":
        return words[0] not in _NOT_AN_ANSWER_CJK and not _NOT_AN_ANSWER_CJK_WORDS.match(words)
    if not explicit and not ("A" <= words[0] <= "Z"):
        return False
    parts = words.lower().split()
    return not any(part in _NOT_AN_ANSWER for part in parts) and not _PLACEHOLDER.search(words)


def _seed_phrase(view: str, at: int) -> bool:
    """Check for twelve labeled seed words with at most one unfamiliar English word."""
    words = bip39_words()
    misses = 0
    found: list[str] = []
    for count in range(12):
        gap = _PHRASE_GAP.match(view, at)
        if gap:
            at = gap.end()
        elif count:
            return False
        word = _PHRASE_WORD.match(view, at)
        if word is None:
            return False
        text = word.group().lower()
        if text[0] < "\u4e00" and text not in words:
            misses += 1
            if misses > 1:
                return False
        found.append(text)
        at = word.end()
    return phrase_words(found, labeled=True)


def _login_pair(view: str, at: int) -> bool:
    """Check the password in a username and password pair."""
    pair = _LOGIN_PAIR.match(view, at)
    if pair is None or pair.group(1).lower() in _HTTP_METHOD:
        return False
    value = pair.group(2).rstrip(_VALUE_END)
    if len(value) < 4 or "/" in value:
        return False
    # Exclude host and port pairs.
    if view[pair.end(1) : pair.end(1) + 1] == ":" and value.isdigit():
        return False
    if _ordinary(value) or _DESCRIBED.search(value):
        return False
    if _PROTOCOL_NAME.fullmatch(value) or _VERSIONED_WORD.fullmatch(value):
        return False
    return bool(re.search("[0-9]", value) or _SYMBOL.search(value))


_LABELS = (
    (_LABEL_PASSWORD, "password"),
    (_LABEL_DIGITS, "digits"),
    (_LABEL_DIGITS_SAID, "said digits"),
    (_LABEL_CARD_CODE, "card code"),
    (_LABEL_ANSWER, "answer"),
    (_LABEL_PHRASE, "phrase"),
    (_LABEL_KEY, "key"),
    (_LABEL_LOGIN, "login"),
    (_LABEL_USER_PASS, "user pass"),
    (_LABEL_CODES, "codes"),
    (_LABEL_TOTP, "totp"),
)
_NEEDS_DIGIT = frozenset({"digits", "said digits", "card code", "codes", "totp"})


def _value_after(kind: str, view: str, label: str, end: int, test_cards: bool) -> bool:
    """Match a credential using the format expected for its label."""
    if kind == "password":
        return _password_after(view, label, end)
    at, explicit = _after_label(view, end)
    if kind == "digits":
        # `Pin #2024` can refer to an issue.
        if label in ("pin", "Pin") and view[end:at].strip(" \t") == "#":
            return False
        return _digits(view, at, explicit, _CREDENTIAL_DIGITS)
    if kind == "said digits":
        return explicit and _digits(view, at, True, _CREDENTIAL_DIGITS)
    if kind == "card code":
        return not test_cards and _digits(view, at, explicit, _CARD_CODE_DIGITS)
    if kind == "answer":
        return _answer(view, at, explicit)
    if kind == "phrase":
        return _seed_phrase(view, at)
    if kind == "key":
        return bool(_KEY_HEX.match(view, at) or _KEY_BYTES.match(view, at))
    if kind == "login":
        return _login_pair(view, at)
    if kind == "user pass":
        return explicit and _said_password(view, at)
    if kind == "codes":
        found = _CODE_LIST.match(view, at)
        return found is not None and (explicit or not _YEAR.fullmatch(found.group()))
    found = _BASE32.match(view, at)
    return found is not None and re.search("[2-7]", found.group()) is not None


def _label_of(words: str) -> tuple[str, str] | None:
    """Return the credential kind and label at the end of a name."""
    for label, kind in _LABELS:
        for hit in label.finditer(words):
            if hit.end() == len(words):
                return kind, hit.group()
    return None


def _holds_question_answer(view: str) -> bool:
    """Whether a security question is followed in its line by an answer label and an answer."""
    for question in _LABEL_QUESTION.finditer(view):
        start = question.end()
        stop = min(start + 160, len(view))
        line = view.find("\n", start, stop)
        if line >= 0:
            stop = line
        for answer in _ANSWER_AFTER.finditer(view[start : stop + 40]):
            if answer.start() >= stop - start:
                break
            if _answer(view, *_after_label(view, start + answer.end())):
                return True
    return False


def _cell_words(cell: str) -> str:
    """Split a column name into words for label matching."""
    name = js_trim(cell).strip("\x22\x27`*")
    return _CAMEL_PARTS.sub(r"\1 \2", name).replace("_", " ")


def _cell_value(kind: str, label: str, cell: str, test_cards: bool) -> bool:
    """Whether a table cell holds a value of a label's kind, read as if `: ` came first."""
    value = js_trim(cell).strip("\x22\x27`")
    return bool(value) and _value_after(kind, ": " + value, label, 0, test_cards)


def _holds_table_value(view: str, test_cards: bool, has_digit: bool) -> bool:
    """Check credentials under Markdown, CSV, TSV and SQL column names."""
    lines = view.split("\n")
    for at, line in enumerate(lines):
        for mark in ("|", "\t", ","):
            if mark not in line:
                continue
            cells = line.split(mark)
            if len(cells) > _TABLE_COLUMNS + 2:
                continue
            columns = []
            for index, cell in enumerate(cells):
                found = _label_of(_cell_words(cell))
                if found is not None and (has_digit or found[0] not in _NEEDS_DIGIT):
                    columns.append((index, found))
            if not columns:
                continue
            for row in lines[at + 1 : at + 1 + _TABLE_ROWS]:
                if mark not in row:
                    break
                if mark == "|" and _MARKDOWN_RULE.fullmatch(row):
                    continue
                values = row.split(mark)
                for index, (kind, label) in columns:
                    if index < len(values) and _cell_value(kind, label, values[index], test_cards):
                        return True
    for insert in _SQL_INSERT.finditer(view):
        names, values = insert.group(1).split(","), insert.group(2).split(",")
        for name, value in zip(names[:_TABLE_COLUMNS], values):
            found = _label_of(_cell_words(name))
            if found is not None and _cell_value(*found, value, test_cards):
                return True
    return False


def _holds_labeled_value(view: str, has_digit: bool) -> bool:
    """Check prose, field names and tables for a matching credential."""
    test_cards = has_digit and (
        bool(_TEST_CARD_WORDS.search(view))
        or (bool(published_card_spans(view)) and TEST_CONTEXT.search(view) is not None)
    )
    for label, kind in _LABELS:
        if not has_digit and kind in _NEEDS_DIGIT:
            continue
        for hit in label.finditer(view):
            if _value_after(kind, view, hit.group(), hit.end(), test_cards):
                return True
    for name in _CAMEL_NAME.finditer(view):
        found = _label_of(_cell_words(name.group()))
        if found is not None and _value_after(found[0], view, found[1], name.end(), test_cards):
            return True
    return _holds_question_answer(view) or _holds_table_value(view, test_cards, has_digit)


def _holds_value_secret(view: str) -> bool:
    """Check the normalized field for secret values."""
    view = view.translate(VALUE_CHARS)
    has_digit = re.search("[0-9]", view) is not None
    if has_digit and any(card_numbers(view)):
        return True
    if any(looks_random(hit.group()) for hit in _WALLET_KEY.finditer(view)):
        return True
    if _OTPAUTH.search(view) or _EMPTY_USERINFO.search(view):
        return True
    for pattern in (_PASSWORD_VARIABLE, _MYSQL_PASSWORD):
        for hit in pattern.finditer(view):
            value = hit.group(1)
            if not _TECH_TOKEN.fullmatch(value) and _proves_password(value, quoted=False):
                return True
    return _holds_labeled_value(view, has_digit) or bip39_run(view)


def holds_note_secret(text: str) -> bool:
    """Check for credentials in note text, including prose and tables."""
    view = utf16_view(text)
    return (
        bool(find_secrets(text))
        or _holds_prose_password(view)
        or any(assigned_values(text, note=True))
        or _holds_value_secret(view)
    )
