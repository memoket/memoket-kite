"""Measure note recognition on local fixtures without external services (macOS/Linux)."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import platform
import re
import resource
import tempfile
import zlib
from collections import Counter
from contextlib import nullcontext
from pathlib import Path
from time import perf_counter
from unittest.mock import patch

from memoket_kite.agent import AgentMemory, Caller, NoteInput
from memoket_kite.agent.hosts.project import Project
from memoket_kite.governance import recognize
from memoket_kite.governance.policy import default_policy

FIXTURES = Path(__file__).resolve().parents[2] / "tests" / "governance" / "fixtures"


def _peak_mib() -> float:
    raw = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return round(raw / (2**20 if platform.system() == "Darwin" else 1024), 2)


def _timings(seconds: list[float]) -> dict[str, float]:
    ordered = sorted(seconds)
    return {
        f"p{percent}": round(ordered[math.ceil(len(ordered) * percent / 100) - 1] * 1000, 4)
        for percent in (50, 95, 99)
    }


def _metrics(rows: list[dict], *, count_secrets: bool = True) -> dict:
    hits = expected = extra = held_work = work = 0
    misses, extras = {}, {}
    by_class: dict[str, Counter] = {}
    policy = default_policy()
    for row in rows:
        want = frozenset(row["classes"])
        got = recognize(row["text"], policy, "note", row.get("talk", False)).classes
        if not count_secrets:
            got -= {"secret"}
        expected += len(want)
        hits += len(want & got)
        extra += len(got - want)
        work += not want
        held_work += not want and bool(got)
        if want - got:
            misses[row["id"]] = sorted(want - got)
        if got - want:
            extras[row["id"]] = sorted(got - want)
        for label in want | got:
            counts = by_class.setdefault(label, Counter())
            counts["expected"] += label in want
            counts["correct"] += label in (want & got)
            counts["extra"] += label in (got - want)
    return {
        "cases": len(rows),
        "hits": hits,
        "expected": expected,
        "extra": extra,
        "precision": round(hits / max(1, hits + extra), 4),
        "recall": round(hits / max(1, expected), 4),
        "work_notes_held": held_work,
        "work_notes": work,
        "by_class": by_class,
        "misses": misses,
        "extras": extras,
    }


def _candidate(mode: str):
    """Compare the shipped head with lexical ridge and nearest embedding examples."""
    started = perf_counter()
    import numpy as np

    from memoket_kite.governance import semantic
    from memoket_kite.governance._semantic_examples import EXAMPLES

    names = (*sorted(semantic.CLASSES), "work")
    training = [(name, text) for name, group in EXAMPLES.items() for text in group]
    target = np.array(
        [[name == label for label in names] for name, _ in training], dtype=np.float32
    )

    if mode == "lexical":
        dimensions = 256

        def embed(text):
            tokens = re.findall(r"[a-z]{2,}", text.lower())
            features = [*tokens, *(f"{a} {b}" for a, b in zip(tokens, tokens[1:]))]
            vector = np.zeros(dimensions, dtype=np.float32)
            for feature in features:
                vector[zlib.crc32(feature.encode()) % dimensions] += 1
            return vector / max(float(np.linalg.norm(vector)), 1e-12)

        x = np.column_stack(
            ([embed(text) for _, text in training], np.ones(len(training), dtype=np.float32))
        )
        weights = np.linalg.solve(
            np.einsum("ni,nj->ij", x, x) + 0.15 * np.eye(x.shape[1], dtype=np.float32),
            np.einsum("ni,nj->ij", x, target),
        )

        def scores(text):
            return np.einsum("i,ij->j", embed(text), weights[:-1]) + weights[-1]

        threshold, margin = 0.53, 0.20
    else:
        directory = Path(os.environ[semantic.MODEL_ENV]).expanduser()
        model = semantic._RUNTIME.model(directory)
        if isinstance(model, semantic.SemanticResult):
            raise RuntimeError(model.status)
        groups = [model.references[target[:, i].astype(bool)] for i in range(len(names))]

        def scores(text):
            vector = model.embed(text)
            return [float(np.einsum("ni,i->n", group, vector).max()) for group in groups]

        threshold, margin = 0.80, 0.05

    def predict(text):
        labels = set()
        pieces = semantic._SENTENCES.split(text, maxsplit=15)
        for part in [text, *pieces] if len(pieces) > 1 else pieces:
            if semantic._NON_LATIN.search(part) or len(semantic._ENGLISH_WORD.findall(part)) < 4:
                continue
            values = scores(part)
            cutoff = max(threshold, float(values[-1]) + margin)
            labels.update(name for name, value in zip(names[:-1], values[:-1]) if value >= cutoff)
        return semantic.SemanticResult("available", frozenset(labels), mode)

    return predict, (perf_counter() - started) * 1000


def _retrieval(rows: list[dict]) -> dict:
    with tempfile.TemporaryDirectory(prefix="kite-recognition-") as temporary:
        root = Path(temporary)
        path = root / "kite" / "memory" / "agents.sqlite3"
        project = Project(root)
        writer = AgentMemory(
            path, caller=Caller.agent("codex"), project=project, home=root / "kite"
        )
        reader = AgentMemory(
            path, caller=Caller.agent("claude-code"), project=project, home=root / "kite"
        )
        notes = [NoteInput(row["text"]) for row in rows if "secret" not in row["classes"]]
        for start in range(0, len(notes), 16):
            result = writer.remember(notes[start : start + 16])
            if result.get("refused"):
                raise RuntimeError("unexpected write refusal in the retrieval fixture")
        plan = {"select": "count"}
        started = perf_counter()
        first = reader.query(plan)
        cold = (perf_counter() - started) * 1000
        times = []
        for _ in range(31):
            started = perf_counter()
            result = reader.query(plan)
            times.append(perf_counter() - started)
            if result != first:
                raise RuntimeError("non-repeatable retrieval result")
        return {
            "notes": len(notes),
            "first_ms": round(cold, 4),
            "warm_ms": _timings(times),
            **first,
        }


def _evaluate(args: argparse.Namespace) -> dict:
    fixture = args.fixtures / "indirect-recognition.json"
    corpus = args.fixtures / "note-corpus.json"
    cases = json.loads(fixture.read_text(encoding="utf-8"))
    notes = json.loads(corpus.read_text(encoding="utf-8"))["notes"]
    predict = None
    cold = model_bytes = 0
    context = nullcontext()
    if args.mode == "rules":
        os.environ.pop("KITE_SEMANTIC_MODEL", None)
    else:
        from memoket_kite.governance import semantic

        if args.mode == "lexical":
            os.environ[semantic.MODEL_ENV] = "benchmark"
        elif not semantic.enabled():
            raise SystemExit("set KITE_SEMANTIC_MODEL to the provisioned model directory")
        if args.mode != "lexical":
            model_bytes = sum(size for size, _ in semantic._FILES.values())
        if args.mode == "semantic":
            predict = semantic.classify
            started = perf_counter()
            result = predict(cases[0]["text"])
            cold = (perf_counter() - started) * 1000
            if result.status != "available":
                raise RuntimeError(result.status)
        else:
            predict, cold = _candidate(args.mode)
            context = patch.object(semantic, "classify", predict)

    policy = default_policy()
    samples = [row["text"] for row in cases]
    times = []
    inference_times = []
    statuses: Counter = Counter()
    with context:
        for _ in range(args.repeats):
            for text in samples:
                started = perf_counter()
                recognize(text, policy, "note")
                times.append(perf_counter() - started)
                if predict is not None:
                    started = perf_counter()
                    result = predict(text)
                    inference_times.append(perf_counter() - started)
                    statuses[result.status] += 1
        report = {
            "mode": args.mode,
            "python": platform.python_version(),
            "platform": platform.platform(),
            "fixtures_sha256": hashlib.sha256(fixture.read_bytes()).hexdigest(),
            "corpus_sha256": hashlib.sha256(corpus.read_bytes()).hexdigest(),
            "cold_model_ms": round(cold, 4),
            "model_bytes": model_bytes,
            "warm_recognition_ms": _timings(times),
            "notes_per_second": round(len(times) / sum(times)),
            "classification_statuses": statuses,
            "published": _metrics([r for r in cases if r["id"].startswith("issue-")]),
            "supplemental": _metrics([r for r in cases if r["id"].startswith("new-")]),
            "controls": _metrics([r for r in cases if r["id"].startswith("control-")]),
            "corpus": _metrics(notes, count_secrets=False),
            "peak_recognition_mib": _peak_mib(),
        }
        if inference_times:
            report["warm_inference_ms"] = _timings(inference_times)
        if args.mode in {"rules", "semantic"}:
            report["retrieval"] = _retrieval(notes[-128:])
            report["peak_total_mib"] = _peak_mib()
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--mode", choices=("rules", "semantic", "lexical", "nearest"), default="rules"
    )
    parser.add_argument("--fixtures", type=Path, default=FIXTURES)
    parser.add_argument("--repeats", type=int, default=30)
    args = parser.parse_args()
    if args.repeats < 1:
        parser.error("--repeats must be positive")
    print(json.dumps(_evaluate(args), indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
