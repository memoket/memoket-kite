"""Where Codex sends a conversation: the provider its own configuration selects.

The rules are the Codex plugin's (`plugins/kite-codex/src/provider.ts`), so the crossing card
and the Codex pane name the same place. Both run the cases in `tests/fixtures/provider-names.json`.
"""

from __future__ import annotations

import ipaddress
import re
from collections.abc import Mapping
from urllib.parse import unquote

from memoket_kite.governance.secrets import find_secrets

OPENAI = "OpenAI"
LOCAL = "On this machine"
UNKNOWN = "Model provider"
# The names a receipt may keep; an endpoint's host is shown, but kept as UNKNOWN.
NAMED = frozenset(
    {
        OPENAI,
        "Anthropic",
        LOCAL,
        UNKNOWN,
        "Amazon Bedrock",
        "Google Cloud",
        "Google Vertex AI",
        "Microsoft Foundry",
    }
)
_LOCAL_HOST = re.compile(
    r"(?:localhost|.+\.localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1\])", re.IGNORECASE
)
_C0_OR_SPACE = "".join(map(chr, range(0x21)))
_FORBIDDEN_DOMAIN = re.compile(r"[\x00-\x20#%/:<>?@\[\\\]^|\x7f]")


def provider_name(
    config: Mapping[str, object], provider_id: str | None = None, oss_base: str | None = None
) -> str:
    """The selected profile's `model_provider`, else the top-level one, else `openai`, by name.

    A provider with its own `base_url` is named by that host; a local one as on this machine.
    """
    profile = _table(_table(config.get("profiles")).get(str(config.get("profile", ""))))
    chosen = provider_id or profile.get("model_provider") or config.get("model_provider")
    chosen = chosen or "openai"
    providers = _table(config.get("model_providers"))
    override = _endpoint(_table(providers.get(str(chosen))).get("base_url"))
    if override:
        return override
    if chosen in ("ollama", "lmstudio"):
        return _endpoint(oss_base) or LOCAL
    if chosen == "openai":
        # ChatGPT login and API key login both reach OpenAI unless the config moves it.
        return _endpoint(config.get("openai_base_url")) or OPENAI
    if chosen in ("amazon-bedrock", "amazon-bedrock-runtime"):
        return "Amazon Bedrock"
    if chosen == "gcp":
        return "Google Cloud"
    # A registered provider without its own endpoint uses the OpenAI address for its login.
    if str(chosen) in providers:
        return OPENAI
    return UNKNOWN


def receipt_name(to: str) -> str:
    """`to` as a receipt keeps it: a fixed name, never an endpoint's host."""
    return to if to in NAMED else UNKNOWN


def _table(value: object) -> Mapping[str, object]:
    return value if isinstance(value, Mapping) else {}


def _endpoint(base: object) -> str | None:
    """The host of an endpoint URL; a local one as on this machine; a key in it hides it."""
    if not isinstance(base, str) or not base:
        return None
    host = _host(base)
    if host is None:
        return UNKNOWN
    host = host[:-1] if host.endswith(".") else host
    origin = "/".join(re.split(r"[/?#]", base)[:3])
    if find_secrets(origin) or find_secrets(host):
        return UNKNOWN
    if _LOCAL_HOST.fullmatch(host):
        return LOCAL
    return host


def _host(base: str) -> str | None:
    """The host of an http or https URL as a WHATWG URL parser serializes it, else None.

    Codex and the plugin both parse endpoints that way, so a shorthand address, a stray
    backslash or an invalid port names the same place here as in the Codex pane.
    """
    text = re.sub(r"[\t\n\r]", "", base.strip(_C0_OR_SPACE)).replace("\\", "/")
    found = re.match(r"https?:/*([^/?#]*)", text, re.IGNORECASE)
    if not found:
        return None
    # An international name has several serializations, so the place is left unnamed.
    if not found[1].isascii():
        return None
    hostport = found[1].rpartition("@")[2]
    if hostport.startswith("["):
        inside, bracket, rest = hostport[1:].partition("]")
        if not bracket or rest[:1] not in ("", ":") or not _port(rest[1:]) or "%" in inside:
            return None
        try:
            return f"[{_ipv6(inside)}]"
        except ValueError:
            return None
    host, _, port = hostport.partition(":")
    host = unquote(host).lower()
    if not host.isascii() or any(label.startswith("xn--") for label in host.split(".")):
        return None
    if not host or not _port(port) or _FORBIDDEN_DOMAIN.search(host):
        return None
    labels = host.split(".")
    if labels[-1] == "" and len(labels) > 1:
        labels.pop()
    last = labels[-1]
    if last and (last.isdigit() or _ipv4_number(last) is not None):
        return _ipv4(labels)
    return host


def _port(text: str) -> bool:
    return text == "" or text.isascii() and text.isdigit() and int(text) <= 65_535


def _ipv4_number(text: str) -> int | None:
    """One part of an IPv4 address, in decimal, octal (a leading 0) or hex (0x)."""
    radix = 10
    if text[:2] == "0x":
        text, radix = text[2:], 16
    elif len(text) > 1 and text[0] == "0":
        text, radix = text[1:], 8
    if not text:
        return 0
    if not (text.isascii() and text.isalnum()):
        return None
    try:
        return int(text, radix)
    except ValueError:
        return None


def _ipv6(text: str) -> str:
    """Eight hex groups with the first longest run of zero groups compressed.

    Unlike `ipaddress`, an embedded IPv4 address is written in hex, as URL parsers write it.
    """
    value = int(ipaddress.IPv6Address(text))
    groups = [f"{value >> 16 * (7 - index) & 0xFFFF:x}" for index in range(8)]
    start, length, index = 0, 1, 0
    while index < 8:
        end = index
        while end < 8 and groups[end] == "0":
            end += 1
        if end - index > length:
            start, length = index, end - index
        index = max(end, index + 1)
    if length == 1:
        return ":".join(groups)
    return ":".join(groups[:start]) + "::" + ":".join(groups[start + length :])


def _ipv4(labels: list[str]) -> str | None:
    """`127.1`, `0x7f.0.0.1` and other shorthand as the dotted address it stands for."""
    numbers = [_ipv4_number(label) if label else None for label in labels]
    if len(numbers) > 4 or None in numbers:
        return None
    *front, last = numbers
    if any(number > 255 for number in front) or last >= 256 ** (5 - len(numbers)):
        return None
    value = last + sum(number << 8 * (3 - index) for index, number in enumerate(front))
    return str(ipaddress.IPv4Address(value))
