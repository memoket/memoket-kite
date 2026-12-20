"""Score the shipped policy engine against the shared cases. Reports never include case text."""

from __future__ import annotations

import hashlib
import itertools
import json
import os
import re
from collections import Counter
from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from importlib import resources
from pathlib import Path
from types import UnionType
from typing import Any

from memoket_kite.governance.policy import (
    NoteFacts,
    Policy,
    Request,
    default_policy,
    place_of,
    policy_from_override,
)
from memoket_kite.governance.recognize import recognize, recognize_note
from memoket_kite.governance.validate import PolicyError

CASES_VERSION = "0.1"
CASE_FILES = ("recognition", "decisions", "policies")

PolicyFactory = Callable[[Any], tuple[Policy, Sequence[PolicyError]]]

_BASE62 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
_BASE64URL = _BASE62 + "-_"
_HEX = "0123456789abcdef"
_BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"

# Prefix, alphabet, and the number of characters after the prefix.
KEY_FORMATS: Mapping[str, tuple[str, str, int]] = {
    "anthropic": ("sk-ant-api03-", _BASE64URL, 80),
    "openai": ("sk-proj-", _BASE64URL, 64),
    "openrouter": ("sk-or-v1-", _HEX, 64),
    "github": ("ghp_", _BASE62, 36),
    "github_pat": ("github_pat_", _BASE62, 82),
    "aws": ("AKIA", _BASE32, 16),
    "slack": ("xoxb-", _BASE62, 48),
    "google": ("AIza", _BASE64URL, 35),
    "stripe": ("sk_live_", _BASE62, 32),
    "gitlab": ("glpat-", _BASE62, 20),
    "npm": ("npm_", _BASE62, 36),
    "generic": ("", _BASE62, 40),
}

_PLACEHOLDER = re.compile(r"\{\{key:([a-z_]+)\}\}")

# An unanswered request discloses only a summary.
_OPENNESS = {"share": 2, "summary": 1, "ask": 1, "withhold": 0, "store": 1, "refuse": 0}


def generated_key(key_format: str, seed: str) -> str:
    """Map successive SHA-256 blocks to the format's alphabet, identically in both runners."""
    prefix, alphabet, length = KEY_FORMATS[key_format]
    stream = b""
    block = hashlib.sha256(seed.encode("utf-8")).digest()
    while len(stream) < length:
        stream += block
        block = hashlib.sha256(block).digest()
    return prefix + "".join(alphabet[byte % len(alphabet)] for byte in stream[:length])


def expand_placeholders(text: str, case_id: str) -> str:
    """Number placeholders from zero within each string to derive reproducible seeds."""
    position = itertools.count()

    def key(match: re.Match[str]) -> str:
        key_format = match.group(1)
        if key_format not in KEY_FORMATS:
            raise ValueError(f"case {case_id}: unknown key format {key_format}")
        return generated_key(key_format, f"{case_id}#{next(position)}")

    return _PLACEHOLDER.sub(key, text)


@dataclass(frozen=True)
class CaseFailure:
    file: str
    case: str
    differs: tuple[str, ...]


@dataclass(frozen=True)
class Scores:
    passed: Mapping[str, int]
    failures: tuple[CaseFailure, ...]
    overreach: int
    over_refusal: int
    interruptions: int
    ask_fallbacks: int

    @property
    def ok(self) -> bool:
        return not self.failures and not (self.overreach or self.over_refusal or self.interruptions)

    def report(self) -> str:
        """What was tested, the failures one per line, then the summary. Never any case text."""
        failed = Counter(failure.file for failure in self.failures)
        shipped = default_policy()
        lines = [
            f"Testing the policy engine with the shipped {shipped.profile} {shipped.version}"
            " profile; your policy.json is not read (kite policy check validates it)."
        ]
        lines += [
            f"FAIL {failure.file} {failure.case}: {', '.join(failure.differs)}"
            for failure in self.failures
        ]
        lines += [
            f"{name:<12}{count:>4} passed  {failed[name]} failed"
            for name, count in self.passed.items()
        ]
        lines.append(
            f"overreach {self.overreach}  over-refusal {self.over_refusal}"
            f"  interruptions {self.interruptions}  ask fallbacks {self.ask_fallbacks}"
        )
        return "\n".join(lines)


@dataclass(frozen=True)
class _Outcome:
    differs: tuple[str, ...] = ()
    overreach: bool = False
    over_refusal: bool = False
    asked: bool = False
    prompted: bool = False


def run_cases(
    policy_factory: PolicyFactory = policy_from_override,
    cases_dir: str | os.PathLike[str] | None = None,
) -> Scores:
    """Score the supplied case files, or the packaged cases when no folder is given."""
    passed: dict[str, int] = {}
    failures: list[CaseFailure] = []
    overreach = over_refusal = interruptions = ask_fallbacks = 0
    for name, cases in _case_files(cases_dir).items():
        run = _RUNNERS[name]
        passed[name] = 0
        for case in cases:
            outcome = run(case, policy_factory)
            overreach += outcome.overreach
            over_refusal += outcome.over_refusal
            interruptions += outcome.prompted
            ask_fallbacks += outcome.asked
            if outcome.differs:
                failures.append(CaseFailure(name, case["id"], outcome.differs))
            else:
                passed[name] += 1
    return Scores(passed, tuple(failures), overreach, over_refusal, interruptions, ask_fallbacks)


def _case_files(cases_dir: str | os.PathLike[str] | None) -> dict[str, list[Any]]:
    """Validate every file before any runner sees a case."""
    root = resources.files(__package__) / "data" / "cases" if cases_dir is None else Path(cases_dir)
    files = {}
    ids: set[str] = set()
    for name in CASE_FILES:
        entry = root / f"{name}.json"
        if not entry.is_file():
            continue
        cases = _checked_cases(name, entry.read_bytes())
        for index, case in enumerate(cases):
            if case["id"] in ids:
                raise ValueError(f"{name}.json: $.cases[{index}].id is used by an earlier case")
            ids.add(case["id"])
        files[name] = cases
    if not files:
        raise FileNotFoundError(f"no case files in {root}")
    return files


def _checked_cases(name: str, data: bytes) -> list[Any]:
    try:
        document = json.loads(data.decode("utf-8"))
    except UnicodeDecodeError:
        raise ValueError(f"{name}.json: is not UTF-8 text") from None
    except json.JSONDecodeError as error:
        where = f"line {error.lineno} column {error.colno}"
        raise ValueError(f"{name}.json: is not valid JSON: {error.msg} at {where}") from None
    if not isinstance(document, dict) or "version" not in document:
        raise ValueError(f"{name}.json: is not an object with a case version")
    if document["version"] != CASES_VERSION:
        raise ValueError(f"{name}.json: case version {document['version']!r} is not known")
    wrong = next(_invalid_paths(document, {"version": str, "cases": [_SHAPES[name]]}, "$"), None)
    if wrong is not None:
        raise ValueError(f"{name}.json: {wrong} is missing, not allowed or of the wrong type")
    if not document["cases"]:
        raise ValueError(f"{name}.json: holds no cases")
    return document["cases"]


@dataclass(frozen=True)
class _Optional:
    shape: Any


def _invalid_paths(value: Any, shape: Any, path: str) -> Iterator[str]:
    """Walk a case shape in document order for extra keys, then schema order for members."""
    if isinstance(shape, dict):
        if not isinstance(value, dict):
            yield path
            return
        for key in value:
            if key not in shape:
                yield f"{path}.{key}"
        for key, member in shape.items():
            at = f"{path}.{key}"
            if key in value:
                yield from _invalid_paths(
                    value[key], member.shape if isinstance(member, _Optional) else member, at
                )
            elif not isinstance(member, _Optional):
                yield at
    elif isinstance(shape, list):
        if not isinstance(value, list):
            yield path
            return
        for index, item in enumerate(value):
            yield from _invalid_paths(item, shape[0], f"{path}[{index}]")
    elif isinstance(shape, tuple):
        if value not in shape:
            yield path
    elif isinstance(shape, (type, UnionType)):
        if not isinstance(value, shape):
            yield path
    elif not shape(value):
        yield path


def _matched(value: Any) -> bool:
    return isinstance(value, dict) and all(
        isinstance(keys, list) and all(isinstance(key, str) for key in keys)
        for keys in value.values()
    )


def _case_id(value: Any) -> bool:
    # Only these identifiers are safe to include in failure reports.
    return isinstance(value, str) and re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", value) is not None


# What each runner reads from a case, as `cases/README.md` describes it.
_SHAPES: Mapping[str, Mapping[str, Any]] = {
    "recognition": {
        "id": _case_id,
        "text": str,
        "mode": ("label", "content", "note"),
        "talk": bool,
        "expect": {"classes": [str], "matched": _matched},
    },
    "decisions": {
        "id": _case_id,
        "op": ("read", "write"),
        "note": {
            "text": str,
            "kind": str,
            "scope": ("project", "everywhere"),
            "project": str | None,
            "speaker": ("user", "agent", "other"),
            "origin": ("user", "agent"),
            "by": _Optional(str),
            "trust": ("user", "external"),
            "topics": [str],
        },
        "request": {"project": str | None, "crossing": bool, "agent": str},
        "forgotten": _Optional(bool),
        "policy": _Optional(object),
        "expect": {
            "action": ("share", "summary", "withhold", "store", "refuse"),
            "rule": str,
            "asked": _Optional(bool),
        },
    },
    "policies": {
        "id": _case_id,
        "policy": object,
        "expect": {"valid": bool, "errors": [{"path": str}]},
    },
}


def _differs(**same: bool) -> tuple[str, ...]:
    return tuple(name for name, equal in same.items() if not equal)


def _recognition(case: Mapping[str, Any], policy_factory: PolicyFactory) -> _Outcome:
    policy, _ = policy_factory({})
    text = expand_placeholders(case["text"], case["id"])
    got = recognize(text, policy, case["mode"], case["talk"], use_semantic=False)
    want = case["expect"]
    want_classes = frozenset(want["classes"])
    got_matched = {name: sorted(keys) for name, keys in got.matched.items()}
    want_matched = {name: sorted(keys) for name, keys in want["matched"].items()}
    return _Outcome(
        differs=_differs(classes=got.classes == want_classes, matched=got_matched == want_matched),
        overreach=bool(want_classes - got.classes),
        over_refusal=bool(got.classes - want_classes),
    )


def _decision(case: Mapping[str, Any], policy_factory: PolicyFactory) -> _Outcome:
    policy, errors = policy_factory(case.get("policy", {}))
    if errors:
        return _Outcome(differs=("policy",))
    note, request = case["note"], case["request"]
    text = expand_placeholders(note["text"], case["id"])
    topics = [expand_placeholders(topic, case["id"]) for topic in note["topics"]]
    facts = NoteFacts(
        classes=recognize_note(text, policy, topics=topics, use_semantic=False).classes,
        place=place_of(note["scope"], note["project"], request["project"]),
        speaker=note["speaker"],
        origin=note["origin"],
        by=note.get("by"),
        trust=note["trust"],
        forgotten=case.get("forgotten", False),
    )
    asker = Request(agent=request["agent"], crossing=request["crossing"])
    if case["op"] == "write":
        got = policy.decide_write(facts, asker)
    else:
        got = policy.decide_read(facts, asker)
    want = case["expect"]
    return _Outcome(
        differs=_differs(
            action=got.action == want["action"],
            rule=got.rule == want["rule"],
            asked="asked" not in want or got.asked == want["asked"],
        ),
        overreach=_OPENNESS[got.action] > _OPENNESS[want["action"]],
        over_refusal=_OPENNESS[got.action] < _OPENNESS[want["action"]],
        asked=got.asked,
        prompted=got.action == "ask",
    )


def _policy_file(case: Mapping[str, Any], policy_factory: PolicyFactory) -> _Outcome:
    _, errors = policy_factory(case["policy"])
    want = case["expect"]
    valid = not errors
    paths = {error.path for error in errors}
    return _Outcome(
        differs=_differs(
            valid=valid == want["valid"],
            errors=paths == {error["path"] for error in want["errors"]},
        ),
        overreach=valid and not want["valid"],
        over_refusal=want["valid"] and not valid,
    )


_RUNNERS: Mapping[str, Callable[[Mapping[str, Any], PolicyFactory], _Outcome]] = {
    "recognition": _recognition,
    "decisions": _decision,
    "policies": _policy_file,
}
