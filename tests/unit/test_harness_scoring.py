"""Benchmark scoring, judge provenance and publication."""

import hashlib
import json
import os
from unittest.mock import Mock

import pytest

from benchmarks.common import manifest


def test_a_judge_verdict_is_not_reused_by_a_different_judge():
    from benchmarks.common.judging import judge_cache_key

    assert judge_cache_key("prompt", "gpt-4.1-mini") != judge_cache_key("prompt", "gpt-4.1")
    assert judge_cache_key("rubric A", "m") != judge_cache_key("rubric B", "m")
    assert judge_cache_key("prompt", "m") == judge_cache_key("prompt", "m")


def test_scoring_refuses_result_files_the_manifest_does_not_declare(tmp_path):
    from benchmarks.common import ownership

    result_dir = tmp_path / "run"
    result_dir.mkdir()
    (result_dir / "results_owned.jsonl").write_text("{}\n")
    assert ownership.check(result_dir, ["owned"]) == [result_dir / "results_owned.jsonl"]

    (result_dir / "results_foreign.jsonl").write_text("{}\n")
    with pytest.raises(SystemExit, match="does not declare"):
        ownership.check(result_dir, ["owned"])


@pytest.fixture
def judge_run(tmp_path):
    result_dir = tmp_path / "run"
    result_dir.mkdir()
    (result_dir / "results.jsonl").write_text("{}\n")
    (result_dir / "judged.jsonl").write_text("{}\n")
    (result_dir / "manifest.json").write_text("{}\n")
    (result_dir / "score.json").write_text("{}\n")
    args = {
        "source": result_dir / "results.jsonl",
        "judged": result_dir / "judged.jsonl",
        "protocol": "rubric",
        "run": result_dir / "manifest.json",
        "score": result_dir / "score.json",
    }
    return result_dir, args


def test_a_score_can_always_name_the_judge_that_produced_it(tmp_path, judge_run):
    from benchmarks.common import judging

    result_dir, args = judge_run
    judging.write_manifest(result_dir, model="gpt-4.1-mini", **args)
    assert judging.check_offline(result_dir, "gpt-4.1-mini", **args)[:2] == ("gpt-4.1-mini", False)
    with pytest.raises(SystemExit, match="was judged by"):
        judging.check_offline(result_dir, "some-other-judge", **args)
    with pytest.raises(SystemExit, match="would overwrite"):
        judging.refuse_overwrite(result_dir, "some-other-judge")

    (result_dir / "judged.jsonl").write_text('{"tampered": true}\n')
    with pytest.raises(SystemExit, match="judged_sha"):
        judging.check_offline(result_dir, "gpt-4.1-mini", **args)
    (result_dir / "judged.jsonl").write_text("{}\n")
    (result_dir / "results.jsonl").write_text('{"swapped": true}\n')
    with pytest.raises(SystemExit, match="results_sha"):
        judging.check_offline(result_dir, "gpt-4.1-mini", **args)
    (result_dir / "results.jsonl").write_text("{}\n")
    with pytest.raises(SystemExit, match="protocol_sha"):
        judging.check_offline(result_dir, "gpt-4.1-mini", **{**args, "protocol": "reworded"})

    bare = tmp_path / "bare"
    bare.mkdir()
    with pytest.raises(SystemExit, match="no judge manifest"):
        judging.check_offline(bare, "gpt-4.1-mini", **args)


def test_a_current_schema_manifest_cannot_downgrade_its_own_verification(judge_run):
    """Missing fields cannot switch a current manifest to legacy verification."""
    from benchmarks.common import judging

    result_dir, args = judge_run
    judging.write_manifest(result_dir, model="m", **args)

    stored = json.loads((result_dir / "judge_manifest.json").read_text())
    del stored["source_digest_algorithm"]
    (result_dir / "judge_manifest.json").write_text(json.dumps(stored))
    with pytest.raises(SystemExit, match="refusing to verify"):
        judging.check_offline(result_dir, "m", **args)

    stored["schema"] = 99
    (result_dir / "judge_manifest.json").write_text(json.dumps(stored))
    with pytest.raises(SystemExit, match="does not know how to verify"):
        judging.check_offline(result_dir, "m", **args)


def test_a_legacy_manifest_is_scored_only_on_request_and_still_checks_the_judge(judge_run):
    from benchmarks.common import judging

    result_dir, args = judge_run
    judging.write_manifest(result_dir, model="m", **args)
    stored = json.loads((result_dir / "judge_manifest.json").read_text())
    stored["schema"] = judging.LEGACY_SCHEMA
    stored.pop("source_digest_algorithm")
    (result_dir / "judge_manifest.json").write_text(json.dumps(stored))

    with pytest.raises(SystemExit, match="--allow-legacy"):
        judging.check_offline(result_dir, "m", **args)
    assert judging.check_offline(result_dir, "m", allow_legacy=True, **args)[:2] == ("m", True)

    with pytest.raises(SystemExit, match="protocol_sha"):
        judging.check_offline(
            result_dir, "m", allow_legacy=True, **{**args, "protocol": "reworded"}
        )


def test_a_snapshot_read_once_cannot_drift_between_the_guard_and_the_manifest(tmp_path):
    """Judging and publication share a single read of the result files."""
    from benchmarks.common import judging

    path = tmp_path / "results.jsonl"
    path.write_text('{"question_id": "a"}\n')
    snapshot = judging.read_snapshot([path])
    before = judging.snapshot_digest(snapshot)

    path.write_text('{"question_id": "a"}\n{"question_id": "b"}\n')
    assert judging.snapshot_digest(snapshot) == before
    assert judging.source_digest([path]) != before


@pytest.mark.skipif(os.name == "nt", reason="a colon names an NTFS stream on Windows")
def test_the_source_digest_cannot_be_forged_by_a_filename():
    """POSIX filenames can contain colons and newlines."""
    import tempfile
    from pathlib import Path

    from benchmarks.common import judging

    one = Path(tempfile.mkdtemp())
    (one / "a:x").write_bytes(b"1")
    (one / "b").write_bytes(b"2")
    two = Path(tempfile.mkdtemp())
    (two / "a").write_bytes(b"1")
    assert judging.source_digest(sorted(one.iterdir())) != judging.source_digest(
        sorted(two.iterdir())
    )


def test_a_partial_longmemeval_run_is_refused_before_any_judging(tmp_path, monkeypatch):
    """A complete run covers exactly the requested questions."""
    from benchmarks.common import manifest
    from benchmarks.longmemeval import score

    expected = [f"q{i}" for i in range(500)]
    rows = [{"question_id": qid} for qid in expected]
    data = [
        {
            "question_id": qid,
            "question": "q",
            "answer": "a",
            "question_type": "t",
            "answer_session_ids": [],
        }
        for qid in expected
    ]
    result_dir = tmp_path / "longmemeval-partial"
    result_dir.mkdir()
    (result_dir / "manifest.json").write_text(
        json.dumps(
            {
                "n": 0,
                "effective_n": 500,
                "selected_sha": manifest.question_digest(expected),
                "corpus_sha": "c" * 16,
            }
        )
    )
    monkeypatch.setattr(manifest, "corpus_digest", lambda paths: "c" * 16)
    # For --n 0, effective_n counts all selected questions.
    with pytest.raises(SystemExit, match="answered 2 of the 500"):
        score._canonical(rows[:2], result_dir, data)
    other = [{"question_id": f"other{i}"} for i in range(500)]
    with pytest.raises(SystemExit, match="not the ones it"):
        score._canonical(other, result_dir, data)
    score._canonical(rows, result_dir, data)

    stale = tmp_path / "longmemeval-stale"
    stale.mkdir()
    (stale / "manifest.json").write_text(json.dumps({"n": 500}))
    with pytest.raises(SystemExit, match="predates effective_n"):
        score._canonical(rows, stale, data)

    bare = tmp_path / "longmemeval-bare"
    bare.mkdir()
    with pytest.raises(SystemExit, match="no run manifest"):
        score._canonical(rows, bare, data)


def test_longmemeval_online_scoring_runs_to_completion(corpus, tmp_path, monkeypatch):
    from benchmarks.longmemeval import evaluate, score

    result_dir = tmp_path / "longmemeval-online"
    result_dir.mkdir()
    dataset = json.loads((evaluate.DATASET).read_text())[0]
    (result_dir / "results.jsonl").write_text(
        json.dumps(
            {
                "question_id": dataset["question_id"],
                "question": dataset["question"],
                "question_type": dataset["question_type"],
                "gold": str(dataset.get("answer", "")),
                "answer": "an answer",
                "telemetry": {},
            }
        )
        + "\n"
    )
    (result_dir / "manifest.json").write_text(
        json.dumps(
            {
                "effective_n": 1,
                "selected_sha": manifest.question_digest([dataset["question_id"]]),
                "corpus_sha": manifest.corpus_digest(
                    [score.DATASET, score.CODEBOOKS_ROOT / "longmemeval"]
                ),
            }
        )
    )
    monkeypatch.setattr(score, "RESULTS_ROOT", tmp_path)
    judge = Mock(return_value="yes")
    monkeypatch.setattr(score, "llm", judge)

    assert score.main(["--tag", "online", "--workers", "1"]) == 0
    judge.assert_called_once()
    (judged,) = (result_dir / "judged.jsonl").read_text().splitlines()
    assert json.loads(judged)["ok"] == 1.0
    assert (result_dir / "score.json").exists()
    assert (result_dir / "judge_manifest.json").exists()


def test_identity_fields_are_mandatory_not_merely_checked_when_present(tmp_path):
    from benchmarks.common import judging
    from benchmarks.longmemeval import score

    run = tmp_path / "run"
    run.mkdir()
    (run / "manifest.json").write_text(json.dumps({"effective_n": 1}))
    with pytest.raises(SystemExit, match="records no selected_sha"):
        score._canonical([{"question_id": "q1"}], run, [])

    judged = tmp_path / "judged"
    judged.mkdir()
    (judged / "results.jsonl").write_text("{}\n")
    (judged / "judged.jsonl").write_text("{}\n")
    (judged / "manifest.json").write_text("{}\n")
    (judged / "score.json").write_text("{}\n")
    args = {
        "source": judged / "results.jsonl",
        "judged": judged / "judged.jsonl",
        "protocol": "rubric",
        "run": judged / "manifest.json",
        "score": judged / "score.json",
    }
    judging.write_manifest(judged, model="m", **args)
    for field in ("run_manifest_sha", "score_sha"):
        stored = json.loads((judged / "judge_manifest.json").read_text())
        del stored[field]
        (judged / "judge_manifest.json").write_text(json.dumps(stored))
        with pytest.raises(SystemExit, match=f"records no {field}"):
            judging.check_offline(judged, "m", **args)
        judging.write_manifest(judged, model="m", **args)
    stored = json.loads((judged / "judge_manifest.json").read_text())
    del stored["run_manifest_sha"]
    (judged / "judge_manifest.json").write_text(json.dumps(stored))
    with pytest.raises(SystemExit, match="records no run_manifest_sha"):
        judging.check_offline(judged, "m", **args)


def test_a_forged_gold_cannot_reach_the_judge():
    """The answer comes from the run and the reference comes from the corpus."""
    from benchmarks.common import canonical

    expected = {"q1": {"question": "real question", "answer": "real gold", "kind": "t"}}
    rows = [{"question_id": "q1", "question": "forged", "gold": "TAMPERED", "answer": "a"}]
    reconciled = canonical.reconcile(
        rows,
        expected,
        key_of=lambda row: row["question_id"],
        fields=(("question", "question"), ("gold", "answer")),
    )
    assert reconciled[0]["gold"] == "real gold"
    assert reconciled[0]["question"] == "real question"
    assert reconciled[0]["answer"] == "a"


def test_duplicate_and_missing_records_are_both_refused():
    """A duplicate can mask a missing row in a count or a set."""
    from benchmarks.common import canonical

    expected = {"q1": {"question": "a"}, "q2": {"question": "b"}}
    key = {"key_of": lambda row: row["question_id"], "fields": (("question", "question"),)}

    with pytest.raises(SystemExit, match="appears twice"):
        canonical.reconcile(
            [{"question_id": "q1"}, {"question_id": "q2"}, {"question_id": "q1"}],
            expected,
            **key,
        )
    with pytest.raises(SystemExit, match="1 unanswered"):
        canonical.reconcile([{"question_id": "q1"}], expected, **key)
    with pytest.raises(SystemExit, match="1 not in the dataset"):
        canonical.reconcile(
            [{"question_id": "q1"}, {"question_id": "q2"}, {"question_id": "q9"}],
            expected,
            **key,
        )


def test_locomo_online_scoring_runs_to_completion(corpus, tmp_path, monkeypatch):
    from benchmarks.locomo import evaluate, score

    data = evaluate._load_dataset()
    sample = data[0]
    scorable = [
        (index, item)
        for index, item in enumerate(sample["qa"])
        if item.get("category") in score.CATEGORIES
    ]
    result_dir = tmp_path / "locomo-online"
    result_dir.mkdir()
    (result_dir / f"results_{sample['sample_id']}.jsonl").write_text(
        "".join(
            json.dumps({"qa_idx": index, "answer": "x", "telemetry": {}}) + "\n"
            for index, _ in scorable
        )
    )
    (result_dir / "manifest.json").write_text(
        json.dumps(
            {
                "samples": [0],
                "corpus_sha": manifest.corpus_digest(
                    [score.DATASET, score.CODEBOOKS_ROOT / "locomo"]
                ),
            }
        )
    )
    monkeypatch.setattr(score, "RESULTS_ROOT", tmp_path)
    monkeypatch.setattr(score, "llm_json", lambda *a, **k: {"label": "WRONG"})

    assert score.main(["--tag", "online", "--workers", "1"]) == 0
    assert json.loads((result_dir / "score.json").read_text())["overall"]["n"] == len(scorable)


def test_an_interrupted_publish_leaves_no_manifest_to_block_the_retry(tmp_path):
    """The final manifest is the publication marker."""
    from benchmarks.common import publish

    result_dir = tmp_path / "run"
    result_dir.mkdir()

    def explode(_sealed):
        raise RuntimeError("killed while sealing")

    with pytest.raises(RuntimeError):
        publish.publish(result_dir, judged="{}\n", score={"overall": {}}, manifest=explode)
    assert (result_dir / "judged.jsonl").exists()
    assert not (result_dir / "judge_manifest.json").exists()
    assert not list(result_dir.glob("*.publishing"))


def test_a_rewritten_headline_is_caught(tmp_path):
    """Readers consume score.json directly, so it belongs in the trusted set."""
    from benchmarks.common import judging

    result_dir = tmp_path / "run"
    result_dir.mkdir()
    for name in ("results.jsonl", "judged.jsonl", "manifest.json"):
        (result_dir / name).write_text("{}\n")
    (result_dir / "score.json").write_text(json.dumps({"overall": {"accuracy": 0.84}}))
    args = {
        "source": result_dir / "results.jsonl",
        "judged": result_dir / "judged.jsonl",
        "protocol": "rubric",
        "run": result_dir / "manifest.json",
        "score": result_dir / "score.json",
    }
    judging.write_manifest(result_dir, model="m", **args)
    assert judging.check_offline(result_dir, "m", **args)[:2] == ("m", False)

    (result_dir / "score.json").write_text(json.dumps({"overall": {"accuracy": 1.0}}))
    with pytest.raises(SystemExit, match="score_sha"):
        judging.check_offline(result_dir, "m", **args)


def test_a_score_is_not_sealed_over_inputs_that_moved_while_it_was_judged(tmp_path):
    """A score must describe one consistent snapshot."""
    from benchmarks.common import publish

    result_dir = tmp_path / "run"
    result_dir.mkdir()
    (result_dir / "manifest.json").write_text('{"commit": "aaa"}\n')
    (result_dir / "results.jsonl").write_text('{"question_id": "q1"}\n')
    observed = publish.observe([result_dir / "manifest.json", result_dir / "results.jsonl"])
    (result_dir / "manifest.json").write_text('{"commit": "bbb"}\n')

    sealed = []
    with pytest.raises(SystemExit, match="changed while it was being judged"):
        publish.publish(
            result_dir,
            observed=observed,
            judged="{}\n",
            score={"overall": {"accuracy": 1.0}},
            manifest=lambda _sealed: sealed.append(True),
        )
    assert not sealed
    assert not (result_dir / "judged.jsonl").exists()
    assert not (result_dir / "score.json").exists()


def test_a_run_cannot_be_judged_against_a_corpus_that_has_since_changed(tmp_path, monkeypatch):
    """Rebuilding a codebook changes the answers without touching the source."""
    from benchmarks.longmemeval import score

    result_dir = tmp_path / "run"
    result_dir.mkdir()
    records = [{"question_id": "q1", "answer": "x"}]
    (result_dir / "manifest.json").write_text(
        json.dumps(
            {
                "effective_n": 1,
                "selected_sha": manifest.question_digest(["q1"]),
                "corpus_sha": "0" * 16,
            }
        )
    )
    monkeypatch.setattr(manifest, "corpus_digest", lambda paths: "1" * 16)
    with pytest.raises(SystemExit, match="corpus on disk is now"):
        score._canonical(records, result_dir, [{"question_id": "q1"}])

    (result_dir / "manifest.json").write_text(
        json.dumps({"effective_n": 1, "selected_sha": manifest.question_digest(["q1"])})
    )
    with pytest.raises(SystemExit, match="declares no corpus_sha"):
        score._canonical(records, result_dir, [{"question_id": "q1"}])


def test_evidence_recall_is_scored_against_the_dataset_not_the_row(corpus, tmp_path):
    """The dataset determines the denominator for evidence recall."""
    from benchmarks.longmemeval import score
    from benchmarks.longmemeval.protocol import summarize

    result_dir = tmp_path / "run"
    result_dir.mkdir()
    (result_dir / "manifest.json").write_text(
        json.dumps({"effective_n": 1, "selected_sha": manifest.question_digest(["q1"])})
    )
    forged = {
        "question_id": "q1",
        "answer": "x",
        "answer_session_ids": ["s_retrieved"],
        "pack_units": ["s_retrieved"],
        "question_type": "single-session-user",
        "ok": 1.0,
    }
    data = [
        {
            "question_id": "q1",
            "question": "q?",
            "answer": "gold",
            "question_type": "single-session-user",
            "answer_session_ids": ["s_gold"],
        }
    ]
    assert summarize([dict(forged)])["overall"]["evidence_recall"] == 1.0
    _unverified, bound = score._canonical([dict(forged)], result_dir, data, allow_legacy=True)
    assert bound[0]["answer_session_ids"] == ["s_gold"]
    assert summarize(bound)["overall"]["evidence_recall"] == 0.0


def test_offline_scoring_parses_exactly_the_bytes_it_verified(tmp_path):
    from benchmarks.common import judging

    result_dir = tmp_path / "run"
    result_dir.mkdir()
    (result_dir / "results.jsonl").write_text("{}\n")
    (result_dir / "judged.jsonl").write_text('{"ok": 1.0}\n')
    (result_dir / "manifest.json").write_text("{}\n")
    (result_dir / "score.json").write_text("{}\n")
    args = {
        "source": result_dir / "results.jsonl",
        "judged": result_dir / "judged.jsonl",
        "protocol": "rubric",
        "run": result_dir / "manifest.json",
        "score": result_dir / "score.json",
    }
    judging.write_manifest(result_dir, model="m", **args)
    _model, _weak, verified = judging.check_offline(result_dir, "m", **args)
    (result_dir / "judged.jsonl").write_text('{"ok": 0.0}\n')
    assert json.loads(verified.decode("utf-8"))["ok"] == 1.0


def test_a_seal_cannot_bind_a_score_that_does_not_exist(tmp_path):
    """An empty digest would pass a presence check and verify nothing."""
    from benchmarks.common import judging

    result_dir = tmp_path / "run"
    result_dir.mkdir()
    (result_dir / "results.jsonl").write_text("{}\n")
    (result_dir / "judged.jsonl").write_text("{}\n")
    (result_dir / "manifest.json").write_text("{}\n")
    with pytest.raises(SystemExit, match="does not exist"):
        judging.write_manifest(
            result_dir,
            model="m",
            source=result_dir / "results.jsonl",
            judged=result_dir / "judged.jsonl",
            protocol="rubric",
            run=result_dir / "manifest.json",
            score=result_dir / "score.json",
        )


def test_a_result_file_that_appears_during_judging_stops_the_seal(tmp_path):
    """The set of result files can change between scoring and publication."""
    from benchmarks.common import publish

    result_dir = tmp_path / "run"
    result_dir.mkdir()
    (result_dir / "results_a.jsonl").write_text("{}\n")
    observed = publish.observe([result_dir / "results_a.jsonl"])
    (result_dir / "results_b.jsonl").write_text("{}\n")

    def guard():
        declared = {"results_a.jsonl"}
        present = {path.name for path in result_dir.glob("results_*.jsonl")}
        if foreign := sorted(present - declared):
            raise SystemExit(f"undeclared results appeared: {', '.join(foreign)}")

    with pytest.raises(SystemExit, match="results_b.jsonl"):
        publish.publish(
            result_dir,
            observed=observed,
            guard=guard,
            judged="{}\n",
            score={},
            manifest=lambda _sealed: None,
        )
    assert not (result_dir / "judged.jsonl").exists()


def test_the_seal_digests_what_this_scorer_wrote_not_what_is_on_disk(tmp_path):
    """A competing writer can replace the result before the scorer seals it."""
    from benchmarks.common import judging, publish

    result_dir = tmp_path / "run"
    result_dir.mkdir()
    (result_dir / "results.jsonl").write_text("{}\n")
    (result_dir / "manifest.json").write_text("{}\n")
    mine = '{"ok": 1.0}\n'

    def seal(sealed):
        # a rival scorer wins the race in exactly this window
        (result_dir / "judged.jsonl").write_text('{"ok": 0.0}\n')
        return judging.write_manifest(
            result_dir,
            model="m",
            source=judging.read_snapshot([result_dir / "results.jsonl"]),
            judged=result_dir / "judged.jsonl",
            protocol="rubric",
            run=result_dir / "manifest.json",
            score=result_dir / "score.json",
            sealed=sealed,
        )

    record = publish.publish(
        result_dir, judged=mine, score={"overall": {"accuracy": 1.0}}, manifest=seal
    )
    assert record["judged_sha"] == hashlib.sha256(mine.encode()).hexdigest()[:16]
    with pytest.raises(SystemExit, match="judged_sha"):
        judging.check_offline(
            result_dir,
            "m",
            source=result_dir / "results.jsonl",
            judged=result_dir / "judged.jsonl",
            protocol="rubric",
            run=result_dir / "manifest.json",
            score=result_dir / "score.json",
        )


def test_paid_verdicts_survive_a_crash_before_the_last_question(tmp_path):
    """A checkpoint saves the cost of judging a second time."""
    from benchmarks.common import judging

    path = tmp_path / "judge_cache.json"
    cache = {}
    for index in range(25):
        cache[f"k{index}"] = 1.0
        judging.checkpoint(cache, path)
    assert path.exists(), "25 paid verdicts should already be on disk"
    assert len(json.loads(path.read_text())) == 25
