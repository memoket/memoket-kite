"""Optional local classification. This module has no network or policy decisions."""

from __future__ import annotations

import hashlib
import os
import re
from dataclasses import dataclass
from pathlib import Path
from threading import BoundedSemaphore, Lock
from time import monotonic
from typing import Any

MODEL_REVISION = "389b9f64be5aa4ae7a6bc6fe95ef20ce485ae5da"
MODEL_VERSION = f"potion-base-2M@{MODEL_REVISION}/kite-1"
MODEL_ENV = "KITE_SEMANTIC_MODEL"
_FILES = {
    "tokenizer.json": (683666, "e67e803f624fb4d67dea1c730d06e1067e1b14d830e2c2202569e3ef0f70bb50"),
    "model.safetensors": (
        7559256,
        "f95ffde02ad06f63ae38eb9d400038cd5ccaf8411ec3cb650c6025113f96cbb8",
    ),
}
CLASSES = frozenset({"health", "salary", "money", "identity", "legal", "family", "personal"})
_MAX_CHARS = 2_000
_MAX_TOKENS = 256
_INIT_SECONDS = 1.0
_INFERENCE_SECONDS = 0.035
_SENTENCES = re.compile(r"[.!?;](?=\s|$)|[\n\r\u2028\u2029]")
_ENGLISH_WORD = re.compile(r"[A-Za-z]{2,}")
_NON_LATIN = re.compile(r"[\u0370-\u052f\u0590-\u097f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]")
_THRESHOLD = 0.53
_WORK_MARGIN = 0.20
_REGULARIZATION = 0.15


@dataclass(frozen=True)
class SemanticResult:
    status: str = "disabled"
    labels: frozenset[str] = frozenset()
    version: str | None = None


class _InvalidModel(ValueError):
    """The local model does not match the supported release."""


class _InvalidOutput(ValueError):
    """The numeric classifier output is malformed."""


class _Model:
    def __init__(self, files: dict[str, bytes]) -> None:
        import numpy as np
        from safetensors.numpy import load
        from tokenizers import Tokenizer

        from memoket_kite.governance._semantic_examples import EXAMPLES

        self._np = np
        self._tokenizer = Tokenizer.from_str(files["tokenizer.json"].decode("utf-8"))
        self._tokenizer.enable_truncation(max_length=_MAX_TOKENS)
        self._embeddings = load(files["model.safetensors"])["embeddings"]
        self._unknown = self._tokenizer.token_to_id("[UNK]")
        if self._embeddings.shape != (29_528, 64) or self._embeddings.dtype != np.float32:
            raise _InvalidModel
        self.names = (*sorted(CLASSES), "work")
        training = [(name, text) for name, rows in EXAMPLES.items() for text in rows]
        self.references = np.stack([self.embed(text) for _, text in training])
        self.targets = np.array(
            [[name == label for label in self.names] for name, _ in training], dtype=np.float32
        )
        # Fit a small regularized multilabel head from fixed synthetic examples.
        x = np.column_stack((self.references, np.ones(len(training), dtype=np.float32)))
        self._weights = np.linalg.solve(
            np.einsum("ni,nj->ij", x, x) + _REGULARIZATION * np.eye(x.shape[1], dtype=np.float32),
            np.einsum("ni,nj->ij", x, self.targets),
        )
        self._embeddings.flags.writeable = False
        self._weights.flags.writeable = False

    def embed(self, text: str) -> Any:
        ids = self._tokenizer.encode(text, add_special_tokens=False).ids
        ids = [index for index in ids if index != self._unknown]
        if not ids:
            return self._np.zeros(64, dtype=self._np.float32)
        vector = self._embeddings[ids].mean(axis=0)
        return vector / max(float(self._np.linalg.norm(vector)), 1e-12)

    def scores(self, text: str) -> Any:
        vector = self.embed(text)
        return self._np.einsum("i,ij->j", vector, self._weights[:-1]) + self._weights[-1]

    def classify(self, text: str, deadline: float) -> frozenset[str]:
        labels: set[str] = set()
        # Score the full field and each sentence, so independent disclosures can each count.
        parts = _SENTENCES.split(text, maxsplit=15)
        for part in [text, *parts] if len(parts) > 1 else parts:
            if monotonic() >= deadline:
                raise TimeoutError
            if _NON_LATIN.search(part) or len(_ENGLISH_WORD.findall(part)) < 4:
                continue
            scores = self.scores(part)
            if scores.shape != (len(self.names),) or not self._np.isfinite(scores).all():
                raise _InvalidOutput
            threshold = max(_THRESHOLD, float(scores[-1]) + _WORK_MARGIN)
            labels.update(
                name for name, score in zip(self.names[:-1], scores[:-1]) if score >= threshold
            )
        return frozenset(labels)


def enabled() -> bool:
    return bool(os.environ.get(MODEL_ENV))


def _snapshot(path: Path) -> tuple[object, ...]:
    stamps: list[object] = [path]
    for filename in _FILES:
        file = path / filename
        stat = file.stat()
        if not file.is_file():
            raise _InvalidModel
        stamps.append((stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns))
    return tuple(stamps)


def _verified_files(path: Path) -> dict[str, bytes]:
    verified = {}
    for name, (size, digest) in _FILES.items():
        with (path / name).open("rb") as handle:
            data = handle.read(size + 1)
        if len(data) != size or hashlib.sha256(data).hexdigest() != digest:
            raise _InvalidModel
        verified[name] = data
    return verified


class _Runtime:
    """Keep one verified model per process and bound concurrent inference."""

    def __init__(self) -> None:
        self._lock = Lock()
        self._slots = BoundedSemaphore(2)
        self._key: tuple[object, ...] = ()
        self._cached: _Model | SemanticResult | None = None

    def model(self, path: Path) -> _Model | SemanticResult:
        if not self._lock.acquire(timeout=_INIT_SECONDS):
            return SemanticResult("timeout", version=MODEL_VERSION)
        try:
            return self._reload(path)
        finally:
            self._lock.release()

    def _reload(self, path: Path) -> _Model | SemanticResult:
        try:
            key = _snapshot(path)
        except FileNotFoundError:
            self._key, self._cached = (), None
            return SemanticResult("missing_model", version=MODEL_VERSION)
        if key != self._key or self._cached is None:
            try:
                model: _Model | SemanticResult = _Model(_verified_files(path))
            except ImportError:
                model = SemanticResult("unsupported", version=MODEL_VERSION)
            except _InvalidModel:
                model = SemanticResult("invalid_model", version=MODEL_VERSION)
            self._key, self._cached = key, model
        return self._cached

    def classify(self, path: Path, text: str) -> SemanticResult:
        try:
            started = monotonic()
            model = self.model(path)
            if isinstance(model, SemanticResult):
                return model
            if monotonic() - started >= _INIT_SECONDS:
                raise TimeoutError
            if len(text) > _MAX_CHARS:
                return SemanticResult("input_limit", version=MODEL_VERSION)
            deadline = monotonic() + _INFERENCE_SECONDS
            if not self._slots.acquire(timeout=_INFERENCE_SECONDS):
                raise TimeoutError
            try:
                labels = model.classify(text, deadline)
                if monotonic() >= deadline:
                    raise TimeoutError
            finally:
                self._slots.release()
            if type(labels) is not frozenset or not labels <= CLASSES:
                return SemanticResult("invalid_output", version=MODEL_VERSION)
            return SemanticResult("available", labels, MODEL_VERSION)
        except TimeoutError:
            return SemanticResult("timeout", version=MODEL_VERSION)
        except MemoryError:
            return SemanticResult("resource_limit", version=MODEL_VERSION)
        except _InvalidModel:
            return SemanticResult("invalid_model", version=MODEL_VERSION)
        except _InvalidOutput:
            return SemanticResult("invalid_output", version=MODEL_VERSION)
        except Exception:
            # Only a fixed status leaves this boundary. Runtime exception messages may include input.
            return SemanticResult("inference_failed", version=MODEL_VERSION)


_RUNTIME = _Runtime()


def classify(text: str) -> SemanticResult:
    configured = os.environ.get(MODEL_ENV)
    if not configured:
        return SemanticResult()
    try:
        path = Path(configured).expanduser()
    except (ValueError, RuntimeError):
        return SemanticResult("invalid_config", version=MODEL_VERSION)
    if not path.is_absolute():
        return SemanticResult("invalid_config", version=MODEL_VERSION)
    return _RUNTIME.classify(path, text)
