"""Memory receipt records, validation and history coverage."""

from __future__ import annotations

import io
import json
import re
from collections import Counter
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from functools import lru_cache

from memoket_kite.agent.storage.notes.records import NAME

OPS = (
    "remember",
    "recall",
    "overview",
    "review",
    "forget",
    "move",
    "import",
    "migrate",
    "grant",
    "revoke",
    "request_access",
)
ACTIONS = ("share", "summary", "store", "existing")
_STAMP = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z")
# Note ids, agent names, rule ids and project ids all have this form.
_LISTS = ("forgot", "moved")
_COUNTS = ("withheld", "refused")
_FIELDS = {"at", "agent", "op", "project", "crossing", "notes", *_LISTS, *_COUNTS, "rules", "since"}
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
    withheld: int = 0
    refused: int = 0
    rules: Counter[str] = field(default_factory=Counter)
    classes: tuple[str, ...] = ()
    how: str | None = None
    grant: str | None = None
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
        if self.crossing:
            record["crossing"] = True
        if self.moved:
            record["moved"] = self.moved
        if self.op in ("grant", "revoke"):
            record.update(classes=list(self.classes), how=self.how, grant=self.grant)
        return record | {
            "notes": self.notes,
            "forgot": self.forgot,
            "withheld": self.withheld,
            "refused": self.refused,
            "rules": dict(sorted(self.rules.items())),
        }


def well_formed(record: object) -> bool:
    """Whether a record is a receipt: only receipt fields, each of its type and form.

    A receipt holds a time, names, ids, policy outcomes and counts. Readers skip any other
    record, and an import never copies one, so no other text reaches the logs that way.
    """
    if type(record) is not dict:
        return False
    op = record.get("op")
    if op not in OPS or not valid_stamp(record.get("at")):
        return False
    grant_event = op in ("grant", "revoke")
    allowed = _FIELDS | _GRANT_FIELDS if grant_event else _FIELDS
    if not allowed.issuperset(record):
        return False
    if grant_event:
        if record.get("how") not in ("once", "ask", "cli") or not valid_grant(
            record.get("agent"),
            record.get("project"),
            record.get("classes"),
            record.get("grant"),
            allow_empty=op == "grant" and record.get("how") == "once",
        ):
            return False
    if ("since" in record) != (op == "import") or (
        "since" in record and not valid_stamp(record["since"])
    ):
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
        and _name(note.get("id", "a"))
        and _name(note.get("rule", "a"))
    )


def _name(value: object) -> bool:
    return type(value) is str and _named(value)


@lru_cache(maxsize=4096)
def _named(value: str) -> bool:
    """Whether `value` has the form of an id or a name; receipts repeat a few of them often."""
    return NAME.fullmatch(value) is not None


def valid_stamp(value: object) -> bool:
    return type(value) is str and _STAMP.fullmatch(value) is not None


def valid_digest(value: object) -> bool:
    return isinstance(value, str) and _SHA256.fullmatch(value) is not None


def valid_count(value: object) -> bool:
    return type(value) is int and value >= 0


def parse_record(line: bytes) -> dict[str, object] | None:
    try:
        record = json.loads(line)
    except (ValueError, RecursionError):
        return None
    return record if well_formed(record) else None


def coverage(records: Iterable[object]) -> str | None:
    """How far back the use of a memory's notes is recorded, by its receipts, or None.

    That is the oldest receipt, unless an import brought the notes: then it is no earlier
    than how far back the receipts of the newest import reached.
    """
    dated = [record for record in records if well_formed(record)]
    if not dated:
        return None
    since = min(str(record["at"]) for record in dated)
    imports = [record for record in dated if record["op"] == "import"]
    if imports:
        since = max(since, str(max(imports, key=_at)["since"]))
    return since


def logs_coverage(logs: Sequence[bytes]) -> str | None:
    """`coverage` of the receipts in `logs`, as an export carries them."""
    return coverage(
        record
        for data in logs
        for line in io.BytesIO(data)
        if len(line) >= SHORTEST
        and line.endswith(b"\n")
        and (record := parse_record(line)) is not None
    )


def _at(record: dict) -> str:
    return str(record["at"])
