# Research API

The `memoket_kite.research` module retains KITE's advanced artifact and
symbolic-query interfaces for benchmark reproduction and algorithm research.
Applications should use `Memory` instead.

```python
from memoket_kite.research import Codebook, QueryPlan

book = Codebook.load("memory.xml")
result = book.execute(
    QueryPlan.from_dict(
        {
            "queries": [{"select": "facts", "where": {"grep": "marathon"}}],
            "intent": "factual",
        }
    )
)
```

Plan patterns in `grep` and `grep_all`, and `SymbolicQuery.text_pattern`, are
regular expressions matched case-insensitively against fact and line text.
Before one runs, KITE reads its parsed form and refuses shapes whose matching
time can grow exponentially, or as a high power, with the text:

- a repeat over a group that holds a variable-length repeat, such as `(\w+\s?)+`;
- a repeat over alternatives that can begin with the same character or match
  nothing, such as `(a|ab)*`;
- two parts of variable length, repeats or alternatives of different lengths,
  that can match the same text while nothing between them fixes where the
  first ends, such as `\w*\w*!` or `[a-z]+e[a-z]+!`, unless the second is a
  simple repeat that ends the pattern and needs at most 16 characters, as in
  `\braces?.*`;
- more than six variable-length repeats in one sequence;
- a counted repeat of a part that can match nothing, such as `(?=a){5000}`,
  that runs more than 64 times at one place, the counts of such repeats
  nested in one another multiplied;
- counted repeats over a group that must read a character, anything but one
  character or character class, that run more than 16 times at one place in
  all, nested counts multiplied, wherever they stand, in alternatives and
  lookarounds too. Each run costs the engine far more than reading a
  character, so `(?:[^~]{1}){999}|~` is refused while `[^~]{999}|~` and
  `(?:ab){2}` pass;
- more than 16 characters tried at each place where a variable-length part
  can end: its own step, and what follows it that it can also match,
  lookaheads included, such as `\w+(?=.*x)` or `[^,]*` followed by a word of
  sixteen letters; the same limit holds each time a repeat runs, as in
  `(?:a(?=\w{20}))+`. Tests that read no text are tried there whatever the
  text: an anchor counts as two characters and a lookaround as eight. Past
  the step of the variable-length part itself, a run of a repeat over a
  group, anything but one character or character class, counts as sixteen
  besides what it reads, and the runs of repeats nested in it multiply. Each
  time a repeat runs, each alternative in it past the first counts as eight,
  unless the repeat has no upper count, needs one run at most and ends the
  pattern. Nothing is tried again where the rest of the pattern cannot fail,
  as in `\w+(?:'s)?`, and a part that can end at only a few places, such as
  `\d{1,2}`, tries what follows only that often. So `[^~]*(?!~)~` and
  `\b\d{1,2}(?:st|nd|rd|th)?\b` pass, and `[^~]*(?!~)(?!~)~`,
  `[^~]*(?:[^~]{1}){15}~` and `(?:(?:[^~]{1}){1})*~` do not;
- alternatives that can match one stretch of text in more than 16 ways
  together, such as `(?:a|a)` written five times in a row. Each way is tried in
  turn, so each also counts again toward the limit of 16 characters, and
  toward at most six lookaheads that read more than 16 characters;
- a flag turned on or off inside the pattern, such as `(?-i:...)` or `(?s:...)`,
  and a group that turns on ASCII or Unicode matching, such as `(?a:...)`, or
  `(?u:...)` in a pattern that sets `(?a)`;
- a backreference, and a pattern longer than 500 characters.

The time to search a text then grows at most with the square of its length.
A chain of words joined by `.*` or `.+`, such as `jolene.*plan.*teach`, and a
pattern such as `.*a(?=.*b)`, would fall under these rules. They are run as an
ordered search instead: each word is found at its earliest place on the line
after the one before. It matches exactly the texts the regular expression
matches, and each word is searched for once along the text however often the
words repeat. The words of a chain may be alternatives such as `(dog|puppy)` or short
optional parts such as `colou?r`, and its last part may be any pattern the
screen passes, such as `[A-Z][a-z]{2,}`.

When the screen cannot tell whether two character sets share a character, it
assumes they do. The patterns of one plan may total at most 2000 characters;
the executor runs no query for a plan past that, and skips a stage that would
take the plan past it once its `$stage` references are filled in. The
retrieval pipeline adds a pattern to another query, copied from the plan or
made from the question's keywords, only when the pattern passes these checks
and the plan stays within that limit. `QueryPlan` raises
`InvalidQueryError` for a plan that breaks these rules, and the plan compiler
sets aside a candidate that carries one like any other invalid candidate. The
executor applies the same check and treats a refused pattern as one that does
not compile. A plan already in a plan cache that fails these checks raises
`PlanCacheError` (from `memoket_kite.pipeline.compile_plan`) and stays in the cache; the question is not compiled again
in its place. This holds for every cache lookup of an answer, the retry
after a refusal included. Word alternations, `\b` anchors, character classes, counted
repeats such as `\d{4}`, and word chains pass.

`Codebook.load` raises `CodebookLoadError` for a shared agent memory, whose
root is marked governed by a KITE policy. Its notes are read through
`kite recall` or the `kite_memory` MCP server, which apply the policy.

`Codebook`, `Reasoner`, `SymbolicQuery`, `QueryPlan`, profiles, and their
result types are research interfaces. They remain useful for inspecting plans
and reproducing experiments, but are not the stable application API.
