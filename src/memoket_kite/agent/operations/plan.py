"""Filter, rank and count the rows visible under one caller's read policy."""

from __future__ import annotations

import re
from collections import Counter
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from heapq import nsmallest
from typing import TYPE_CHECKING, Any, Literal, get_args

from memoket_kite.agent.hosts.project import Project
from memoket_kite.agent.notes import (
    DEFAULT_LIMIT,
    MAX_LIMIT,
    MAX_QUERY,
    NOTE_KINDS,
    Deadline,
    NoteError,
)
from memoket_kite.agent.operations import recall
from memoket_kite.agent.storage.notes.records import MAX_TOPIC, is_attached_id
from memoket_kite.agent.storage.receipts import Receipt
from memoket_kite.core.algebra import _time_ok, tokenize
from memoket_kite.core.safe_regex import (
    MAX_PATTERN_LENGTH,
    MAX_PLAN_PATTERN_CHARACTERS,
    Matcher,
    UnsafePatternError,
    compile_pattern,
    plan_pattern_characters,
)
from memoket_kite.governance._jstext import utf16_length
from memoket_kite.research import InvalidQueryError, TimeRange

if TYPE_CHECKING:
    from memoket_kite.agent.attached_rows import AttachedMetadata

Select = Literal["notes", "count", "topics", "entities", "who", "units", "classes"]
Sort = Literal["relevance", "oldest", "newest"]
Row = dict[str, Any]
VALUE_LIMIT = 200
_METADATA_FIELDS = frozenset({"entities", "units", "who"})
_PLAN_FIELDS = {"select", "sort", "limit", "all_projects", "where"}

# Maximum list size and item length, shared with the MCP schema.
LIST_LIMITS = {
    "part": (17, 24),
    "kind": (len(NOTE_KINDS), max(map(len, NOTE_KINDS))),
    "classes": (20, 32),
    "by": (20, 64),
    "units": (20, 200),
    "time": (2, 10),
    "topics": (4, MAX_TOPIC),
    "entities": (20, 64),
    "who": (3, 64),
    "grep_all": (4, MAX_PATTERN_LENGTH),
}


@dataclass(frozen=True)
class Plan:
    select: Select
    sort: Sort
    limit: int
    all_projects: bool
    filters: dict[str, frozenset[str]]
    period: TimeRange | None
    patterns: tuple[Matcher, ...]
    words: str


def _pattern(name: str, value: str) -> Matcher:
    try:
        return compile_pattern(value)
    except UnsafePatternError as error:
        raise NoteError(f"plan.where.{name} is unsafe: {error.msg}") from None
    except re.error:
        raise NoteError(f"plan.where.{name} is not a valid pattern") from None


def _period(values: list[str]) -> TimeRange:
    if not values or not all(value and value.isascii() for value in values):
        raise NoteError("plan.where.time needs one period or two endpoints")
    try:
        return TimeRange(values[0], values[-1])
    except InvalidQueryError:
        raise NoteError("plan.where.time needs ordered YYYY, YYYY-MM or YYYY-MM-DD dates") from None


def _filters(where: dict[str, Any]) -> dict[str, frozenset[str]]:
    filters = {}
    for name, (size, length) in LIST_LIMITS.items():
        if name not in where:
            continue
        values = where[name]
        if (
            not isinstance(values, list)
            or len(values) > size
            or any(not isinstance(item, str) or len(item) > length for item in values)
        ):
            raise NoteError(
                f"plan.where.{name} accepts up to {size} strings of at most {length} characters"
            )
        if name not in ("time", "grep_all"):
            filters[name] = frozenset(values)
    if "kind" in filters and filters["kind"].difference(NOTE_KINDS):
        raise NoteError("plan.where.kind contains an invalid note kind")
    return filters


def validate(plan: object) -> Plan:
    """Reject unknown keys without putting any untrusted field name in an error."""
    if not isinstance(plan, dict) or plan.keys() - _PLAN_FIELDS:
        raise NoteError("plan must be an object with known fields")
    select = plan.get("select", "notes")
    sort = plan.get("sort", "relevance")
    limit = plan.get("limit", DEFAULT_LIMIT)
    crossing = plan.get("all_projects", False)
    if select not in get_args(Select):
        raise NoteError("plan.select is invalid")
    if sort not in get_args(Sort):
        raise NoteError("plan.sort is invalid")
    if type(limit) is not int or not 1 <= limit <= MAX_LIMIT:
        raise NoteError(f"plan.limit must be a whole number from 1 to {MAX_LIMIT}")
    if type(crossing) is not bool:
        raise NoteError("plan.all_projects must be a boolean")

    where = plan.get("where", {})
    if not isinstance(where, dict) or where.keys() - LIST_LIMITS.keys() - {"words", "grep"}:
        raise NoteError("plan.where must be an object with known fields")
    filters = _filters(where)
    period = _period(where["time"]) if "time" in where else None
    words = where.get("words", "")
    if not isinstance(words, str) or len(words) > MAX_QUERY or utf16_length(words) > MAX_QUERY:
        raise NoteError(f"plan.where.words needs text of at most {MAX_QUERY} UTF-16 units")
    grep = where.get("grep", "")
    if not isinstance(grep, str) or len(grep) > MAX_PATTERN_LENGTH:
        raise NoteError(f"plan.where.grep needs text of at most {MAX_PATTERN_LENGTH} characters")
    if plan_pattern_characters([plan]) > MAX_PLAN_PATTERN_CHARACTERS:
        raise NoteError(
            f"plan.where.grep and grep_all exceed {MAX_PLAN_PATTERN_CHARACTERS} characters"
        )
    patterns = [_pattern("grep", grep)] if "grep" in where else []
    patterns.extend(_pattern("grep_all", pattern) for pattern in where.get("grep_all", ()))
    return Plan(select, sort, limit, crossing, filters, period, tuple(patterns), words)


def _values(
    name: str, row: Row, labels: dict[str, list[str]], record: AttachedMetadata | None
) -> Sequence[str]:
    """Use the same visible vocabulary for matching and enumeration."""
    if name == "part":
        return (row["by"] if is_attached_id(row["id"]) else "notes",)
    if name in ("kind", "by"):
        return (row[name],)
    if name == "classes":
        return row.get("classes", labels.get(row["id"], ()))
    if row["action"] != "share":
        return ()
    if name == "topics":
        return row["topics"]
    if record is None:
        return ()
    if name == "entities":
        return record.entity_codes
    if name == "units":
        return (record.session,)
    if name == "who" and record.who:
        return (record.who,)
    return ()


def _matches(
    plan: Plan,
    row: Row,
    labels: dict[str, list[str]],
    record: AttachedMetadata | None,
    deadline: Deadline,
) -> bool:
    if plan.period:
        when = record.event_time if record and record.event_time else row["at"][:10]
        if not _time_ok(when, plan.period.start, plan.period.end):
            return False
    for name, wanted in plan.filters.items():
        if wanted.isdisjoint(_values(name, row, labels, record)):
            return False
    for pattern in plan.patterns:
        if row["action"] != "share":
            return False
        deadline.check()
        if pattern.search(row["text"]):
            continue
        deadline.check()
        if "source" not in row or not pattern.search(row["source"]):
            return False
    return True


def _list_values(
    select: str,
    rows: list[Row],
    labels: dict[str, list[str]],
    records: dict[str, AttachedMetadata],
    deadline: Deadline,
) -> dict[str, object]:
    counts: Counter[str] = Counter()
    dates: dict[str, set[str]] = {}
    for row in rows:
        deadline.check()
        record = records.get(row["id"])
        for value in set(_values(select, row, labels, record)):
            counts[value] += 1
            if record and select == "units":
                dates.setdefault(value, set()).add(record.session_date)
    max_length = LIST_LIMITS[select][1]
    filterable = (value for value in counts if len(value) <= max_length)
    top = nsmallest(VALUE_LIMIT, filterable, key=lambda value: (-counts[value], value))
    values = []
    for value in top:
        entry = {"value": value, "count": counts[value]}
        if value in dates:
            days = sorted(dates[value])
            if len(days) == 1:
                entry["date"] = days[0]
            else:
                entry["dates"] = days
        values.append(entry)
    payload = {}
    recall.budget(payload, "values", values, total=len(counts))
    return payload


def execute(
    plan: Plan,
    project: Project | None,
    receipt: Receipt,
    views: list[Row],
    labels: dict[str, list[str]],
    bag: Callable[[Row], Counter[str]],
    metadata: Callable[[str], AttachedMetadata | None],
    deadline: Deadline,
) -> dict[str, object]:
    rows = []
    records = {}
    list_metadata = plan.select in _METADATA_FIELDS
    needs_metadata = (
        list_metadata or plan.period is not None or not _METADATA_FIELDS.isdisjoint(plan.filters)
    )
    for row in views:
        deadline.check()
        record = None
        if needs_metadata and row["action"] == "share" and is_attached_id(row["id"]):
            record = metadata(row["id"])
        if _matches(plan, row, labels, record, deadline):
            rows.append(row)
            if list_metadata and record:
                records[row["id"]] = record

    if plan.words:
        ranked = recall.ranked(rows, frozenset(tokenize(plan.words)), bag, deadline)
        if plan.sort == "relevance":
            rows = ranked
        else:
            # Date ties use commit order, independent of relevance.
            matched = {row["id"] for row in ranked}
            rows = [row for row in rows if row["id"] in matched]

    if plan.select == "count":
        shared = sum(row["action"] == "share" for row in rows)
        return {"count": len(rows), "shared": shared, "summarized": len(rows) - shared}
    if plan.select != "notes":
        return _list_values(plan.select, rows, labels, records, deadline)
    if plan.sort != "relevance" or not plan.words:
        rows.sort(key=lambda row: row["at"])
        if plan.sort != "oldest":
            rows.reverse()
    return recall.answer(project, receipt, rows[: plan.limit], {"matched": len(rows)})
