"""Validate local query periods and match partial dates with the engine's bounds."""

from memoket_kite.agent.notes import NoteError
from memoket_kite.core.algebra import _time_ok
from memoket_kite.research import InvalidQueryError, TimeRange


def parse(values: list[str]) -> TimeRange:
    if not values or not all(value and value.isascii() for value in values):
        raise NoteError("plan.where.time needs one period or two endpoints")
    try:
        return TimeRange(values[0], values[-1])
    except InvalidQueryError:
        raise NoteError("plan.where.time needs ordered YYYY, YYYY-MM or YYYY-MM-DD dates") from None


def contains(period: TimeRange, when: str) -> bool:
    return _time_ok(when, period.start, period.end)
