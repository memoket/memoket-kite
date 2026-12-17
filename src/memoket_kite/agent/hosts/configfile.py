"""Set one server entry in an agent's settings file and leave every other byte as it was."""

from __future__ import annotations

import errno
import json
import os
import re
import tempfile
from contextlib import suppress
from pathlib import Path
from typing import Final, NamedTuple

from memoket_kite import _platform
from memoket_kite._durable import remove_own_file, replace_file

_PRIMITIVE = re.compile(r"-?\d[\d.eE+-]*|true|false|null")
# Widely used JSONC readers end a line comment, and refuse a string, at a bare CR as at LF.
_LINE_BREAK = re.compile("[\r\n]")


class Outcome:
    def __init__(self, name: str) -> None:
        self.name = name

    def __repr__(self) -> str:
        return self.name


UNCHANGED: Final = Outcome("the file already holds this entry")
CONFLICT: Final = Outcome("the file holds a different entry under the same name")


class ChangedMeanwhile(OSError):
    """The file changed after setup read it, so replacing it now would undo that change."""


def read_text(path: Path) -> str:
    """The file's text with its line endings as written, or "" when there is no file."""
    try:
        with open(path, encoding="utf-8", newline="") as file:
            return file.read()
    except FileNotFoundError:
        return ""


def _newline(text: str) -> str:
    """CRLF when every line of the file ends that way, so the lines it gains match the rest."""
    count = text.count("\n")
    return "\r\n" if count and text.count("\r\n") == count else "\n"


def _path(container: str | tuple[str, ...]) -> tuple[str, ...]:
    return (container,) if isinstance(container, str) else tuple(container)


class _Member(NamedTuple):
    start: int
    value_start: int
    value_end: int


def _skip(text: str, i: int) -> int:
    while i < len(text):
        if text[i] in " \t\r\n\ufeff":
            i += 1
        elif text.startswith("//", i):
            end = _LINE_BREAK.search(text, i)
            i = len(text) if end is None else end.end()
        elif text.startswith("/*", i):
            end = text.find("*/", i + 2)
            if end < 0:
                raise ValueError("a comment is not closed")
            i = end + 2
        else:
            break
    return i


def _string_end(text: str, i: int) -> int:
    i += 1
    while text[i] != '"':
        if text[i] in "\r\n":
            raise ValueError("a string runs past the end of its line")
        i += 2 if text[i] == "\\" else 1
    return i + 1


def _members(text: str, i: int) -> tuple[dict[str, _Member], int]:
    """The members of the object opening at `i`, the last one of each key, and its closing brace."""
    members: dict[str, _Member] = {}
    i = _skip(text, i + 1)
    while text[i] != "}":
        if text[i] != '"':
            raise ValueError("expected a quoted key")
        key_end = _string_end(text, i)
        key = json.loads(text[i:key_end])
        colon = _skip(text, key_end)
        if text[colon] != ":":
            raise ValueError("expected a colon")
        value_start = _skip(text, colon + 1)
        value_end = _value_end(text, value_start)
        members[key] = _Member(i, value_start, value_end)
        i = _skip(text, value_end)
        if text[i] == ",":
            i = _skip(text, i + 1)
        elif text[i] != "}":
            raise ValueError("expected a comma")
    return members, i


def _value_end(text: str, i: int) -> int:
    if text[i] == '"':
        return _string_end(text, i)
    if text[i] == "{":
        return _members(text, i)[1] + 1
    if text[i] == "[":
        i = _skip(text, i + 1)
        while text[i] != "]":
            i = _skip(text, _value_end(text, i))
            if text[i] == ",":
                i = _skip(text, i + 1)
            elif text[i] != "]":
                raise ValueError("expected a comma")
        return i + 1
    match = _PRIMITIVE.match(text, i)
    if not match:
        raise ValueError(f"unexpected {text[i]!r}")
    return match.end()


def load_jsonc(text: str) -> object:
    """Read JSON that may hold comments and trailing commas, as agents' settings files do."""
    try:
        return json.loads(_plain(text))
    except IndexError as error:
        raise ValueError("the file ends early") from error
    except RecursionError as error:
        raise ValueError("the file nests too deeply") from error


def _plain(text: str) -> str:
    plain = []
    i = 0
    while i < len(text):
        nxt = _skip(text, i)
        if nxt > i:
            plain.append(" ")
            i = nxt
        elif text[i] == '"':
            end = _string_end(text, i)
            plain.append(text[i:end])
            i = end
        else:
            after = _skip(text, i + 1)
            if not (text[i] == "," and after < len(text) and text[after] in "}]"):
                plain.append(text[i])
            i += 1
    return "".join(plain)


def _same(a: object, b: object) -> bool:
    """Equal as JSON values, so `true` never matches `1` and `1` never matches `1.0`."""
    if type(a) is not type(b):
        return False
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(_same(a[key], b[key]) for key in a)
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(map(_same, a, b))
    return a == b


def _starts_line(text: str, i: int) -> bool:
    """Whether only blanks come before `i` on its line.

    Only LF counts: what is written after a bare CR stays on that line, where a reader that
    ends comments at LF alone still takes all of it as comment rather than as broken JSON.
    """
    return not text[text.rfind("\n", 0, i) + 1 : i].strip()


def _line_indent(text: str, i: int) -> str:
    start = text.rfind("\n", 0, i) + 1
    line = text[start:]
    return line[: len(line) - len(line.lstrip(" \t"))]


def _unit(indent: str, outer: str) -> str:
    """The file's own indentation step, read from a member and the line of its object."""
    if indent.startswith(outer) and len(indent) > len(outer):
        return indent[len(outer) :]
    return "\t" if "\t" in indent else "  "


def _render(value: object, indent: str, unit: str, newline: str) -> str:
    if not unit:
        return json.dumps(value, ensure_ascii=False)
    lines = json.dumps(value, indent=unit, ensure_ascii=False).split("\n")
    return newline.join([lines[0], *(indent + line for line in lines[1:])])


def _start_with_comments(text: str, opening: int, first: int) -> int:
    """The start of the line where the first member begins, counting the comments it owns.

    Comment lines written right above a member describe that member, so a new member must go
    above them rather than between them and it. A blank line ends the run, and a comment
    sharing the line of the opening brace stays with that line.
    """
    comments = []
    i = opening + 1
    while i < first:
        if text.startswith("//", i):
            end = _LINE_BREAK.search(text, i)
            comments.append((i, first if end is None else end.start()))
        elif text.startswith("/*", i):
            comments.append((i, text.index("*/", i + 2) + 2))
        else:
            i += 1
            continue
        i = comments[-1][1]
    start = below = first
    for comment, end in reversed(comments):
        if text.count("\n", end, below) > 1:
            break
        below = comment
        if _starts_line(text, comment):
            start = comment
    return text.rfind("\n", 0, start) + 1


def _insert(
    text: str, opening: int, members: dict[str, _Member], key: str, value: object, newline: str
) -> str:
    """Add `key` as the first member of the object opening at `opening`, so no comma moves."""
    outer = _line_indent(text, opening)
    first = _skip(text, opening + 1) if members else None
    if first is not None and _starts_line(text, first):
        indent = _line_indent(text, first)
        unit = _unit(indent, outer)
        member = f"{json.dumps(key)}: {_render(value, indent, unit, newline)}"
        at = _start_with_comments(text, opening, first)
        return f"{text[:at]}{indent}{member},{newline}{text[at:]}"
    unit = "\t" if "\t" in outer else "  "
    if first is not None:
        member = f"{json.dumps(key)}: {_render(value, '', '', newline)}"
        return f"{text[:first]}{member}, {text[first:]}"
    indent = outer + unit
    member = f"{json.dumps(key)}: {_render(value, indent, unit, newline)}"
    return f"{text[: opening + 1]}{newline}{indent}{member}{newline}{outer}{text[opening + 1 :]}"


def _nested(path: tuple[str, ...], inner: dict[str, object]) -> dict[str, object]:
    for key in reversed(path):
        inner = {key: inner}
    return inner


def set_json_entry(
    text: str, container: str | tuple[str, ...], name: str, value: object, *, force: bool
) -> str | Outcome:
    """Return the file with `name` set to `value` in `container`, editing only that entry.

    `container` is a key of the top-level object or a path of keys such as
    ("mcp", "servers"); objects missing along the path are added. A file that cannot be
    read or edited safely raises ValueError.
    """
    path = _path(container)
    if re.search("\r(?!\n)", text):
        # OpenCode's reader ends a comment there and Zed's does not, so no edit suits both.
        raise ValueError("the file has a line break that agents read differently; edit it by hand")
    if not text.strip():
        return json.dumps(_nested(path, {name: value}), indent=2, ensure_ascii=False) + "\n"
    try:
        return _set_json(text, path, name, value, force)
    except IndexError as error:
        raise ValueError("the file ends early") from error
    except RecursionError as error:
        raise ValueError("the file nests too deeply") from error


def _set_json(
    text: str, path: tuple[str, ...], name: str, value: object, force: bool
) -> str | Outcome:
    data = load_jsonc(text)
    if not isinstance(data, dict):
        raise ValueError("the file does not hold a JSON object")
    newline = _newline(text)
    opening = _skip(text, 0)
    if text[opening] != "{":
        raise ValueError("the file does not start with an object")
    for depth, key in enumerate(path):
        members, _ = _members(text, opening)
        box = members.get(key)
        if box is None:
            missing = _nested(path[depth + 1 :], {name: value})
            new = _insert(text, opening, members, key, missing, newline)
            return _checked(new, data, path, name, value)
        if text[box.value_start] != "{":
            raise ValueError(f'"{key}" is not an object')
        opening = box.value_start
    entries, _ = _members(text, opening)
    entry = entries.get(name)
    if entry is None:
        new = _insert(text, opening, entries, name, value, newline)
    elif _same(load_jsonc(text[entry.value_start : entry.value_end]), value):
        return UNCHANGED
    elif not force:
        return CONFLICT
    else:
        indent = _line_indent(text, entry.start)
        own_line = _starts_line(text, entry.start)
        unit = _unit(indent, _line_indent(text, opening)) if own_line else ""
        rendered = _render(value, indent, unit, newline)
        new = text[: entry.value_start] + rendered + text[entry.value_end :]
    return _checked(new, data, path, name, value)


def _checked(
    new: str, data: dict[str, object], path: tuple[str, ...], name: str, value: object
) -> str:
    """`new`, once it reads back as `data` with only the one entry set."""
    expected = dict(data)
    inner = expected
    for key in path:
        child = inner.get(key)
        copy: dict[str, object] = dict(child) if isinstance(child, dict) else {}
        inner[key] = copy
        inner = copy
    inner[name] = value
    if not _same(load_jsonc(new), expected):
        raise ValueError("the edit would change other settings")
    return new


# YAML readers break lines at some of these and refuse the others, so a file holding any of
# them cannot be edited line by line with certainty.
_UNPLACEABLE = re.compile(
    "\r(?!\n)|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029\ufeff\ufffe\uffff]"
)
_UNSAFE_IN_YAML = re.compile("[\x7f-\x9f\u2028\u2029\ufeff\ufffe\uffff]")
_DOCUMENT_MARKER = re.compile(r"(?:---|\.\.\.)(?:[ \t]|$)")
_BLOCK_HEADER = re.compile(r"[|>](?:([1-9])[+-]?|[+-]([1-9])?)?")
_ESCAPE = re.compile(
    r'\\(?:[0abt\tnvfre "/\\N_LP]|x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8})'
)
_COMMENT = re.compile(r"[ \t]#")
_INDICATORS = "&*!%@`,]}"


def _cannot(reason: str) -> ValueError:
    return ValueError(f"{reason}; edit it by hand")


class _Node(NamedTuple):
    """A line that starts a YAML node, read as far as placing one entry needs."""

    index: int
    indent: int
    dashes: tuple[int, ...]  # the columns of the list markers the line starts with
    column: int  # where the key, or the value alone, starts after them
    key: str | None  # the mapping key the line opens; None for a value alone or a key unread
    quoted: bool  # the line opens a mapping entry whose key is in quotes
    value: str  # the value on the line, without its comment
    kind: str  # "" when there is none, "plain" for unquoted text, "closed" for the rest
    comment: str
    colon: int  # just past the key's colon

    @property
    def keyed(self) -> bool:
        return self.key is not None or self.quoted


def _yaml_scalar(value: object) -> str:
    # JSON is flow-style YAML; escaping what YAML reads as a line break or refuses lets the
    # next run read the entry back.
    text = json.dumps(value, ensure_ascii=False)
    return _UNSAFE_IN_YAML.sub(lambda match: f"\\u{ord(match[0]):04x}", text)


def yaml_block(name: str, value: dict[str, object], indent: str) -> list[str]:
    """A mapping entry in block style whose values are JSON, which YAML reads as flow style."""
    return [f"{indent}{name}:", *(f"{indent}  {k}: {_yaml_scalar(v)}" for k, v in value.items())]


def set_yaml_entry(
    text: str,
    container: str | tuple[str, ...],
    name: str,
    value: dict[str, object],
    *,
    force: bool,
) -> str | Outcome:
    """Return the file with `container.name` set to `value`, editing only that entry.

    Only a plain block-style mapping is edited: top-level keys at the left edge, `container`
    written without quotes and either missing, `{}`, or a block mapping whose entries share
    one indentation. Any other file raises ValueError, so a person adds the entry by hand.
    """
    path = _path(container)
    if len(path) != 1:
        raise ValueError("a YAML entry can only be set under a top-level key")
    try:
        return _set_yaml(text, path[0], name, value, force)
    except IndexError as error:
        raise _cannot("the file ends early") from error


def _set_yaml(
    text: str, container: str, name: str, value: dict[str, object], force: bool
) -> str | Outcome:
    bom = "\ufeff" if text.startswith("\ufeff") else ""
    body = text[len(bom) :]
    if _UNPLACEABLE.search(body):
        raise _cannot("the file holds line breaks other than newlines, or control characters")
    newline = _newline(body)
    pieces = body.split("\n")
    lines = [piece.removesuffix("\r") for piece in pieces]
    nodes, open_text = _yaml_nodes(lines)
    if nodes and nodes[0].indent:
        raise _cannot("the settings do not start at the left edge")
    _check_structure(nodes)
    top = _mapping_entry(nodes, 0, container, "the top level")
    if top is None:
        if open_text and not body.endswith("\n"):
            raise _cannot("the file ends inside a block of text")
        added = newline.join([f"{container}:", *yaml_block(name, value, "  ")]) + newline
        return bom + body + (newline if body and not body.endswith("\n") else "") + added
    if top.quoted:
        raise _cannot(f"{container} is written in quotes")
    if top.value and not re.fullmatch(r"\{[ \t]*\}", top.value):
        raise _cannot(f"{container} is not a block mapping")
    end = next((n.index for n in nodes if n.index > top.index and not n.indent), len(lines))
    entries = [n for n in nodes if top.index < n.index < end]
    indent = entries[0].indent if entries else 2
    found = _mapping_entry(entries, indent, name, container)
    block = yaml_block(name, value, " " * indent)
    added = [line + newline[:-1] for line in block]
    if found is None:
        head = pieces[top.index]
        if top.value:
            kept = lines[top.index][: top.colon] + (f" {top.comment}" if top.comment else "")
            head = kept + head[len(lines[top.index]) :]
        new = [*pieces[: top.index], head, *added, *pieces[top.index + 1 :]]
    else:
        stop = _entry_end(lines, nodes, found, indent)
        if [line.rstrip() for line in lines[found.index : stop]] == block:
            return UNCHANGED
        if not force:
            return CONFLICT
        new = [*pieces[: found.index], *added, *pieces[stop:]]
    return bom + "\n".join(new)


def _mapping_entry(nodes: list[_Node], level: int, wanted: str, where: str) -> _Node | None:
    """The line at `level` whose key is `wanted`, once the lines there form one mapping.

    A list may sit at the indentation of the key that holds it, as YAML writers commonly
    emit it, but not under `wanted`, whose lines setup may replace.
    """
    found = None
    keys: set[str] = set()
    holder: str | None = None  # the key a list at this indentation belongs to
    for node in nodes:
        if node.indent != level:
            continue
        if node.dashes:
            if holder is None or holder == wanted:
                raise _cannot(f"{where} is not a plain mapping")
            continue
        if node.key is None:
            raise _cannot(f"{where} is not a plain mapping")
        if node.key in keys or node.key == "<<":
            raise _cannot(f"{where} repeats or merges a key")
        keys.add(node.key)
        found = node if node.key == wanted else found
        holder = node.key
    return found


def _check_structure(nodes: list[_Node]) -> None:
    """Refuse a line that does not carry on the block structure of the lines before it."""
    stack: list[tuple[int, bool]] = []  # the open collections: column, and whether a list
    slot: int | None = -1  # a node nested in the line before starts past this column
    plain: int | None = None  # plain text from the line before goes on past this column
    for node in nodes:
        alone = not node.keyed and not node.dashes
        if alone and plain is not None and node.indent > plain:
            continue
        marks = [*((column, True) for column in node.dashes)]
        if node.keyed:
            marks.append((node.column, False))
        for position, (column, is_list) in enumerate(marks):
            if position or (slot is not None and column > slot):
                stack.append((column, is_list))
            else:
                _carry_on(stack, column, is_list, slot == column)
        if alone and (slot is None or node.indent <= slot):
            raise _cannot("a line does not fit the indentation around it")
        owner = node.column if node.keyed else node.dashes[-1] if node.dashes else slot
        slot = None if node.kind else owner
        plain = owner if node.kind == "plain" else None


def _carry_on(stack: list[tuple[int, bool]], column: int, is_list: bool, may_list: bool) -> None:
    """Close the collections deeper than `column` and continue the one there.

    A list may sit at the column of the key that holds it; the next key there ends the list.
    """
    while stack and stack[-1][0] > column:
        stack.pop()
    if not stack or stack[-1][0] != column:
        raise _cannot("a line does not fit the indentation around it")
    if is_list and not stack[-1][1]:
        if not may_list:
            raise _cannot("a line does not fit the indentation around it")
        stack.append((column, True))
    elif not is_list and stack[-1][1]:
        stack.pop()
        if stack[-1:] != [(column, False)]:
            raise _cannot("a line does not fit the indentation around it")


def _entry_end(lines: list[str], nodes: list[_Node], found: _Node, indent: int) -> int:
    """Where an entry's lines end: before the next line, comments included, indented no deeper."""
    stop = next(
        (
            i
            for i in range(found.index + 1, len(lines))
            if lines[i].strip(" \t") and _indent(lines[i]) <= indent
        ),
        len(lines),
    )
    # Blank and comment lines after the last value introduce whatever follows.
    while stop > found.index + 1 and _trailing(lines[stop - 1]):
        stop -= 1
    later = next((n for n in nodes if n.index >= stop), None)
    if later is not None and later.indent > indent:
        raise _cannot(f"a comment splits the existing {found.key}")
    return stop


def _trailing(line: str) -> bool:
    text = line.strip(" \t")
    return not text or text.startswith("#")


def _indent(line: str) -> int:
    return len(line) - len(line.lstrip(" "))


def _yaml_nodes(lines: list[str]) -> tuple[list[_Node], bool]:
    """The lines that start nodes, and whether the file ends inside a block of text.

    Lines inside a block of text (after `|` or `>`) are its text, not nodes. Whatever this
    reading cannot place with certainty raises ValueError: tabs that indent, quoted or
    bracketed values that go on past their line, anchors, aliases, tags, complex keys and
    document markers.
    """
    nodes: list[_Node] = []
    owner: int | None = None  # a block of text holds the lines indented past this column
    depth: int | None = None  # the indentation of its text, once its first line shows it
    for index, line in enumerate(lines):
        spaces = _indent(line)
        blank = not line.strip(" \t")
        if line.startswith("\t"):
            raise _cannot("the file indents with tabs")
        if owner is not None:
            if blank:
                tab = line.find("\t")
                if tab >= 0 and (depth is None or tab < depth):
                    raise _cannot("the file indents with tabs")
                continue
            if spaces > owner and (depth is None or spaces >= depth):
                depth = spaces if depth is None else depth
                continue
            owner = depth = None
        if blank:
            if "\t" in line:
                raise _cannot("the file indents with tabs")
            continue
        if _DOCUMENT_MARKER.match(line):
            raise _cannot("the file marks YAML documents")
        if line[spaces] == "\t":
            raise _cannot("the file indents with tabs")
        node, block = _yaml_node(index, line, spaces)
        if node is not None:
            nodes.append(node)
        if block is not None:
            owner, depth = block
    return nodes, owner is not None


def _yaml_node(
    index: int, line: str, spaces: int
) -> tuple[_Node | None, tuple[int, int | None] | None]:
    """Read a line that starts at column `spaces`; the second value opens a block of text."""
    i = spaces
    dashes: list[int] = []
    while line[i : i + 1] == "-" and line[i + 1 : i + 2] in ("", " ", "\t"):
        dashes.append(i)
        i += 1
        while line[i : i + 1] == " ":
            i += 1
        if line[i : i + 1] == "\t":
            raise _cannot("the file indents with tabs")
    marks = tuple(dashes)
    if line[i : i + 1] in ("", "#"):
        empty = _Node(index, spaces, marks, i, None, False, "", "", line[i:], i)
        return (empty if marks else None), None
    char = line[i]
    block = None
    if char in "\"'":
        end = _quoted_end(line, i)
        colon = _blanks(line, end)
        if line[colon : colon + 1] == ":" and line[colon + 1 : colon + 2] in ("", " ", "\t"):
            return _keyed(index, line, spaces, marks, i, _unquote(line[i:end]), colon + 1)
    elif char in "[{":
        end = _flow_end(line, i)
    elif char in "|>" and marks:
        end, block = _block(line, i, marks[-1])
    elif char in _INDICATORS or char in "|>" or _indicator(line, i):
        raise _cannot("the file uses anchors, aliases, tags or complex keys")
    else:
        stop = _comment_start(line, i)
        colon = _separator(line, i, stop)
        if colon is not None:
            return _keyed(index, line, spaces, marks, i, line[i:colon].rstrip(" \t"), colon + 1)
        value = line[i:stop].rstrip(" \t")
        return _Node(index, spaces, marks, i, None, False, value, "plain", line[stop:], i), None
    comment = _comment(line, end)
    return _Node(index, spaces, marks, i, None, False, line[i:end], "closed", comment, i), block


def _keyed(
    index: int,
    line: str,
    spaces: int,
    marks: tuple[int, ...],
    column: int,
    key: str | None,
    colon: int,
) -> tuple[_Node, tuple[int, int | None] | None]:
    """A line that opens a mapping entry whose key starts at `column` and ends at `colon`."""
    quoted = line[column] in "\"'"
    i = _blanks(line, colon)
    if line[i : i + 1] in ("", "#"):
        return _Node(index, spaces, marks, column, key, quoted, "", "", line[i:], colon), None
    char = line[i]
    block = None
    if char in "\"'":
        end = _quoted_end(line, i)
    elif char in "[{":
        end = _flow_end(line, i)
    elif char in "|>":
        end, block = _block(line, i, column)
    elif char in _INDICATORS or _indicator(line, i):
        raise _cannot("the file uses anchors, aliases, tags or complex keys")
    else:
        stop = _comment_start(line, i)
        value = line[i:stop].rstrip(" \t")
        if _separator(value, 0, len(value)) is not None:
            raise _cannot("a value holds a colon followed by a space")
        node = _Node(index, spaces, marks, column, key, quoted, value, "plain", line[stop:], colon)
        return node, None
    comment = _comment(line, end)
    return _Node(
        index, spaces, marks, column, key, quoted, line[i:end], "closed", comment, colon
    ), block


def _indicator(line: str, i: int) -> bool:
    """Whether `?`, `:` or `-` at `i` is YAML syntax rather than the start of a word."""
    return line[i] in "?:-" and line[i + 1 : i + 2] in ("", " ", "\t")


def _blanks(line: str, i: int) -> int:
    while line[i : i + 1] in (" ", "\t"):
        i += 1
    return i


def _comment(line: str, end: int) -> str:
    """The comment after a value that ends at `end`; any other text there is refused."""
    i = _blanks(line, end)
    if i == len(line):
        return ""
    if line[i] == "#" and i > end:
        return line[i:]
    raise _cannot("text follows a quoted or bracketed value")


def _comment_start(line: str, i: int) -> int:
    """Where the comment after the plain text starting at `i` begins, or the line's end."""
    match = _COMMENT.search(line, i)
    return match.start() + 1 if match else len(line)


def _separator(line: str, i: int, stop: int) -> int | None:
    """The colon that ends a plain key: the first one followed by a blank or the end."""
    for k in range(i, stop):
        if line[k] == ":" and line[k + 1 : k + 2] in ("", " ", "\t"):
            return k
    return None


def _quoted_end(line: str, i: int) -> int:
    """Just past the quoted text opening at `i`, which has to close on the same line."""
    quote, j = line[i], i + 1
    while j < len(line):
        if quote == '"' and line[j] == "\\":
            j = _escape_end(line, j)
        elif line[j] != quote:
            j += 1
        elif quote == "'" and line[j + 1 : j + 2] == "'":
            j += 2
        else:
            return j + 1
    raise _cannot("a quoted value goes on past its line")


def _escape_end(line: str, j: int) -> int:
    """Just past the escape at `j` in double-quoted text.

    An escape YAML does not define, or one that names no character, already stops every
    reader of the file, so setup leaves the file to a person instead of reporting success.
    """
    if j + 1 == len(line):
        raise _cannot("a quoted value goes on past its line")
    escape = _ESCAPE.match(line, j)
    code = int(escape[0][2:], 16) if escape and escape[0][1] in "uU" else 0
    if escape is None or 0xD800 <= code <= 0xDFFF or code > 0x10FFFF:
        raise _cannot("quoted text holds an escape YAML does not define")
    return escape.end()


def _flow_end(line: str, i: int) -> int:
    """Just past the bracketed value opening at `i`, which has to close on the same line."""
    closing: list[str] = []
    j = i
    while j < len(line):
        char = line[j]
        if char in "[{":
            closing.append("]" if char == "[" else "}")
        elif char in "]}":
            if closing.pop() != char:
                raise _cannot("a bracketed value closes with the wrong bracket")
            if not closing:
                return j + 1
        elif char in "\"'" and line[i:j].rstrip(" \t")[-1:] in ("[", "{", ",", ":"):
            j = _quoted_end(line, j)
            continue
        elif char == "#" and line[j - 1] in " \t":
            break
        j += 1
    raise _cannot("a bracketed value goes on past its line")


def _block(line: str, i: int, owner: int) -> tuple[int, tuple[int, int | None]]:
    """Read the header of a block of text whose lines are indented past column `owner`."""
    header = _BLOCK_HEADER.match(line, i)
    if header is None:
        raise _cannot("a block of text has a header this reading does not know")
    _comment(line, header.end())
    step = header[1] or header[2]
    return header.end(), (owner, owner + int(step) if step else None)


def _unquote(raw: str) -> str | None:
    """The text of a quoted key, or None when it uses escapes this reading does not decode."""
    if raw[0] == "'":
        return raw[1:-1].replace("''", "'")
    if "\\" not in raw:
        return raw[1:-1]
    try:
        return json.loads(raw)
    except ValueError:
        return None


def write_atomically(path: Path, text: str, *, expected: str | None = None) -> None:
    """Preserve settings permissions and refuse a concurrent change to the expected text."""
    windows = _platform.windows()
    target = path.resolve() if path.is_symlink() else path
    target.parent.mkdir(parents=True, exist_ok=True)
    try:
        mode = target.stat().st_mode & 0o7777
        if windows and _platform.read_only(os.lstat(target)):
            raise PermissionError(
                errno.EACCES,
                "is read-only; clear its read-only attribute (attrib -r) and run kite setup again",
                str(target),
            )
    except FileNotFoundError:
        mode = 0o600
    handle, staged = tempfile.mkstemp(
        prefix=f".{target.name}.", suffix=".kite-staged", dir=target.parent
    )
    try:
        with open(handle, "w", encoding="utf-8", newline="") as file:
            file.write(text)
        if not windows:
            os.chmod(staged, mode)

        def check_expected() -> None:
            try:
                current: str | None = read_text(path)
            except UnicodeDecodeError:
                current = None
            if current != expected:
                raise ChangedMeanwhile("the file changed while setup was editing it")

        if expected is not None:
            absent = not os.path.lexists(target)
            if windows and not absent:
                # The agent can save in place between attempts without changing the file ID.
                replace_file(Path(staged), target, before_attempt=check_expected)
                return
            check_expected()
            if absent and _link_new(staged, target):
                return
        # No portable rename checks what it replaces, so a save landing after the read is lost.
        replace_file(Path(staged), target)
    finally:
        if windows:
            with suppress(OSError):
                remove_own_file(Path(staged))
        else:
            Path(staged).unlink(missing_ok=True)


def _link_new(staged: str, target: Path) -> bool:
    """Publish a new file without replacing a concurrent save where supported."""
    try:
        if _platform.windows():
            _platform.rename(Path(staged), target)
        else:
            os.link(staged, target)
    except FileExistsError as error:
        raise ChangedMeanwhile("the file changed while setup was editing it") from error
    except OSError:
        if _platform.windows():
            raise
        return False
    return True
