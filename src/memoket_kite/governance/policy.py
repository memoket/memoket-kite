"""Merge the shipped profile with a validated override and evaluate its ordered rules."""

from __future__ import annotations

import errno
import functools
import hashlib
import json
import os
import stat
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field, replace
from importlib import resources
from pathlib import Path
from types import MappingProxyType
from typing import Any, BinaryIO

from memoket_kite.errors import ConfigurationError
from memoket_kite.governance.validate import (
    TIERS,
    PolicyError,
    check_override,
    check_profile,
    edited,
)


def strictest_tier(tiers: Iterable[str], default: str) -> str:
    """The strictest of `tiers` in the order `never`, `ask`, `task`, `open`; `default` if none."""
    return min(tiers, key=TIERS.index, default=default)


@dataclass(frozen=True)
class PolicyClass:
    """In notes, `context` applies to all tiers except `never`."""

    tier: str
    alert: bool = False
    talk_only: bool = False
    words: tuple[str, ...] = ()
    exceptions: tuple[str, ...] = ()
    context: tuple[str, ...] = ()


@dataclass(frozen=True)
class NoteCues:
    """Profile terms that help distinguish personal details from software references."""

    personal: tuple[str, ...] = ()
    possessive: tuple[str, ...] = ()
    software: tuple[str, ...] = ()
    exceptions: tuple[str, ...] = ()

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> NoteCues:
        return cls(
            personal=tuple(data.get("personal", ())),
            possessive=tuple(data.get("possessive", ())),
            software=tuple(data.get("software", ())),
            exceptions=tuple(data.get("except", ())),
        )

    def as_dict(self) -> dict[str, list[str]]:
        lists = {
            "personal": self.personal,
            "possessive": self.possessive,
            "software": self.software,
            "except": self.exceptions,
        }
        return {name: list(terms) for name, terms in lists.items() if terms}


@dataclass(frozen=True)
class Rule:
    """`if` these conditions hold, `then` this action. A list value means any of its values."""

    id: str
    then: str
    when: tuple[tuple[str, tuple[Any, ...]], ...] = ()

    def matches(self, facts: Mapping[str, frozenset[Any]]) -> bool:
        """Whether every condition holds for a note whose facts are `facts`."""
        return all(
            not facts.get(name, frozenset()).isdisjoint(values) for name, values in self.when
        )


@dataclass(frozen=True)
class NoteFacts:
    """A note's classes, project relationship and attribution, plus any forgotten-note match."""

    classes: frozenset[str]
    place: str
    speaker: str
    origin: str
    trust: str
    forgotten: bool = False
    by: str | None = None


@dataclass(frozen=True)
class Request:
    """The agent on the connection and whether it requested notes across projects."""

    agent: str
    crossing: bool = False


@dataclass(frozen=True)
class Decision:
    """The action and rule for one note. An ask rule delivers summary with asked=True."""

    action: str
    rule: str
    asked: bool = False
    decided_by: frozenset[str] = frozenset()


# The prefix distinguishes a repeat from a user-defined class named "forgotten".
FORGOTTEN = "#forgotten"


def place_of(scope: str, note_project: str | None, bound_project: str | None) -> str:
    """Where a note sits relative to the project the memory server is bound to."""
    if scope == "everywhere":
        return "everywhere"
    if note_project is not None and note_project == bound_project:
        return "same-project"
    return "other-project"


@dataclass(frozen=True)
class Policy:
    """A validated memory policy with class definitions and ordered read and write rules."""

    profile: str
    version: str
    classes: Mapping[str, PolicyClass]
    read_rules: tuple[Rule, ...]
    write_rules: tuple[Rule, ...]
    trusted: tuple[str, ...] = ()
    send_alert: str = "any"
    cues: NoteCues = NoteCues()
    # The declared version affects migration warnings only.
    declared_base: str | None = field(default=None, compare=False, repr=False)

    def tier_of(self, classes: Iterable[str], place: str) -> str:
        """The strictest tier of `classes`; with none, task for a project note, open otherwise."""
        loosest = "open" if place == "everywhere" else "task"
        return strictest_tier((self.classes[name].tier for name in classes), loosest)

    def decide_write(self, note: NoteFacts, request: Request) -> Decision:
        """Return the action and rule for storing this note."""
        tier = self.tier_of(note.classes, note.place)
        if tier == "never":
            return Decision("refuse", "kite.write.secret", decided_by=self._at_tier(note, tier))
        if note.forgotten and note.origin == "agent":
            return Decision("refuse", "kite.write.forgotten", decided_by=frozenset({FORGOTTEN}))
        facts = _facts(note, tier, request.agent) | {"forgotten": frozenset((note.forgotten,))}
        return self._first_match(self.write_rules, facts, note, tier)

    def decide_read(self, note: NoteFacts, request: Request) -> Decision:
        """Return the action and rule for disclosing this note to the requesting agent."""
        tier = self.tier_of(note.classes, note.place)
        if tier == "never":
            return Decision("withhold", "kite.read.never", decided_by=self._at_tier(note, tier))
        own = note.origin == "agent" and note.by == request.agent
        facts = _facts(note, tier, request.agent) | {
            "crossing": frozenset((request.crossing,)),
            "own": frozenset((own,)),
        }
        return self._first_match(self.read_rules, facts, note, tier)

    def _first_match(
        self,
        rules: tuple[Rule, ...],
        facts: Mapping[str, frozenset[Any]],
        note: NoteFacts,
        tier: str,
    ) -> Decision:
        for rule in rules:
            if not rule.matches(facts):
                continue
            if rule.then not in {"refuse", "summary", "withhold", "ask"}:
                return Decision(rule.then, rule.id)
            # Only conditions on the note itself can identify a deciding field.
            by: set[str] = set()
            for name, values in rule.when:
                if name == "class":
                    by.update(note.classes.intersection(values))
                elif name == "tier":
                    by.update(self._at_tier(note, tier))
                elif name == "forgotten" and note.forgotten:
                    by.add(FORGOTTEN)
            asked = rule.then == "ask"
            return Decision("summary" if asked else rule.then, rule.id, asked, frozenset(by))
        raise LookupError(
            "no rule matched: a profile's rule lists end with a rule without conditions"
        )

    def _at_tier(self, note: NoteFacts, tier: str) -> frozenset[str]:
        return frozenset(name for name in note.classes if self.classes[name].tier == tier)

    def as_dict(self) -> dict[str, Any]:
        """The merged policy in the shape of a profile, as `kite policy show` prints it."""
        classes: dict[str, Any] = {}
        for name, policy_class in self.classes.items():
            entry: dict[str, Any] = {"tier": policy_class.tier, "alert": policy_class.alert}
            if policy_class.talk_only:
                entry["talkOnly"] = True
            if name != "secret":
                entry["words"] = list(policy_class.words)
            if policy_class.context:
                entry["context"] = list(policy_class.context)
            if policy_class.exceptions:
                entry["except"] = list(policy_class.exceptions)
            classes[name] = entry
        shown: dict[str, Any] = {
            "profile": self.profile,
            "version": self.version,
            "classes": classes,
        }
        cues = self.cues.as_dict()
        if cues:
            shown["cues"] = cues
        shown["rules"] = {
            "read": [_rule_dict(rule) for rule in self.read_rules],
            "write": [_rule_dict(rule) for rule in self.write_rules],
        }
        shown["places"] = {"trusted": list(self.trusted)}
        shown["alerts"] = {"send": self.send_alert}
        return shown


def _facts(note: NoteFacts, tier: str, agent: str) -> dict[str, frozenset[Any]]:
    """Represent each fact as a set so a list condition matches any shared value."""
    return {
        "tier": frozenset((tier,)),
        "class": note.classes,
        "place": frozenset((note.place,)),
        "speaker": frozenset((note.speaker,)),
        "origin": frozenset((note.origin,)),
        "trust": frozenset((note.trust,)),
        "agent": frozenset((agent,)),
    }


def _rule(data: Mapping[str, Any]) -> Rule:
    when = tuple(
        (name, tuple(value) if isinstance(value, list) else (value,))
        for name, value in data.get("if", {}).items()
    )
    return Rule(id=data["id"], then=data["then"], when=when)


def _rule_dict(rule: Rule) -> dict[str, Any]:
    out: dict[str, Any] = {"id": rule.id}
    if rule.when:
        out["if"] = {
            name: values[0] if len(values) == 1 else list(values) for name, values in rule.when
        }
    out["then"] = rule.then
    return out


@functools.lru_cache(maxsize=1)
def default_policy() -> Policy:
    """The packaged `kite-default` profile, version 0.2."""
    data = json.loads(
        (resources.files(__package__) / "data" / "default-policy.json").read_text(encoding="utf-8")
    )
    errors = check_profile(data)
    if errors:
        raise RuntimeError(f"the packaged default policy is invalid: {errors[0]}")
    empty = Policy(
        profile=data["profile"], version=data["version"], classes={}, read_rules=(), write_rules=()
    )
    return _merge(empty, data)


def policy_from_override(data: Any) -> tuple[Policy, tuple[PolicyError, ...]]:
    """Apply the entire override, or return the default profile and all validation errors."""
    base = default_policy()
    errors = check_override(data, base.classes)
    if errors:
        return base, tuple(errors)
    return _merge(base, data), ()


def _merge(base: Policy, data: Mapping[str, Any]) -> Policy:
    """Build a profile from empty defaults, or apply a validated override to a profile."""
    classes = dict(base.classes)
    for name, change in data.get("classes", {}).items():
        previous = classes.get(name) or PolicyClass(tier=change["tier"])
        classes[name] = replace(
            previous,
            tier=change.get("tier", previous.tier),
            alert=change.get("alert", previous.alert),
            talk_only=change.get("talkOnly", previous.talk_only),
            words=edited(previous.words, change.get("words", ())),
            exceptions=edited(previous.exceptions, change.get("except", ())),
            context=edited(previous.context, change.get("context", ())),
        )
    rules = data.get("rules", {})
    return replace(
        base,
        declared_base=data.get("extends"),
        classes=MappingProxyType(classes),
        read_rules=tuple(_rule(rule) for rule in rules.get("read", ())) + base.read_rules,
        write_rules=tuple(_rule(rule) for rule in rules.get("write", ())) + base.write_rules,
        trusted=edited(base.trusted, data.get("places", {}).get("trusted", ())),
        send_alert=data.get("alerts", {}).get("send", base.send_alert),
        cues=NoteCues.from_dict(data["cues"]) if "cues" in data else base.cues,
    )


def kite_home(
    home: str | os.PathLike[str] | None = None, *, environ: Mapping[str, str] = os.environ
) -> Path:
    """`home`, else `$KITE_HOME`, else `~/.local/share/kite`.

    `$KITE_HOME` is absolute, `~` or starts with `~/`, as both Console plugins read it.
    """
    if home is not None:
        return Path(home).expanduser()
    configured = environ.get("KITE_HOME")
    if not configured:
        return Path.home() / ".local" / "share" / "kite"
    path = Path(configured)
    if configured == "~" or configured.startswith("~/"):
        path = path.expanduser()
    if not path.is_absolute():
        raise ConfigurationError(
            f"KITE_HOME is the relative path {configured!r}. Use an absolute path."
        )
    return path


def policy_path(home: str | os.PathLike[str] | None = None) -> Path:
    return kite_home(home) / "policy.json"


def load_policy(
    home: str | os.PathLike[str] | None = None,
) -> tuple[Policy, tuple[PolicyError, ...]]:
    """Return (policy, errors): the defaults when the override is missing or invalid."""
    return PolicySource(home).current()


class PolicySource:
    """Open the policy on each operation. Reuse its parse only if the open file still matches."""

    def __init__(self, home: str | os.PathLike[str] | None = None) -> None:
        self.path = policy_path(home)
        self._cached: tuple[tuple[int, ...], tuple[Policy, tuple[PolicyError, ...]]] | None = None

    def current(self) -> tuple[Policy, tuple[PolicyError, ...]]:
        cached, self._cached = self._cached, None
        try:
            file, status = _open_regular(self.path)
            with file:
                stamp = (
                    status.st_dev,
                    status.st_ino,
                    status.st_size,
                    status.st_mtime_ns,
                    status.st_ctime_ns,
                )
                if cached is None or cached[0] != stamp:
                    cached = (stamp, _parsed(file.read()))
        except OSError as error:
            # A dangling symlink is an unreadable override, not a request for defaults.
            if isinstance(error, FileNotFoundError):
                try:
                    self.path.lstat()
                except FileNotFoundError:
                    return default_policy(), ()
                except OSError:
                    pass
            reason = error.strerror or type(error).__name__
            return default_policy(), (PolicyError("$", f"cannot be read: {reason}"),)
        self._cached = cached
        return cached[1]


# Opening never waits (on a FIFO, say) and reads the bytes as they are on every system.
_OPEN_FLAGS = (
    os.O_RDONLY
    | getattr(os, "O_BINARY", 0)
    | getattr(os, "O_NONBLOCK", 0)
    | getattr(os, "O_CLOEXEC", 0)
)


def _open_regular(path: Path) -> tuple[BinaryIO, os.stat_result]:
    """`path` open for reading, with the status of what was opened; `OSError` unless a file."""
    descriptor = os.open(path, _OPEN_FLAGS)
    try:
        status = os.fstat(descriptor)
        if not stat.S_ISREG(status.st_mode):
            raise OSError(errno.EINVAL, "not a regular file")
        return open(descriptor, "rb"), status
    except BaseException:
        os.close(descriptor)
        raise


def _not_json(constant: str) -> None:
    raise ValueError(f"{constant} is not a JSON number")


def _integer(digits: str) -> int | float:
    """Use a JavaScript number for long inputs that can exceed Python's integer limit."""
    return int(digits) if len(digits) <= 4000 else float(digits)


def _parsed(data: bytes) -> tuple[Policy, tuple[PolicyError, ...]]:
    try:
        parsed = json.loads(data.decode("utf-8"), parse_constant=_not_json, parse_int=_integer)
    except UnicodeDecodeError:
        return default_policy(), (PolicyError("$", "is not UTF-8 text"),)
    except json.JSONDecodeError as error:
        where = f"line {error.lineno} column {error.colno}"
        return default_policy(), (PolicyError("$", f"is not valid JSON: {error.msg} at {where}"),)
    except ValueError as error:
        return default_policy(), (PolicyError("$", f"is not valid JSON: {error}"),)
    return policy_from_override(parsed)


def policy_fingerprint(policy: Policy) -> str:
    """The SHA-256 of the policy in effect, the same for equal rules wherever they are."""
    text = json.dumps(policy.as_dict(), sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def current_policy(home: str | os.PathLike[str] | None) -> tuple[str | None, Policy]:
    """Return the local policy and its fingerprint, omitted for invalid rules."""
    policy, errors = PolicySource(home).current()
    return (None if errors else policy_fingerprint(policy)), policy
