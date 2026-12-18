"""Memory receipt records, validation and history coverage."""

from __future__ import annotations

import io
import json
import os
import re
from collections import Counter
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from functools import lru_cache

from memoket_kite.agent.storage.dates import utc_stamp, valid_stamp
from memoket_kite.agent.storage.notes.records import (
    NAME,
    Note,
    valid_attached_name,
    valid_note_id,
)
from memoket_kite.errors import ConfigurationError

UNUSED_DAYS = 90
OPS = (
    "remember",
    "remember_conversation",
    "private",
    "recall",
    "query",
    "overview",
    "review",
    "forget",
    "move",
    "import",
    "migrate",
    "grant",
    "revoke",
    "request_access",
    "history",
    "extend",
    "prune",
    "attach",
    "detach",
)
ACTIONS = ("share", "summary", "store", "existing")
_LISTS = ("forgot", "moved", "superseded", "merged", "withdrawn", "extended")
_READS = ("recall", "overview", "history", "review", "query")
_COUNTS = ("private_sentences", "stopped", "withheld", "refused", "expired", "pruned", "deferred")
_FIELDS = {
    "at",
    "agent",
    "op",
    "project",
    "crossing",
    "notes",
    *_LISTS,
    *_COUNTS,
    "rules",
    "since",
    "run",
    "coverage",
    "attached",
}
_GRANT_FIELDS = {"grant", "classes", "how"}
_GRANT_ID = re.compile(r"g-[0-9a-f]{12}")
_CLASS = re.compile(r"[a-z][a-z0-9_-]{0,31}")
_NOTE_FIELDS = {"id", "action", "rule", "grant"}
# The shortest line a receipt can be: a time and the shortest operation, and its newline.
SHORTEST = len(json.dumps({"at": "0" * 20, "op": min(OPS, key=len)}, separators=(",", ":"))) + 1
_SHA256 = re.compile(r"[0-9a-f]{64}")


@dataclass
class Receipt:
    """One memory call, with ids and policy outcomes only."""

    op: str
    agent: str
    project: str | None
    crossing: bool = False
    notes: list[dict[str, str]] = field(default_factory=list)
    forgot: list[str] = field(default_factory=list)
    moved: list[str] = field(default_factory=list)
    superseded: list[str] = field(default_factory=list)
    merged: list[str] = field(default_factory=list)
    withdrawn: list[str] = field(default_factory=list)
    extended: list[str] = field(default_factory=list)
    private_sentences: int = 0
    expired: int = 0
    pruned: int = 0
    deferred: int = 0
    withheld: int = 0
    refused: int = 0
    stopped: int = 0
    rules: Counter[str] = field(default_factory=Counter)
    classes: tuple[str, ...] = ()
    how: str | None = None
    grant: str | None = None
    attached: str | None = None
    run: str | None = None
    rules_only: bool = False
    _grants: dict[str, str] = field(default_factory=dict, init=False, repr=False)

    def authorized(self, note_id: str, grant_id: str) -> None:
        """Associate a grant with a note without recording a disclosure yet."""
        self._grants[note_id] = grant_id

    def disclosed(self, note_id: str, action: str, rule: str, grant: str | None = None) -> None:
        note = {"id": note_id, "action": action, "rule": rule}
        if grant is None:
            grant = self._grants.get(note_id)
        if grant is not None:
            note["grant"] = grant
        self.notes.append(note)

    def decided(self, rule: str) -> None:
        self.rules[rule] += 1

    def as_record(self, at: str) -> dict[str, object]:
        record: dict[str, object] = {
            "at": at,
            "agent": self.agent,
            "op": self.op,
            "project": self.project,
        }
        if self.attached is not None:
            record["attached"] = self.attached
        if self.run is not None:
            record["run"] = self.run
        if self.crossing:
            record["crossing"] = True
        rules = dict(sorted(self.rules.items()))
        if self.rules_only:
            return record | {"notes": [], "rules": rules}
        for key in ("moved", "superseded", "merged", "withdrawn", "extended", "expired", "stopped"):
            if value := getattr(self, key):
                record[key] = value
        if self.private_sentences:
            record["private_sentences"] = self.private_sentences
        if self.op == "prune":
            record.update(pruned=self.pruned, deferred=self.deferred)
        if self.op in ("grant", "revoke"):
            record.update(classes=list(self.classes), how=self.how, grant=self.grant)
        return record | {
            "notes": self.notes,
            "forgot": self.forgot,
            "withheld": self.withheld,
            "refused": self.refused,
            "rules": rules,
        }


def is_aggregate_query(record: dict) -> bool:
    """Successful vocabulary and count queries contain only decision totals."""
    return (
        record.get("op") == "query"
        and record.get("notes") == []
        and "rules" in record
        and "withheld" not in record
        and "stopped" not in record
    )


def encode_record(record: dict) -> bytes:
    return (json.dumps(record, separators=(",", ":")) + "\n").encode("utf-8")


def well_formed(record: object) -> bool:
    """Accept only text-free receipt fields and valid policy outcomes."""
    if type(record) is not dict:
        return False
    op = record.get("op")
    if op not in OPS or not valid_stamp(record.get("at")):
        return False
    return _valid_fields(record) and _valid_operation(record, op)


def _valid_fields(record: dict) -> bool:
    if "coverage" in record and not valid_stamp(record["coverage"]):
        return False
    project, notes, rules = record.get("project"), record.get("notes", []), record.get("rules", {})
    lists = [record.get(key, []) for key in _LISTS]
    return (
        _name(record.get("agent", "a"))
        and (project is None or _name(project))
        and type(notes) is list
        and all(_disclosed(note) for note in notes)
        and all(type(values) is list and all(map(_name, values)) for values in lists)
        and type(rules) is dict
        and all(map(_name, rules))
        and all(map(valid_count, rules.values()))
        and all(valid_count(record.get(key, 0)) for key in _COUNTS)
        and type(record.get("crossing", False)) is bool
    )


def _valid_operation(record: dict, op: str) -> bool:
    if "private_sentences" in record and op not in ("remember_conversation", "private", "forget"):
        return False
    if "stopped" in record and not _valid_stop(record, op):
        return False
    if "run" in record and (
        (
            op not in ("prune", "attach", "detach", "remember_conversation", "forget")
            and not record.get("stopped")
        )
        or type(record["run"]) is not str
        or not re.fullmatch(r"[0-9a-f]{32}", record["run"])
    ):
        return False
    if ("since" in record) != (op == "import") or (
        "since" in record and not valid_stamp(record["since"])
    ):
        return False
    if op in ("grant", "revoke"):
        return (
            (_FIELDS | _GRANT_FIELDS).issuperset(record)
            and "attached" not in record
            and record.get("how") in ("once", "ask", "cli")
            and valid_grant(
                record.get("agent"),
                record.get("project"),
                record.get("classes"),
                record.get("grant"),
                allow_empty=op == "grant" and record.get("how") == "once",
            )
        )
    if not _FIELDS.issuperset(record):
        return False
    if op in ("attach", "detach"):
        return (
            valid_attached_name(record.get("attached"))
            and record.get("agent") == "user"
            and _name(record.get("project"))
        )
    if op == "remember_conversation" and "attached" in record:
        return valid_attached_name(record["attached"]) and _name(record.get("project"))
    return "attached" not in record


def _valid_stop(record: dict, op: str) -> bool:
    return (
        op in _READS
        and record["stopped"] == 1
        and not record.get("notes")
        and not record.get("rules")
        and not any(record.get(key) for key in _LISTS)
        and not any(record.get(key) for key in _COUNTS if key != "stopped")
    )


def valid_grant(
    agent: object, project: object, classes: object, grant: object, *, allow_empty: bool = False
) -> bool:
    """Validate the fields shared by a grant and its receipt."""
    return (
        _name(agent)
        and agent != "user"
        and _name(project)
        and _grant_id(grant)
        and type(classes) is list
        and (allow_empty or bool(classes))
        and all(type(name) is str and _CLASS.fullmatch(name) for name in classes)
        and len(set(classes)) == len(classes)
    )


def _grant_id(value: object) -> bool:
    return type(value) is str and _GRANT_ID.fullmatch(value) is not None


def _disclosed(note: object) -> bool:
    if type(note) is not dict or not _NOTE_FIELDS.issuperset(note):
        return False
    granted = note.get("rule") == "kite.read.granted"
    if granted or "grant" in note:
        if "id" not in note or not _grant_id(note.get("grant")):
            return False
        # A retry can use a grant to recognize a duplicate under its write rule.
        if note.get("action") != ("share" if granted else "existing"):
            return False
    return (
        note.get("action", "share") in ACTIONS
        and valid_note_id(note.get("id", "a"))
        and _name(note.get("rule", "a"))
    )


def _name(value: object) -> bool:
    return type(value) is str and _named(value)


@lru_cache(maxsize=4096)
def _named(value: str) -> bool:
    """Whether `value` has the form of an id or a name; receipts repeat a few of them often."""
    return NAME.fullmatch(value) is not None


def valid_digest(value: object) -> bool:
    return isinstance(value, str) and _SHA256.fullmatch(value) is not None


def valid_count(value: object) -> bool:
    return type(value) is int and value >= 0


def decode_line(line: bytes) -> object:
    try:
        return json.loads(line)
    except (ValueError, RecursionError):
        return None


def parse_record(line: bytes) -> dict[str, object] | None:
    record = decode_line(line)
    return record if well_formed(record) else None


class Records(list[dict[str, object]]):
    """Receipts from one generation, including reads before the last gap."""

    def __init__(self) -> None:
        super().__init__()
        self.continuous_from = 0
        self.problems: list[str] = []


def usage(records: Iterable[object]) -> tuple[dict[str, str], str | None]:
    """Last known disclosures and the start of continuous coverage."""
    used: dict[str, str] = {}
    floor = coverage(records, used=used)
    return used, floor


def coverage(records: Iterable[object], *, used: dict[str, str] | None = None) -> str | None:
    """A gap limits evidence of inactivity but does not undo known reads."""
    start = records.continuous_from if isinstance(records, Records) else 0
    oldest = None
    installed = ("", "")
    floor = ""
    for index, record in enumerate(records):
        if not well_formed(record):
            oldest = None
            continue
        at = record["at"]
        if not record.get("stopped") and record["op"] in ("recall", "history", "query"):
            # An anonymous disclosure counts in the CLI totals but cannot prove inactivity.
            anonymous = False
            for row in record.get("notes", ()):
                if "id" not in row:
                    anonymous = True
                elif used is not None and row.get("action", "share") in ("share", "summary"):
                    key = row["id"]
                    used[key] = max(used.get(key, ""), at)
            if anonymous:
                oldest = None
                continue
        if index < start:
            continue
        oldest = min(oldest or at, at)
        floor = max(floor, record.get("coverage", ""))
        if record["op"] == "import":
            installed = max(installed, (at, record["since"]))
    return max(oldest, installed[1], floor) if oldest else None


def logs_coverage(logs: Sequence[bytes]) -> str | None:
    """Coverage of an export in slot order, with empty bytes for a missing log."""

    def records() -> Iterable[object]:
        for data in logs:
            if not data:
                yield None
            for line in io.BytesIO(data):
                yield decode_line(line) if len(line) >= SHORTEST and line.endswith(b"\n") else None

    return coverage(records())


def unused_before(now: datetime, since: str | None) -> str | None:
    """Only flag inactivity when receipts cover the entire configured interval."""
    raw = os.environ.get("KITE_UNUSED_DAYS", str(UNUSED_DAYS))
    if not re.fullmatch(r"[0-9]{1,6}", raw) or not 1 <= int(raw) <= 365000:
        raise ConfigurationError("KITE_UNUSED_DAYS must be a whole number from 1 to 365000")
    before = utc_stamp(now - timedelta(days=int(raw)))
    return before if since is not None and since <= before else None


def unused(note: Note, used: dict[str, str], before: str | None) -> bool:
    return before is not None and note.at < before and used.get(note.id, "") < before
