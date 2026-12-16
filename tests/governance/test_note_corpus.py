"""Measure missed personal classes and work notes held by the default policy."""

from __future__ import annotations

import json
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path

from memoket_kite.governance.policy import default_policy
from memoket_kite.governance.recognize import recognize

CORPUS = Path(__file__).parent / "fixtures" / "note-corpus.json"
POLICY = default_policy()
NOTE_CLASSES = tuple(
    name for name, found in POLICY.classes.items() if name != "secret" and not found.talk_only
)

MAX_HELD_WORK_NOTES = 233
MIN_FOUND = {
    "identity": 89,
    "health": 184,
    "salary": 93,
    "money": 95,
    "legal": 47,
    "family": 75,
}
WORK_SENTENCES = (
    " Keep it out of the API logs.",
    " Do not commit it to the repo.",
    " Never cache it on the server.",
    " See portal.example.ca.",
    "; reassign the PR queue.",
    " 不要写进接口日志。",
)


def notes() -> list[dict]:
    return json.loads(CORPUS.read_text(encoding="utf-8"))["notes"]


def note_classes(text: str) -> list[str]:
    return sorted(recognize(text, POLICY, "note").classes - {"secret"})


@dataclass(frozen=True)
class Measurement:
    work_notes: int
    held_work_notes: tuple[str, ...]
    labeled: dict[str, int]
    found: dict[str, int]
    missed: tuple[tuple[str, str], ...]
    extra: tuple[tuple[str, str], ...]

    def report(self) -> str:
        held = len(self.held_work_notes)
        held_rate = held / self.work_notes
        lines = [f"work notes given a class: {held}/{self.work_notes} ({held_rate:.1%})"]
        lines += [
            f"{name:<9} found in {self.found[name]}/{self.labeled[name]} personal notes"
            for name in self.labeled
        ]
        lines += [f"  held work note {note}" for note in self.held_work_notes]
        lines += [f"  missed {name} in {note}" for note, name in self.missed]
        lines += [f"  extra {name} in {note}" for note, name in self.extra]
        return "\n".join(lines)


def measure(corpus: Iterable[dict]) -> Measurement:
    """Count held work notes and correct, missed and extra classes on personal notes."""
    work = 0
    held = []
    labeled = dict.fromkeys(NOTE_CLASSES, 0)
    found = dict.fromkeys(NOTE_CLASSES, 0)
    missed, extra = [], []
    for note in corpus:
        got = set(note_classes(note["text"]))
        if not note["classes"]:
            work += 1
            if got:
                held.append(note["id"])
            continue
        for name in note["classes"]:
            labeled[name] += 1
            if name in got:
                found[name] += 1
            else:
                missed.append((note["id"], name))
        extra += [(note["id"], name) for name in sorted(got - set(note["classes"]))]
    return Measurement(work, tuple(held), labeled, found, tuple(missed), tuple(extra))


def test_corpus_has_unique_notes_valid_classes_and_multilingual_work_examples():
    corpus = notes()
    ids = [note["id"] for note in corpus]
    assert len(ids) == len(set(ids))
    assert len({note["text"] for note in corpus}) == len(corpus)
    for note in corpus:
        assert set(note) <= {"id", "lang", "text", "classes", "recognized"}, note["id"]
        assert note["lang"] in {"en", "zh", "mixed"}, note["id"]
        assert note["classes"] == sorted(set(note["classes"])), note["id"]
        assert set(note["classes"]) <= set(NOTE_CLASSES), note["id"]
        if "recognized" in note:
            assert note["recognized"] != note["classes"], note["id"]
    work = [note for note in corpus if not note["classes"]]
    assert len(work) >= 120 and len(corpus) - len(work) >= 80
    assert {note["lang"] for note in work} == {note["lang"] for note in corpus}
    assert {note["lang"] for note in corpus} == {"en", "zh", "mixed"}


def test_recognition_matches_the_corpus_including_known_differences():
    for note in notes():
        assert note_classes(note["text"]) == note.get("recognized", note["classes"]), note["id"]


def test_held_work_notes_and_personal_recall_meet_the_targets():
    measured = measure(notes())
    assert len(measured.held_work_notes) <= MAX_HELD_WORK_NOTES, measured.report()
    for name, least in MIN_FOUND.items():
        assert measured.found[name] >= least, measured.report()


def test_appending_a_work_sentence_preserves_personal_classes():
    for note in notes():
        if not note["classes"]:
            continue
        text = note["text"]
        found = set(note_classes(text))
        ended = text.rstrip().endswith(tuple(".!?;。！？；"))
        for sentence in WORK_SENTENCES:
            separator = "" if ended or sentence.startswith(";") else "."
            assert found <= set(note_classes(text + separator + sentence)), (note["id"], sentence)


def test_short_work_notes_stay_shared_despite_class_keywords():
    work = {
        "dev-en-tax-module",
        "dev-en-loan-calculator-endpoint",
        "dev-en-kids-mode",
        "dev-en-rent-gpu-box",
        "dev-en-irs-efile-schema",
        "dev-en-urgent-care-locator",
        "dev-en-hospital-sso",
        "dev-zh-api-contract-test",
        "dev-zh-kids-mode-switch",
        "dev-zh-loan-api-cents",
    }
    texts = {note["id"]: note["text"] for note in notes() if note["id"] in work}
    assert set(texts) == work
    assert {note: note_classes(text) for note, text in texts.items()} == dict.fromkeys(work, [])


if __name__ == "__main__":
    print(measure(notes()).report())
