"""What a conversation carries to another provider: its keys, and the policy classes it touches."""

from __future__ import annotations

import json
import re
from collections import Counter
from collections.abc import Iterable
from dataclasses import dataclass

from memoket_kite.governance import Policy
from memoket_kite.governance.recognize import conversation_words
from memoket_kite.governance.secrets import assigned_values, find_secrets

MASK = "•" * 8
LABEL_LIMIT = 40


@dataclass(frozen=True)
class Masked:
    """A safe field and the positions of its replacements, for counts after clipping."""

    text: str
    marks: tuple[tuple[int, int, str, str], ...] = ()

    @property
    def secrets(self) -> dict[str, str]:
        return {value: label for _, _, value, label in self.marks}

    def clip(self, start: int = 0, end: int | None = None) -> Masked:
        left, right, _ = slice(start, end).indices(len(self.text))
        return Masked(
            self.text[left:right],
            tuple(
                (max(a, left) - left, min(b, right) - left, value, label)
                for a, b, value, label in self.marks
                if a < right and b > left
            ),
        )


class SecretMask:
    """Find values in complete source fields, then mask their occurrences in any field."""

    def __init__(self, fields: Iterable[str]) -> None:
        self.labels: dict[str, str] = {}
        self.replacements: dict[str, str] = {}
        for field in fields:
            for key in find_secrets(field):
                self.labels[key] = key[:4] + MASK
                self.replacements.setdefault(key, self.labels[key])
            for name, value in assigned_values(field, note=True):
                self.labels.setdefault(value, name[: LABEL_LIMIT - len(MASK) - 1] + "=" + MASK)
                self.replacements[value] = MASK
        # Choose the longest value at each position and never match inside a replacement.
        self.original = {value: value for value in self.labels}
        for value in self.labels:
            self.original.setdefault(json.dumps(value, ensure_ascii=False)[1:-1], value)
        values = sorted(self.original, key=len, reverse=True)
        self.pattern = re.compile("|".join(map(re.escape, values))) if values else None

    def mask(self, text: str) -> Masked:
        if self.pattern is None:
            return Masked(text)
        pieces, marks = [], []
        end = offset = 0
        for match in self.pattern.finditer(text):
            value = self.original[match[0]]
            replacement = self.replacements[value]
            pieces.extend((text[end : match.start()], replacement))
            offset += match.start() - end
            marks.append((offset, offset + len(replacement), value, self.labels[value]))
            end = match.end()
            offset += len(replacement)
        return Masked("".join(pieces) + text[end:], tuple(marks))

    def label(self, text: str, fallback: str) -> str:
        safe = self.mask(text).text.strip()
        # A host may have clipped the key before another label was joined to it.
        if any(len(value) > 4 and value[:5] in safe for value in self.labels):
            return fallback
        return safe or fallback


def mask_secrets(text: str) -> Masked:
    """Mask a standalone field with the same rules as a conversation."""
    return SecretMask([text]).mask(text)


class Crossing:
    """The summary a person sees before a conversation goes to `to`: same shape both ways."""

    def __init__(self, to: str, policy: Policy) -> None:
        self.to = to
        self.policy = policy
        self._secrets: dict[str, str] = {}
        self._classes: Counter[str] = Counter()
        self._terms: dict[tuple[str, str], None] = {}

    def add(self, *parts: Masked) -> None:
        """Count one message or turn: its distinct secrets, and once each class its words touch."""
        for part in parts:
            self._secrets.update(part.secrets)
        found = conversation_words(
            "\n".join(part.text for part in parts), self.policy, handoff=True
        )
        self._classes.update(found.matched.keys())
        for name, terms in found.matched.items():
            self._terms.update(dict.fromkeys((name, term) for term in terms))

    def summary(self, mask: SecretMask | None = None) -> dict[str, object]:
        """`{to, secrets, classes, items}`: counts, then one item per secret and per class word."""
        items = [{"class": "secret", "label": label} for label in self._secrets.values()]
        items += [{"class": name, "label": term} for name, term in self._terms]
        classes = self._classes
        if mask:
            classes = Counter()
            names = {
                name: name if mask.label(name, "") == name else "custom" for name in self._classes
            }
            for name, count in self._classes.items():
                classes[names[name]] += count
            for item in items:
                item["class"] = names.get(item["class"], item["class"])
                item["label"] = mask.label(item["label"], MASK)
        return {
            "to": self.to,
            "secrets": len(self._secrets),
            "classes": dict(sorted(classes.items())),
            "items": items,
        }


def describe(summary: dict) -> list[str]:
    """The summary as terminal lines; the labels of secrets are already masked."""
    labels: dict[str, list[str]] = {}
    for item in summary["items"]:
        labels.setdefault(item["class"], []).append(item["label"])
    lines = [f"Goes to {summary['to']} with this conversation:"]
    if summary["secrets"]:
        lines.append(f"  secrets ({summary['secrets']}): {', '.join(labels['secret'][:5])}")
    for name in summary["classes"]:
        lines.append(f"  {name}: {', '.join(labels.get(name, [])[:5])}")
    if len(lines) == 1:
        lines.append("  nothing sensitive found")
    return lines
