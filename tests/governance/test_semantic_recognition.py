"""Exercise rule coverage and the optional classifier without requiring a download."""

import hashlib
import itertools
import json
import os
import socket
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest

from memoket_kite.governance import recognize, semantic
from memoket_kite.governance.policy import default_policy
from memoket_kite.governance.recognize import recognize_note
from memoket_kite.governance.secrets import note_secret_spans

FIXTURE = Path(__file__).with_name("fixtures") / "indirect-recognition.json"
CASES = json.loads(FIXTURE.read_text(encoding="utf-8"))
RULE_MISSES = {"new-07", "new-11", "new-12", "new-17", "new-19", "new-20", "new-24"}


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["id"])
def test_indirect_examples_and_controls(case):
    policy = default_policy()
    found = recognize(case["text"], policy, "note", case.get("talk", False), use_semantic=False)
    expected = frozenset() if case["id"] in RULE_MISSES else frozenset(case["classes"])
    assert found.classes == expected


@pytest.mark.parametrize("phrase", ["four eight three one", "four 8 three 1"])
def test_spoken_secret_uses_the_original_span_including_non_ascii_offsets(phrase):
    text = f"🔒 Door code: {phrase}."
    [(start, end, kind)] = note_secret_spans(text)
    assert (text[start:end], kind) == (phrase, "pin")
    assert not note_secret_spans("Door code is one two three four digits long.")
    assert not note_secret_spans("Door code: one two three.")
    assert not note_secret_spans("The release pin is one two three four.")
    assert not note_secret_spans("Door code uses one two three four in a demo.")


@pytest.mark.parametrize(
    "text,talk",
    [
        ("My doctor adjusted my medication.", False),
        ("My salary changed and my passport expires soon.", False),
        ("Just between us, I'm thinking about leaving.", True),
        ("The office door code is four five six seven.", True),
        ("They deployed their fix earlier.", False),
    ],
)
def test_rule_classes_are_a_subset_of_the_final_classes(monkeypatch, text, talk):
    monkeypatch.setenv(semantic.MODEL_ENV, "/synthetic-model")
    policy = default_policy()
    rule_classes = recognize(text, policy, "note", talk, use_semantic=False).classes
    labels = sorted(semantic.CLASSES | {"secret", "unknown"})
    for count in range(len(labels) + 1):
        for proposed in itertools.combinations(labels, count):
            monkeypatch.setattr(
                semantic,
                "classify",
                lambda _: semantic.SemanticResult("available", frozenset(proposed)),
            )
            final = recognize(text, policy, "note", talk)
            assert rule_classes.issubset(final.classes)
            assert final.rule_classes == rule_classes
            assert "unknown" not in final.classes
            assert ("secret" in final.classes) == ("secret" in rule_classes)
            if not talk:
                assert "personal" not in final.classes


def test_class_applicability_respects_policy_tiers_exceptions_and_field_boundaries(monkeypatch):
    from memoket_kite.governance.policy import policy_from_override

    monkeypatch.setenv(semantic.MODEL_ENV, "/synthetic-model")
    monkeypatch.setattr(
        semantic,
        "classify",
        lambda _: semantic.SemanticResult("available", frozenset({"family", "money", "personal"})),
    )
    policy, errors = policy_from_override(
        {"classes": {"family": {"tier": "never"}, "money": {"except": ["spreadsheet demo"]}}}
    )
    assert not errors
    text = "This spreadsheet demo uses dummy values."
    assert not recognize_note(text, policy, topics=("synthetic",)).classes
    assert recognize(text, policy, "note", talk=True).classes == {"personal"}
    assert not recognize(text, policy, "label", talk=True).classes


def test_disabled_and_missing_model_report_rule_only_results(tmp_path, monkeypatch):
    text = "My doctor ordered a blood test."
    policy = default_policy()
    monkeypatch.delenv(semantic.MODEL_ENV, raising=False)
    found = recognize(text, policy, "note")
    assert (found.classes, found.semantic.status) == ({"health"}, "disabled")
    monkeypatch.setenv(semantic.MODEL_ENV, str(tmp_path))
    found = recognize(text, policy, "note")
    assert (found.classes, found.semantic.status) == ({"health"}, "missing_model")
    assert found.semantic.version == semantic.MODEL_VERSION


@pytest.mark.parametrize(
    "failure,status",
    [
        (TimeoutError(), "timeout"),
        (MemoryError(), "resource_limit"),
        (semantic._InvalidOutput(), "invalid_output"),
        (RuntimeError("private model input"), "inference_failed"),
        ({"secret"}, "invalid_output"),
        (frozenset({"secret"}), "invalid_output"),
    ],
)
def test_inference_failures_keep_existing_rules(monkeypatch, tmp_path, failure, status, capsys):
    def predict(text, deadline):
        if isinstance(failure, Exception):
            raise failure
        return failure

    monkeypatch.setenv(semantic.MODEL_ENV, str(tmp_path))
    monkeypatch.setattr(semantic._RUNTIME, "model", lambda _: SimpleNamespace(classify=predict))
    found = recognize("My doctor moved the visit.", default_policy(), "note")
    assert (found.classes, found.semantic.status) == ({"health"}, status)
    assert "private model input" not in repr(found.semantic)
    assert capsys.readouterr() == ("", "")


def test_runtime_loads_once_concurrently_and_revalidates_replaced_files(monkeypatch, tmp_path):
    runtime = semantic._Runtime()
    good = b"pinned"
    name = "model.safetensors"
    monkeypatch.setattr(semantic, "_FILES", {name: (len(good), hashlib.sha256(good).hexdigest())})
    model_file = tmp_path / name
    model_file.write_bytes(good)
    loads = []

    def rewrite(data):
        # Quick rewrites at the same size can share a modification time on Windows.
        before = model_file.stat()
        model_file.write_bytes(data)
        os.utime(model_file, ns=(before.st_atime_ns, before.st_mtime_ns + 10**9))

    def load(data):
        loads.append(data)
        return SimpleNamespace(classify=lambda text, deadline: frozenset({"money"}))

    monkeypatch.setattr(semantic, "_Model", load)
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(lambda _: runtime.classify(tmp_path, "example"), range(20)))
    assert all(result.labels == {"money"} for result in results)
    assert len(loads) == 1
    rewrite(b"edited")
    assert runtime.classify(tmp_path, "example").status == "invalid_model"
    rewrite(good)
    assert runtime.classify(tmp_path, "example").labels == {"money"}
    assert len(loads) == 2


def test_missing_runtime_dependencies_report_unsupported(monkeypatch, tmp_path):
    def unavailable(_):
        raise ImportError("optional runtime unavailable")

    monkeypatch.setattr(semantic, "_FILES", {})
    monkeypatch.setattr(semantic, "_Model", unavailable)
    result = semantic._Runtime().classify(tmp_path, "ordinary note text")
    assert result == semantic.SemanticResult("unsupported", version=semantic.MODEL_VERSION)


def test_optional_pinned_model_runs_offline_and_adds_multiple_labels(monkeypatch):
    directory = os.environ.get("KITE_TEST_SEMANTIC_MODEL")
    if not directory:
        pytest.skip("set KITE_TEST_SEMANTIC_MODEL to the explicitly provisioned model")

    def reject_network(*args, **kwargs):
        pytest.fail("local classification tried to open a network socket")

    monkeypatch.setattr(socket, "socket", reject_network)
    monkeypatch.setenv(semantic.MODEL_ENV, directory)
    monkeypatch.setattr(semantic, "_RUNTIME", semantic._Runtime())
    text = (
        "I can no longer cover the minimum due on what I borrowed. "
        "I have to prove I was born here before they will let me apply."
    )
    outcome = recognize(text, default_policy(), "note")
    assert outcome.semantic.status == "available"
    assert outcome.rule_classes == set()
    assert outcome.semantic.labels == {"identity", "money"}
    assert outcome.classes == {"identity", "money"}
    with ThreadPoolExecutor(max_workers=2) as pool:
        repeated = list(pool.map(lambda _: recognize(text, default_policy(), "note"), range(12)))
    assert repeated == [outcome] * 12


@pytest.mark.parametrize(
    "text,expected",
    [
        ("The deploy can wait until we get them to surgery.", {"health"}),
        ("Their colonoscopy results are in the API logs.", {"health"}),
        ("They renamed the surgery scheduling API.", set()),
        ("Their health check module uses a mock.", set()),
        ("Sam pulls   in $95k a year.", {"salary"}),
        ("The test job pulls in $95k a year of synthetic revenue.", set()),
    ],
)
def test_personal_pronouns_and_named_pay_in_mixed_technical_text(text, expected):
    assert recognize(text, default_policy(), "note", use_semantic=False).classes == expected
