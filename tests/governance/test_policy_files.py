"""Policy files: loading, merging, validation and reloading of `$KITE_HOME/policy.json`."""

import dataclasses
import json
import os
import sys
from importlib import resources
from pathlib import Path

import pytest

from memoket_kite.errors import ConfigurationError
from memoket_kite.governance import load_policy
from memoket_kite.governance.policy import (
    PolicySource,
    default_policy,
    kite_home,
    policy_from_override,
    policy_path,
)
from memoket_kite.governance.validate import check_profile

DEFAULT = default_policy()

needs_permissions = pytest.mark.skipif(
    sys.platform == "win32" or os.geteuid() == 0,
    reason="file modes do not keep this user from reading a file here",
)


def write_policy(home, data) -> None:
    text = data if isinstance(data, str) else json.dumps(data)
    (home / "policy.json").write_text(text, encoding="utf-8")


def error_paths(data) -> set[str]:
    return {error.path for error in policy_from_override(data)[1]}


def packaged_profile() -> dict:
    data = resources.files("memoket_kite.governance") / "data" / "default-policy.json"
    return json.loads(data.read_text(encoding="utf-8"))


def test_the_default_policy_prints_back_as_the_packaged_profile():
    assert (DEFAULT.profile, DEFAULT.version) == ("kite-default", "0.2")
    profile = packaged_profile()
    assert check_profile(profile) == []
    del profile["$schema"]
    assert DEFAULT.as_dict() == profile


def test_a_missing_policy_file_means_the_default_profile(tmp_path):
    assert load_policy(tmp_path) == (DEFAULT, ())


def test_kite_home_names_the_folder_when_no_home_is_given(tmp_path, monkeypatch):
    monkeypatch.setenv("KITE_HOME", str(tmp_path))
    write_policy(tmp_path, {"alerts": {"send": "high"}})
    assert policy_path() == tmp_path / "policy.json"
    policy, errors = load_policy()
    assert errors == ()
    assert policy.send_alert == "high"


@pytest.mark.parametrize("version", ["0.1", "0.2"])
def test_an_override_is_merged_field_by_field(tmp_path, version):
    write_policy(
        tmp_path,
        {
            "extends": f"kite-default@{version}",
            "classes": {
                "money": {"tier": "task", "words": ["escrow", "!rent"]},
                "codename": {"tier": "never", "words": ["bluebird"]},
            },
            "rules": {
                "read": [{"id": "mine.summaries", "if": {"agent": "codex"}, "then": "summary"}]
            },
            "places": {"trusted": ["*.example.com"]},
            "alerts": {"send": "private"},
        },
    )
    policy, errors = load_policy(tmp_path)
    assert errors == ()
    assert policy.version == "0.2"
    money = policy.classes["money"]
    assert money.tier == "task"
    assert money.words[-1] == "escrow" and "rent" not in money.words
    assert money.exceptions == DEFAULT.classes["money"].exceptions
    codename = policy.classes["codename"]
    assert (codename.tier, codename.alert, codename.talk_only, codename.words) == (
        "never",
        False,
        False,
        ("bluebird",),
    )
    assert [rule.id for rule in policy.read_rules[:2]] == ["mine.summaries", "kite.read.never"]
    assert policy.read_rules[1:] == DEFAULT.read_rules
    assert policy.write_rules == DEFAULT.write_rules
    assert policy.trusted == ("*.example.com",)
    assert policy.send_alert == "private"


def test_word_edits_apply_in_order():
    moved, _ = policy_from_override({"classes": {"money": {"words": ["!invoice", "invoice"]}}})
    assert moved.classes["money"].words[-1] == "invoice"
    gone, _ = policy_from_override({"classes": {"money": {"words": ["escrow", "!escrow"]}}})
    assert "escrow" not in gone.classes["money"].words
    once, _ = policy_from_override({"classes": {"money": {"words": ["invoice"]}}})
    assert once.classes["money"].words.count("invoice") == 1


def test_overrides_can_edit_context_words_without_changing_profile_cues():
    policy, errors = policy_from_override(
        {
            "classes": {
                "money": {"context": ["!bank", "escrow"]},
                "codename": {"tier": "ask", "words": ["harbor"], "context": ["harbor"]},
            }
        }
    )
    assert errors == ()
    assert "bank" not in policy.classes["money"].context
    assert policy.classes["money"].context[-1] == "escrow"
    assert policy.classes["codename"].context == ("harbor",)
    assert policy.cues == DEFAULT.cues and DEFAULT.cues.software
    assert check_profile(policy.as_dict()) == []


def test_default_context_words_belong_to_their_class():
    for name, found in DEFAULT.classes.items():
        assert set(found.context) <= set(found.words), name


def test_profile_validation_reports_invalid_cues_and_allows_omitted_cues():
    profile = packaged_profile()
    profile["cues"] = {"personal": "my", "software": ["!api"], "places": []}
    paths = {error.path for error in check_profile(profile)}
    assert paths == {"$.cues.personal", "$.cues.software[0]", "$.cues.places"}
    del profile["cues"]
    assert check_profile(profile) == []


def test_an_invalid_file_is_not_applied_and_every_error_is_reported(tmp_path):
    write_policy(tmp_path, {"classes": {"health": {"tier": "private"}}, "alerts": {"send": "loud"}})
    policy, errors = load_policy(tmp_path)
    assert policy is DEFAULT
    assert {error.path for error in errors} == {"$.classes.health.tier", "$.alerts.send"}
    assert all(error.message for error in errors)


def test_a_file_that_is_not_json_is_one_error_at_the_root(tmp_path):
    write_policy(tmp_path, '{"alerts": ')
    policy, errors = load_policy(tmp_path)
    assert policy is DEFAULT
    assert [error.path for error in errors] == ["$"]
    assert "line 1" in errors[0].message


def test_nan_fails_json_parsing_and_large_integers_fail_field_validation(tmp_path):
    write_policy(tmp_path, '{"classes": {"money": {"context": [NaN]}}}')
    policy, errors = load_policy(tmp_path)
    assert policy is DEFAULT
    assert [error.path for error in errors] == ["$"]
    write_policy(tmp_path, '{"classes": {"money": {"context": [' + "1" * 4301 + "]}}}")
    policy, errors = load_policy(tmp_path)
    assert policy is DEFAULT
    assert [error.path for error in errors] == ["$.classes.money.context[0]"]


def test_word_removals_cannot_start_with_whitespace():
    paths = error_paths({"classes": {"odd": {"tier": "ask", "words": [" !bluebird", "bluebird"]}}})
    assert paths == {"$.classes.odd.words[0]"}


def test_a_whole_profile_is_not_accepted_as_policy_json():
    assert "$.profile" in error_paths(packaged_profile())


def test_a_wrong_element_of_a_list_condition_points_at_the_element():
    rule = {"id": "mine.list", "if": {"tier": ["ask", "secret"]}, "then": "withhold"}
    assert error_paths({"rules": {"read": [rule]}}) == {"$.rules.read[0].if.tier[1]"}


def test_an_empty_or_repeating_list_condition_points_at_the_list():
    empty = {"id": "mine.empty", "if": {"agent": []}, "then": "summary"}
    repeated = {
        "id": "mine.twice",
        "if": {"place": ["everywhere", "everywhere"]},
        "then": "summary",
    }
    assert error_paths({"rules": {"read": [empty, repeated]}}) == {
        "$.rules.read[0].if.agent",
        "$.rules.read[1].if.place",
    }


def test_a_repeated_word_points_at_the_list():
    assert error_paths({"classes": {"money": {"words": ["escrow", "escrow"]}}}) == {
        "$.classes.money.words"
    }


def test_rule_ids_are_unique_across_both_lists_and_the_later_one_is_reported():
    rules = {
        "write": [{"id": "mine.rule", "then": "store"}],
        "read": [{"id": "mine.rule", "then": "share"}],
    }
    assert error_paths({"rules": rules}) == {"$.rules.read[0].id"}


def test_a_rule_may_name_a_class_the_same_file_adds_before_or_after_it():
    data = {
        "rules": {"read": [{"id": "mine.client", "if": {"class": "client"}, "then": "withhold"}]},
        "classes": {"client": {"tier": "task", "words": ["acme"]}},
    }
    assert error_paths(data) == set()


def test_a_class_condition_must_be_a_class_name():
    rule = {"id": "mine.upper", "if": {"class": "Health"}, "then": "withhold"}
    assert error_paths({"rules": {"read": [rule]}}) == {"$.rules.read[0].if.class"}


def test_profile_checks_require_every_member_and_the_secret_class():
    profile = packaged_profile()
    del profile["alerts"]
    del profile["classes"]["secret"]
    profile["rules"]["read"] = []
    paths = {error.path for error in check_profile(profile)}
    assert paths == {"$", "$.classes", "$.rules.read"}


def test_a_merged_policy_prints_as_a_valid_profile():
    policy, errors = policy_from_override(
        {
            "classes": {"codename": {"tier": "ask", "words": ["bluebird"], "talkOnly": True}},
            "rules": {
                "write": [
                    {"id": "mine.no-cross", "if": {"place": ["everywhere"]}, "then": "refuse"}
                ]
            },
            "places": {"trusted": ["api.example.com"]},
        }
    )
    assert errors == ()
    assert check_profile(policy.as_dict()) == []


@pytest.mark.parametrize("field", ["words", "context", "except"])
def test_word_limits_apply_after_inheritance_and_ordered_edits(field):
    inherited = DEFAULT.as_dict()["classes"]["money"][field]
    edits = [f"word{i}" for i in range(1000 - len(inherited))]
    edits.extend([*inherited, "extra", "!extra"])
    assert len(edits) > 1000
    override = {
        "extends": "kite-default@0.1",
        "classes": {"money": {field: edits}},
        "rules": {"read": [{"id": "mine", "then": "summary"}]},
    }
    policy, errors = policy_from_override(override)
    assert errors == ()
    assert len(policy.as_dict()["classes"]["money"][field]) == 1000
    assert check_profile(policy.as_dict()) == []
    assert policy.read_rules[0].id == "mine"

    edits.pop()
    policy, errors = policy_from_override(override)
    assert [error.path for error in errors] == [f"$.classes.money.{field}"]
    assert policy is DEFAULT


def test_a_policy_cannot_be_changed_in_place():
    with pytest.raises(dataclasses.FrozenInstanceError):
        DEFAULT.send_alert = "high"
    with pytest.raises(TypeError):
        DEFAULT.classes["health"] = DEFAULT.classes["money"]


def test_a_policy_source_reads_the_file_again_only_when_it_changes(tmp_path):
    source = PolicySource(tmp_path)
    assert source.current() == (DEFAULT, ())

    write_policy(tmp_path, {"alerts": {"send": "high"}})
    changed = source.current()
    assert changed[0].send_alert == "high"
    assert source.current() is changed

    write_policy(tmp_path, {"alerts": {"send": "loudest"}})
    assert [error.path for error in source.current()[1]] == ["$.alerts.send"]

    (tmp_path / "policy.json").unlink()
    assert source.current() == (DEFAULT, ())


@pytest.mark.parametrize("replace_file", [False, True], ids=["mtime-changed", "inode-changed"])
def test_a_policy_source_reloads_a_changed_file_at_the_same_size(tmp_path, replace_file):
    path = tmp_path / "policy.json"
    path.write_text('{"alerts": {"send": "high"}}')
    source = PolicySource(tmp_path)
    assert source.current()[0].send_alert == "high"
    before = path.stat()
    destination = tmp_path / "staged.json" if replace_file else path
    destination.write_text('{"alerts": {"send": "any"} }')
    mtime = before.st_mtime_ns if replace_file else before.st_mtime_ns + 10**9
    os.utime(destination, ns=(before.st_atime_ns, mtime))
    if replace_file:
        os.replace(destination, path)
    assert path.stat().st_size == before.st_size
    assert path.stat().st_mtime_ns == mtime
    assert source.current()[0].send_alert == "any"


@needs_permissions
def test_a_policy_source_fails_closed_when_a_file_it_read_becomes_unreadable(tmp_path):
    write_policy(tmp_path, {"alerts": {"send": "high"}})
    path = tmp_path / "policy.json"
    source = PolicySource(tmp_path)
    assert source.current()[0].send_alert == "high"

    # The modification time and size stay as they were: only opening the file tells.
    before = path.stat()
    path.chmod(0)
    try:
        assert (path.stat().st_mtime_ns, path.stat().st_size) == (
            before.st_mtime_ns,
            before.st_size,
        )
        policy, errors = source.current()
        assert policy is DEFAULT
        assert [str(error) for error in errors] == ["$: cannot be read: Permission denied"]
        assert [error.path for error in load_policy(tmp_path)[1]] == ["$"]
    finally:
        path.chmod(0o600)
    # Readable again: read now, not the old error.
    assert source.current()[0].send_alert == "high"


def test_a_policy_json_that_is_not_a_file_is_an_error(tmp_path):
    (tmp_path / "policy.json").mkdir()
    policy, errors = load_policy(tmp_path)
    assert policy is DEFAULT
    assert [error.path for error in errors] == ["$"]


needs_symlinks = pytest.mark.skipif(
    sys.platform == "win32", reason="creating a link may need extra rights here"
)


@needs_symlinks
def test_a_policy_source_fails_closed_while_its_linked_target_is_gone(tmp_path):
    target = tmp_path / "policy-target.json"
    target.write_text('{"alerts": {"send": "high"}}', encoding="utf-8")
    (tmp_path / "policy.json").symlink_to(target)
    source = PolicySource(tmp_path)
    policy, errors = source.current()
    assert (policy.send_alert, errors) == ("high", ())

    staged = tmp_path / "policy-target.moved"
    target.rename(staged)
    policy, errors = source.current()
    assert policy is DEFAULT
    assert [error.path for error in errors] == ["$"]

    assert "cannot be read" in errors[0].message

    staged.rename(target)
    policy, errors = source.current()
    assert (policy.send_alert, errors) == ("high", ())


@pytest.mark.parametrize("home", ["kite-home", "./kite-home", "../kite-home"])
def test_a_relative_kite_home_is_refused(tmp_path, monkeypatch, home):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("KITE_HOME", home)
    for refused in (policy_path, load_policy, PolicySource):
        with pytest.raises(ConfigurationError, match="KITE_HOME is the relative path"):
            refused()


def test_a_kite_home_under_the_home_folder_may_start_with_a_tilde(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    monkeypatch.setenv("KITE_HOME", "~/kite-home")
    assert policy_path() == tmp_path / "kite-home" / "policy.json"


def test_a_policy_source_reports_a_file_that_is_not_utf8(tmp_path):
    source = PolicySource(tmp_path)
    assert source.current() == (DEFAULT, ())
    (tmp_path / "policy.json").write_bytes(b'{"alerts": {"send": "\xff"}}')
    assert [str(error) for error in source.current()[1]] == ["$: is not UTF-8 text"]
    (tmp_path / "policy.json").write_bytes(b'\xef\xbb\xbf{"alerts": {"send": "high"}}')
    assert [error.path for error in source.current()[1]] == ["$"]


@pytest.mark.parametrize("value", ["~", "~/kite-home"])
def test_kite_home_reads_a_tilde_like_both_console_plugins(monkeypatch, value):
    monkeypatch.setenv("KITE_HOME", value)
    assert kite_home() == Path(value).expanduser()


def test_kite_home_refuses_another_users_tilde_like_both_console_plugins(monkeypatch):
    monkeypatch.setenv("KITE_HOME", "~reader/kite")
    with pytest.raises(ConfigurationError, match="relative"):
        kite_home()
