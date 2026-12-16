"""Validate the policy schema and its cross-references, reporting every error by JSON path."""

from __future__ import annotations

import json
import math
import re
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from memoket_kite.governance._jstext import SPACE_CHARS

if TYPE_CHECKING:
    from memoket_kite.governance.policy import PolicyClass

TIERS = ("never", "ask", "task", "open")
READ_ACTIONS = ("share", "summary", "ask", "withhold")
WRITE_ACTIONS = ("store", "refuse")
PLACES = ("same-project", "other-project", "everywhere")
SPEAKERS = ("user", "agent", "other")
ORIGINS = ("user", "agent")
TRUSTS = ("user", "external")
SEND_LEVELS = ("any", "private", "high")
EXTENDS = ("kite-default@0.2", "kite-default@0.1")

_PROFILE_NAME = re.compile(r"[a-z][a-z0-9-]{0,63}")
_CLASS_NAME = re.compile(r"[a-z][a-z0-9_-]{0,31}")
_RULE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
_TERM = re.compile(rf"[{SPACE_CHARS}]*(?!!)[^{SPACE_CHARS}]")
_TERM_EDIT = re.compile(rf"!?[{SPACE_CHARS}]*[^{SPACE_CHARS}!]")
_LABEL = r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?"
_HOST = re.compile(rf"{_LABEL}(?:\.{_LABEL})*|\*\.{_LABEL}(?:\.{_LABEL})+")
# JSON decoding combines valid pairs. Any remaining surrogate cannot round-trip as UTF-8.
_SURROGATE = re.compile("[\ud800-\udfff]")

# Both runtimes must be able to compile the resulting pattern.
TERM_LIMIT = 200
LIST_LIMIT = 1000

Check = Callable[[Any, str], None]


def _entry_key(entry: Any) -> str:
    """Match duplicate entries using JavaScript numbers and null for nonfinite values."""
    if isinstance(entry, int) and not isinstance(entry, bool) and abs(entry) > 2**53:
        try:
            entry = float(entry)
        except OverflowError:
            return "null"
    if isinstance(entry, float):
        if not math.isfinite(entry):
            return "null"
        if entry.is_integer():
            entry = int(entry)
    return json.dumps(entry, sort_keys=True)


@dataclass(frozen=True)
class PolicyError:
    """One problem in a policy file: where it is, as a JSON path from `$`, and what is wrong."""

    path: str
    message: str

    def __str__(self) -> str:
        return f"{self.path}: {self.message}"


def edited(entries: tuple[str, ...], edits: Iterable[str]) -> tuple[str, ...]:
    """Apply edits in order. Remove `!x` targets and append other entries once."""
    entries_by_name = dict.fromkeys(entries)
    for edit in edits:
        if edit.startswith("!"):
            entries_by_name.pop(edit[1:], None)
        else:
            entries_by_name[edit] = None
    return tuple(entries_by_name)


def check_override(data: Any, base_classes: Mapping[str, PolicyClass]) -> list[PolicyError]:
    return _Checker(base_classes, user=True).document(data)


def check_profile(data: Any) -> list[PolicyError]:
    return _Checker({}, user=False).document(data)


class _Checker:
    """Collects the errors of one file as its parts are checked."""

    def __init__(self, base_classes: Mapping[str, PolicyClass], *, user: bool) -> None:
        self.errors: list[PolicyError] = []
        self.base_classes = base_classes
        self.known_classes = set(base_classes)
        self.user = user
        self.rule_ids: set[str] = set()

    def document(self, data: Any) -> list[PolicyError]:
        # Rules may reference a class declared anywhere in this document.
        if isinstance(data, dict) and isinstance(data.get("classes"), dict):
            self.known_classes.update(data["classes"])
        fields = {
            "$schema": self.string,
            "classes": self.classes,
            "rules": self.rule_lists,
            "places": self.members({"trusted": self.hosts}),
            "alerts": self.members({"send": self.choice(SEND_LEVELS)}),
        }
        if self.user:
            fields["extends"] = self.choice(EXTENDS)
            self.object(data, "$", fields)
        else:
            fields["profile"] = self.text(_PROFILE_NAME.fullmatch, "must be a profile name")
            fields["version"] = self.exactly("0.2")
            fields["cues"] = self.cues
            self.object(
                data, "$", fields, ("profile", "version", "classes", "rules", "places", "alerts")
            )
        return self.errors

    def fail(self, path: str, message: str) -> None:
        self.errors.append(PolicyError(path, message))

    def object(
        self,
        value: Any,
        path: str,
        members: Mapping[str, Check],
        required: tuple[str, ...] = (),
        non_empty: bool = False,
    ) -> None:
        if not isinstance(value, dict):
            self.fail(path, "must be an object")
            return
        for key, item in value.items():
            check = members.get(key)
            if check is None:
                self.fail(f"{path}.{key}", "is not allowed here")
            else:
                check(item, f"{path}.{key}")
        missing = [key for key in required if key not in value]
        if missing:
            self.fail(path, "needs " + " and ".join(missing))
        if non_empty and not value:
            self.fail(path, "must not be empty")

    def members(self, members: Mapping[str, Check]) -> Check:
        required = () if self.user else tuple(members)
        return lambda value, path: self.object(value, path, members, required)

    def array(
        self, value: Any, path: str, item: Check, *, non_empty: bool = False, unique: bool = True
    ) -> None:
        if not isinstance(value, list):
            self.fail(path, "must be a list")
            return
        if non_empty and not value:
            self.fail(path, "must not be empty")
        if unique and len({_entry_key(entry) for entry in value}) != len(value):
            self.fail(path, "must not repeat an entry")
        for index, element in enumerate(value):
            item(element, f"{path}[{index}]")

    def one_or_more(self, item: Check) -> Check:
        """A condition value: one value, or a non-empty list of different values."""

        def check(value: Any, path: str) -> None:
            if isinstance(value, list):
                self.array(value, path, item, non_empty=True)
            else:
                item(value, path)

        return check

    def string(self, value: Any, path: str) -> None:
        if not isinstance(value, str):
            self.fail(path, "must be a string")
        elif _SURROGATE.search(value):
            self.fail(path, "must not hold an unpaired surrogate")

    def boolean(self, value: Any, path: str) -> None:
        if not isinstance(value, bool):
            self.fail(path, "must be true or false")

    def exactly(self, expected: str) -> Check:
        return self.text(lambda text: text == expected, f"must be {expected}")

    def choice(self, allowed: tuple[str, ...]) -> Check:
        return self.text(lambda text: text in allowed, "must be one of " + ", ".join(allowed))

    def text(self, accepts: Callable[[str], object], message: str) -> Check:
        def check(value: Any, path: str) -> None:
            if isinstance(value, str) and _SURROGATE.search(value):
                self.fail(path, "must not hold an unpaired surrogate")
            elif not isinstance(value, str) or not accepts(value):
                self.fail(path, message)

        return check

    def terms(self, inherited: tuple[str, ...] | None = None, *, non_empty: bool = False) -> Check:
        """A word list or edits to an inherited list. The limit applies after all edits."""
        regex = _TERM_EDIT if inherited is not None else _TERM
        message = (
            "must be a word, or ! and a word to remove"
            if inherited is not None
            else "must be a word that does not start with !"
        )

        word = self.text(regex.match, message)

        def item(value: Any, path: str) -> None:
            if (
                isinstance(value, str)
                and len(value.encode("utf-16-le", "surrogatepass")) > 2 * TERM_LIMIT
            ):
                self.fail(path, f"must be at most {TERM_LIMIT} UTF-16 code units")
            else:
                word(value, path)

        def check(value: Any, path: str) -> None:
            before = len(self.errors)
            self.array(value, path, item, non_empty=non_empty)
            if len(self.errors) != before:
                return
            terms = edited(inherited, value) if inherited is not None else value
            if len(terms) > LIST_LIMIT:
                self.fail(path, f"must hold at most {LIST_LIMIT} entries after merging")

        return check

    def hosts(self, value: Any, path: str) -> None:
        host = self.text(
            _HOST.fullmatch, "must be a host name, or *. and a domain of two labels or more"
        )
        self.array(value, path, host)

    def classes(self, value: Any, path: str) -> None:
        if not isinstance(value, dict):
            self.fail(path, "must be an object")
            return
        for name, entry in value.items():
            at = f"{path}.{name}"
            if not _CLASS_NAME.fullmatch(name):
                self.fail(
                    at,
                    "a class name starts with a lowercase letter and holds at most 32 lowercase"
                    " letters, digits, _ and -",
                )
            previous = self.base_classes.get(name)
            if name == "secret":
                fields = {"tier": self.exactly("never"), "alert": self.boolean}
                required = () if self.user else ("tier", "alert")
            else:
                fields = {
                    "tier": self.choice(TIERS),
                    "alert": self.boolean,
                    "talkOnly": self.boolean,
                    "words": self.terms(
                        previous.words if previous else None, non_empty=not previous
                    ),
                    "context": self.terms(previous.context if previous else None),
                    "except": self.terms(previous.exceptions if previous else None),
                }
                required = ("tier", "words") if self.user else ("tier", "alert", "words")
                if previous:
                    required = ()
            self.object(entry, at, fields, required, non_empty=not required)
        if not self.user and "secret" not in value:
            self.fail(path, "needs secret")

    def cues(self, value: Any, path: str) -> None:
        words = self.terms()
        names = ("personal", "possessive", "software", "except")
        self.object(value, path, dict.fromkeys(names, words))

    def rule_lists(self, value: Any, path: str) -> None:
        def rules(op: str) -> Check:
            return lambda value, path: self.array(
                value,
                path,
                lambda rule, at: self.rule(rule, at, op),
                non_empty=not self.user,
                unique=False,
            )

        required = () if self.user else ("read", "write")
        self.object(value, path, {"read": rules("read"), "write": rules("write")}, required)

    def rule(self, value: Any, path: str, op: str) -> None:
        reading = op == "read"
        conditions = {
            "tier": self.one_or_more(self.choice(TIERS)),
            "class": self.one_or_more(self.known_class),
            "place": self.one_or_more(self.choice(PLACES)),
            ("crossing" if reading else "forgotten"): self.boolean,
            "speaker": self.one_or_more(self.choice(SPEAKERS)),
            "origin": self.one_or_more(self.choice(ORIGINS)),
            "trust": self.one_or_more(self.choice(TRUSTS)),
            "agent": self.one_or_more(self.text(_RULE_ID.fullmatch, "must be an agent name")),
        }
        if reading:
            conditions["own"] = self.boolean
        actions = READ_ACTIONS if reading else WRITE_ACTIONS
        fields = {
            "id": self.rule_id,
            "if": lambda value, path: self.object(value, path, conditions, non_empty=True),
            "then": self.choice(actions),
        }
        self.object(value, path, fields, required=("id", "then"))
        closed = "withhold" if reading else "refuse"
        when = value.get("if") if isinstance(value, dict) else None
        if isinstance(when, dict) and "then" in value and value["then"] != closed:
            for name, forbidden in (("tier", "never"), ("class", "secret")):
                condition = when.get(name)
                if condition == forbidden or isinstance(condition, list) and forbidden in condition:
                    self.fail(
                        f"{path}.then", f"a rule that names never or secret may only {closed}"
                    )
                    break

    def rule_id(self, value: Any, path: str) -> None:
        if not isinstance(value, str):
            self.fail(path, "must be a string")
            return
        if not _RULE_ID.fullmatch(value):
            self.fail(
                path,
                "must start with a letter or digit and hold at most 64 letters, digits, ., _ and -",
            )
        if self.user and value.startswith("kite."):
            self.fail(path, "ids starting with kite. belong to the profile")
        if value in self.rule_ids:
            self.fail(path, "is the id of an earlier rule")
        self.rule_ids.add(value)

    def known_class(self, value: Any, path: str) -> None:
        if not isinstance(value, str) or not _CLASS_NAME.fullmatch(value):
            self.fail(path, "must be a class name")
        elif value not in self.known_classes:
            self.fail(path, "names a class that does not exist")
