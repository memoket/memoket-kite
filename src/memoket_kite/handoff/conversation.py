"""The complete source fields used to check a Claude import and prepare a masked Codex packet."""

from __future__ import annotations

import json
import re
from collections.abc import Iterable, Iterator
from dataclasses import dataclass
from itertools import chain
from pathlib import Path

from memoket_kite.governance import Policy
from memoket_kite.governance._jstext import utf16_length
from memoket_kite.handoff.crossing import Crossing, Masked, SecretMask
from memoket_kite.handoff.server import CHANGED, HandoffError

SESSION_ID = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
TOOL_LINE_LIMIT = 120
TITLE_LIMIT = 80
TOOL_OUTPUT_LIMIT = 4_000
CLAUDE_TITLE = "Conversation from Claude Code"
CODEX_TITLE = "Conversation from Codex"
_CALL = "external_agent_tool_call"
_RESULT = "external_agent_tool_result"
_MARKER = "<EXTERNAL SESSION IMPORTED>"
_TAG = re.compile(r"\[/?external_agent_tool_[^\]\n]*\]")
IMPORT_TURN = re.compile(r"external-import-turn-[1-9][0-9]*")
_IMPORT_ITEM = re.compile(r"item-[1-9][0-9]*")


@dataclass(frozen=True)
class Transcript:
    """Claude messages with the importer's field limits, plus its titles in preference order."""

    session: str | None
    messages: list[list[tuple[str, int | None]]]
    titles: list[str]
    first: str
    source_rows: list[dict]

    def crossing(
        self, provider: str, policy: Policy, labels: Iterable[str] = ()
    ) -> tuple[str, dict, list[str]]:
        """Summarize the complete source and mask any display labels with the same values."""
        labels = list(labels)
        mask = SecretMask(chain(labels, (s for row in self.source_rows for s in _strings(row))))
        crossing = Crossing(provider, policy)
        for title in self.titles:
            crossing.add(mask.mask(title))
        for row in self.messages:
            crossing.add(*(mask.mask(text).clip(end=limit) for text, limit in row))
        title = next(iter(self.titles), self.first)
        safe = mask.label(title, CLAUDE_TITLE)
        return (
            _first_line(safe)[:TITLE_LIMIT],
            crossing.summary(mask),
            [mask.label(label, "Item") for label in labels],
        )


def read_transcript(path: Path) -> Transcript:
    """Read source fields whole so a key straddling a host limit is still identifiable."""
    try:
        # Rows end at a line feed only; a message may hold U+2028 or another Unicode break.
        lines = path.read_text("utf-8", errors="replace").split("\n")
    except OSError:
        raise HandoffError(CHANGED) from None
    session = path.stem if SESSION_ID.fullmatch(path.stem) else None
    messages = []
    source_rows = []
    custom, ai, first = [], [], ""
    for line in lines:
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if not isinstance(row, dict):
            continue
        source_rows.append(row)
        kind = row.get("type")
        if kind in ("custom-title", "ai-title"):
            title = row.get("customTitle" if kind == "custom-title" else "aiTitle")
            if isinstance(title, str) and title.strip():
                (custom if kind == "custom-title" else ai).append(title)
        if kind not in ("user", "assistant") or not isinstance(row.get("message"), dict):
            continue
        if session is None and SESSION_ID.fullmatch(str(row.get("sessionId", ""))):
            session = row["sessionId"]
        content = row["message"].get("content")
        fields = list(_claude_fields(content))
        if fields:
            messages.append(fields)
        if not first and kind == "user":
            first = (
                content
                if isinstance(content, str)
                else "\n".join(
                    b["text"]
                    for b in content
                    if isinstance(b, dict)
                    and b.get("type") == "text"
                    and isinstance(b.get("text"), str)
                )
                if isinstance(content, list)
                else ""
            )
    return Transcript(
        session, messages, list(reversed(custom)) + list(reversed(ai)), first, source_rows
    )


def _claude_fields(content: object) -> Iterator[tuple[str, int | None]]:
    if isinstance(content, str):
        yield content, None
    for block in content if isinstance(content, list) else ():
        kind = block.get("type") if isinstance(block, dict) else None
        if kind == "text" and isinstance(block.get("text"), str):
            yield block["text"], None
        elif kind == "tool_use":
            yield str(block.get("name") or ""), None
            fields = block.get("input")
            if fields is not None:
                # Check both the JSON arguments and their unescaped string fields.
                for part in _strings(fields):
                    yield part, None
        elif kind == "tool_result":
            yield "\n".join(t for t, _ in _claude_fields(block.get("content"))), TOOL_OUTPUT_LIMIT


def _string(value: object) -> str:
    return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)


def _first_line(text: str) -> str:
    return next((line.strip() for line in text.splitlines() if line.strip()), "")


def _title(thread: dict, first: str = "") -> str:
    raw = thread.get("name") or thread.get("preview") or ""
    if not isinstance(raw, str):
        return ""
    # The importer may have shortened its title at a credential boundary.
    prefix = raw.removesuffix("...").removesuffix("…").rstrip()
    if "external_agent_tool_" in raw or _MARKER in raw:
        return first
    if first and first.startswith(prefix):
        return first
    if prefix != raw.rstrip():
        return ""
    return raw


def list_title(thread: dict) -> str:
    """The thread/list title, falling back when the supplied preview is already truncated."""
    preview = thread.get("preview")
    first = (
        preview
        if isinstance(preview, str)
        and not preview.rstrip().endswith(("...", "…"))
        and "external_agent_tool_" not in preview
        else ""
    )
    title = _title(thread, first)
    mask = SecretMask(s for s in (title, thread.get("name"), preview) if isinstance(s, str))
    return _first_line(mask.label(title, CODEX_TITLE))[:TITLE_LIMIT]


def _imported_parts(text: str, can_call: bool) -> Iterator[tuple[str, str]]:
    """Keep words outside complete imported notes. A damaged or nested note is ambiguous."""
    if text == _MARKER:
        return
    tags = list(_TAG.finditer(text))
    if not tags:
        if "external_agent_tool_" not in text:
            yield "", text
        return
    if len(tags) % 2:
        return
    pos = 0
    words = []
    tool = None
    for opening, closing in zip(tags[::2], tags[1::2]):
        label = opening[0]
        call = re.fullmatch(r"\[external_agent_tool_call: ([^\]\n]+)\]", label)
        if not call and label not in (f"[{_RESULT}]", f"[{_RESULT}: error]"):
            return
        if closing[0] != f"[/{_CALL if call else _RESULT}]":
            return
        if (
            (opening.start() and not text[: opening.start()].endswith("\n\n"))
            or not text[opening.end() :].startswith("\n")
            or not text[: closing.start()].endswith("\n")
            or (closing.end() != len(text) and not text[closing.end() :].startswith("\n\n"))
        ):
            return
        words.append(text[pos : opening.start()].strip())
        pos = closing.end()
        if call and can_call and opening.start() == 0 and pos == len(text):
            body = text[opening.end() : closing.start()].strip()
            # Only the input shapes Codex emits are usable as tool history.
            if _valid_input(call[1], body):
                tool = call[1], body
    words.append(text[pos:].strip())
    if any("external_agent_tool_" in part for part in words):
        return
    if tool:
        yield tool
    if rest := "\n\n".join(filter(None, words)):
        yield "", rest


def _valid_input(name: str, body: str) -> bool:
    if body.startswith("input: "):
        try:
            return isinstance(json.loads(body[7:]), dict)
        except ValueError:
            return False
    # Description, command, then file are the only fields the importer prints.
    if name in ("Bash", "PowerShell"):
        return re.fullmatch(r"(?:description: [^\n]+\n)?command: [\s\S]+", body) is not None
    return re.fullmatch(
        r"(?:(?:description: [^\n]+)(?:\n|$))?"
        r"(?:(?:command: [^\n]+)(?:\n|$))?(?:file: [^\n]+)?",
        body,
    ) is not None and bool(body)


def _strings(value: object) -> Iterator[str]:
    """Scan structured assignments in JSON and assignments in their original, unescaped strings."""
    if isinstance(value, (dict, list)):
        yield _string(value)
    yield from _string_leaves(value)


def _string_leaves(value: object) -> Iterator[str]:
    if isinstance(value, str):
        yield value
    elif isinstance(value, list):
        for part in value:
            yield from _string_leaves(part)
    elif isinstance(value, dict):
        for key, part in value.items():
            yield key
            yield from _string_leaves(part)


def _codex_tool(item: dict) -> tuple[str, object] | None:
    kind = item.get("type")
    if kind == "commandExecution":
        return "shell", item.get("command")
    if kind == "fileChange":
        return "edit", ", ".join(change.get("path", "") for change in item.get("changes") or [])
    if kind == "mcpToolCall":
        return f"{item.get('server')}.{item.get('tool')}", item.get("arguments")
    if kind == "dynamicToolCall":
        return str(item.get("tool")), item.get("arguments")
    if kind == "webSearch":
        return "web search", item.get("query")
    if kind == "collabAgentToolCall":
        return "agent", item.get("prompt")
    if kind == "imageView":
        return "view image", item.get("path")
    return None


def _parts(turn: dict) -> Iterator[tuple[str, str]]:
    """Each entry is speech with an empty name or an explicit tool name and input."""
    imported = bool(IMPORT_TURN.fullmatch(str(turn.get("id"))))
    for item in turn.get("items") or []:
        kind = item.get("type")
        if kind == "userMessage":
            text = "\n".join(
                p["text"]
                for p in item.get("content") or []
                if p.get("type") == "text" and isinstance(p.get("text"), str)
            )
            speaker = "User"
        elif kind == "agentMessage":
            text = item.get("text") or ""
            speaker = "Codex"
        else:
            if not imported and (call := _codex_tool(item)):
                yield call[0], _string(call[1]) if call[1] is not None else ""
            continue
        can_call = (
            kind == "agentMessage"
            and bool(_IMPORT_ITEM.fullmatch(str(item.get("id"))))
            and item
            == {
                "type": kind,
                "id": item["id"],
                "text": text,
                "moderation": None,
                "phase": None,
                "memoryCitation": None,
                "delivery": None,
                "questions": None,
                "startedAtMs": None,
                "completedAtMs": None,
            }
        )
        parts = _imported_parts(text, can_call) if imported else [("", text)]
        for name, body in parts:
            if body.strip():
                yield name, body if name else f"{speaker}: {body.strip()}"


def _cost(name: Masked, body: Masked) -> int:
    # Every field follows a blank line. Tools also carry the "[tool] name: " prefix.
    return (
        2
        + utf16_length(body.text)
        + (utf16_length(name.text) + len("[tool] : ") if name.text else 0)
    )


def _speech_excerpt(body: Masked, units: int, *, tail: bool) -> Masked:
    """Keep the speaker label when taking either end of a speech field."""
    if utf16_length(body.text) <= units:
        return body
    speaker, _, words = body.text.partition(": ")
    prefix = speaker + ": "
    available = units - utf16_length(prefix)
    if available <= 0:
        return Masked("")
    encoded = words.encode("utf-16-le", "surrogatepass")
    if not tail:
        head = encoded[: 2 * available].decode("utf-16-le", "ignore")
        return body.clip(end=len(prefix) + len(head)) if head else Masked("")
    suffix = encoded[-2 * available :].decode("utf-16-le", "ignore")
    if not suffix:
        return Masked("")
    clipped = body.clip(-len(suffix))
    offset = len(prefix)
    return Masked(
        prefix + clipped.text,
        tuple((a + offset, b + offset, value, label) for a, b, value, label in clipped.marks),
    )


def _cut_notice(parts: list[tuple[Masked, Masked]], kept: list[tuple[Masked, Masked]]) -> str:
    def speech_length(group: list[tuple[Masked, Masked]]) -> int:
        return sum(len(body.text.partition(": ")[2]) for name, body in group if not name.text)

    chars = speech_length(parts) - speech_length(kept)
    tools = sum(bool(name.text) for name, _ in parts) - sum(bool(name.text) for name, _ in kept)
    missing = []
    if chars:
        missing.append(f"{chars:,} character{'s' if chars != 1 else ''} of speech")
    if tools:
        missing.append(f"{tools:,} tool {'entry' if tools == 1 else 'entries'}")
    return f"[KITE left out {' and '.join(missing)} from this turn.]"


def _shortened_turn(
    parts: list[tuple[Masked, Masked]], room: int
) -> tuple[list[tuple[Masked, Masked]], str]:
    """Reserve both ends of the exchange before fitting the remaining recent fields."""
    room -= 2 + utf16_length(_cut_notice(parts, []))
    instruction = next(
        (i for i, (n, b) in enumerate(parts) if not n.text and b.text.startswith("User: ")), None
    )
    reply = next(
        (
            i
            for i in reversed(range(len(parts)))
            if not parts[i][0].text and parts[i][1].text.startswith("Codex: ")
        ),
        None,
    )
    chosen = {}
    for i in (instruction, reply):
        if i is None:
            continue
        available = room
        if i == instruction and reply is not None:
            available -= min(room // 2, _cost(*parts[reply]))
        name, body = parts[i]
        excerpt = _speech_excerpt(body, available - 2, tail=i == reply)
        if excerpt.text:
            chosen[i] = (name, excerpt)
            room -= _cost(name, excerpt)
    for i in reversed(range(len(parts))):
        if i == instruction or i == reply:
            continue
        cost = _cost(*parts[i])
        if cost > room:
            break
        chosen[i] = parts[i]
        room -= cost
    kept = [chosen[i] for i in sorted(chosen)]
    return kept, _cut_notice(parts, kept)


def packet(thread: dict, provider: str, policy: Policy, budget: int) -> dict:
    """Mask complete fields, select the newest turns within budget, and count what remains."""
    turns = [parts for turn in thread.get("turns") or [] if (parts := list(_parts(turn)))]
    first = next(
        (
            body[6:]
            for turn in turns
            for name, body in turn
            if not name and body.startswith("User: ")
        ),
        "",
    )
    title = _title(thread, first)
    # Dropped results and future item types can identify a bare value in a retained field.
    mask = SecretMask(_strings(thread))
    safe_title = mask.mask(title).clip(end=TITLE_LIMIT)
    display = _first_line(mask.label(safe_title.text, CODEX_TITLE))[:TITLE_LIMIT]
    room = max(0, budget - utf16_length(display) - 100)
    kept: list[list[tuple[Masked, Masked]]] = []
    notice = ""
    for turn in reversed(turns):
        parts = []
        for name, body in turn:
            safe = mask.mask(body)
            if name:
                line = _first_line(safe.text)
                start = safe.text.find(line)
                clipped = len(line) > TOOL_LINE_LIMIT or line != safe.text.strip()
                length = min(len(line), TOOL_LINE_LIMIT - int(clipped))
                safe = safe.clip(start, start + length)
                if clipped:
                    safe = Masked(safe.text + "…", safe.marks)
            parts.append((mask.mask(name), safe))
        size = sum(_cost(name, body) for name, body in parts)
        if size > room:
            if not kept:
                excerpt, notice = _shortened_turn(parts, room)
                if excerpt:
                    kept.append(excerpt)
            break
        kept.append(parts)
        room -= size
    crossing = Crossing(provider, policy)
    if title and display != CODEX_TITLE:
        crossing.add(safe_title.clip(end=len(display)))
    words, tools = [], []
    for group in reversed(kept):
        crossing.add(*(field for pair in group for field in pair))
        for name, body in group:
            if name.text:
                tools.append({"name": name.text, "input": body.text})
            elif body.text:
                words.append(body.text)
    if notice and kept:
        words.insert(1 if words and words[0].startswith("User: ") else 0, notice)
    summary = crossing.summary(mask)
    return {
        "thread": thread["id"],
        "title": display,
        "text": "\n\n".join(words),
        "tools": tools,
        "turns": len(kept),
        "omitted": len(turns) - len(kept),
        "masked": summary["secrets"],
        "crossing": summary,
    }
