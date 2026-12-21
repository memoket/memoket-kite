"""Plan patterns are screened before they run, so none can stall the executor."""

from __future__ import annotations

import cProfile
import json
import random
import re
import sys
import time
import xml.etree.ElementTree as ET
from pathlib import Path

import pytest

from memoket_kite.core import safe_regex
from memoket_kite.core.algebra import Store, execute_plan
from memoket_kite.core.safe_regex import UnsafePatternError, check_pattern, compile_pattern
from memoket_kite.core.vocab import Vocab
from memoket_kite.defaults import DEFAULT_MEMORY_PROFILE
from memoket_kite.pipeline import answer as answering
from memoket_kite.pipeline import compile_plan as compilation
from memoket_kite.pipeline import retrieve
from memoket_kite.research import Codebook, InvalidQueryError, QueryPlan, SymbolicQuery
from memoket_kite.research.query import MAX_PLAN_PATTERN_CHARACTERS

DEMO = Path(__file__).parents[2] / "examples" / "data" / "demo_codebook.xml"
PROBE = r"(\w+\s?)+Q$"
CHAIN = ".?" * 30 + "Q$"


class Profile:
    KINDS = ("event",)
    COMPILE_PROMPT = "{tree}{entities}{kinds}{units}{today}{question}"


# A stored plan pattern. From Python 3.11 `c++` is a possessive repeat; 3.10 refuses it.
CPP = "c++" if sys.version_info >= (3, 11) else r"c\+\+"

SAFE = [
    "marathon",
    r"\bmarathon\b",
    "run|running|ran",
    "audrey.*dog.*class|audrey.*training",
    r"[A-Z][a-z]+",
    r"[^,]+",
    r"\d{4}-\d{2}",
    "colou?r",
    r"\b(?:moved|relocat\w*)\b",
    "(?:foo|bar)+",
    r"(\w|\d)+",
    "(?:a{2})+",
    "(?!hike|hiking)",
    "(?!)",
    "出货|开发协议",
    "Jolene.*plan.*local engineer.*teach.*stem.*underprivileged",
    "Deborah.*(travel|trip|visit|go|went|journey).*to.*[A-Z][a-z]{2,}",
    r"\w+\s\w+",
    r"\d+-\d+",
    "(?:Jan|Feb|Mar)+",
    r"(?:[a-z]x|[0-9]y)+!",
    r"(?:[^a]x|ay)+!",
    r"(?:\dx|\sy)+!",
    r"\braces?.*",
    r"\bcats?",
    r"\w+\s\w+",
    "(?i:marathon)",
    r"\w+(?=\s)",
    r"meetings?(?= about)",
    r"(?<=\bMr\. )[A-Z]\w+",
    "state|US|America|California|Nevada|Nevada",
    "gift|present|gave|gave|gave|gave|gave|gave",
    f"program|code|python|java|{CPP}|c#|javascript|ruby|perl|php|swift|kotlin",
    "[^,]*abcdefghijklmno",
    "(?:a|a)" * 4 + "x",
    "(?=.*a)" * 6 + "z",
    r"(?u:\w+)",
    r"(?a)\w+\s\w+",
    r"[a-z]+[a-z]{2,}",
    "(?=a){0,1000}x",
    "(?:(?=a){8}){8}x",
    "[^~]*(?!~)~",
    "[^~]*(?=[^~]{7})~",
    "[^~]*" + r"\B" * 7 + "~",
    r"\d+(?!\d)",
    # Repeats over a group that are not tried at each place a variable-length part can end.
    "(?:ab){2}",
    r"(?:\d{2}-){2}\d{4}",
    "colou?r(?:ed|s)?",
    r"\b(?:re)?moved\b",
    r"(?:[A-Z]\.){2,4}",
    "[^~]{999}|~",
    # A last part that cannot fail, and parts that can end at two places only.
    r"\w+(?:'s)?",
    r"\d+(?:st|nd|rd|th)?",
    r"[a-z]+(?:ing|ed)?",
    r"\$\d+(?:\.\d{2})?",
    r"\d+(?:,\d{3})*",
    r"\b\d{1,2}(?:st|nd|rd|th)?\b",
    r"\bmay\s+\d{1,2}(?:st|nd|rd|th)?\b",
]

# Word chains run as an ordered search, so they pass however many words repeat.
CHAINS = [
    ".*the" * 6 + "z",
    ".*a.*a.*a.*a.*z",
    ".*e.*z",
    "Jolene.*plan.*local engineer.*teach.*stem.*underprivileged",
    "Deborah.*(travel|trip|visit|go|went|journey).*to.*[A-Z][a-z]{2,}",
    "Audrey.*(dog|puppy|pet).*buy|make|got",
    "Evan.*live|Evan.*reside|Evan.*close.*beach|Evan.*close.*mountain",
    "intend|reason|motivat|goal|purpose.*Tim.*attend.*book conference",
    r"^\bcolou?r.+?paint.*\bwall$",
    ".*a(?=.*b)",
    ".*a(?:b|c(?=.*d))x",
    "audrey.*" + "x" * 20,
    "Evan.*live|Evan.*near|Evan.*close|Evan.*beach|Evan.*mountain|Evan.*shore|Evan.*coast",
]

UNSAFE = {
    PROBE: "variable-length repeat",
    "(a+)+": "variable-length repeat",
    "(a*)*b": "variable-length repeat",
    "(a{1,3})+": "variable-length repeat",
    r"(\w+){2,30}": "variable-length repeat",
    "(?=(a+)+)": "variable-length repeat",
    "(a|a)*": "alternatives",
    "(a|ab)*c": "alternatives",
    r"(.|\s)*": "alternatives",
    "(?:x|)+": "alternatives",
    r"(a)\1": "backreference",
    "(?P<x>a)(?P=x)": "backreference",
    "(a)?(?(1)b|c)": "backreference",
    "a" * (safe_regex.MAX_PATTERN_LENGTH + 1): "longer than",
    r"(?:\sa|[^\x00-\x0c\x0e-\uffff]a)+!": "alternatives",
    r"(?:\sa|[\u1ff0-\u200f]a)+!": "alternatives",
    r"(?:\dz|[\u0e4f-\u0e5a]z)+!": "alternatives",
    r"(?:\u017fa|sa)+!": "alternatives",
    CHAIN: "fixes where the first ends",
    ".*.*.*.*Q": "fixes where the first ends",
    r"\w*\w*\w*\w*\w*!": "fixes where the first ends",
    r"\w+\s*\w+!": "fixes where the first ends",
    r"[^x]*?.\W+.x{0,4}[ab]{2}Q$": "fixes where the first ends",
    r"[a-z]+e[a-z]+e[a-z]+!": "fixes where the first ends",
    "(?:x|)" * 80 + "y": "fixes where the first ends",
    ".*the" * 7 + "z": "more than 6 variable-length repeats",
    "(?-i:(?:[^A]x|ax)+)!": "changes a matching flag",
    "(?s:a.*b.*c)": "changes a matching flag",
    "(?a:(?:\\Wx|\u00e9x)+)!": "changes a matching flag",
    "(?a)(?:\\Wx|\u00e9x)+!": "alternatives",
    "(?s)a.*b.*c": "fixes where the first ends",
    ".*a(?=.*a(?=.*b))": "characters at each place",
    ".*e(?=.*e(?=.*e(?=.*zq)))": "characters at each place",
    "(?=.*a(?=.*b))": "characters at each place",
    r"\w*a(?=\w*b)": "characters at each place",
    r"\w+(?=.*x)": "characters at each place",
    r"\w+\w{20}!": "characters at each place",
    "[^,]*abcdefghijklmnop": "characters at each place",
    "(?:a(?=\\w{20}))+x": "each time a repeat runs",
    "(?:a|a)" * 5 + "x": "in more than 16 ways",
    "(?:ab|[ab]b)" * 5 + "x": "in more than 16 ways",
    "(?:x|x)" * 4 + r"\S+!": "counting each way",
    "(?:x|x)" + "(?=.*a)" * 4 + "z": "lookaheads or lookbehinds",
    "(?=.*a)" * 7 + "z": "lookaheads or lookbehinds",
    r"(?a)(?u:a.*\w.*z)": "changes a matching flag",
    r"(?a)(?:\Wx|(?u:\w)x)+!": "changes a matching flag",
    "(?:(?=a){5000}){20}x": "can match nothing",
    "(?=a){100000}x": "can match nothing",
    "(?:){100000}x": "can match nothing",
    "(?:(?=a){9}){8}x": "can match nothing",
    "a*a{1000,}": "fixes where the first ends",
    "[a-z]*[a-z]{1000,}": "fixes where the first ends",
    # Tests that read nothing, tried at every place an open part can end.
    "[^~]*(?!~){64}~": "characters at each place",
    "[^~]*(?:(?!~){8}){8}~": "characters at each place",
    "(?=[^~]*(?!~){64}~)": "characters at each place",
    r"[^~]*\b(?!~){64}~": "characters at each place",
    "[^~]*(?!~)(?!~)~": "characters at each place",
    "[^~]*" + "(?!~)" * 16 + "~": "characters at each place",
    "[^~]*" + r"\B" * 96 + "~": "characters at each place",
    "[^~]*(?=[^~]{15})~": "characters at each place",
    "[^~]*(?:){1}~": "characters at each place",
    "[^~]+(?:){0,3}" + r"\B" * 2 + "[~#]": "characters at each place",
    "(?:[^~](?!~){64})+~": "each time a repeat runs",
    "(?:x(?=x{15}))+!": "each time a repeat runs",
    # Repeats over a group, each run of which costs the engine far more than a
    # character, nested ones multiplied.
    "[^~]*(?:[^~]{1}){15}~": "characters at each place",
    "[^~]*(?:(?:(?:(?:(?:[^~]{1}){1}){1}){1}){1}){15}~": "characters at each place",
    "[^~]*(?:(?:[^~]{1}){1}){1}~": "characters at each place",
    "[^~]*(?:(?:~~){1}){1}~": "characters at each place",
    "[^~]*([^~]){8}~": "characters at each place",
    "[^~]*(?=(?:[^~]{1}){7})~": "characters at each place",
    "(?:(?:[^~]{1}){1})*~": "each time a repeat runs",
    "(?:(?=(?:[^~]{1}){15})){64}~": "each time a repeat runs",
    # The same runs wherever the repeat stands: at the start, in alternatives
    # of different widths and in lookarounds.
    "(?:[^~]{1}){999}|~": "counted repeats over groups",
    "([^~]){999}|~": "counted repeats over groups",
    "(?:[^~](?!~)){999}|~": "counted repeats over groups",
    "(?:[^~]{1}){999,}|~": "counted repeats over groups",
    "(?:[^~]{1}){17}": "counted repeats over groups",
    "(?:(?:[^~]{1}){9}){1}(?:[^~]{1}){8}": "counted repeats over groups",
    "|".join(f"(?:\\S{{1}}|\\s){{{n}}}" for n in range(900, 927)) + "|~": "over groups",
    "|".join(f"(?:[^~]{{1}}){{{n}}}~" for n in range(9, 11)): "counted repeats over groups",
    "(?!(?:[^~]{1}){999})" * 6 + "~": "counted repeats over groups",
    "(?:(?:(?:(?:(?:[^~]{1}){1}){1}){1}){1}){15}|~": "each time a repeat runs",
    # Alternatives tried each time a repeat runs.
    "(?:e[^~]|t[^~]|a[^~]|[^eta~][^~])*~": "alternatives included",
    "(?:a|b|c|d|e|f|g|h|[^a-h~])*~": "alternatives included",
    "(?:t|a|[^ta~]){8}": "alternatives included",
    "(?:Jan|Feb|Mar){2,}": "alternatives included",
}


def _filled(alternative, *, around=("(?:", ")+")):
    """A pattern of as many numbered alternatives as fit within the length limit."""
    parts: list[str] = []
    while True:
        candidate = around[0] + "|".join([*parts, alternative(len(parts))]) + around[1]
        if len(candidate) > safe_regex.MAX_PATTERN_LENGTH:
            return around[0] + "|".join(parts) + around[1]
        parts.append(alternative(len(parts)))


NEAR_LIMIT = {
    "alternatives": _filled(lambda i: chr(0x4E00 + i) + "x"),
    "small ranges": _filled(lambda i: f"[\\u{0x1000 + 256 * i:04x}-\\u{0x10FF + 256 * i:04x}]x"),
    "negated classes": _filled(lambda i: f"[^{chr(0x4E00 + i)}]{chr(0x5E00 + i)}"),
    "classes": _filled(lambda i: f"[\\d{chr(0x600 + 10 * i)}-{chr(0x609 + 10 * i)}]x"),
    "sequences": _filled(
        lambda i: f"{chr(0x4E00 + i)}.*{chr(0x5E00 + i)}{chr(0x6E00 + i)}.*!", around=("", "")
    ),
    "nesting": "(" * 160 + "a*" + ")" * 160,
}


@pytest.mark.parametrize("pattern", SAFE + CHAINS)
def test_ordinary_patterns_pass_the_screen_and_validation(pattern):
    check_pattern(pattern)
    QueryPlan.from_dict({"queries": [{"select": "facts", "where": {"grep": pattern}}]})


@pytest.mark.parametrize("pattern", CHAINS)
def test_a_word_chain_runs_as_an_ordered_search(pattern):
    assert not isinstance(compile_pattern(pattern), re.Pattern)


CHAIN_TEXTS = [
    "",
    "Jolene plans to ask a local engineer to teach STEM to underprivileged kids",
    "jolene plan\nlocal engineer teach stem underprivileged",
    "Deborah went to Paris",
    "Deborah went to\nParis",
    "audrey: my dog wants to buy a toy",
    "we make bread",
    "Evan lives close to the beach",
    "the goal",
    "purpose: Tim will attend the book conference",
    "colour of the paint on the wall",
    "Colour then paint\nwall",
    "the the the the the the z",
    "aaaa z",
    "e\nz",
    "wall\ncolor paint wall",
    "a b",
    "b a",
    "a\nb",
    "ac d",
    "acx d",
    "audrey " + "x" * 20,
    "Evan lives near the coast",
    "Evan\nnear",
]


def test_an_ordered_search_matches_exactly_what_the_expression_matches():
    rng = random.Random(7)
    alphabet = "a eztheJolen\nplachrbdx"
    texts = CHAIN_TEXTS + [
        "".join(rng.choice(alphabet) for _ in range(rng.randint(0, 40))) for _ in range(400)
    ]
    for pattern in CHAINS:
        ordered, expression = compile_pattern(pattern), re.compile(pattern, re.I)
        for text in texts:
            assert bool(ordered.search(text)) == bool(expression.search(text)), (pattern, text)


SIZE = 2000  # the note field limit, past the longest stored line
ENGLISH = ("The quick brown fox jumps over the lazy dog. " * SIZE)[:SIZE]
HOSTILE = [
    (".*the" * 6 + "z", ("the " * SIZE)[:SIZE]),
    (".*the" * 6 + "z", ("the\n" * SIZE)[:SIZE]),
    (".*a.*a.*a.*a.*z", "a" * SIZE),
    (
        "Jolene.*plan.*local engineer.*teach.*stem.*underprivileged",
        ("Jolene plan local engineer teach stem " * SIZE)[:SIZE],
    ),
    (
        "Jolene.*plan.*local engineer.*teach.*stem.*underprivileged",
        ("Jolene plan local engineer teach stem\n" * SIZE)[: SIZE - 15] + "underprivileged",
    ),
    ("a.*b.*c.*d.*e.*[a-z]{2,}[0-9]", ("abcde" * SIZE)[:SIZE]),
    (r"[a-z]*[0-9]!", "a" * SIZE),
    (r"\w+\s\w+!", "a" * SIZE),
    (r"(?:the|a)*the!", "a" * SIZE),
    (r"(\w|\d)+!", "1" * SIZE),
    (r"(the|a)*?[ab]{2}\w{2}Q", "a" * SIZE),  # the slowest of 4,352 random accepted patterns
    (".*a(?=.*b)", "a" * SIZE),
    (".*the(?=.*zzz)", ("the " * SIZE)[:SIZE]),
    (".*" + "x" * 14 + "Q", "x" * SIZE),
    ("(?:x|x)" * 4 + "x+!", "x" * SIZE),
    ("(?:x(?=x{7}))+!", "x" * SIZE),
    ("[^~]*(?=[^~]{7})~", ENGLISH),
    ("[^~]*(?!~)" + r"\B" * 3 + "~", ENGLISH),
    ("[^~]*" + r"\B" * 7 + "~", ENGLISH),
    ("(?=.*a)" * 6 + "z", "x" * (SIZE - 1) + "a"),
]


def _within_budget(run):
    """Bound work in the screen per uncached pattern, including nested groups."""
    safe_regex._verdict.cache_clear()
    profile = cProfile.Profile(timer=lambda: 0)
    result = profile.runcall(run)
    calls = sum(
        entry.callcount
        for entry in profile.getstats()
        if getattr(entry.code, "co_filename", None) == safe_regex.__file__
    )
    patterns = safe_regex._verdict.cache_info().misses
    assert 0 < calls <= 64 * safe_regex.MAX_PATTERN_LENGTH * patterns
    return result


def _search_cost(matcher, text):
    """Average CPU cost over three clock ticks, even on coarse Windows clocks."""
    start = last = time.thread_time_ns()
    searches = 0
    for _ in range(3):
        while True:
            assert not matcher.search(text)
            searches += 1
            now = time.thread_time_ns()
            if now > last:
                last = now
                break
    return (last - start) / searches


@pytest.mark.parametrize(("pattern", "text"), HOSTILE, ids=lambda value: str(value)[:24])
def test_an_accepted_pattern_stays_bounded_on_hostile_text(pattern, text):
    matcher = compile_pattern(pattern)
    short = text[-len(text) // 8 :]
    scale = len(text) / len(short)
    baseline = _search_cost(matcher, short)
    assert _search_cost(matcher, text) < 4 * scale**2 * baseline


def test_a_pattern_that_matches_ascii_only_runs_as_the_expression_does():
    texts = ["a\u00e9z", "a1z", "az", "a z", "\u00e9"]
    for pattern in (r"(?a)a.*\w.*z", r"(?a)\w+", r"(?u:a.*\w.*z)"):
        ordered, expression = compile_pattern(pattern), re.compile(pattern, re.I)
        for text in texts:
            assert bool(ordered.search(text)) == bool(expression.search(text)), (pattern, text)
    with pytest.raises(UnsafePatternError):
        compile_pattern(r"(?a)(?u:a.*\w.*z)")


# Repeats that read nothing yet run their count, a last repeat that needs more
# characters than the text holds at each place, nested repeats over a group,
# and alternatives of different widths that each repeat a group.
COUNTED = [
    ("(?:(?=a){5000}){20}x", "a" * SIZE),
    ("(?=a){100000}x", "a" * SIZE),
    ("[a-z]*[a-z]{1000,}", "a" * 999 + " " * (SIZE - 999)),
    ("[^~]*(?!~){64}~", ENGLISH),
    ("(?:[^~](?!~){64})+~", ENGLISH),
    ("(?=[^~]*(?!~){64}~)", ENGLISH),
    ("[^~]*(?:(?:(?:(?:(?:[^~]{1}){1}){1}){1}){1}){15}~", ENGLISH),
    ("|".join(f"(?:\\S{{1}}|\\s){{{n}}}" for n in range(2001, 2027)) + "|~", ENGLISH),
]


@pytest.mark.parametrize(("pattern", "text"), COUNTED, ids=lambda value: str(value)[:24])
def test_counted_repeats_cannot_stall_the_executor(tmp_path, pattern, text):
    """Run as written, each takes Python's engine most of a second or more on this text."""
    with pytest.raises(UnsafePatternError):
        check_pattern(pattern)
    tree = ET.parse(DEMO)
    tree.getroot().find(".//fact").text = text
    path = tmp_path / "book.xml"
    tree.write(path, encoding="utf-8", xml_declaration=True)
    store, vocab = Store.load([str(path)])
    plan = {"queries": [{"select": "facts", "where": {"grep": pattern}}]}
    rows, _ = _within_budget(lambda: execute_plan(store, vocab, plan, speakers=store.speakers))
    assert rows


@pytest.mark.parametrize(("pattern", "reason"), UNSAFE.items())
def test_runaway_shapes_are_refused_quickly(pattern, reason):
    def check():
        with pytest.raises(UnsafePatternError, match=reason):
            check_pattern(pattern)

    _within_budget(check)


@pytest.mark.parametrize("pattern", list(NEAR_LIMIT.values()), ids=list(NEAR_LIMIT))
def test_the_screen_stays_quick_on_patterns_near_the_length_limit(pattern):
    assert len(pattern) <= safe_regex.MAX_PATTERN_LENGTH
    re.compile(pattern)

    def check():
        try:
            check_pattern(pattern)
        except UnsafePatternError:
            pass

    _within_budget(check)


def test_a_plan_at_the_pattern_limit_validates_quickly_and_one_past_it_is_refused():
    pattern = NEAR_LIMIT["alternatives"]
    patterns = [
        pattern.replace("x", chr(0x3041 + n))
        for n in range(MAX_PLAN_PATTERN_CHARACTERS // len(pattern))
    ]
    plan = {"queries": [{"select": "facts", "where": {"grep_all": patterns}}]}
    _within_budget(lambda: QueryPlan.from_dict(plan))
    over = ["marathon"] * (MAX_PLAN_PATTERN_CHARACTERS // len("marathon") + 1)
    with pytest.raises(InvalidQueryError, match="may total at most"):
        QueryPlan.from_dict({"queries": [{"select": "facts", "where": {"grep_all": over}}]})


@pytest.mark.parametrize("pattern", ["[", "a{99999999999999999999}", "x{4294967296}"])
def test_the_screen_tells_an_invalid_pattern_from_an_unsafe_one(pattern):
    with pytest.raises(re.error) as invalid:
        check_pattern(pattern)
    assert not isinstance(invalid.value, UnsafePatternError)
    with pytest.raises(InvalidQueryError, match="invalid plan grep pattern"):
        QueryPlan.from_dict({"queries": [{"select": "facts", "where": {"grep": pattern}}]})
    store, vocab = Store.load([str(DEMO)])
    plan = {"queries": [{"select": "lines", "where": {"grep": pattern}}]}
    assert execute_plan(store, vocab, plan, speakers=store.speakers)[0] == []


def test_nested_lookaheads_cannot_stall_the_executor(tmp_path):
    pattern = ".*e(?=.*e(?=.*e(?=.*zq)))"
    with pytest.raises(InvalidQueryError, match="unsafe plan grep pattern"):
        QueryPlan.from_dict({"queries": [{"select": "facts", "where": {"grep": pattern}}]})
    tree = ET.parse(DEMO)
    tree.getroot().find(".//fact").text = (
        "We met to review the release plan, and everyone agreed. " * 9
    )[:500]
    path = tmp_path / "book.xml"
    tree.write(path, encoding="utf-8", xml_declaration=True)
    store, vocab = Store.load([str(path)])
    plan = {"queries": [{"select": "facts", "where": {"grep": pattern}}]}
    rows, _ = _within_budget(lambda: execute_plan(store, vocab, plan, speakers=store.speakers))
    invalid = {"queries": [{"select": "facts", "where": {"grep": "["}}]}
    assert rows == execute_plan(store, vocab, invalid, speakers=store.speakers)[0]


def test_plan_validation_refuses_the_probe_in_every_pattern_field():
    def validate():
        for where, label in (
            ({"grep": PROBE}, "unsafe plan grep pattern"),
            ({"grep_all": ["marathon", PROBE]}, "unsafe plan grep_all pattern"),
        ):
            with pytest.raises(InvalidQueryError, match=label):
                QueryPlan.from_dict({"queries": [{"select": "facts", "where": where}]})
        with pytest.raises(InvalidQueryError, match="unsafe text_pattern"):
            SymbolicQuery(text_pattern=PROBE)

    _within_budget(validate)


@pytest.mark.parametrize("select", ["facts", "lines", "units"])
def test_the_executor_handles_an_unsafe_pattern_like_an_invalid_one(select):
    store, vocab = Store.load([str(DEMO)])
    results = {}
    for pattern in (PROBE, CHAIN, "["):
        plan = {"queries": [{"select": select, "where": {"grep": pattern}}]}
        rows, _ = _within_budget(lambda: execute_plan(store, vocab, plan, speakers=store.speakers))
        results[pattern] = [row["id"] for row in rows]
    assert results[PROBE] == results[CHAIN] == results["["]


def test_the_executor_screens_grep_all_too():
    store, vocab = Store.load([str(DEMO)])
    plan = {"queries": [{"select": "facts", "where": {"grep_all": ["marathon", PROBE]}}]}
    rows, _ = _within_budget(lambda: execute_plan(store, vocab, plan, speakers=store.speakers))
    assert rows


def test_an_unsafe_compiled_candidate_is_skipped_like_any_invalid_one(monkeypatch):
    responses = iter(
        (
            {"queries": [{"select": "facts", "where": {"grep": PROBE}}], "intent": "factual"},
            {"queries": [{"select": "facts", "where": {"grep": "marathon"}}], "intent": "factual"},
        )
    )
    monkeypatch.setattr(compilation, "llm_json", lambda *args, **kwargs: next(responses))
    book = Codebook.load(DEMO)
    plan = compilation.compile_plan(
        "Who trains for a marathon?",
        Vocab(),
        book._store,
        Profile,
        model="test:model",
        scorer=lambda candidate: 1.0,
        n_candidates=2,
    )
    assert plan["queries"][0]["where"] == {"grep": "marathon"}


def test_an_accepted_pattern_filters_facts_as_the_expression_does():
    store, vocab = Store.load([str(DEMO)])
    for pattern in (r"\braces?.*", "marathon.*training|alice", ".*a.*e.*n"):
        plan = {"queries": [{"select": "facts", "where": {"grep": pattern}}]}
        rows, _ = execute_plan(store, vocab, plan, speakers=store.speakers)
        expected = {i for i, fact in store.facts.items() if re.search(pattern, fact.text, re.I)}
        assert {row["id"] for row in rows if row["type"] == "fact"} == expected


def _warm_cache(tmp_path, monkeypatch, cached: dict) -> tuple[Path, list]:
    """A plan cache holding `cached` for one question, and a record of compiler calls."""
    book = Codebook.load(DEMO)
    calls: list = []

    def compiler(*args, **kwargs):
        calls.append(args)
        return {
            "queries": [{"select": "facts", "where": {"grep": "marathon"}}],
            "intent": "factual",
        }

    monkeypatch.setattr(compilation, "llm_json", compiler)
    compilation.compile_plan(
        "Who races?", book._vocab, book._store, Profile, model="test:model", cache_dir=str(tmp_path)
    )
    (entry,) = tmp_path.glob("*.json")
    entry.write_text(json.dumps(cached), "utf-8")
    calls.clear()
    return entry, calls


def test_a_cached_plan_that_passed_before_is_returned_without_compiling(tmp_path, monkeypatch):
    cached = {
        "queries": [{"select": "facts", "where": {"grep": r"\braces?.*"}}],
        "intent": "factual",
    }
    entry, calls = _warm_cache(tmp_path, monkeypatch, cached)
    before = entry.read_bytes()
    book = Codebook.load(DEMO)
    plan = compilation.compile_plan(
        "Who races?", book._vocab, book._store, Profile, model="test:model", cache_dir=str(tmp_path)
    )
    assert plan == cached and calls == [] and entry.read_bytes() == before


def test_a_cached_plan_the_screen_now_refuses_fails_without_compiling(tmp_path, monkeypatch):
    cached = {"queries": [{"select": "facts", "where": {"grep": PROBE}}], "intent": "factual"}
    entry, calls = _warm_cache(tmp_path, monkeypatch, cached)
    before = entry.read_bytes()
    book = Codebook.load(DEMO)
    message = f"plan screen version {safe_regex.SCREEN_VERSION}.*is kept"
    with pytest.raises(compilation.PlanCacheError, match=message):
        compilation.compile_plan(
            "Who races?",
            book._vocab,
            book._store,
            Profile,
            model="test:model",
            cache_dir=str(tmp_path),
        )
    assert calls == [] and entry.read_bytes() == before


def test_anchor_normalization_keeps_a_plan_within_the_pattern_budget():
    store, vocab = Store.load([str(DEMO)])
    pattern = "a" * 400
    head = [{"op": "head", "n": 1}]
    plan = {
        "queries": [
            {"select": "facts", "where": {"grep": pattern, "grep_all": [pattern] * 3}},
            {"select": "facts", "where": {}, "pipe": head},
            {"select": "facts", "where": {}, "pipe": head},
        ],
        "intent": "factual",
    }
    QueryPlan.from_dict(plan)
    anchors = retrieve._extract_question_anchors("Who?", store.speakers)
    retrieve._normalize_plan(plan, "Who?", vocab, DEFAULT_MEMORY_PROFILE, anchors)
    assert [query["where"].get("grep") for query in plan["queries"]] == [pattern, pattern, None]
    QueryPlan.from_dict(plan)


def test_anchor_normalization_leaves_out_a_keyword_grep_the_screen_refuses():
    store, vocab = Store.load([str(DEMO)])
    head = [{"op": "head", "n": 1}]
    for question, grep in (
        ("Who is " + "a" * 501 + "?", None),
        ("Who trains for a marathon?", "for|marathon|trains|who"),
    ):
        plan = {"queries": [{"select": "facts", "where": {}, "pipe": head}], "intent": "factual"}
        anchors = retrieve._extract_question_anchors(question, store.speakers)
        retrieve._normalize_plan(plan, question, vocab, DEFAULT_MEMORY_PROFILE, anchors)
        assert plan["queries"][0]["where"].get("grep") == grep
        QueryPlan.from_dict(plan)


def test_a_stage_past_the_pattern_budget_once_its_references_are_filled_in_is_skipped():
    store, vocab = Store.load([str(DEMO)])
    wide = "marathon|" + "q" * 491
    plan = {
        "stages": [
            {"name": "s1", "select": "facts", "where": {"grep": wide, "grep_all": [wide] * 3}},
            {"name": "s2", "select": "facts", "where": {"grep": "$s1.date"}},
        ]
    }
    plan["stages"][0]["where"]["grep_all"][2] = wide[:492]
    QueryPlan.from_dict(plan)  # 2000 characters as written; $s1.date fills in 10
    rows, trace = execute_plan(store, vocab, plan, speakers=store.speakers)
    assert rows
    assert {"stage": "stage", "name": "s2", "skipped": "pattern_limit"} in trace.stages


class ReplanProfile(Profile):
    REFUSAL_REPLAN = True
    ANSWER_PROMPT = "{policies}{today}{question}{evidence}"
    ATTRIBUTION_ANSWER = "{who}: {quote}"

    @staticmethod
    def keywords(question: str) -> list[str]:
        return []


@pytest.mark.parametrize("lookup", ["first", "refusal retry"])
def test_a_cached_plan_the_screen_now_refuses_stops_the_answer_at_either_lookup(
    tmp_path, monkeypatch, lookup
):
    book = Codebook.load(DEMO)
    plan = {"queries": [{"select": "facts", "where": {"grep": "marathon"}}], "intent": "factual"}
    monkeypatch.setattr(
        compilation, "llm_json", lambda *args, **kwargs: json.loads(json.dumps(plan))
    )
    monkeypatch.setattr(
        answering, "llm_json", lambda *args, **kwargs: {"answer": "No information", "evidence": []}
    )
    written: list[str] = []
    writing = compilation._write_cached_plan

    def recording(path, plan):
        written.append(path)
        writing(path, plan)

    monkeypatch.setattr(compilation, "_write_cached_plan", recording)

    def run():
        return answering.answer(
            book._store,
            book._vocab,
            ReplanProfile,
            "Who races?",
            model="test:model",
            plan_cache=str(tmp_path),
        )

    run()
    assert len(written) == 2  # the first plan, then the one the refusal retry compiled
    refused = {"queries": [{"select": "facts", "where": {"grep": PROBE}}], "intent": "factual"}
    entry = Path(written[0 if lookup == "first" else 1])
    entry.write_text(json.dumps(refused), "utf-8")
    with pytest.raises(compilation.PlanCacheError, match="is kept"):
        run()
    assert json.loads(entry.read_text("utf-8")) == refused


def test_the_executor_runs_no_query_for_a_plan_over_the_pattern_budget():
    store, vocab = Store.load([str(DEMO)])
    over = ["marathon"] * (MAX_PLAN_PATTERN_CHARACTERS // len("marathon") + 1)
    plan = {"queries": [{"select": "facts", "where": {"grep_all": over}}]}
    rows, trace = execute_plan(store, vocab, plan, speakers=store.speakers)
    assert rows == [] and trace.stages[0]["stage"] == "refused"
