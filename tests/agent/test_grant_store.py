"""Grant validity, storage limits and receipt merging."""

import json
import os
import re
import stat
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

import pytest

from memoket_kite import StorageError, _durable
from memoket_kite.agent import AgentMemory, Caller, NoteInput
from memoket_kite.agent.access import grants
from memoket_kite.agent.storage import receipt_log, receipts
from memoket_kite.agent.storage.accounts import index as access_index
from memoket_kite.agent.storage.maintenance.health import check_memory
from memoket_kite.cli import main

from .helpers import fail_grant_save

NOW = datetime(2026, 12, 5, 8, 0, tzinfo=timezone(timedelta(hours=-5)))
EXPIRES = NOW + timedelta(days=182)


def test_grants_expire_after_182_days_and_are_pruned_on_write(home, demo, memory_file):
    path = home / "grants.json"
    assert grants.list_grants(home, NOW) == [] and not home.exists()
    grant = grants.add(home, "codex", ["health", "money", "health"], demo, NOW)
    assert re.fullmatch(r"g-[0-9a-f]{12}", grant.id)
    assert not path.exists()
    assert grant.as_dict() == {
        "id": grant.id,
        "agent": "codex",
        "classes": ["health", "money"],
        "project": demo.id,
        "projectName": demo.name,
        "granted": "2026-12-05T13:00:00Z",
        "expires": "2027-06-05T13:00:00Z",
        "how": "cli",
    }
    if sys.platform != "win32":
        assert stat.S_IMODE(home.stat().st_mode) == 0o700
        for file in (memory_file, home / "grants.json.lock"):
            assert stat.S_IMODE(file.stat().st_mode) == 0o600
    assert grants.list_grants(home, NOW - timedelta(seconds=1)) == []
    assert grants.list_grants(home, NOW) == [grant]
    assert grants.list_grants(home, EXPIRES - timedelta(microseconds=1)) == [grant]
    assert grants.list_grants(home, EXPIRES) == []
    assert grants.load(home) == [grant]
    newer = grants.add(home, "codex", ["health"], demo, EXPIRES, how="ask")
    assert grants.load(home) == [newer]
    assert grants.revoke(home, grant.id, EXPIRES) == []
    assert grants.revoke(home, newer.id, EXPIRES) == [newer]
    assert grants.load(home) == []


def test_concurrent_writers_keep_every_grant_until_revoked(home, demo):
    def add(index):
        return grants.add(home, f"agent-{index}", ["health"], demo, NOW)

    with ThreadPoolExecutor(max_workers=4) as writers:
        entries = list(writers.map(add, range(10)))
    assert set(grants.list_grants(home, NOW)) == set(entries)
    assert grants.revoke(home, entries[0].id, NOW) == entries[:1]
    assert set(grants.revoke(home, None, NOW)) == set(entries[1:])
    assert grants.load(home) == []


@pytest.mark.parametrize(
    "change",
    [
        {},
        {"id": "bad"},
        {"agent": "user"},
        {"classes": ["health", "health"]},
        {"classes": [{}]},
        {"classes": []},
        {"classes": "health"},
        {"project": "demo"},
        {"projectName": None},
        {"granted": "2026-12-32T13:00:00Z"},
        {"granted": "9999-12-05T13:00:00Z"},
        {"expires": "2027-06-06T13:00:00Z"},
        {"how": "once"},
        {"text": "not in a grant"},
    ],
)
def test_one_bad_entry_disables_the_entire_file(home, demo, change):
    path = home / "grants.json"
    grant = grants.add(home, "codex", ["health"], demo, NOW)
    other = grant.as_dict() | ({"id": "g-0123456789ab"} if change else {}) | change
    path.write_text(json.dumps({"version": 1, "grants": [grant.as_dict(), other]}))
    before = path.read_bytes()
    assert grants.list_grants(home, NOW) == []
    with pytest.raises(StorageError, match="grants.json"):
        grants.load(home)
    with pytest.raises(StorageError, match="grants.json"):
        grants.add(home, "codex", ["salary"], demo, NOW)
    assert path.read_bytes() == before


@pytest.mark.parametrize(
    "data",
    [
        b'{"version":1,"grants":[',
        b'{"version":true,"grants":[]}',
        b'{"version":1,"grants":[],"grants":[]}',
        b'{"version":1,"grants":[false]}',
    ],
)
def test_invalid_index_lists_no_grants_and_raises_on_load(home, data):
    home.mkdir()
    (home / "grants.json").write_bytes(data)
    assert grants.list_grants(home, NOW) == []
    with pytest.raises(StorageError, match="grants.json"):
        grants.load(home)


@pytest.fixture
def active_grant(home, demo, memory_file, open_as):
    note = NoteInput("My dentist moved the visit to Friday.")
    open_as("cursor").remember([note])
    reader = AgentMemory(
        memory_file, home=home, caller=Caller.agent("codex"), project=demo, clock=lambda: NOW
    )
    grant = grants.add(home, "codex", ["health"], demo, NOW)
    (shown,) = reader.overview()["notes"]
    assert shown["rule"] == "kite.read.granted" and shown["text"] == note.text
    return reader, grant.as_dict()


def _assert_unusable(reader, capsys, message="damaged"):
    (held,) = reader.overview()["notes"]
    assert held["held"] == "ask" and "text" not in held
    assert grants.list_grants(reader.home, NOW) == []
    problems = check_memory(home=reader.home)["problems"]
    assert any("grants.json" in p and message in p for p in problems)
    assert main(["grants", "--home", str(reader.home)]) == 1
    output = capsys.readouterr()
    assert not output.out and len(output.err.splitlines()) == 1
    assert "grants.json" in output.err and message in output.err


def _assert_invalid_row(reader, row, capsys):
    (reader.home / "grants.json").write_text(json.dumps({"version": 1, "grants": [row]}))
    _assert_unusable(reader, capsys)


@pytest.mark.parametrize(
    "field", ["project", "id", "agent", "classes", "projectName", "granted", "expires", "how"]
)
def test_a_grant_needs_every_field(active_grant, capsys, field):
    reader, row = active_grant
    del row[field]
    _assert_invalid_row(reader, row, capsys)


@pytest.mark.parametrize("expires", ["2027-06-05T13:00:01Z", "2099-12-31T23:59:59Z"])
def test_a_grant_cannot_exceed_182_days(active_grant, capsys, expires):
    reader, row = active_grant
    row["expires"] = expires
    _assert_invalid_row(reader, row, capsys)


@pytest.mark.parametrize("field", ["granted", "expires"])
@pytest.mark.parametrize(
    "value",
    [
        -1,
        0,
        1796475600,
        None,
        "not a date",
        "1796475600",
        float("nan"),
        float("inf"),
        float("-inf"),
    ],
)
def test_grant_dates_require_utc_stamps(active_grant, capsys, field, value):
    reader, row = active_grant
    row[field] = value
    _assert_invalid_row(reader, row, capsys)


def test_grant_files_at_the_size_limit_are_valid(home, active_grant, capsys):
    reader, row = active_grant
    path = home / "grants.json"
    data = json.dumps({"version": 1, "grants": [row]}).encode().ljust(4 << 20)
    path.write_bytes(data)
    assert access_index.read_index(home, "grants") == [row]
    assert reader.overview()["notes"][0]["rule"] == "kite.read.granted"
    path.write_bytes(data + b" ")
    _assert_unusable(reader, capsys, "damaged. It exceeds the limit of 4,194,304 bytes")


@pytest.mark.parametrize("shape", ["records", "string"])
def test_oversized_grants_are_rejected_before_reading_the_body(
    home, active_grant, capsys, monkeypatch, shape
):
    reader, row = active_grant
    path = home / "grants.json"
    size = 50 << 20
    with path.open("wb") as out:
        out.write(b'{"version":1,"grants":[')
        if shape == "records":
            template = json.dumps(row | {"id": "g-%012x"}).encode()
            for i in range(size // len(template) + 1):
                if i:
                    out.write(b",")
                out.write(template % i)
        else:
            before, after = json.dumps(row | {"projectName": ""}).encode().split(b'""')
            out.write(before + b'"')
            chunk = b"x" * (1 << 20)
            for _ in range(size // len(chunk)):
                out.write(chunk)
            out.write(b'"' + after)
        out.write(b"]}")

    status = path.stat()
    assert status.st_size >= size
    fdopen = os.fdopen

    def guard(fd, *args, **kwargs):
        handle = fdopen(fd, *args, **kwargs)
        if os.path.samestat(status, os.fstat(fd)):
            handle.read = lambda *a, **kw: pytest.fail("read an oversized grants file")
        return handle

    monkeypatch.setattr(os, "fdopen", guard)
    try:
        _assert_unusable(reader, capsys, "damaged. It exceeds the limit of 4,194,304 bytes")
    finally:
        path.unlink()


@pytest.mark.parametrize(
    "problem,message",
    [
        ("symlink", "links"),
        ("directory", "directories"),
        ("unreadable", "permission"),
        ("non-utf8", "UTF-8"),
    ],
)
def test_unusable_grants_keep_notes_held_and_report_the_cause(
    home, active_grant, capsys, monkeypatch, problem, message
):
    reader, row = active_grant
    path = home / "grants.json"
    path.write_text(json.dumps({"version": 1, "grants": [row]}))
    if problem == "symlink":
        if sys.platform == "win32":
            pytest.skip("creating a symlink can require extra privileges")
        path.symlink_to(path.rename(home / "target"))
    elif problem == "directory":
        path.unlink()
        path.mkdir()
    elif problem == "unreadable":
        if sys.platform != "win32":
            path.chmod(0)
        if os.access(path, os.R_OK):
            original = access_index.open_regular

            def denied(target):
                if target == path:
                    raise PermissionError
                return original(target)

            monkeypatch.setattr(access_index, "open_regular", denied)
    else:
        path.write_bytes(path.read_text().encode("utf-16"))
    _assert_unusable(reader, capsys, message)


@pytest.mark.parametrize("link", [os.symlink, os.link])
def test_linked_grants_file_gives_no_access(home, demo, link):
    path = home / "grants.json"
    grant = grants.add(home, "codex", ["health"], demo, NOW)
    path.write_text(json.dumps({"version": 1, "grants": [grant.as_dict()]}))
    target = path.rename(home / "target")
    try:
        link(target, path)
    except OSError as error:
        if getattr(error, "winerror", None) == 1314:
            pytest.skip("Windows requires permission to create a symbolic link")
        raise
    assert grants.list_grants(home, NOW) == []
    with pytest.raises(StorageError):
        grants.revoke(home, None, NOW)
    assert json.loads(target.read_bytes())["grants"] == [grant.as_dict()]


def test_failed_save_preserves_grants(home, demo, monkeypatch):
    grant = grants.add(home, "codex", ["health"], demo, NOW)
    fail_grant_save(monkeypatch)
    with pytest.raises(StorageError, match="grant write failed"):
        grants.add(home, "cursor", ["health"], demo, NOW)
    assert grants.load(home) == [grant]
    assert grants.list_grants(home, NOW) == [grant]
    grants.check_pending(home)
    assert not _durable.list_managed(home)


def test_session_approval_is_recorded_but_cannot_be_saved_as_a_grant(home, demo):
    at = "2026-12-05T13:00:00Z"
    once = grants.Grant("g-0123456789ab", "codex", ("health",), demo.id, demo.name, at, at, "once")
    record = once.receipt("grant").as_record(at)
    assert record["how"] == "once" and record["grant"] == once.id
    assert receipts.well_formed(record)
    with pytest.raises(StorageError, match="invalid grants"):
        grants.add(home, "codex", ["health"], demo, NOW, how="once")
    assert grants.load(home) == []


def test_grant_receipts_merge_only_the_authorized_disclosures(home, demo):
    grant = grants.add(home, "codex", ["health"], demo, NOW, how="ask")
    issued = grant.receipt("grant").as_record(grant.granted)
    revoked = grant.receipt("revoke").as_record(grant.granted)
    once = issued | {"how": "once", "grant": "g-789012345678"}
    assert issued["how"] == "ask" and revoked["how"] == "cli"
    recall = receipts.Receipt("recall", grant.agent, grant.project)
    recall.authorized("shown", grant.id)
    recall.authorized("omitted", grant.id)
    recall.disclosed("shown", "share", "kite.read.granted")
    read = recall.as_record(grant.granted)
    assert read["notes"] == [
        {"id": "shown", "action": "share", "rule": "kite.read.granted", "grant": grant.id}
    ]
    remember = receipts.Receipt("remember", grant.agent, grant.project)
    remember.authorized("shown", grant.id)
    remember.disclosed("shown", "existing", "kite.write.default")
    assert remember.notes[0]["grant"] == grant.id
    valid = [issued, read, remember.as_record(grant.granted), revoked, once]
    invalid = [
        issued | {"text": "a note"},
        issued | {"agent": "user"},
        issued | {"classes": ["free text"]},
        issued | {"how": "unknown"},
        issued | {"grant": None},
        issued | {"op": "recall"},
        read | {"notes": [read["notes"][0] | {"grant": "free text"}]},
        read | {"notes": [read["notes"][0] | {"action": "summary"}]},
        read | {"notes": [{"id": "shown", "action": "share", "rule": "kite.read.granted"}]},
    ]
    incoming = b"".join(json.dumps(row).encode() + b"\n" for row in valid + invalid)
    path = home / "receipts.jsonl"
    assert receipt_log.merge(path, [incoming]).skipped == len(invalid)
    assert receipt_log.read(path) == (valid, False)


def test_grant_uses_four_digit_years(home, demo):
    when = datetime(999, 1, 1, tzinfo=timezone.utc)
    grant = grants.add(home, "codex", ["health"], demo, when)
    assert grant.granted == "0999-01-01T00:00:00Z"
    assert grant.expires == "0999-07-02T00:00:00Z"
    assert grants.list_grants(home, when) == [grant]
