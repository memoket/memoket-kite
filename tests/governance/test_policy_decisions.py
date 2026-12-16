"""Decisions: hard invariants first, then the person's rules, then the profile's rules."""

import pytest

from memoket_kite.governance import Decision, NoteFacts, Request
from memoket_kite.governance.policy import (
    FORGOTTEN,
    Rule,
    default_policy,
    place_of,
    policy_from_override,
    strictest_tier,
)
from memoket_kite.governance.validate import TIERS

DEFAULT = default_policy()
CODEX = Request(agent="codex")


def note(*classes: str, place: str = "same-project", speaker: str = "agent", **facts) -> NoteFacts:
    """A note an agent wrote through the memory server, unless the test says otherwise."""
    return NoteFacts(
        classes=frozenset(classes),
        place=place,
        speaker=speaker,
        origin=facts.pop("origin", "agent"),
        trust=facts.pop("trust", "external"),
        **facts,
    )


def merged(override: dict):
    policy, errors = policy_from_override(override)
    assert errors == ()
    return policy


def test_tiers_run_from_strict_to_loose():
    assert TIERS == ("never", "ask", "task", "open")
    assert strictest_tier(["task", "ask", "open"], default="open") == "ask"
    assert strictest_tier([], default="task") == "task"


def test_a_note_takes_the_strictest_tier_of_its_classes():
    assert DEFAULT.tier_of({"money", "secret"}, "same-project") == "never"
    assert DEFAULT.tier_of({"money"}, "everywhere") == "ask"


def test_a_note_without_a_class_is_task_in_a_project_and_open_everywhere():
    assert DEFAULT.tier_of(set(), "same-project") == "task"
    assert DEFAULT.tier_of(set(), "other-project") == "task"
    assert DEFAULT.tier_of(set(), "everywhere") == "open"


def test_a_class_of_its_own_tier_can_be_looser_than_task():
    policy = merged({"classes": {"public": {"tier": "open", "words": ["changelog"]}}})
    assert policy.tier_of({"public"}, "same-project") == "open"


def test_place_compares_the_note_project_with_the_bound_project():
    assert place_of("everywhere", "a", "b") == "everywhere"
    assert place_of("project", "a", "a") == "same-project"
    assert place_of("project", "a", "b") == "other-project"
    assert place_of("project", "a", None) == "other-project"
    assert place_of("project", None, None) == "other-project"


@pytest.mark.parametrize("place", ["same-project", "other-project"])
def test_default_reads_explain_held_text_even_when_crossing(place):
    request = Request("codex", crossing=True)
    assert DEFAULT.decide_read(note(place=place), request) == Decision("share", "kite.read.default")
    assert DEFAULT.decide_read(note("health", place=place), request) == Decision(
        "summary", "kite.read.sensitive", asked=True, decided_by=frozenset({"health"})
    )
    assert DEFAULT.decide_read(note(speaker="other", place=place), request) == Decision(
        "share", "kite.read.default"
    )


def test_secrets_and_explicit_rules_take_priority_over_author_access():
    own = note("salary", "health", by="codex", speaker="other")
    assert DEFAULT.decide_read(own, CODEX) == Decision("share", "kite.read.own")
    assert DEFAULT.decide_read(own, Request("cursor")) == Decision(
        "summary", "kite.read.sensitive", asked=True, decided_by=frozenset({"salary", "health"})
    )
    assert DEFAULT.decide_read(note("secret", by="codex"), CODEX).action == "withhold"
    rule = {"id": "mine.quotes", "if": {"speaker": "other"}, "then": "summary"}
    policy = merged({"extends": "kite-default@0.1", "rules": {"read": [rule]}})
    assert policy.decide_read(own, CODEX) == Decision("summary", "mine.quotes")


def test_a_never_note_is_refused_and_withheld_whatever_the_persons_rules_say():
    policy = merged(
        {
            "rules": {
                "read": [{"id": "mine.share-all", "then": "share"}],
                "write": [{"id": "mine.store-all", "then": "store"}],
            }
        }
    )
    secret = frozenset({"secret"})
    assert policy.decide_write(note("secret"), CODEX) == Decision(
        "refuse", "kite.write.secret", decided_by=secret
    )
    assert policy.decide_read(note("secret"), CODEX) == Decision(
        "withhold", "kite.read.never", decided_by=secret
    )
    assert policy.decide_read(note(), CODEX) == Decision("share", "mine.share-all")


def test_a_class_raised_to_never_is_held_by_the_same_invariants():
    policy = merged({"classes": {"health": {"tier": "never"}}})
    assert policy.decide_write(note("health"), CODEX) == Decision(
        "refuse", "kite.write.secret", decided_by=frozenset({"health"})
    )


def test_an_agent_cannot_write_back_a_forgotten_note_but_the_person_can():
    policy = merged({"rules": {"write": [{"id": "mine.store-all", "then": "store"}]}})
    by_agent = note(forgotten=True)
    by_person = note(speaker="user", origin="user", trust="user", forgotten=True)
    assert policy.decide_write(by_agent, CODEX) == Decision(
        "refuse", "kite.write.forgotten", decided_by=frozenset({FORGOTTEN})
    )
    assert policy.decide_write(by_person, CODEX) == Decision("store", "mine.store-all")


def test_an_ask_rule_delivers_a_summary_and_says_it_asked():
    policy = merged(
        {"rules": {"read": [{"id": "mine.ask", "if": {"class": "money"}, "then": "ask"}]}}
    )
    assert policy.decide_read(note("money"), CODEX) == Decision(
        "summary", "mine.ask", asked=True, decided_by=frozenset({"money"})
    )


def test_a_refusal_names_the_never_class_that_decided_it_even_for_a_forgotten_note():
    # Forgotten text with a secret beside it: the secret decides, so the caller
    # names the field holding the secret, not the one repeating the forgotten note.
    decision = DEFAULT.decide_write(note("secret", "money", forgotten=True), CODEX)
    assert (decision.rule, decision.decided_by) == ("kite.write.secret", frozenset({"secret"}))


def test_a_persons_rule_names_only_the_classes_its_conditions_matched():
    rules = [
        {"id": "mine.no-health", "if": {"class": "health"}, "then": "refuse"},
        {"id": "mine.no-ask", "if": {"tier": "ask", "agent": "cursor"}, "then": "refuse"},
        {"id": "mine.no-codex", "if": {"agent": "codex"}, "then": "refuse"},
    ]
    policy = merged({"rules": {"write": rules}})
    # The money in one field did not decide; the health in another did.
    health = policy.decide_write(note("money", "health"), CODEX)
    assert (health.rule, health.decided_by) == ("mine.no-health", frozenset({"health"}))
    # A tier condition is decided by every class at the note's tier.
    tier = policy.decide_write(note("money", "salary"), Request("cursor"))
    assert (tier.rule, tier.decided_by) == ("mine.no-ask", frozenset({"money", "salary"}))
    # A rule about the agent alone is decided by nothing in the note.
    agent = policy.decide_write(note("money"), CODEX)
    assert (agent.rule, agent.decided_by) == ("mine.no-codex", frozenset())


def test_a_persons_rule_about_forgotten_notes_names_forgotten():
    policy = merged(
        {"rules": {"write": [{"id": "mine.mine-too", "if": {"forgotten": True}, "then": "refuse"}]}}
    )
    by_person = note(speaker="user", origin="user", trust="user", forgotten=True)
    decision = policy.decide_write(by_person, CODEX)
    assert (decision.rule, decision.decided_by) == ("mine.mine-too", frozenset({FORGOTTEN}))


def test_a_custom_class_named_forgotten_is_never_taken_for_a_repeat():
    policy = merged({"classes": {"forgotten": {"tier": "never", "words": ["violetbeacon"]}}})
    decision = policy.decide_write(note("forgotten"), CODEX)
    assert (decision.rule, decision.decided_by) == ("kite.write.secret", frozenset({"forgotten"}))
    assert FORGOTTEN not in decision.decided_by
    assert FORGOTTEN not in policy.classes


def test_nothing_decided_a_note_that_is_stored_or_shared():
    assert DEFAULT.decide_write(note("health"), CODEX).decided_by == frozenset()
    shared = merged(
        {"rules": {"read": [{"id": "mine.health", "if": {"class": "health"}, "then": "share"}]}}
    )
    assert shared.decide_read(note("health"), CODEX).decided_by == frozenset()
    assert DEFAULT.decide_read(note(speaker="other"), CODEX).decided_by == frozenset()


def test_a_condition_matches_any_listed_agent_and_the_first_matching_rule_wins():
    rules = [
        {"id": "mine.agents", "if": {"agent": ["codex", "cursor"]}, "then": "withhold"},
        {"id": "mine.health", "if": {"class": "health"}, "then": "withhold"},
        {"id": "mine.share-all", "then": "share"},
    ]
    policy = merged({"rules": {"read": rules}})
    assert policy.decide_read(note("health"), Request("cursor")) == Decision(
        "withhold", "mine.agents"
    )
    assert policy.decide_read(note("health"), Request("claude-code")) == Decision(
        "withhold", "mine.health", decided_by=frozenset({"health"})
    )
    assert policy.decide_read(note("money"), Request("claude-code")) == Decision(
        "share", "mine.share-all"
    )


def test_crossing_and_agent_are_read_from_the_request():
    rule = {
        "id": "mine.codex-stays-home",
        "if": {"crossing": True, "place": "other-project", "agent": "codex"},
        "then": "withhold",
    }
    policy = merged({"rules": {"read": [rule]}})
    other = note(place="other-project")
    assert policy.decide_read(other, Request("codex", crossing=True)).rule == (
        "mine.codex-stays-home"
    )
    assert policy.decide_read(other, Request("codex")).rule == "kite.read.default"
    assert policy.decide_read(other, Request("cursor", crossing=True)).rule == "kite.read.default"


def test_a_condition_on_a_fact_the_decision_does_not_have_never_holds():
    rule = Rule(id="mine.cross", then="withhold", when=(("crossing", (True,)),))
    assert not rule.matches({"tier": frozenset({"task"})})
    assert Rule(id="mine.all", then="share").matches({})


def test_a_class_unknown_to_the_policy_is_a_mistake_of_the_caller():
    with pytest.raises(KeyError):
        DEFAULT.tier_of({"wellness"}, "same-project")
