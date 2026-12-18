"""Evaluator options, run identity, resumption and locking."""

import contextlib
import json
import os
import socket
from importlib import import_module

import pytest

from benchmarks.common import manifest


def test_longmemeval_main_records_provenance_before_answering(corpus, tmp_path, monkeypatch):
    from benchmarks.longmemeval import evaluate

    monkeypatch.setattr(evaluate, "RESULTS_ROOT", tmp_path)
    monkeypatch.setattr(evaluate, "select_indices", lambda data, count: [])
    result_dir = tmp_path / "longmemeval-unit"
    result_dir.mkdir()
    (result_dir / "failed.txt").write_text("stale failure\n")
    evaluate.main(["--n", "1", "--tag", "unit", "--workers", "1"])

    recorded = json.loads((result_dir / "manifest.json").read_text())
    assert recorded["binding"] == "benchmarks.longmemeval.profile"
    assert recorded["config"]["TOKEN_CAP"]
    assert recorded["config"]["POSTPROC_RULES"] == "premise,hedge"
    assert recorded["answerable_predicate"]
    assert recorded["prompt_sha"]["ANSWER_PROMPT"]
    assert recorded["answer_model"]
    assert not (result_dir / "failed.txt").exists()


def test_locomo_main_accepts_its_own_arguments(corpus, tmp_path, monkeypatch):
    from benchmarks.locomo import evaluate

    monkeypatch.setattr(evaluate, "RESULTS_ROOT", tmp_path)
    monkeypatch.setattr(evaluate, "evaluate_sample", lambda *a, **k: [])
    result_dir = tmp_path / "locomo-unit"
    result_dir.mkdir()
    (result_dir / "failed.txt").write_text("stale failure\n")
    evaluate.main(["--tag", "unit", "--workers", "1", "--samples", "0"])

    recorded = json.loads((result_dir / "manifest.json").read_text())
    assert recorded["binding"] == "benchmarks.locomo.profile"
    assert recorded["samples"] == [0]
    assert isinstance(recorded["config"]["DUAL_DATE"], bool)
    assert recorded["config"]["POSTPROC_RULES"] == ""
    assert not (result_dir / "failed.txt").exists()


@pytest.mark.parametrize(
    ("dataset", "selection"), [("locomo", ["--samples", "0"]), ("longmemeval", ["--n", "0"])]
)
def test_evaluators_copy_only_the_supplied_answer_fields(corpus, monkeypatch, dataset, selection):
    evaluate = import_module(f"benchmarks.{dataset}.evaluate")
    fields = {"answerable_by_construction": False, "answer_pre_postproc": "Basil", "postproc": []}
    answers = iter([{"answer": "Basil", **fields}, {"answer": "May"}, {"answer": "Unknown"}])
    monkeypatch.setattr(evaluate, "answer", lambda *args, **kwargs: next(answers))
    assert evaluate.main([*selection, "--workers", "1", "--tag", "unit"]) == 0
    (output,) = (corpus / f"{dataset}-unit").glob("results*.jsonl")
    first, *rest = map(json.loads, output.read_text(encoding="utf-8").splitlines())
    assert {key: first[key] for key in fields} == fields
    assert rest and all(fields.keys().isdisjoint(row) for row in rest)


def _reject_before_run(evaluate, run_root, monkeypatch, extra):
    monkeypatch.setattr(evaluate, "RESULTS_ROOT", run_root)
    with pytest.raises(SystemExit):
        evaluate.main(extra)
    assert not run_root.exists()


@pytest.mark.parametrize(
    "extra",
    [
        ["--workers", "0", "--samples", "0"],
        ["--workers", "1", "--samples", "-1"],
        ["--workers", "1", "--samples", "0", "0"],
        ["--workers", "1", "--samples", "999"],
        ["--workers", "1", "--samples", "0", "--tag", "../../../outside"],
    ],
)
def test_locomo_rejects_invalid_run_identity_before_creating_it(
    corpus, tmp_path, monkeypatch, extra
):
    from benchmarks.locomo import evaluate

    _reject_before_run(evaluate, tmp_path / "invalid-locomo-runs", monkeypatch, extra)


@pytest.mark.parametrize(
    "extra",
    [
        ["--workers", "0", "--n", "1"],
        ["--workers", "1", "--n", "-1"],
        ["--workers", "1", "--n", "1", "--tag", "../../../outside"],
    ],
)
def test_longmemeval_rejects_invalid_run_identity_before_creating_it(
    corpus, tmp_path, monkeypatch, extra
):
    from benchmarks.longmemeval import evaluate

    _reject_before_run(evaluate, tmp_path / "invalid-longmemeval-runs", monkeypatch, extra)


def test_longmemeval_build_clears_a_stale_failure_marker(tmp_path, monkeypatch):
    from benchmarks.longmemeval import build

    dataset = tmp_path / "dataset.json"
    dataset.write_text("[]", encoding="utf-8")
    output = tmp_path / "codebooks"
    output.mkdir()
    (output / "failed.txt").write_text("stale failure\n", encoding="utf-8")
    monkeypatch.setattr(build, "DATASET", dataset)
    monkeypatch.setattr(build, "OUTPUT_DIR", output)

    assert build.main(["--n", "0", "--workers", "1"]) == 0
    assert not (output / "failed.txt").exists()


def test_resuming_into_a_differently_configured_directory_is_refused(tmp_path):
    from benchmarks.longmemeval import profile

    result_dir = tmp_path / "run"
    result_dir.mkdir()
    manifest.write(result_dir, profile, model="gpt-4.1-mini")
    stored = json.loads((result_dir / "manifest.json").read_text())
    stored["config"]["TOKEN_CAP"] = 1
    (result_dir / "manifest.json").write_text(json.dumps(stored))

    with pytest.raises(SystemExit, match="different"):
        manifest.write(result_dir, profile, resuming=True, model="gpt-4.1-mini")
    manifest.write(result_dir, profile, model="gpt-4.1-mini")
    manifest.write(result_dir, profile, resuming=True, model="gpt-4.1-mini")


def test_resume_refuses_when_the_model_or_environment_changed(tmp_path, monkeypatch):
    """Run identity includes the model, selection and environment overrides."""
    from benchmarks.longmemeval import profile

    result_dir = tmp_path / "run"
    result_dir.mkdir()
    manifest.write(result_dir, profile, model="gpt-4.1-mini", answer_model="gpt-4.1-mini", n=500)

    for changed in ({"model": "gpt-4.1"}, {"answer_model": "gpt-4.1"}, {"n": 30}):
        kwargs = {"model": "gpt-4.1-mini", "answer_model": "gpt-4.1-mini", "n": 500, **changed}
        with pytest.raises(SystemExit, match="changed since"):
            manifest.write(result_dir, profile, resuming=True, **kwargs)

    monkeypatch.setenv("KITE_POSTPROC", "hedge")
    with pytest.raises(SystemExit, match="env_overrides"):
        manifest.write(
            result_dir,
            profile,
            resuming=True,
            model="gpt-4.1-mini",
            answer_model="gpt-4.1-mini",
            n=500,
        )
    assert json.loads((result_dir / "manifest.json").read_text())["model"] == "gpt-4.1-mini"


def test_resume_refuses_results_that_have_no_manifest(tmp_path):
    from benchmarks.longmemeval import profile

    result_dir = tmp_path / "run"
    result_dir.mkdir()
    with pytest.raises(SystemExit, match="no manifest"):
        manifest.write(result_dir, profile, resuming=True, model="gpt-4.1-mini")


def test_locomo_refuses_a_colliding_tag_without_touching_provenance(corpus, tmp_path, monkeypatch):
    from benchmarks.locomo import evaluate

    monkeypatch.setattr(evaluate, "RESULTS_ROOT", tmp_path)
    monkeypatch.setattr(evaluate, "evaluate_sample", lambda *a, **k: [])
    evaluate.main(["--tag", "unit", "--workers", "1", "--samples", "0"])

    result_dir = tmp_path / "locomo-unit"
    sample_id = evaluate._load_dataset()[0]["sample_id"]
    (result_dir / f"results_{sample_id}.jsonl").write_text("")
    (result_dir / "manifest.json").write_text('{"sentinel": "original"}')

    with pytest.raises(SystemExit, match="output exists"):
        evaluate.main(["--tag", "unit", "--workers", "1", "--samples", "0"])
    assert json.loads((result_dir / "manifest.json").read_text()) == {"sentinel": "original"}


@pytest.mark.parametrize("dataset", ["longmemeval", "locomo"])
def test_an_unknown_postproc_rule_fails_before_any_question_is_answered(
    tmp_path, monkeypatch, dataset
):
    evaluate = import_module(f"benchmarks.{dataset}.evaluate")

    monkeypatch.setattr(evaluate, "RESULTS_ROOT", tmp_path)
    monkeypatch.setenv("KITE_POSTPROC", "premise,hedeg")

    def explode(*args, **kwargs):
        raise AssertionError("a question was answered despite an unknown rule")

    if dataset == "longmemeval":
        monkeypatch.setattr(evaluate, "select_indices", explode)
        selection = ["--n", "1"]
    else:
        monkeypatch.setattr(evaluate, "_load_dataset", explode)
        selection = ["--samples", "0"]
    with pytest.raises(ValueError, match="hedeg"):
        evaluate.main([*selection, "--tag", "unit-fail", "--workers", "1"])
    assert not (tmp_path / f"{dataset}-unit-fail").exists()


def test_the_question_sampler_returns_the_size_it_was_asked_for():
    from benchmarks.longmemeval.build import select_indices

    data = [
        {"question_id": f"q{i}{'_abs' if i % 9 == 0 else ''}", "question_type": f"t{i % 6}"}
        for i in range(500)
    ]
    for count in (1, 50, 100, 470):
        chosen = select_indices(data, count)
        assert len(chosen) == len(set(chosen)) == count
    assert len(select_indices(data, 0)) == 500  # documented all-questions sentinel
    assert len(select_indices(data, 500)) == 500
    with pytest.raises(ValueError):
        select_indices(data, -1)


def test_a_truncated_tail_is_repaired_so_the_next_append_survives(tmp_path):
    """The evaluator appends new rows to the same file on resume."""
    from benchmarks.common.resume import completed_rows

    path = tmp_path / "results.jsonl"
    path.write_text('{"question_id": "a"}\n{"question_i')
    assert [row["question_id"] for row in completed_rows(path)] == ["a"]
    assert (tmp_path / "results.jsonl.partial").exists()

    with path.open("a", encoding="utf-8") as stream:
        stream.write(json.dumps({"question_id": "b"}) + "\n")
        stream.write(json.dumps({"question_id": "c"}) + "\n")
    assert [row["question_id"] for row in completed_rows(path)] == ["a", "b", "c"]


def test_damage_before_the_final_line_is_never_silently_repaired(tmp_path):
    from benchmarks.common.resume import completed_rows

    path = tmp_path / "results.jsonl"
    path.write_text('{"question_id": "a"}\n{"broken\n{"question_id": "c"}\n')
    with pytest.raises(RuntimeError, match="corrupt at line 2"):
        completed_rows(path)
    assert "broken" in path.read_text()


def test_locomo_refuses_a_second_sample_under_a_tag_it_already_used(corpus, tmp_path, monkeypatch):
    """Two sample sets under one tag get scored together by the glob."""
    from benchmarks.locomo import evaluate

    monkeypatch.setattr(evaluate, "RESULTS_ROOT", tmp_path)
    monkeypatch.setattr(evaluate, "evaluate_sample", lambda *a, **k: [])
    fixture = evaluate._load_dataset()[0]
    samples = [fixture, {**fixture, "sample_id": "synthetic-second"}]
    monkeypatch.setattr(evaluate, "_load_dataset", lambda: samples)
    evaluate.main(["--tag", "unit", "--workers", "1", "--samples", "0"])
    result_dir = tmp_path / "locomo-unit"
    first = samples[0]["sample_id"]
    (result_dir / f"results_{first}.jsonl").write_text("{}\n")

    with pytest.raises(SystemExit, match="output exists"):
        evaluate.main(["--tag", "unit", "--workers", "1", "--samples", "1"])
    assert json.loads((result_dir / "manifest.json").read_text())["samples"] == [0]


def test_resume_refuses_when_the_provider_endpoint_changed(tmp_path, monkeypatch):
    """The same model name on two endpoints is two systems."""
    from benchmarks.longmemeval import profile

    result_dir = tmp_path / "run"
    result_dir.mkdir()
    monkeypatch.setenv("OPENAI_BASE_URL", "https://provider-a.example/v1")
    manifest.write(result_dir, profile, model="gpt-4.1-mini")
    monkeypatch.setenv("OPENAI_BASE_URL", "https://provider-b.example/v1")
    with pytest.raises(SystemExit, match="provider"):
        manifest.write(result_dir, profile, resuming=True, model="gpt-4.1-mini")


def test_resume_refuses_when_the_corpus_changed(tmp_path, monkeypatch):
    """Rebuilding a codebook changes the answers without changing the source."""
    from benchmarks.longmemeval import profile

    corpus = tmp_path / "codebooks"
    corpus.mkdir()
    (corpus / "a.xml").write_text("<Facts/>")
    result_dir = tmp_path / "run"
    result_dir.mkdir()
    manifest.write(result_dir, profile, corpus_sha=manifest.corpus_digest([corpus]))

    (corpus / "a.xml").write_text("<Facts><Fact/></Facts>")
    with pytest.raises(SystemExit, match="corpus_sha"):
        manifest.write(
            result_dir, profile, resuming=True, corpus_sha=manifest.corpus_digest([corpus])
        )


def test_a_tail_truncated_mid_character_is_still_recoverable(tmp_path):
    """Both harnesses write UTF-8 directly, so a partial character can survive."""
    from benchmarks.common.resume import completed_rows

    path = tmp_path / "results.jsonl"
    path.write_bytes(
        json.dumps({"question_id": "a", "answer": "中文答案"}, ensure_ascii=False).encode()
        + b"\n"
        + b'{"answer":"\xe4\xb8'  # killed between the bytes of one character
    )
    assert [row["question_id"] for row in completed_rows(path)] == ["a"]
    with path.open("a", encoding="utf-8") as stream:
        for question_id in ("b", "c"):
            stream.write(json.dumps({"question_id": question_id}, ensure_ascii=False) + "\n")
    assert [row["question_id"] for row in completed_rows(path)] == ["a", "b", "c"]


def test_a_fully_written_but_invalid_line_is_never_discarded(tmp_path):
    from benchmarks.common.resume import completed_rows

    path = tmp_path / "results.jsonl"
    path.write_bytes(b'{"question_id": "a"}\n{not json}\n')
    with pytest.raises(RuntimeError, match="corrupt"):
        completed_rows(path)


def test_recovery_never_overwrites_earlier_evidence(tmp_path):
    from benchmarks.common.resume import completed_rows

    path = tmp_path / "results.jsonl"
    for _ in range(2):
        path.write_bytes(b'{"question_id": "a"}\n{"trunc')
        completed_rows(path)
    saved = sorted(p.name for p in tmp_path.iterdir() if ".partial" in p.name)
    assert saved == ["results.jsonl.partial", "results.jsonl.partial1"]


def test_a_moved_codebook_changes_the_corpus_identity(tmp_path):
    """Moving a codebook between directories changes the corpus digest."""
    corpus = tmp_path / "codebooks"
    (corpus / ".trash").mkdir(parents=True)
    (corpus / "q.xml").write_text("<Facts/>")
    before = manifest.corpus_digest([corpus])

    (corpus / "q.xml").rename(corpus / ".trash" / "q.xml")
    assert manifest.corpus_digest([corpus]) != before

    (corpus / ".trash" / "q.xml").rename(corpus / "q.xml")
    (corpus / ".partial.xml").write_text("<Facts/>")  # interrupted-build debris
    assert manifest.corpus_digest([corpus]) == before


@pytest.fixture
def local_holder(monkeypatch):
    # On Windows, sending signal 0 to a process terminates it.
    if os.name == "nt":
        from benchmarks.common import singlewriter

        monkeypatch.setattr(singlewriter, "_alive", lambda pid: pid == os.getpid())


def test_only_one_writer_may_hold_a_result_tag(tmp_path, local_holder):
    """A run tag has a single writer until the manifest is published."""
    from benchmarks.common import singlewriter

    result_dir = tmp_path / "run"
    result_dir.mkdir()
    with singlewriter.held(result_dir):
        with pytest.raises(SystemExit, match="already being written"):
            with singlewriter.held(result_dir):
                raise AssertionError("a second writer must not get in")
    with contextlib.suppress(RuntimeError):
        with singlewriter.held(result_dir):
            raise RuntimeError("boom")
    with singlewriter.held(result_dir):
        pass


def test_a_lock_left_by_a_dead_process_is_reported_not_stolen(tmp_path, local_holder):
    """Silently breaking a stale lock is the same race one level up."""
    from benchmarks.common import singlewriter

    result_dir = tmp_path / "run"
    result_dir.mkdir()
    (result_dir / singlewriter.LOCK_NAME).write_text(
        json.dumps(
            {
                "pid": 2**22,  # above any real pid on this platform
                "host": socket.gethostname(),
                "purpose": "scoring",
                "started": "2026-01-01T00:00:00",
            }
        )
    )
    with pytest.raises(SystemExit, match="That process is gone"):
        with singlewriter.held(result_dir):
            pass
    assert (result_dir / singlewriter.LOCK_NAME).exists()


def test_an_evaluator_refuses_to_append_to_a_sealed_artifact(corpus, tmp_path, monkeypatch):
    """Appending answers would invalidate the seal."""
    from benchmarks.longmemeval import evaluate

    monkeypatch.setattr(evaluate, "RESULTS_ROOT", tmp_path)
    result_dir = tmp_path / "longmemeval-sealed"
    result_dir.mkdir()
    (result_dir / "results.jsonl").write_text("{}\n")
    (result_dir / "judge_manifest.json").write_text("{}\n")
    with pytest.raises(SystemExit, match="already been judged and sealed"):
        evaluate.main(["--tag", "sealed", "--resume", "--n", "1"])


def test_an_evaluator_and_a_scorer_cannot_hold_one_tag_at_once(
    corpus, tmp_path, monkeypatch, local_holder
):
    """They write the same files; the scorer's guards assume it is alone."""
    from benchmarks.common import singlewriter
    from benchmarks.longmemeval import evaluate

    monkeypatch.setattr(evaluate, "RESULTS_ROOT", tmp_path)
    result_dir = tmp_path / "longmemeval-busy"
    result_dir.mkdir()
    with singlewriter.held(result_dir, purpose="scoring"):
        with pytest.raises(SystemExit, match="already being written"):
            evaluate.main(["--tag", "busy", "--n", "1"])


def test_the_sealed_check_happens_inside_the_lock(corpus, tmp_path, monkeypatch):
    """The scorer can seal the artifact while the evaluator waits."""
    from benchmarks.common import singlewriter
    from benchmarks.longmemeval import evaluate

    monkeypatch.setattr(evaluate, "RESULTS_ROOT", tmp_path)
    result_dir = tmp_path / "longmemeval-race"
    result_dir.mkdir()

    real = singlewriter.held

    @contextlib.contextmanager
    def seal_then_hand_over(directory, purpose="scoring"):
        (directory / "judge_manifest.json").write_text("{}\n")
        with real(directory, purpose=purpose):
            yield

    monkeypatch.setattr(evaluate.singlewriter, "held", seal_then_hand_over)
    with pytest.raises(SystemExit, match="already been judged and sealed"):
        evaluate.main(["--tag", "race", "--n", "1"])


def test_a_budgeted_pack_refuses_an_estimated_tokenizer(monkeypatch):
    """An estimated token count can change the selected evidence."""
    from memoket_kite.pipeline import ledger, retrieve

    class _Budgeted:
        TOKEN_CAP = 1500

    class _Unbudgeted:
        TOKEN_CAP = 0

    from memoket_kite.errors import ConfigurationError

    monkeypatch.setattr(ledger, "_TOKEN_ENCODER", False)
    # Embedders need to catch the failure as a library exception.
    with pytest.raises(ConfigurationError, match="o200k_base encoding is unavailable"):
        retrieve._checked_token_cap(_Budgeted())
    assert retrieve._checked_token_cap(_Unbudgeted()) == 0


def test_the_provider_tripwire_survives_the_retry_loop():
    """The provider retries ordinary exceptions."""
    import conftest

    assert issubclass(conftest._Reached, BaseException)
    assert not issubclass(conftest._Reached, Exception)


@pytest.mark.parametrize(
    ("env", "expected"),
    [
        ({}, (True, False)),
        ({"KITE_ARM": "baseline"}, (False, False)),
        ({"KITE_ARM": "candidate"}, (True, True)),
        ({"KITE_ARM": "baseline", "KITE_ON": "1"}, (True, False)),
        ({"KITE_ARM": "candidate", "KITE_ON": "0"}, (False, True)),
        # Unknown arms and malformed flags keep the profile defaults.
        ({"KITE_ARM": "baselien"}, (True, False)),
        ({"KITE_ON": "yes"}, (True, False)),
        ({"KITE_ON": ""}, (True, False)),
    ],
)
def test_an_ablation_arm_is_read_when_it_is_asked_for(env, expected, monkeypatch):
    """The harness may select an arm after importing the profile."""
    from benchmarks.common import experimental

    for name in ("KITE_ARM", "KITE_ON", "KITE_OFF"):
        monkeypatch.delenv(name, raising=False)
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    assert (experimental.flag("ON", True), experimental.flag("OFF", False)) == expected


def test_a_cost_knob_stays_outside_the_arms(monkeypatch):
    """The support check requires an additional model call."""
    from benchmarks.common import experimental

    monkeypatch.delenv("KITE_SUPPORT_CHECK", raising=False)
    for arm in ("default", "baseline", "candidate"):
        monkeypatch.setenv("KITE_ARM", arm)
        assert experimental.enabled("SUPPORT_CHECK") is False
    monkeypatch.setenv("KITE_SUPPORT_CHECK", "1")
    assert experimental.enabled("SUPPORT_CHECK") is True


def test_one_oversized_row_cannot_empty_the_pack():
    """Smaller rows can fit even when the highest ranked row is too large."""
    from memoket_kite.pipeline import retrieve

    huge = {"type": "line", "id": "L1", "unit": "u", "score": 1.0, "text": "x " * 5000}
    small = {"type": "line", "id": "L2", "unit": "u", "score": 1.0, "text": "tiny"}

    class _Store:
        units: dict = {}

        def hydrate(self, *args, **kwargs):
            return []

    rows = retrieve._select_evidence_rows_tokencap(
        [], [huge, small], _Store(), cap=50, unit_cap=9, row_cap=40, speaker=False
    )
    assert [row["id"] for row in rows] == ["L2"]


def test_a_named_question_selection_is_exactly_what_was_named(corpus, tmp_path, monkeypatch):
    """An id the corpus does not hold stops the run."""
    from benchmarks.longmemeval import evaluate

    monkeypatch.setattr(evaluate, "RESULTS_ROOT", tmp_path)
    with pytest.raises(SystemExit):
        evaluate.main(["--tag", "unit", "--question-id", "no-such-question"])


def test_a_solicited_judgement_is_never_rewritten_into_a_refusal():
    """A hedge can be part of a valid answer to a request for advice."""
    from benchmarks.common.policies import PROTOCOL_ADVICE_QUESTION as ADVICE_QUESTION

    solicited = (
        "I'm trying to decide whether to buy a NAS device now or wait. What do you think?",
        "Do you think it might be time to replace the dresser?",
        "Do you think it would be a good idea to book it now?",
        "Could there be a reason my sourdough keeps failing?",
        "What should I cook this weekend?",
        "Any ideas for a birthday present?",
    )
    factual = (
        "When did I buy the NAS device?",
        "How many bikes did I service in March?",
        "Which restaurant did I go to last week?",
        "Did I mention my sister's birthday?",
    )
    for question in solicited:
        assert ADVICE_QUESTION.search(question), question
    for question in factual:
        assert not ADVICE_QUESTION.search(question), question


def test_the_advice_predicate_covers_the_preference_and_abstention_sets():
    """Only preference questions in these two sets solicit advice."""
    from pathlib import Path

    from benchmarks.common.policies import PROTOCOL_ADVICE_QUESTION as ADVICE_QUESTION
    from benchmarks.longmemeval.evaluate import DATASET

    fixture = Path(__file__).parents[1] / "fixtures/corpus/datasets/longmemeval" / DATASET.name
    data = json.loads((DATASET if DATASET.is_file() else fixture).read_text())
    preference = [q for q in data if q["question_type"] == "single-session-preference"]
    abstention = [q for q in data if str(q["question_id"]).endswith("_abs")]
    assert preference and abstention
    assert sum(bool(ADVICE_QUESTION.search(q["question"])) for q in preference) == len(preference)
    assert sum(bool(ADVICE_QUESTION.search(q["question"])) for q in abstention) == 0


def test_protocol_families_live_in_the_benchmark_tree_not_the_package():
    """Both profiles extend the generic advice predicate."""
    from benchmarks.common.policies import (
        PROTOCOL_ADVICE_FAMILIES,
        PROTOCOL_ADVICE_QUESTION,
    )
    from benchmarks.locomo import profile as locomo
    from benchmarks.longmemeval import profile as longmemeval
    from memoket_kite.pipeline.patterns import ADVICE_QUESTION

    protocol_specific = "Could there be a reason my sourdough keeps failing?"
    generic = "Any ideas for a birthday present?"
    assert PROTOCOL_ADVICE_QUESTION.search(protocol_specific)
    assert not ADVICE_QUESTION.search(protocol_specific)
    assert ADVICE_QUESTION.search(generic) and PROTOCOL_ADVICE_QUESTION.search(generic)
    for pattern in (PROTOCOL_ADVICE_FAMILIES,):
        assert pattern not in ADVICE_QUESTION.pattern
    assert locomo.ADVICE_QUESTION is PROTOCOL_ADVICE_QUESTION
    assert longmemeval.ADVICE_QUESTION is PROTOCOL_ADVICE_QUESTION
    assert PROTOCOL_ADVICE_QUESTION.pattern.startswith(ADVICE_QUESTION.pattern)


def test_every_library_template_is_fingerprinted_not_only_the_listed_ones():
    """A score names every prompt it ran under, including the ones added since."""
    import ast
    import pathlib

    from benchmarks.common import manifest

    shas = manifest._library_prompt_shas()
    for module_name in manifest.HASHED_LIBRARY_PROMPTS:
        source = pathlib.Path("src/" + module_name.replace(".", "/") + ".py")
        for node in ast.parse(source.read_text()).body:
            if not isinstance(node, ast.Assign) or not isinstance(node.targets[0], ast.Name):
                continue
            value = node.value
            if isinstance(value, ast.Constant) and isinstance(value.value, str):
                if len(value.value) >= manifest._TEMPLATE_FLOOR:
                    assert f"{module_name}:{node.targets[0].id}" in shas

    assert "memoket_kite.prompts.answer:DEFAULT_ANSWER_PROMPT" in shas
    assert "memoket_kite.prompts.answer:SELF_CONSISTENCY_PICK_PROMPT" in shas
