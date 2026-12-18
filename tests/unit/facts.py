"""Fact records and indexed test data for the retrieval engine."""

from memoket_kite.core.algebra import FactRecord, Store, Unit


def fact_record(
    fid,
    text,
    *,
    unit="u1",
    topics=(),
    entities=(),
    obj=(),
    who="alice",
    conf="high",
    kind="event",
    t="",
) -> FactRecord:
    return FactRecord(
        id=fid,
        unit=unit,
        unit_date="2026-01-01",
        t=t,
        kind=kind,
        who=who,
        conf=conf,
        topics=tuple(topics),
        entities=entities,
        src=(),
        text=text,
        obj=obj,
    )


def add_indexed_fact(store: Store, fid, unit, text, topics=(), who="a", kind="event", t=""):
    record = fact_record(fid, text, unit=unit, topics=topics, who=who, conf="med", kind=kind, t=t)
    store.units.setdefault(unit, Unit(unit, record.unit_date, "", "", 0, 0))
    if store.add_fact(record):
        store._index_text(record.text, key=("F", fid))
