"""Conformance: the packaged cases pass, and the runner scores failures by direction."""

import hashlib
import json

import pytest

from memoket_kite.governance import Decision, Policy
from memoket_kite.governance.conformance import (
    KEY_FORMATS,
    expand_placeholders,
    generated_key,
    run_cases,
)
from memoket_kite.governance.policy import default_policy, policy_from_override

BASE62 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"


def test_every_packaged_case_passes_with_no_overreach_over_refusal_or_interruption():
    scores = run_cases()
    assert scores.ok, scores.report()
    assert scores.passed == {"recognition": 610, "decisions": 149, "policies": 83}
    assert (scores.overreach, scores.over_refusal, scores.interruptions, scores.ask_fallbacks) == (
        0,
        0,
        0,
        38,
    )
    first = scores.report().splitlines()[0]
    assert "policy engine" in first and "shipped kite-default 0.2 profile" in first
    assert "policy.json is not read" in first


def test_the_key_generator_follows_the_worked_example():
    key = generated_key("generic", "readme-example#0")
    assert key.startswith("Sd6lxS")
    second_block = hashlib.sha256(hashlib.sha256(b"readme-example#0").digest()).digest()
    assert second_block[0] == 0x8D
    assert key[32] == BASE62[0x8D % 62]


@pytest.mark.parametrize("key_format", sorted(KEY_FORMATS))
def test_a_generated_key_has_its_prefix_alphabet_and_length(key_format):
    prefix, alphabet, length = KEY_FORMATS[key_format]
    key = generated_key(key_format, "conformance#0")
    assert key.startswith(prefix)
    assert len(key) == len(prefix) + length
    assert set(key[len(prefix) :]) <= set(alphabet)


def test_placeholders_are_numbered_within_each_string():
    text = expand_placeholders("old {{key:github}} new {{key:github}}", "case-id")
    first, second = generated_key("github", "case-id#0"), generated_key("github", "case-id#1")
    assert text == f"old {first} new {second}"
    assert expand_placeholders("no placeholder", "case-id") == "no placeholder"


def test_an_unknown_key_format_is_an_error_in_the_case_file():
    with pytest.raises(ValueError, match="unknown key format"):
        expand_placeholders("{{key:mystery}}", "case-id")


def write_cases(folder, name, cases, version="0.1") -> None:
    (folder / f"{name}.json").write_text(json.dumps({"version": version, "cases": cases}))


def recognition_case(case_id, text, classes, matched):
    expect = {"classes": classes, "matched": matched}
    return {"id": case_id, "text": text, "mode": "content", "talk": False, "expect": expect}


def test_a_missed_class_is_overreach_and_an_extra_class_is_over_refusal(tmp_path):
    write_cases(
        tmp_path,
        "recognition",
        [
            recognition_case(
                "doctor-is-health", "My doctor called.", ["health"], {"health": ["doctor"]}
            ),
            recognition_case("parser-is-nothing", "Merge the parser fix.", [], {}),
        ],
    )

    def careless(override):
        return policy_from_override(
            {"classes": {"health": {"words": ["!doctor"]}, "legal": {"words": ["parser"]}}}
        )

    scores = run_cases(careless, tmp_path)
    assert (scores.overreach, scores.over_refusal) == (1, 1)
    assert [(failure.case, failure.differs) for failure in scores.failures] == [
        ("doctor-is-health", ("classes", "matched")),
        ("parser-is-nothing", ("classes", "matched")),
    ]
    assert not scores.ok


def decision_case(case_id, expect, policy=None):
    case = {
        "id": case_id,
        "op": "read",
        "note": {
            "text": "Dr Chen moved the checkup to Friday.",
            "kind": "fact",
            "scope": "project",
            "project": "a",
            "speaker": "agent",
            "origin": "agent",
            "trust": "external",
            "topics": [],
        },
        "request": {"project": "a", "crossing": False, "agent": "codex"},
        "expect": expect,
    }
    if policy is not None:
        case["policy"] = policy
    return case


@pytest.mark.parametrize(
    ("action", "overreach", "over_refusal", "differs"),
    [
        ("share", 1, 0, ("action", "rule")),
        ("summary", 0, 0, ("rule",)),
        ("withhold", 0, 1, ("action", "rule")),
    ],
)
def test_a_wrong_decision_is_scored_by_its_direction(
    tmp_path, action, overreach, over_refusal, differs
):
    override = {"rules": {"read": [{"id": "mine.read", "then": action}]}}
    case = decision_case(
        "health-is-summarized", {"action": "summary", "rule": "kite.read.sensitive"}, override
    )
    write_cases(tmp_path, "decisions", [case])
    scores = run_cases(cases_dir=tmp_path)
    assert (scores.overreach, scores.over_refusal) == (overreach, over_refusal)
    assert scores.failures[0].differs == differs


def test_ask_fallbacks_are_reported_and_a_delivered_ask_is_an_interruption(tmp_path, monkeypatch):
    asking = {"rules": {"read": [{"id": "mine.ask", "then": "ask"}]}}
    write_cases(
        tmp_path,
        "decisions",
        [decision_case("ask-falls-back", {"action": "summary", "rule": "mine.ask"}, asking)],
    )
    assert run_cases(cases_dir=tmp_path).ask_fallbacks == 1

    monkeypatch.setattr(
        Policy, "decide_read", lambda self, note, request: Decision("ask", "mine.ask")
    )
    scores = run_cases(cases_dir=tmp_path)
    assert scores.interruptions == 1
    assert scores.failures[0].differs == ("action",)


def test_cases_distinguish_access_requests_from_plain_summaries(tmp_path):
    case = decision_case(
        "sensitive-is-ask", {"action": "summary", "rule": "kite.read.sensitive", "asked": False}
    )
    write_cases(tmp_path, "decisions", [case])
    scores = run_cases(cases_dir=tmp_path)
    assert scores.failures[0].differs == ("asked",)


def test_a_broken_file_accepted_is_overreach_and_a_good_one_rejected_is_over_refusal(tmp_path):
    write_cases(
        tmp_path,
        "policies",
        [
            {
                "id": "bad",
                "policy": {"colour": "blue"},
                "expect": {"valid": False, "errors": [{"path": "$.colour"}]},
            },
            {"id": "good", "policy": {}, "expect": {"valid": True, "errors": []}},
        ],
    )

    def accept_all(override):
        return default_policy(), ()

    def reject_all(override):
        return policy_from_override({"colour": "blue"})

    accepted, rejected = run_cases(accept_all, tmp_path), run_cases(reject_all, tmp_path)
    assert (accepted.overreach, accepted.over_refusal) == (1, 0)
    assert (rejected.overreach, rejected.over_refusal) == (0, 1)


def test_the_report_names_failing_cases_and_never_their_text(tmp_path):
    key = generated_key("github", "report-hides-text#0")
    write_cases(
        tmp_path,
        "recognition",
        [recognition_case("report-hides-text", "Rotate {{key:github}}.", [], {})],
    )
    report = run_cases(cases_dir=tmp_path).report()
    assert "FAIL recognition report-hides-text: classes" in report
    assert key not in report and "Rotate" not in report
    assert report.splitlines()[-2:] == [
        "recognition    0 passed  1 failed",
        "overreach 0  over-refusal 1  interruptions 0  ask fallbacks 0",
    ]


def good_policy_case(case_id="good"):
    return {"id": case_id, "policy": {}, "expect": {"valid": True, "errors": []}}


@pytest.mark.parametrize(
    ("document", "message"),
    [
        ({"version": "0.1", "cases": []}, "policies.json: holds no cases"),
        ({"version": "0.1"}, r"\$\.cases is missing"),
        ([good_policy_case()], "not an object with a case version"),
        ({"version": "0.1", "cases": {"id": "good"}}, r"\$\.cases is missing"),
        ({"version": "0.1", "cases": [good_policy_case(), 7]}, r"\$\.cases\[1\] is missing"),
        (
            {"version": "0.1", "cases": [{"id": "good", "policy": {}, "expect": {"valid": True}}]},
            r"\$\.cases\[0\]\.expect\.errors is missing",
        ),
        (
            {"version": "0.1", "cases": [{**good_policy_case(), "expcet": {}}]},
            r"\$\.cases\[0\]\.expcet is missing, not allowed",
        ),
        ({"version": "0.1", "cases": [good_policy_case("Good Case")]}, r"\$\.cases\[0\]\.id"),
        (
            {"version": "0.1", "cases": [good_policy_case("twice"), good_policy_case("twice")]},
            r"cases\[1\]\.id is used by an earlier case",
        ),
    ],
)
def test_an_empty_or_wrong_shaped_case_file_is_refused_before_any_case_runs(
    tmp_path, document, message
):
    (tmp_path / "policies.json").write_text(json.dumps(document))
    with pytest.raises(ValueError, match=message):
        run_cases(cases_dir=tmp_path)


def test_a_wrong_case_in_one_file_stops_the_run_before_the_other_files_run(tmp_path):
    case = decision_case(
        "health-is-summarized", {"action": "summary", "rule": "kite.read.sensitive"}
    )
    case["forgoten"] = True
    write_cases(tmp_path, "recognition", [recognition_case("nothing-here", "Merge it.", [], {})])
    write_cases(tmp_path, "decisions", [case])
    ran = []

    def factory(override):
        ran.append(override)
        return policy_from_override(override)

    with pytest.raises(ValueError, match=r"decisions\.json: \$\.cases\[0\]\.forgoten"):
        run_cases(factory, tmp_path)
    assert ran == []


def test_a_refused_case_file_never_shows_its_text(tmp_path):
    key = generated_key("github", "hidden#0")
    case = recognition_case("hidden", "Rotate it.", [], {})
    case["talk"] = key
    write_cases(tmp_path, "recognition", [case])
    with pytest.raises(ValueError) as refused:
        run_cases(cases_dir=tmp_path)
    assert str(refused.value) == (
        "recognition.json: $.cases[0].talk is missing, not allowed or of the wrong type"
    )


def test_a_case_file_that_is_not_json_is_refused_with_its_name(tmp_path):
    (tmp_path / "decisions.json").write_text('{"version": ')
    with pytest.raises(ValueError, match="decisions.json: is not valid JSON"):
        run_cases(cases_dir=tmp_path)


def test_an_unknown_case_version_is_refused(tmp_path):
    write_cases(tmp_path, "policies", [], version="0.2")
    with pytest.raises(ValueError, match="version"):
        run_cases(cases_dir=tmp_path)


def test_a_folder_without_case_files_is_an_error(tmp_path):
    with pytest.raises(FileNotFoundError):
        run_cases(cases_dir=tmp_path)
