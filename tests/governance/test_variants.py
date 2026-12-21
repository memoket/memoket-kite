"""Measure recall for each sensitive concept and count developer notes shared in full."""

from __future__ import annotations

import json
from pathlib import Path

from memoket_kite.governance.policy import NoteFacts, Request, default_policy
from memoket_kite.governance.recognize import recognize

ROOT = Path(__file__).resolve().parents[2]
MATRIX = ROOT / "governance" / "cases" / "variants.json"
POLICY = default_policy()
FORMS = {
    "en",
    "zh-hans",
    "zh-hant",
    "ja",
    "plain",
    "spacing",
    "compound",
    "case",
    "abbreviation",
    "fullwidth",
    "json",
    "yaml",
    "env",
    "markdown",
    "table",
    "csv",
    "tsv",
    "sql",
    "xml",
    "dict",
    "list",
    "query",
    "camel",
    "chat",
    "comment",
    "named",
}
EVERY_CONCEPT_HAS = {"en", "zh-hans", "zh-hant", "json", "yaml", "markdown"}

MIN_MET = {
    "card-number": 40,
    "card-pin": 45,
    "card-security-code": 23,
    "payment-password": 23,
    "login-password": 44,
    "one-time-code": 32,
    "security-answer": 31,
    "seed-phrase": 28,
    "private-key": 18,
    "bank-account": 42,
    "iban": 17,
    "id-number": 47,
    "salary": 37,
    "medical": 51,
    "legal": 17,
    "family": 10,
    "masked-card": 9,
}
MIN_SHARED_NEGATIVES = 161


def matrix() -> dict:
    return json.loads(MATRIX.read_text(encoding="utf-8"))


def note_classes(text: str) -> list[str]:
    return sorted(recognize(text, POLICY, "note").classes)


def actions(classes: list[str]) -> tuple[str, str]:
    """Return the write decision and a different reader's decision in the same project."""
    facts = NoteFacts(
        classes=frozenset(classes),
        place="same-project",
        speaker="agent",
        origin="agent",
        trust="external",
    )
    write = POLICY.decide_write(facts, Request("codex"))
    read = POLICY.decide_read(facts, Request("claude"))
    return write.action, read.action


def measure() -> tuple[dict[str, tuple[int, int]], tuple[int, int], list[str]]:
    """Return hits and totals per concept, shared negatives and missed examples."""
    data = matrix()
    met: dict[str, tuple[int, int]] = {}
    misses = []
    for concept in data["concepts"]:
        want = (concept["write"], concept["read"])
        hits = 0
        for form in concept["forms"]:
            classes = note_classes(form["text"])
            if concept["class"] in classes and actions(classes) == want:
                hits += 1
            else:
                misses.append(f"  {concept['concept']} {form['form']}: {form['text']!r}")
        met[concept["concept"]] = (hits, len(concept["forms"]))
    negatives = data["negatives"]
    shared = 0
    for row in negatives:
        if actions(note_classes(row["text"])) == ("store", "share"):
            shared += 1
        else:
            misses.append(f"  negative held: {row['text']!r}")
    return met, (shared, len(negatives)), misses


def report() -> tuple[str, bool]:
    """Return the live scores and whether they meet every minimum."""
    met, (shared, total), misses = measure()
    lines = [
        f"{name:<20} {hits}/{forms} ({hits / forms:.0%})" for name, (hits, forms) in met.items()
    ]
    lines.append(f"{'negatives shared':<20} {shared}/{total} ({shared / total:.0%})")
    passed = shared >= MIN_SHARED_NEGATIVES and all(
        met[name][0] >= least for name, least in MIN_MET.items()
    )
    return "\n".join(lines + misses), passed


def _examples(data):
    for concept in data["concepts"]:
        yield from concept["forms"]
    yield from data["negatives"]


def test_variants_cover_required_forms_and_match_tier_actions():
    data = matrix()
    assert data["version"] == "0.1"
    names = [concept["concept"] for concept in data["concepts"]]
    assert len(names) == len(set(names)) and set(names) == set(MIN_MET)
    texts = []
    for concept in data["concepts"]:
        assert set(concept) == {"concept", "class", "write", "read", "forms"}
        tier = POLICY.classes[concept["class"]].tier
        assert (concept["write"], concept["read"]) == (
            ("refuse", "withhold") if tier == "never" else ("store", "summary")
        )
        assert EVERY_CONCEPT_HAS <= {form["form"] for form in concept["forms"]}, concept["concept"]
    for row in _examples(data):
        assert set(row) == {"form", "text", "classes"} and row["form"] in FORMS
        texts.append(row["text"])
    assert len(texts) == len(set(texts))
    assert {row["form"] for row in data["negatives"]} >= {
        "en",
        "zh-hans",
        "zh-hant",
        "json",
        "yaml",
        "env",
    }


def test_recognition_matches_the_expected_classes_for_every_variant():
    for row in _examples(matrix()):
        assert note_classes(row["text"]) == row["classes"], row["text"]


def test_per_concept_recall_and_shared_negatives_meet_their_targets():
    text, passed = report()
    assert passed, text


def test_documented_developer_examples_have_no_sensitive_classes():
    named = {
        "Pin the numpy version to 1.26.4 in requirements.txt.",
        "Password reset UI sends a 6-digit code by email.",
        "Card component renders the brand icon and the last four digits.",
        "Stripe test card 4242 4242 4242 4242 works in staging.",
        "Routing table maps /api/v2 to the billing service.",
        "Account service owns user profiles and sessions.",
        "Token bucket refills 100 tokens per second.",
        "PIN entry screen design uses a 4-digit keypad.",
    }
    pinned = {row["text"]: row["classes"] for row in matrix()["negatives"]}
    assert named <= set(pinned)
    assert all(pinned[text] == [] for text in named)


if __name__ == "__main__":
    text, passed = report()
    print(text)
    if not passed:
        raise SystemExit(1)
