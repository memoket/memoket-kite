"""Import validation before changing an existing destination."""

import pytest

from memoket_kite import StorageError
from memoket_kite.agent import NoteInput
from memoket_kite.agent.operations import recovery
from memoket_kite.agent.storage import store
from memoket_kite.agent.storage.maintenance import archive
from memoket_kite.agent.storage.maintenance.recovery import export_memory, import_memory

from .sqlite_helpers import write_legacy


@pytest.fixture
def bundle(tmp_path, open_as, memory_file):
    open_as().remember([NoteInput("The beacon closes at sunset.")])
    source = tmp_path / "incoming.tar.gz"
    export_memory(source, memory_file)
    return source


def test_policy_refusal_does_not_migrate_or_clean_legacy_destination(
    open_as, write_policy, tmp_path, memory_file, moved, demo
):
    rule = {"id": "codex-none", "if": {"agent": "codex"}, "then": "withhold"}
    write_policy({"extends": "kite-default@0.1", "rules": {"read": [rule]}})
    open_as().remember([NoteInput("The beacon closes at sunset.")])
    source = tmp_path / "incoming.tar.gz"
    export_memory(source, memory_file)
    home = moved.path.parent.parent
    file = store.open_file(moved.path, home)
    file.sidecar.prepare()
    write_legacy(file.legacy, demo)
    (home / "grants.json").write_bytes(b'{"version":1,"grants":[]}')
    (home / "secrets.json").write_bytes(b'{"version":1,"secrets":[]}')
    file.sidecar.stage(b"unfinished")
    before = {p: p.read_bytes() for p in home.rglob("*") if p.is_file()}
    with pytest.raises(StorageError, match="--accept-policy"):
        import_memory(source, file.path, home, replace=True)
    assert not file.path.exists() and not file.sidecar.receipts.exists()
    assert all(p.read_bytes() == data for p, data in before.items())


@pytest.mark.parametrize("field,value", [("policy", None), ("bundle", True), ("bundle", 1.0)])
def test_import_rejects_incomplete_or_noninteger_manifest_before_open(
    bundle, field, value, monkeypatch
):
    manifest, files = archive.read_export(bundle)
    if field == "policy":
        del manifest[field]
    else:
        manifest[field] = value
    bundle.write_bytes(archive._packed(manifest, files, 0))
    monkeypatch.setattr(recovery, "open_file", lambda *args: pytest.fail("opened destination"))
    with pytest.raises(StorageError, match="manifest lacks fields"):
        import_memory(bundle)


def test_manifest_accepts_explicit_null_policy(bundle):
    manifest, files = archive.read_export(bundle)
    manifest["policy"] = None
    bundle.write_bytes(archive._packed(manifest, files, 0))
    assert archive.read_export(bundle)[0]["policy"] is None


def test_import_receipt_keeps_the_coverage_boundary():
    at = "2026-12-08T12:00:00Z"
    since = "2026-12-02T10:00:00Z"
    assert recovery._import_receipt(at, since) == {
        "at": at,
        "agent": "user",
        "op": "import",
        "project": None,
        "notes": [],
        "forgot": [],
        "withheld": 0,
        "refused": 0,
        "rules": {},
        "since": since,
    }
