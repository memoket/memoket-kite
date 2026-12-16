"""Screen the regular expressions a query plan asks KITE to run.

Plan patterns in ``grep`` and ``grep_all`` run case-insensitively over every
candidate fact and line. Python's engine backtracks, so some pattern shapes
take time that grows exponentially, or as a high power, with the text, and one
call would stall the process that serves the memory. The screen reads the
parsed pattern, without running it, and refuses:

- a pattern longer than ``MAX_PATTERN_LENGTH`` characters;
- a backreference, or a conditional on an earlier group;
- a flag changed inside the pattern, other than one that changes nothing here,
  such as ``(?i:...)``; a group that turns on ASCII or Unicode matching, such
  as ``(?a:...)``, or ``(?u:...)`` in a pattern that sets ``(?a)``, is refused
  too;
- a repeat that can run more than once over a body holding a variable-length
  repeat, such as ``(\\w+\\s?)+``;
- a repeat that can run more than once over alternatives that can begin with
  the same character, or that can match nothing, such as ``(a|ab)*``;
- two parts of variable length in one sequence, repeats or alternatives of
  different lengths, that can match the same text while nothing between them
  fixes where the first ends, such as ``\\w*\\w*!`` or ``[a-z]+e[a-z]+!``,
  unless the second is a simple repeat that ends the pattern and needs at
  most ``MAX_READ_AHEAD`` characters, such as ``\\braces?.*``, so each place
  the first can end is tried against no more than those;
- more than ``MAX_SEQUENCE_REPEATS`` variable-length parts in one sequence;
- a counted repeat of a part that can match nothing, such as ``(?=a){5000}``,
  that runs more than ``MAX_IDLE_RUNS`` times at one place, the counts of
  such repeats nested in one another multiplied, since the engine runs it
  its least count whatever the text;
- counted repeats over a group that must read a character, anything but one
  character test, that run more than ``MAX_GROUP_RUNS`` times at one place
  in all, nested counts multiplied, wherever they stand, in alternatives and
  lookarounds too. The engine runs such a group one run at a time, at far
  more than the cost of a character each, so ``(?:[^~]{1}){999}|~`` is
  refused while ``[^~]{999}|~`` and ``(?:ab){2}`` pass. A repeat with no
  upper count runs its least count there;
- more than ``MAX_READ_AHEAD`` characters tried at each place where a
  variable-length part can end: its own step, and what follows it that it can
  also match, lookaheads included, such as ``\\w+(?=.*x)`` or ``[^,]*`` followed
  by a word of sixteen letters; the same limit holds each time a repeat runs,
  as in ``(?:a(?=\\w{20}))+``. Tests that read no text are tried there
  whatever the text: an anchor counts as two characters and a lookaround as
  ``IDLE_TEST_COST``. Past the step of the variable-length part itself, a
  run of a repeat over a group, anything but one character test, counts as
  twice that besides what it reads, and the runs of repeats nested in it
  multiply. Each time a repeat runs, each alternative in it past the first
  counts as a lookaround, unless the repeat has no upper count, needs one run
  at most and ends the pattern. Nothing is tried again where the rest of the
  pattern cannot fail, as in ``\\w+(?:'s)?``, and parts that can end at fewer
  than ``MAX_READ_AHEAD`` places, such as ``\\d{1,2}``, try what follows
  only that often. So ``[^~]*(?!~)~`` and ``\\b\\d{1,2}(?:st|nd|rd|th)?\\b``
  pass while ``[^~]*(?!~)(?!~)~``, ``[^~]*(?:){1}~``,
  ``[^~]*(?:[^~]{1}){15}~`` and ``(?:(?:[^~]{1}){1})*~`` do not;
- alternatives that can match one stretch of text in more than ``MAX_PATHS``
  ways together, such as ``(?:a|a)`` written five times in a row, since each
  way is tried in turn. Each way also counts again toward the limit above, and
  toward at most ``MAX_SEQUENCE_REPEATS`` lookaheads that read more than
  ``MAX_READ_AHEAD`` characters.

So the time to search a text grows at most with the square of its length, by
a factor these limits bound.

A chain of words joined by ``.*``, such as ``jolene.*plan.*teach``, would fall
under the rule on parts of variable length, and ``.*a(?=.*b)`` under the
limit on what is tried after one. Such a pattern is run another way instead:
as an ordered search that finds each word at its earliest place on the line
after the one before. It matches exactly the texts the regular expression
matches, and searches for each word once along the text, however often the
words repeat. The words may be alternatives such as ``(dog|puppy)`` or short
optional parts such as ``colou?r``, and the last part of the chain may be any
pattern the screen passes, such as ``[A-Z][a-z]{2,}``.

Two character sets are taken to share a character unless the screen can show
that they do not, so an unusual set is refused rather than passed. Each
character set is compared once over a bounded set of witness characters, so
the work stays small for any pattern within the length limit.
"""

from __future__ import annotations

import re
from functools import lru_cache
from typing import Protocol

try:  # Python 3.11 and later
    from re import _compiler, _parser
    from re import _constants as _sre
except ImportError:  # Python 3.10
    import sre_compile as _compiler
    import sre_constants as _sre
    import sre_parse as _parser

MAX_PATTERN_LENGTH = 500
MAX_PLAN_PATTERN_CHARACTERS = 2000  # grep and grep_all patterns of one plan together
MAX_SEQUENCE_REPEATS = 6
MAX_READ_AHEAD = 16  # characters tried at each place a variable-length repeat can end
MAX_PATHS = 16  # ways alternatives together may match one stretch of text
MAX_IDLE_RUNS = 64  # runs of repeated parts that read nothing, at one place
MAX_GROUP_RUNS = 16  # runs of counted repeats over groups that read, at one place
IDLE_TEST_COST = 8  # characters a lookaround, or an alternative in a repeat, counts as
SCREEN_VERSION = 5
"""Raised whenever the screen starts to refuse a shape an earlier version passed."""

_SMALL_RANGE = 256  # a range up to this size is compared character by character
_ENUMERATED = 1024  # at most this many range characters per pattern
_CHAIN_ALTERNATIVES = 16  # a chain's alternatives, once spread out, are run one by one
_SHAPE_REPEAT = 64  # a counted repeat of one character up to this count is compared by place
_RUN_COST = 2 * IDLE_TEST_COST  # characters one run of a repeat over a group counts as
_UNBOUNDED = _sre.MAXREPEAT
_EXPONENTIAL = "so matching time can grow exponentially with the text"
_STEEP = "so matching time can grow steeply with the text"
# Flags a group may set that change nothing for a case-insensitive str pattern,
# unless the pattern matches ASCII only, where Unicode matching changes classes.
_HARMLESS_FLAGS = re.IGNORECASE | re.UNICODE | re.VERBOSE

_REPEATS = tuple(
    op
    for op in (
        _sre.MAX_REPEAT,
        _sre.MIN_REPEAT,
        getattr(_sre, "POSSESSIVE_REPEAT", None),
    )
    if op is not None
)
_ATOMIC = getattr(_sre, "ATOMIC_GROUP", None)
_ZERO_WIDTH = (_sre.AT, _sre.ASSERT, _sre.ASSERT_NOT)
_CHARACTERS = (_sre.LITERAL, _sre.NOT_LITERAL, _sre.ANY, _sre.IN)
_EVERYTHING = r"[\s\S]"
_CLASSES = {
    _sre.CATEGORY_DIGIT: r"\d",
    _sre.CATEGORY_NOT_DIGIT: r"\D",
    _sre.CATEGORY_SPACE: r"\s",
    _sre.CATEGORY_NOT_SPACE: r"\S",
    _sre.CATEGORY_WORD: r"\w",
    _sre.CATEGORY_NOT_WORD: r"\W",
}
# Characters every comparison tries, beside those the pattern names. Any two
# of \d, \D, \s, \S, \w and \W that share a character share an ASCII one, so
# sets built from literals, small ranges and these classes compare exactly.
_WITNESSES = "".join(map(chr, range(128))) + "\x85\xa0\xdf\xe9ıſ٣ K　"
_NEWLINE = 1 << _WITNESSES.index("\n")


class UnsafePatternError(re.error):
    """A pattern whose matching time could grow without bound."""


class Matcher(Protocol):
    """What the executor needs from a compiled plan pattern."""

    def search(self, text: str) -> object: ...


def check_pattern(pattern: str, flags: int = re.IGNORECASE) -> None:
    """Raise ``UnsafePatternError`` for an unsafe pattern and ``re.error`` for an invalid one."""
    _screened(pattern, flags)


def compile_pattern(pattern: str, flags: int = re.IGNORECASE) -> Matcher:
    """Compile a plan pattern after the screen; both failures raise ``re.error``.

    The result is a compiled regular expression, or for a chain of words an
    object whose ``search`` matches the same texts in bounded time.
    """
    if _screened(pattern, flags) is None:
        return re.compile(pattern, flags)
    return _chain_matcher(pattern, flags)


def plan_pattern_characters(entries) -> int:
    """Characters in the ``grep`` and ``grep_all`` strings of plan queries or stages.

    Entries of another shape count nothing here; plan validation reports them.
    """
    total = 0
    for entry in entries:
        where = entry.get("where") if isinstance(entry, dict) else None
        if not isinstance(where, dict):
            continue
        patterns = [where.get("grep")]
        if isinstance(where.get("grep_all"), (list, tuple)):
            patterns += list(where["grep_all"])
        total += sum(len(pattern) for pattern in patterns if isinstance(pattern, str))
    return total


def _screened(pattern: str, flags: int) -> tuple | None:
    """None for a pattern to run as written, or the parts of a chain to run in order."""
    verdict, detail = _verdict(pattern, flags)
    if verdict == "unsafe":
        raise UnsafePatternError(detail, pattern)
    if verdict == "invalid":
        raise re.error(detail[0], pattern, detail[1])
    return detail


@lru_cache(maxsize=512)
def _verdict(pattern: str, flags: int) -> tuple[str, object]:
    """The screen's finding, kept as plain values so each caller gets a fresh exception."""
    if len(pattern) > MAX_PATTERN_LENGTH:
        return "unsafe", f"it is longer than {MAX_PATTERN_LENGTH} characters"
    try:
        tree = _parser.parse(pattern, flags)
        re.compile(pattern, flags)
        if _changes_flags(tree, _harmless(flags | tree.state.flags)):
            return "unsafe", (
                "it changes a matching flag inside the pattern, which the screen cannot follow"
            )
        screen = _Screen(tree, flags | tree.state.flags)
        reason = screen.check(tree, final=True)
        if reason is None:
            return "run", None
        chain = screen.chain(tree)
        if isinstance(chain, str):
            reason, chain = chain, None
    except re.error as error:
        return "invalid", (error.msg, error.pos)
    except (OverflowError, RecursionError) as error:
        # A repeat count past the engine's range, or nesting too deep to read.
        return "invalid", (str(error) or type(error).__name__, None)
    if chain is None:
        return "unsafe", reason
    return "chain", chain


class _Screen:
    """The checks for one parsed pattern, with its character sets compared over shared witnesses."""

    def __init__(self, tree, flags: int) -> None:
        self._state = tree.state
        self._flags = flags
        named: dict[str, None] = dict.fromkeys(_WITNESSES)
        self._enumerated: set[tuple[int, int]] = set()
        budget = _ENUMERATED
        for op, av in _atoms(tree):
            if op in (_sre.LITERAL, _sre.NOT_LITERAL):
                _name(named, av)
            elif op is _sre.IN:
                for member, value in av:
                    if member is _sre.LITERAL:
                        _name(named, value)
                    elif member is _sre.RANGE and value not in self._enumerated:
                        size = value[1] - value[0] + 1
                        if size <= _SMALL_RANGE and size <= budget:
                            budget -= size
                            self._enumerated.add(value)
                            named.update(dict.fromkeys(map(chr, range(value[0], value[1] + 1))))
        self._witnesses = "".join(named)
        self._signatures: dict[object, tuple[int, bool, bool]] = {}
        self._read_ahead = 0  # the most tried at one place an open repeat can end

    def check(self, items, *, final: bool, ways: int = 1) -> str | None:
        """The first unsafe shape in a pattern, or in a part of a chain run on its own.

        Each way alternatives can match is tried in turn, so it repeats what
        follows: what is read on after a variable-length repeat, and the
        lookarounds that read far. A part of a chain is searched once for each
        of the chain's `ways`.
        """
        self._read_ahead = 0
        reason = self.scan(items, repeated=False, final=final)
        if reason is not None:
            return reason
        paths = ways * self._paths(items)
        if paths > MAX_PATHS:
            return (
                f"it has alternatives that can match the same text in more than {MAX_PATHS} "
                "ways together, which the engine tries in turn"
            )
        counted = "" if paths == 1 else ", counting each way its alternatives can match"
        if paths * _idle_runs(items) > MAX_IDLE_RUNS:
            return (
                f"it runs repeats of parts that can match nothing more than {MAX_IDLE_RUNS} "
                f"times at one place, nested counts multiplied{counted}, {_STEEP}"
            )
        if paths * _group_runs(items) > MAX_GROUP_RUNS:
            return (
                f"it runs counted repeats over groups more than {MAX_GROUP_RUNS} times at one "
                f"place, nested counts multiplied{counted}, {_STEEP}"
            )
        if paths * self._read_ahead > MAX_READ_AHEAD:
            return _reads_on(counted)
        if paths * _far_lookarounds(items) > MAX_SEQUENCE_REPEATS:
            return (
                f"it has more than {MAX_SEQUENCE_REPEATS} lookaheads or lookbehinds that read "
                f"more than {MAX_READ_AHEAD} characters{counted}, {_STEEP}"
            )
        return None

    def scan(self, items, *, repeated: bool, final: bool = False) -> str | None:
        """The first unsafe shape among `items`.

        `repeated` when they sit in a repeat that can run more than once;
        `final` when nothing in the pattern follows them.
        """
        reason = self._sequence(items, final=final)
        if reason is not None:
            return reason
        last = len(items) - 1
        for index, (op, av) in enumerate(items):
            ends = final and index == last
            if op in (_sre.GROUPREF, _sre.GROUPREF_EXISTS):
                return "it uses a backreference"
            if op in _REPEATS:
                low, high, body = av
                multiple = high > 1
                if multiple and _has_variable_repeat(body):
                    return f"it repeats a group that holds a variable-length repeat, {_EXPONENTIAL}"
                # A body that reads nothing runs its count at one place, as
                # MAX_IDLE_RUNS bounds; one that reads runs once per character.
                idle = 0 if _nullable(body) else _idle_cost(body)
                # Each run tries its alternatives in turn. An open repeat that
                # ends the pattern and needs one run at most stops at the first
                # run that fails, and the match then succeeds.
                ending = ends and low <= 1 and high == _UNBOUNDED
                tried = 0 if ending else IDLE_TEST_COST * _alternatives(body)
                if multiple and 1 + _lookaround_reads(body) + idle + tried > MAX_READ_AHEAD:
                    return (
                        f"it tries more than {MAX_READ_AHEAD} characters each time a repeat "
                        f"runs, lookarounds and alternatives included, {_STEEP}"
                    )
                reason = self.scan(body, repeated=repeated or multiple)
            elif op is _sre.BRANCH:
                if repeated and self._alternatives_overlap(av[1]):
                    return f"it repeats alternatives that can match the same text, {_EXPONENTIAL}"
                reason = next(
                    (
                        r
                        for r in (self.scan(b, repeated=repeated, final=ends) for b in av[1])
                        if r is not None
                    ),
                    None,
                )
            elif op is _sre.SUBPATTERN:
                reason = self.scan(av[-1], repeated=repeated, final=ends)
            elif op in (_sre.ASSERT, _sre.ASSERT_NOT):
                reason = self.scan(av[1], repeated=repeated)
            elif op is _ATOMIC:
                reason = self.scan(av, repeated=repeated, final=ends)
            else:
                reason = None
            if reason is not None:
                return reason
        return None

    def _sequence(self, items, *, final: bool) -> str | None:
        """Refuse parts of one sequence that the engine can retry at many places.

        A part stays open while what follows can be skipped or matched by it.
        A later variable-length part that meets an open one gives the engine
        many ways to split the text between them, which it tries in turn
        whenever a later part fails, and each further open part multiplies
        them. A required part that the open one cannot match fixes where it
        ends. The one exception is a simple repeat that ends the pattern and
        needs at most ``MAX_READ_AHEAD`` characters, which fails within those
        at each place the open part can end. One that needs more fails only
        after reading them, at every such place.

        What follows an open part is tried again at each place it can end, so
        the characters tried there, its own step and those read on by the
        parts it meets, lookaheads included, may total ``MAX_READ_AHEAD``.
        Tests that read no text, and the first run of a repeat over a group,
        run there whether or not a part meets the open one, so they count
        toward the same total, as ``_idle_cost`` weighs them. Parts at the end
        of the pattern that cannot fail are tried once, when the match then
        succeeds, so they count nothing, and open parts that can end at only
        a few places count as ``_weighed`` scales them.
        """
        open_sets: list[tuple[int, bool, bool]] = []
        count = reach = span = 0
        flat = _inline(items)
        last = len(flat) - 1
        settled = len(flat)  # from here on a final sequence cannot fail
        while final and settled and _cannot_fail(flat[settled - 1 : settled]):
            settled -= 1
        for index, item in enumerate(flat):
            op, av = item
            tried = index < settled
            if open_sets and tried:
                reach += _idle_cost([item])
                if _weighed(reach, span) > MAX_READ_AHEAD:
                    return _reads_on("")
                self._read_ahead = max(self._read_ahead, _weighed(reach, span))
            if op is _sre.AT:
                continue
            assertion = op in _ZERO_WIDTH
            variable = not assertion and self._variable(item)
            if variable:
                count += 1
                if count > MAX_SEQUENCE_REPEATS:
                    return (
                        f"it has more than {MAX_SEQUENCE_REPEATS} variable-length repeats "
                        f"in one sequence, {_STEEP}"
                    )
            elif not open_sets:
                continue
            chars = self._signature(_atoms([item]))
            meets = [earlier for earlier in open_sets if _meet(chars, earlier)]
            if variable:
                ends = (
                    final
                    and index == last
                    and op in _REPEATS
                    and not _has_variable_repeat(av[2])
                    and av[0] * _reach(av[2]) <= MAX_READ_AHEAD
                )
                if meets and not ends:
                    return (
                        "it has variable-length repeats that can match the same text with "
                        f"nothing between them that fixes where the first ends, {_STEEP}"
                    )
                if not open_sets or not _nullable([item]):
                    open_sets, reach, span = [], 1, 0
                open_sets = open_sets + [chars]
                low, high = _parser.SubPattern(self._state, [item]).getwidth()
                span += high - low
            elif meets and tried:
                reach += _reach([item])
            weighed = _weighed(reach, span)
            if weighed > MAX_READ_AHEAD:
                return _reads_on("")
            self._read_ahead = max(self._read_ahead, weighed)
            if not variable and not assertion and not _nullable([item]):
                open_sets = meets
                if not open_sets:
                    reach = 0
        return None

    def _paths(self, items) -> int:
        """At most how many ways `items` can match one stretch of text, capped past ``MAX_PATHS``.

        The parts of a sequence multiply their ways. A lookahead counts the
        ways of its body, which it tries in turn.
        """
        total = 1
        for op, av in items:
            if op is _sre.BRANCH:
                count = self._branch_paths(av[1])
            elif op in _REPEATS:
                low, high, body = av
                count = self._paths(body)
                if high > 1:
                    count = count ** min(high, MAX_PATHS) if count > 1 else 1
                elif low == 0 and _nullable(body):
                    count += 1
            elif op is _sre.SUBPATTERN:
                count = self._paths(av[-1])
            elif op is _ATOMIC:
                count = self._paths(av)
            elif op in (_sre.ASSERT, _sre.ASSERT_NOT):
                count = self._paths(av[1])
            else:
                count = 1
            total *= count
            if total > MAX_PATHS:
                return MAX_PATHS + 1
        return total

    def _branch_paths(self, branches) -> int:
        """The ways of alternatives: those that can match one same text add up."""
        ways = [self._paths(branch) for branch in branches]
        if not self._alternatives_overlap(branches):
            return max(ways)
        shapes = [self._shape(branch) for branch in branches]
        return max(
            sum(
                ways[other]
                for other, shape in enumerate(shapes)
                if other == one or _could_coincide(shapes[one], shape)
            )
            for one in range(len(shapes))
        )

    def _shape(self, items) -> tuple[list, int, int]:
        """The character sets `items` match first, one per place, and their least and most width.

        The sets stop after the first part that is not one character or a
        counted repeat of one; a repeat of one character that can vary in
        count gives its least count first. Lookarounds and anchors are left
        out, which can only make two shapes look more alike.
        """
        low, high = _parser.SubPattern(self._state, list(items)).getwidth()
        sets: list[tuple[int, bool, bool]] = []
        for op, av in _inline(items):
            if op in _CHARACTERS:
                sets.append(self._signature([(op, av)]))
            elif op in _REPEATS and len(av[2]) == 1 and av[2][0][0] in _CHARACTERS:
                sets += [self._signature(av[2])] * min(av[0], _SHAPE_REPEAT)
                if av[0] != av[1] or av[0] > _SHAPE_REPEAT:
                    break
            elif op not in _ZERO_WIDTH:
                break
        return sets, low, high

    def _variable(self, item) -> bool:
        """Whether `item` can match texts of different lengths."""
        low, high = _parser.SubPattern(self._state, [item]).getwidth()
        return low != high

    def chain(self, tree) -> tuple | str | None:
        """The parts of a pattern made of word chains, or None if it is not one.

        The pattern is spread into at most ``_CHAIN_ALTERNATIVES`` alternatives
        without ``|``, and at least one of them holds a gap. Each is a run of
        fixed parts joined by gaps of any characters but a line break, ``.*``
        or ``.+``, and then a last part. Every fixed part has one width and
        cannot match a line break, and every part passes the screen alone,
        counting each alternative as one more way it is searched. A chain with
        too many parts gives the reason it is refused instead.
        """
        if self._flags & re.DOTALL:
            return None
        alternatives = _spread(list(tree), _CHAIN_ALTERNATIVES)
        if alternatives is None or not any(map(_has_gap, alternatives)):
            return None
        chains = []
        for items in alternatives:
            parts: list[list] = [[]]
            gaps: list[int] = []
            for item in items:
                if _is_gap(item):
                    gaps.append(item[1][0])
                    parts.append([])
                else:
                    parts[-1].append(item)
            *fixed, last = parts
            if len(gaps) + sum(map(self._variable, last)) > MAX_SEQUENCE_REPEATS:
                return (
                    f"it has more than {MAX_SEQUENCE_REPEATS} variable-length repeats "
                    f"in one sequence, {_STEEP}"
                )
            widths = []
            for index, part in enumerate(fixed):
                low, high = _parser.SubPattern(self._state, part).getwidth()
                if (index and not part) or low != high or self._crosses_lines(part):
                    return None
                if self.check(part, final=False, ways=len(alternatives)) is not None:
                    return None
                widths.append(low)
            if self.check(last, final=True, ways=len(alternatives)) is not None:
                return None
            chains.append((tuple(map(tuple, fixed)), tuple(widths), tuple(gaps), tuple(last)))
        return tuple(chains)

    def _crosses_lines(self, items) -> bool:
        """Whether a character `items` consume can be a line break."""
        for op, av in _consumed(items):
            if op is _sre.ANY:
                continue  # DOTALL is refused before this
            if self._signature([(op, av)])[0] & _NEWLINE:
                return True
        return False

    def _alternatives_overlap(self, branches) -> bool:
        """Whether two alternatives can start on the same character, or one can match nothing."""
        seen, broad, category = 0, False, False
        for branch in branches:
            first, nullable = _first(branch)
            if nullable:
                return True
            mask, is_category, is_broad = self._signature(first)
            if mask & seen or (is_broad and (broad or category)) or (is_category and broad):
                return True
            seen |= mask
            broad = broad or is_broad
            category = category or is_category
        return False

    def _signature(self, atoms) -> tuple[int, bool, bool]:
        """The witnesses some atom accepts, whether one uses a class, and whether one is broad.

        A broad atom (any character, a negated set, a large range) may accept
        characters no witness shows, so it is taken to meet any other broad or
        class set.
        """
        mask, category, broad = 0, False, False
        for op, av in atoms:
            key = (op, tuple(av) if op is _sre.IN else av)
            signature = self._signatures.get(key)
            if signature is None:
                signature = self._atom_signature(op, av)
                self._signatures[key] = signature
            mask |= signature[0]
            category = category or signature[1]
            broad = broad or signature[2]
        return mask, category, broad

    def _atom_signature(self, op, av) -> tuple[int, bool, bool]:
        category = broad = False
        if op is _sre.LITERAL:
            source = _escape(av)
        elif op is _sre.NOT_LITERAL:
            source, broad = f"[^{_escape(av)}]", True
        elif op is _sre.IN:
            parts, negated = [], False
            for member, value in av:
                if member is _sre.NEGATE:
                    negated = True
                elif member is _sre.LITERAL:
                    parts.append(_escape(value))
                elif member is _sre.RANGE:
                    parts.append(f"{_escape(value[0])}-{_escape(value[1])}")
                    broad = broad or value not in self._enumerated
                elif member is _sre.CATEGORY and value in _CLASSES:
                    parts.append(_CLASSES[value])
                    category = True
                else:
                    parts = None
                    break
            if parts is None or (negated and not parts):
                source, broad = _EVERYTHING, True
            elif not parts:
                source = "(?!)"
            elif negated:
                source, broad = f"[^{''.join(parts)}]", True
            else:
                source = f"[{''.join(parts)}]"
        else:  # any character, or something unexpected
            source, broad = _EVERYTHING, True
        mask = 0
        # The pattern's own case and ASCII flags decide which characters a set holds.
        for match in re.finditer(source, self._witnesses, self._flags & (re.I | re.A)):
            mask |= 1 << match.start()
        return mask, category, broad


@lru_cache(maxsize=128)
def _chain_matcher(pattern: str, flags: int) -> _ChainSearch:
    tree = _parser.parse(pattern, flags)
    pieces: list[re.Pattern[str]] = []

    def compiled(items) -> int | None:
        if not items:
            return None
        pieces.append(_compiler.compile(_parser.SubPattern(tree.state, list(items)), flags))
        return len(pieces) - 1

    chains = tuple(
        (tuple(map(compiled, fixed)), widths, gaps, compiled(last))
        for fixed, widths, gaps, last in _screened(pattern, flags)
    )
    return _ChainSearch(tuple(pieces), chains)


class _ChainSearch:
    """Search for word chains such as ``a.*b.*c`` with each word at its earliest place.

    For one start on a line, the first word that ends earliest leaves the
    most room for the rest, and so does each word after it, because a gap
    reaches every later place on the line. So taking the earliest end of each
    fixed part in turn finds a match exactly when the regular expression
    would. Each part's search moves only forward through the text, so each
    part is tried at each place in the text at most once.
    """

    def __init__(self, pieces: tuple[re.Pattern[str], ...], chains: tuple) -> None:
        self._pieces = pieces
        self._chains = chains

    def search(self, text: str) -> bool:
        found: list[tuple[int, tuple[int, int] | None] | None] = [None] * len(self._pieces)

        def first(piece: int, position: int) -> tuple[int, int] | None:
            """The leftmost match of `piece` starting at `position` or later."""
            seen = found[piece]
            if seen is not None:
                asked, at = seen
                if asked <= position and (at is None or at[0] >= position):
                    return at
            match = self._pieces[piece].search(text, position)
            at = match.span() if match else None
            found[piece] = (position, at)
            return at

        return any(self._chain(text, chain, first) for chain in self._chains)

    @staticmethod
    def _chain(text: str, chain: tuple, first) -> bool:
        fixed, widths, gaps, last = chain
        if not gaps:  # an alternative with no gap is the last part alone
            return last is None or first(last, 0) is not None
        size = len(text)
        position = 0
        while position <= size:
            if fixed[0] is None:
                start = position
            else:
                at = first(fixed[0], position)
                if at is None:
                    return False
                start = at[0]
            line_end = text.find("\n", start)
            if line_end < 0:
                line_end = size
            end = start + widths[0]
            for piece, width, gap in zip(fixed[1:], widths[1:], gaps):
                end += gap
                at = first(piece, end) if end <= line_end else None
                if end <= line_end and at is None:
                    return False
                if at is None or at[0] > line_end:
                    end = -1
                    break
                end = at[0] + width
            if end >= 0:
                end += gaps[-1]
                if end <= line_end:
                    if last is None:
                        return True
                    at = first(last, end)
                    if at is None:
                        return False
                    if at[0] <= line_end:
                        return True
            position = line_end + 1
        return False


def _meet(a: tuple[int, bool, bool], b: tuple[int, bool, bool]) -> bool:
    """Whether two signatures can share a character, assuming they do when unsure."""
    return bool(a[0] & b[0]) or (a[2] and (b[1] or b[2])) or (b[2] and a[1])


def _could_coincide(a: tuple[list, int, int], b: tuple[list, int, int]) -> bool:
    """Whether two shapes can match the same text, assuming they can when unsure."""
    sets_a, low_a, high_a = a
    sets_b, low_b, high_b = b
    if high_a < low_b or high_b < low_a:
        return False
    return all(_meet(x, y) for x, y in zip(sets_a, sets_b))


def _reach(items) -> int:
    """How many characters matching `items` at one place can read, lookarounds included.

    Each run of a repeat over a group, anything but one character test,
    counts as ``_RUN_COST`` characters more, so the runs of repeats nested in
    it multiply.
    """
    total = 0
    for op, av in items:
        if op in _CHARACTERS:
            total += 1
        elif op in _REPEATS:
            total += av[1] * (_reach(av[2]) + (0 if _single(av[2]) else _RUN_COST))
        elif op is _sre.BRANCH:
            total += max(map(_reach, av[1]), default=0)
        elif op is _sre.SUBPATTERN:
            total += _reach(av[-1])
        elif op is _ATOMIC:
            total += _reach(av)
        elif op in (_sre.ASSERT, _sre.ASSERT_NOT):
            total += _reach(av[1])
        elif op is not _sre.AT:
            total = _UNBOUNDED  # anything unexpected may read the whole text
        if total >= _UNBOUNDED:
            return _UNBOUNDED
    return total


def _idle_runs(items) -> int:
    """How often counted repeats in `items` can run a part that matches nothing, at one place.

    The engine runs such a part its least count, or once, before it can stop,
    whatever the text, and each run runs the repeats nested in it, so their
    counts multiply. A part that reads text runs at most once for each
    character read, so only what its own parts run counts here.
    """
    total = 0
    for op, av in items:
        if op in _REPEATS:
            low, _high, body = av
            inner = _idle_runs(body)
            total += max(low, 1) * max(inner, 1) if _nullable(body) else inner
        elif op is _sre.BRANCH:
            total += sum(map(_idle_runs, av[1]))
        elif op is _sre.SUBPATTERN:
            total += _idle_runs(av[-1])
        elif op is _ATOMIC:
            total += _idle_runs(av)
        elif op in (_sre.ASSERT, _sre.ASSERT_NOT):
            total += _idle_runs(av[1])
        if total >= _UNBOUNDED:
            return _UNBOUNDED
    return total


def _group_runs(items) -> int:
    """How often counted repeats over groups in `items` can run at one place, all told.

    The engine runs a repeat over anything but one character test one run at
    a time, up to its count while the group reads text, and each run runs the
    repeats nested in it, so their counts multiply. That holds wherever the
    repeat stands, at the start of the pattern, in one of its alternatives or
    in a lookaround. A repeat with no upper count runs its least count here;
    past that it is an open part, which ``_Screen._sequence`` weighs. Runs of
    a part that can match nothing are counted by ``_idle_runs``.
    """
    total = 0
    for op, av in items:
        if op in _REPEATS:
            low, high, body = av
            inner = _group_runs(body)
            if _nullable(body):
                total += max(low, 1) * inner
            elif not _single(body):
                total += (high if high < _UNBOUNDED else max(low, 1)) * (1 + inner)
        elif op is _sre.BRANCH:
            total += sum(map(_group_runs, av[1]))
        elif op is _sre.SUBPATTERN:
            total += _group_runs(av[-1])
        elif op is _ATOMIC:
            total += _group_runs(av)
        elif op in (_sre.ASSERT, _sre.ASSERT_NOT):
            total += _group_runs(av[1])
        if total >= _UNBOUNDED:
            return _UNBOUNDED
    return total


def _idle_cost(items) -> int:
    """What the tests in `items` that read no text cost at one place, in characters read.

    An anchor counts as two characters. A lookaround costs the engine several
    times what reading a character does, so it counts as ``IDLE_TEST_COST``,
    and each run of a repeat over a group, anything but one character test,
    costs about twice a lookaround, ``_RUN_COST``. A repeat over a part that
    can match nothing runs its least count, or once, whatever the text, and
    each run runs what is nested in it. One over a part that reads starts its
    first run whatever the text. The characters read, and the runs that read
    them, are counted apart, by ``_reach``.
    """
    total = 0
    for op, av in items:
        if op is _sre.AT:
            total += 2
        elif op in (_sre.ASSERT, _sre.ASSERT_NOT):
            total += IDLE_TEST_COST + _idle_cost(av[1])
        elif op in _REPEATS:
            low, _high, body = av
            inner = _idle_cost(body)
            if _nullable(body):
                total += max(low, 1) * (_RUN_COST + inner)
            elif not _single(body):
                total += _RUN_COST + inner
        elif op is _sre.BRANCH:
            total += sum(map(_idle_cost, av[1]))
        elif op is _sre.SUBPATTERN:
            total += _idle_cost(av[-1])
        elif op is _ATOMIC:
            total += _idle_cost(av)
        if total >= _UNBOUNDED:
            return _UNBOUNDED
    return total


def _lookaround_reads(items) -> int:
    """How many characters the lookaheads and lookbehinds in `items` read in all, at any depth."""
    total = 0
    for op, av in items:
        if op in (_sre.ASSERT, _sre.ASSERT_NOT):
            total += _reach(av[1])
        elif op in _REPEATS:
            total += _lookaround_reads(av[2])
        elif op is _sre.BRANCH:
            total += sum(map(_lookaround_reads, av[1]))
        elif op is _sre.SUBPATTERN:
            total += _lookaround_reads(av[-1])
        elif op is _ATOMIC:
            total += _lookaround_reads(av)
    return min(total, _UNBOUNDED)


def _alternatives(items) -> int:
    """How many alternatives past the first matching `items` at one place can try, at any depth.

    Each run of a repeat tries the alternatives in it again, so their counts multiply.
    """
    total = 0
    for op, av in items:
        if op is _sre.BRANCH:
            total += len(av[1]) - 1 + sum(map(_alternatives, av[1]))
        elif op in _REPEATS:
            total += av[1] * _alternatives(av[2])
        elif op is _sre.SUBPATTERN:
            total += _alternatives(av[-1])
        elif op is _ATOMIC:
            total += _alternatives(av)
        elif op in (_sre.ASSERT, _sre.ASSERT_NOT):
            total += _alternatives(av[1])
        if total >= _UNBOUNDED:
            return _UNBOUNDED
    return total


def _far_lookarounds(items) -> int:
    """How many lookaheads and lookbehinds in `items`, at any depth, read more than the limit."""
    count = 0
    for op, av in items:
        if op in (_sre.ASSERT, _sre.ASSERT_NOT):
            count += (_reach(av[1]) > MAX_READ_AHEAD) + _far_lookarounds(av[1])
        elif op in _REPEATS:
            count += _far_lookarounds(av[2])
        elif op is _sre.BRANCH:
            count += sum(map(_far_lookarounds, av[1]))
        elif op is _sre.SUBPATTERN:
            count += _far_lookarounds(av[-1])
        elif op is _ATOMIC:
            count += _far_lookarounds(av)
    return count


def _reads_on(counted: str) -> str:
    return (
        f"it tries more than {MAX_READ_AHEAD} characters at each place where a variable-length "
        f"repeat can end{counted}, {_STEEP}"
    )


def _weighed(reach: int, span: int) -> int:
    """`reach` tried at each place open parts can end, against parts that can end anywhere.

    Open parts that can end at `span` places past the first, fewer than
    ``MAX_READ_AHEAD`` in all, such as ``\\d{1,2}``, try what follows only
    that often, so it counts in proportion.
    """
    places = span + 1
    if places >= MAX_READ_AHEAD:
        return reach
    return -(-reach * places // MAX_READ_AHEAD)


def _name(named: dict[str, None], code: int) -> None:
    char = chr(code)
    for variant in (char, char.lower(), char.upper()):
        if len(variant) == 1:
            named[variant] = None


def _escape(code: int) -> str:
    return f"\\U{code:08x}"


def _is_gap(item) -> bool:
    """Whether `item` is ``.*``, ``.+`` or another unbounded repeat of any character."""
    op, av = item
    return (
        op in (_sre.MAX_REPEAT, _sre.MIN_REPEAT)
        and av[1] == _sre.MAXREPEAT
        and len(av[2]) == 1
        and av[2][0] == (_sre.ANY, None)
    )


def _harmless(flags: int) -> int:
    """The flags a group may turn on in a pattern compiled with `flags`.

    Under ASCII matching, a group that turns on Unicode matching changes what
    ``\\w`` and its kin match inside it, which the screen does not follow.
    """
    return _HARMLESS_FLAGS & ~re.UNICODE if flags & re.ASCII else _HARMLESS_FLAGS


def _changes_flags(items, harmless: int) -> bool:
    """Whether a group in `items` turns a flag on or off that changes what matches."""
    for op, av in items:
        if op is _sre.SUBPATTERN:
            if (av[1] & ~harmless) or av[2] or _changes_flags(av[-1], harmless):
                return True
        elif op in _REPEATS:
            if _changes_flags(av[2], harmless):
                return True
        elif op is _sre.BRANCH:
            if any(_changes_flags(branch, harmless) for branch in av[1]):
                return True
        elif op in (_sre.ASSERT, _sre.ASSERT_NOT):
            if _changes_flags(av[1], harmless):
                return True
        elif op is _ATOMIC and _changes_flags(av, harmless):
            return True
        elif op is _sre.GROUPREF_EXISTS:
            if _changes_flags(av[1], harmless) or (
                av[2] is not None and _changes_flags(av[2], harmless)
            ):
                return True
    return False


def _has_gap(items) -> bool:
    return any(map(_is_gap, items))


def _holds_gap(item) -> bool:
    """Whether `item` is a gap or holds one at any depth."""
    op, av = item
    if _is_gap(item):
        return True
    if op is _sre.SUBPATTERN:
        return any(map(_holds_gap, av[-1]))
    if op in _REPEATS:
        return any(map(_holds_gap, av[2]))
    if op is _sre.BRANCH:
        return any(_holds_gap(part) for branch in av[1] for part in branch)
    return False


def _spread(items, limit: int, *, open_tail: bool = True) -> list[list] | None:
    """`items` as alternatives with no ``|`` and no plain groups, or None past `limit`.

    Only what can stand before a gap is spread out, since that is where the
    ordered search needs parts of one width. With `open_tail`, nothing outside
    follows `items`, so what follows their last gap is kept as written and
    screened as written.
    """
    holding = [index for index, item in enumerate(items) if _holds_gap(item)]
    cut = holding[-1] + 1 if open_tail and holding else (0 if open_tail else len(items))
    results: list[list] = [[]]
    for index, (op, av) in enumerate(items[:cut]):
        tail = open_tail and index == cut - 1
        if op is _sre.SUBPATTERN and not av[2] and not (av[1] & ~_HARMLESS_FLAGS):
            options = _spread(av[-1], limit, open_tail=tail)
        elif op in (_sre.MAX_REPEAT, _sre.MIN_REPEAT) and av[1] - av[0] in (1, 2) and av[1] <= 3:
            # A short optional repeat such as ``u?`` is each of its counts in turn.
            body = _spread(av[2], limit, open_tail=False)
            if body is None:
                return None
            options = []
            for count in range(av[0], av[1] + 1):
                counted: list[list] = [[]]
                for _ in range(count):
                    counted = [done + one for done in counted for one in body]
                options += counted
            if len(options) > limit:
                return None
        elif op is _sre.BRANCH:
            options = []
            for branch in av[1]:
                spread = _spread(branch, limit, open_tail=tail)
                if spread is None:
                    return None
                options += spread
        else:
            options = [[(op, av)]]
        if options is None:
            return None
        results = [result + option for result in results for option in options]
        if len(results) > limit:
            return None
    return [result + list(items[cut:]) for result in results]


def _atoms(items) -> list:
    """Every character test in `items`, at any depth."""
    found: list = []
    for op, av in items:
        if op in _CHARACTERS:
            found.append((op, av))
        elif op in _REPEATS:
            found += _atoms(av[2])
        elif op is _sre.BRANCH:
            for branch in av[1]:
                found += _atoms(branch)
        elif op is _sre.SUBPATTERN:
            found += _atoms(av[-1])
        elif op in (_sre.ASSERT, _sre.ASSERT_NOT):
            found += _atoms(av[1])
        elif op is _ATOMIC:
            found += _atoms(av)
    return found


def _consumed(items) -> list:
    """The character tests in `items` that consume text, leaving out lookarounds."""
    found: list = []
    for op, av in items:
        if op in _CHARACTERS:
            found.append((op, av))
        elif op in _REPEATS:
            found += _consumed(av[2])
        elif op is _sre.BRANCH:
            for branch in av[1]:
                found += _consumed(branch)
        elif op is _sre.SUBPATTERN:
            found += _consumed(av[-1])
        elif op is _ATOMIC:
            found += _consumed(av)
        elif op not in _ZERO_WIDTH:
            found.append((_sre.ANY, None))  # unexpected: assume it can consume anything
    return found


def _inline(items) -> list:
    """`items` with plain groups opened, so a sequence reads as the engine walks it."""
    flat: list = []
    for op, av in items:
        if op is _sre.SUBPATTERN:
            flat += _inline(av[-1])
        elif op is _ATOMIC:
            flat += _inline(av)
        else:
            flat.append((op, av))
    return flat


def _has_variable_repeat(items) -> bool:
    for op, av in items:
        if op in _REPEATS:
            low, high, body = av
            if low != high or _has_variable_repeat(body):
                return True
        elif op is _sre.BRANCH:
            if any(_has_variable_repeat(branch) for branch in av[1]):
                return True
        elif op is _sre.SUBPATTERN:
            if _has_variable_repeat(av[-1]):
                return True
        elif op in (_sre.ASSERT, _sre.ASSERT_NOT):
            if _has_variable_repeat(av[1]):
                return True
        elif op is _ATOMIC and _has_variable_repeat(av):
            return True
    return False


def _single(items) -> bool:
    """Whether `items` is one character test, which the engine repeats in a tight loop.

    The engine runs a repeat over anything else, a group of several parts,
    alternatives, a capturing group or another repeat, one run at a time.
    """
    if len(items) != 1:
        return False
    op, av = items[0]
    if op is _sre.SUBPATTERN:
        return av[0] is None and _single(av[-1])
    return op in _CHARACTERS


def _nullable(items) -> bool:
    """Whether `items` can match the empty string."""
    for op, av in items:
        if op in _ZERO_WIDTH:
            continue
        if op in _REPEATS:
            if av[0] == 0 or _nullable(av[2]):
                continue
        elif op is _sre.BRANCH:
            if any(_nullable(branch) for branch in av[1]):
                continue
        elif op is _sre.SUBPATTERN:
            if _nullable(av[-1]):
                continue
        elif op is _ATOMIC:
            if _nullable(av):
                continue
        return False
    return True


def _cannot_fail(items) -> bool:
    """Whether `items` match wherever they are tried, each able to match nothing without a test."""
    for op, av in items:
        if op in _REPEATS:
            if av[0] == 0 or _cannot_fail(av[2]):
                continue
        elif op is _sre.BRANCH:
            if any(map(_cannot_fail, av[1])):
                continue
        elif op is _sre.SUBPATTERN:
            if _cannot_fail(av[-1]):
                continue
        elif op is _ATOMIC:
            if _cannot_fail(av):
                continue
        return False
    return True


def _first(items) -> tuple[list, bool]:
    """The character tests one of which the first matched character passes, and nullability."""
    found: list = []
    for op, av in items:
        if op in _CHARACTERS:
            found.append((op, av))
            return found, False
        if op in _ZERO_WIDTH:
            continue
        if op in _REPEATS:
            low, high, body = av
            inner, nullable = _first(body)
            found += inner
            if low > 0 and not nullable:
                return found, False
        elif op is _sre.BRANCH:
            nullable = False
            for branch in av[1]:
                inner, empty = _first(branch)
                found += inner
                nullable = nullable or empty
            if not nullable:
                return found, False
        elif op is _sre.SUBPATTERN or op is _ATOMIC:
            inner, nullable = _first(av[-1] if op is _sre.SUBPATTERN else av)
            found += inner
            if not nullable:
                return found, False
        else:  # anything unexpected is treated as matching every character
            found.append((_sre.ANY, None))
            return found, False
    return found, True
