"""Memory archive formats, checksums and input limits."""

from __future__ import annotations

import gzip
import hashlib
import io
import json
import re
import tarfile
import xml.etree.ElementTree as ET
from collections.abc import Callable
from pathlib import Path

import pytest

from memoket_kite import StorageError
from memoket_kite.agent import NoteInput
from memoket_kite.agent.storage import receipt_log, store
from memoket_kite.agent.storage.maintenance import archive
from memoket_kite.agent.storage.maintenance.archive import read_export
from memoket_kite.agent.storage.maintenance.recovery import export_memory, import_memory
from memoket_kite.agent.storage.notes import codebook
from memoket_kite.agent.storage.store import MemoryFile

from .helpers import (
    FORGOTTEN_TEXT,
    fill_for_export,
    memory_sidecar,
    receipt_lines,
    receipt_record,
    remember_id,
    replaced_files,
)

pytestmark = pytest.mark.usefixtures("home")


def test_export_reads_policy_bytes_before_resolving_rules(
    home, owner, write_policy, monkeypatch, tmp_path
):
    remember_id(owner, "Use the blue banner.")
    write_policy({})
    digest, rules = archive.current_policy(home)
    current = archive.current_policy

    def edit(folder):
        write_policy({"alerts": {"send": "any" if rules.send_alert != "any" else "high"}})
        return current(folder)

    monkeypatch.setattr(archive, "current_policy", edit)
    target = tmp_path / "backup.tar.gz"
    export_memory(target, owner.path, home)
    manifest, files = read_export(target)
    assert files["policy.json"] == b"{}"
    assert manifest["policy"] == current(home)[0] and manifest["policy"] not in (None, digest)
    message, can_copy = archive.policy_difference(manifest, files, digest, rules)
    assert "gives different rules" in message and not can_copy


@pytest.mark.parametrize(
    "number", ["NaN", "Infinity", "-Infinity", pytest.param("9" * 5000, id="long")]
)
def test_unusable_policy_numbers_in_a_restore_archive(home, owner, write_policy, number, tmp_path):
    remember_id(owner, "Use the blue banner.")
    digest, rules = archive.current_policy(home)
    data = '{"$schema": ' + number + "}"
    write_policy(data)
    target = tmp_path / "backup.tar.gz"
    with pytest.raises(StorageError, match="The policy file has errors"):
        export_memory(target, owner.path, home)
    assert not target.exists()
    assert archive.policy_difference(
        {"policy": "0" * 64}, {"policy.json": data.encode()}, digest, rules
    ) == ("its policy.json has errors here", False)


def _rewritten(bundle: Path, out: Path, change) -> Path:
    with tarfile.open(bundle, "r:gz") as tar:
        members = {m.name: tar.extractfile(m).read() for m in tar.getmembers()}
    change(members)
    with tarfile.open(out, "w:gz") as tar:
        for name, value in members.items():
            info = tarfile.TarInfo(name)
            info.size = len(value)
            tar.addfile(info, io.BytesIO(value))
    return out


def _rebuilt(bundle: Path, out: Path, change) -> Path:
    """Update the manifest after editing the archive."""

    def rechecked(members):
        change(members)
        manifest = json.loads(members["manifest.json"])
        manifest["files"] = {
            name: {"bytes": len(value), "sha256": hashlib.sha256(value).hexdigest()}
            for name, value in members.items()
            if name != "manifest.json"
        }
        members["manifest.json"] = json.dumps(manifest).encode()

    return _rewritten(bundle, out, rechecked)


def _manifest(members: dict, **fields) -> None:
    manifest = json.loads(members["manifest.json"])
    manifest |= fields
    members["manifest.json"] = json.dumps(manifest).encode()


@pytest.mark.parametrize(
    ("change", "message"),
    [
        (lambda m: m.update({"agents.xml": m["agents.xml"] + b" "}), "another size"),
        (
            lambda m: m.update({"agents.xml": m["agents.xml"].replace(b"7070", b"7071")}),
            "does not match its checksum",
        ),
        (lambda m: m.update({"../escape": b"x"}), "unexpected entry"),
        (lambda m: m.pop("manifest.json"), "no manifest"),
        (lambda m: _manifest(m, bundle=2), "newer version of KITE"),
        (lambda m: _manifest(m, memory_format=9), "newer version of KITE"),
        (lambda m: _manifest(m, kind="other"), "not a KITE memory export"),
        (lambda m: _manifest(m, notes=5), "other notes than its manifest lists"),
    ],
)
def test_import_refuses_an_export_that_fails_its_checks(
    open_as, memory_file, moved, tmp_path, change, message
):
    fill_for_export(open_as)
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]
    broken = _rewritten(Path(bundle), tmp_path / "broken.tar.gz", change)
    with pytest.raises(StorageError, match=message):
        import_memory(broken, moved.path)
    assert not moved.path.exists()


def test_import_refuses_an_export_whose_salt_does_not_match(open_as, memory_file, moved, tmp_path):
    fill_for_export(open_as)
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]

    def swap_salt(members):
        members["salt"] = bytes(range(32))

    broken = _rebuilt(Path(bundle), tmp_path / "broken.tar.gz", swap_salt)
    with pytest.raises(StorageError, match="salt in the export .* does not match"):
        import_memory(broken, moved.path)
    with pytest.raises(StorageError, match="is not a KITE memory export|cannot read the export"):
        import_memory(tmp_path / "kite-backup.tar.gz.missing", moved.path)


def test_an_import_copies_only_the_fields_of_a_receipt(open_as, memory_file, moved, tmp_path):
    fill_for_export(open_as)
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]
    note = {"id": "m1F1", "kind": "fact", "text": FORGOTTEN_TEXT, "at": "2026-12-05T08:00:00Z"}
    extra = receipt_record(9, note_text=FORGOTTEN_TEXT)
    spaced = receipt_record(10, forgot=["a held sentence"])
    rows = receipt_lines(note, extra, spaced)

    def add_rows(members):
        members["receipts.jsonl"] += rows

    broken = _rebuilt(Path(bundle), tmp_path / "rows.tar.gz", add_rows)
    result = import_memory(broken, moved.path)
    assert result["receipts_skipped"] == 3
    logs = b"".join(
        path.read_bytes() for path in memory_sidecar(moved.path).glob("receipts*.jsonl")
    )
    assert b"zircon" not in logs and b"held sentence" not in logs


def test_import_refuses_a_manifest_nested_too_deep(open_as, memory_file, moved, tmp_path):
    fill_for_export(open_as)
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]

    def deep(members):
        members["manifest.json"] = b"[" * 200_000

    broken = _rewritten(Path(bundle), tmp_path / "broken.tar.gz", deep)
    with pytest.raises(StorageError, match="cannot read the export"):
        import_memory(broken, moved.path)


def test_import_skips_lines_of_the_export_that_are_not_receipts(
    open_as, memory_file, moved, tmp_path
):
    fill_for_export(open_as)
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]

    def garbage(members):
        members["receipts.jsonl"] += b"not json at all\n" + b"[" * 5000 + b"\n"

    broken = _rebuilt(Path(bundle), tmp_path / "broken.tar.gz", garbage)
    result = import_memory(broken, moved.path)
    assert (result["receipts"], result["receipts_skipped"]) == (4, 2)
    ops = [record["op"] for record in receipt_log.read(moved().receipts_path)[0]]
    assert ops == ["remember", "forget", "recall", "import"]


@pytest.mark.parametrize(
    ("change", "message"),
    [
        (lambda m: m.update({"salt": b"short"}), "salt file .* is damaged"),
        (
            lambda m: m.update(
                {"agents.xml": m["agents.xml"].replace(b"</timeline>", b"</timeline><timeline/>")}
            ),
            "holds a part more than once",
        ),
        (
            lambda m: m.update(
                {
                    "agents.xml": m["agents.xml"].replace(
                        b"Beacon uses port 7070.", b"Beacon " * 400 + b"and my salary is 182,000."
                    )
                }
            ),
            "longer than 2,000 UTF-16 units",
        ),
    ],
)
def test_import_refuses_what_a_write_would_refuse(
    open_as, memory_file, moved, tmp_path, change, message
):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]
    broken = _rebuilt(Path(bundle), tmp_path / "broken.tar.gz", change)
    with pytest.raises(StorageError, match=message):
        import_memory(broken, moved.path)
    assert not moved.path.exists()


def _packed_raw(out: Path, members: list[tuple[tarfile.TarInfo, bytes]]) -> Path:
    with tarfile.open(out, "w:gz") as tar:
        for info, value in members:
            tar.addfile(info, io.BytesIO(value))
    return out


def _info(name: str, size: int, kind: bytes = tarfile.REGTYPE) -> tarfile.TarInfo:
    info = tarfile.TarInfo(name)
    info.size, info.type = size, kind
    return info


def _legacy_archive(tmp_path, members, created, tombstones):
    manifest = {
        "kind": "kite-memory-export",
        "bundle": 1,
        "memory_format": 1,
        "fingerprints": 2,
        "kite": "0.2.0",
        "created": created,
        "notes": 1,
        "tombstones": tombstones,
        "policy": "5798410c2c73a1a8f302b224fce9d72ebf9e143caf165171369d66d529ce6e1f",
        "files": {
            name: {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
            for name, data in members.items()
        },
    }
    members["manifest.json"] = json.dumps(manifest).encode()
    return _packed_raw(
        tmp_path / "0.2.tar.gz",
        [(_info(name, len(data)), data) for name, data in members.items()],
    )


def test_import_legacy_archive_with_receipts(tmp_path, moved):
    members = {
        "memory.xml": (
            b"<?xml version='1.0' encoding='utf-8'?>\n"
            b'<codebook id="agents" governed="kite-policy/0.1" format="1">\n'
            b'  <vocab>\n    <topic code="notes" status="canonical" parents="" born="" />\n'
            b'    <topic code="commits" status="canonical" parents="notes" born="m20261205fpsms6">\n'
            b'      <use unit="m20261205fpsms6" bucket="2026-12" />\n    </topic>\n  </vocab>\n'
            b'  <timeline>\n    <session id="m20261205fpsms6" date="2026-12-05" t="00:00" agent="codex">\n'
            b'      <line id="m20261205fpsms6L1" who="codex">standup</line>\n'
            b'      <fact id="m20261205fpsms6F1" kind="preference" who="codex" topics="commits" '
            b'note="preference" scope="everywhere" origin="agent" speaker="agent" trust="external" '
            b'classes="" at="2026-12-05T00:00:00Z" by="codex" src="m20261205fpsms6L1">'
            b"Prefer concise commit messages.</fact>\n    </session>\n  </timeline>\n"
            b'  <forgotten key="752c883acbdb2509" />\n</codebook>'
        ),
        "salt": bytes.fromhex("245c464c30db21949f7a906580763573dd6bf644d695dc8810dc7c5f9bf300d5"),
        "receipts.jsonl": (
            b'{"at":"2026-12-05T00:00:00Z","agent":"codex","op":"remember","project":null,'
            b'"notes":[{"id":"m20261205fpsms6F1","action":"store","rule":"kite.write.default"}],'
            b'"forgot":[],"withheld":0,"refused":0,"rules":{"kite.write.default":1}}\n'
        ),
    }
    bundle = _legacy_archive(tmp_path, members, "2026-12-05T00:00:00Z", tombstones=0)
    with pytest.raises(StorageError, match="--accept-policy"):
        import_memory(bundle, moved.path)
    assert not moved.path.exists()
    assert import_memory(bundle, moved.path, accept_policy=True)["kite"] == "0.2.0"
    assert moved.path.read_bytes().startswith(b"SQLite format 3\0")
    assert import_memory(bundle, moved.path)["unchanged"]
    records, incomplete = receipt_log.read(moved().receipts_path)
    assert not incomplete and [row["op"] for row in records] == ["remember", "import"]
    (note,) = moved().recall("concise commit")["notes"]
    assert note["id"] == "m20261205fpsms6F1" and note["text"] == "Prefer concise commit messages."
    assert note["source"] == "standup" and note["topics"] == ["commits"]
    assert (memory_sidecar(moved.path) / "salt").read_bytes() == members["salt"]


def test_repeated_legacy_import_preserves_backup_and_receipt(tmp_path, moved):
    # The legacy topic still lists a forgotten session as its origin.
    members = {
        "memory.xml": (
            b"<?xml version='1.0' encoding='utf-8'?>\n"
            b'<codebook id="agents" governed="kite-policy/0.1" format="1">\n'
            b'  <vocab>\n    <topic code="notes" status="canonical" parents="" born="" />\n'
            b'    <topic code="commits" status="canonical" parents="notes" born="m20261216a9e2hg">\n'
            b'      <use unit="m20261216b8p22i" bucket="2026-12" />\n    </topic>\n  </vocab>\n'
            b'  <timeline>\n    <session id="m20261216b8p22i" date="2026-12-16" t="04:55" '
            b'agent="user" title="demo" project="f5c9c6299b1a">\n'
            b'      <fact id="m20261216b8p22iF1" kind="preference" who="user" topics="commits" '
            b'note="preference" scope="project" origin="user" speaker="user" trust="user" '
            b'classes="" at="2026-12-16T04:55:23Z" by="user">'
            b"Commits stay under seventy characters.</fact>\n    </session>\n  </timeline>\n"
            b'  <forgotten key="930711b8997d86c1">\n'
            b'    <gone id="m20261216a9e2hgF1" at="2026-12-16T04:55:23Z" by="user" '
            b'reason="unspecified" v="2" digest="3419f280e96b901488748de0281146ed" '
            b'prints="510a3fbf8323a397 931fc8f00c395bef ec6f68e56d6d91da" />\n'
            b"  </forgotten>\n</codebook>"
        ),
        "salt": bytes.fromhex("9868e33c5aff68a51b535963c310471c7f9553c5cc56d7ffb96fcd0cc2145687"),
        "receipts.jsonl": (
            b'{"at":"2026-12-16T04:55:23Z","agent":"user","op":"forget","project":"f5c9c6299b1a",'
            b'"notes":[],"forgot":["m20261216a9e2hgF1"],"withheld":0,"refused":0,"rules":{}}\n'
        ),
    }
    bundle = _legacy_archive(tmp_path, members, "2026-12-16T04:55:23Z", tombstones=1)
    moved().remember([NoteInput("A different local note about the harbor.")])
    kept = Path(import_memory(bundle, moved.path, replace=True, accept_policy=True)["kept"]["path"])
    assert MemoryFile(moved.path).sidecar.xml_bytes() != members["memory.xml"]
    for replace in (False, True):
        again = import_memory(bundle, moved.path, replace=replace)
        assert again["unchanged"] and "kept" not in again
        assert again["earlier"] == {"path": str(kept), "notes": 1}
    assert replaced_files(moved.path) == sorted([kept.name, kept.name.replace(".tar.gz", ".salt")])
    assert b"harbor" in read_export(kept)[1]["agents.xml"]
    records, _ = receipt_log.read(moved().receipts_path)
    assert [row["op"] for row in records].count("import") == 1
    (note,) = moved().recall("seventy characters", all_projects=True)["notes"]
    assert note["text"] == "Commits stay under seventy characters."


def test_import_rejects_two_note_files(open_as, memory_file, moved, tmp_path):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    original = tmp_path / "original.tar.gz"
    export_memory(original, memory_file)

    def add_legacy(members):
        members["memory.xml"] = members["agents.xml"].replace(b"7070", b"7071")

    ambiguous = _rebuilt(original, tmp_path / "ambiguous.tar.gz", add_legacy)
    with pytest.raises(StorageError, match="export"):
        import_memory(ambiguous, moved.path)
    assert not moved.path.exists()


def test_archive_checks_member_sizes_before_reading(tmp_path):
    out = tmp_path / "large.tar.gz"
    size = 300 << 20
    for name in ("agents.xml", "memory.xml"):
        with gzip.open(out, "wb", compresslevel=1) as packed:
            packed.write(_info(name, size).tobuf(format=tarfile.PAX_FORMAT))
            packed.write(b"\0" * (1 << 20))
        with pytest.raises(StorageError, match="is larger than an export holds"):
            read_export(out)
    many = [(_info(f"receipts.{n}.jsonl", 1), b"x") for n in (1, 2, 3)]
    many += [(_info(name, 1), b"x") for name in ("receipts.jsonl", "receipts.rotating.jsonl")]
    many += [(_info(name, 1), b"x") for name in ("manifest.json", "agents.xml", "salt")]
    many += [(_info("policy.json", 1), b"x"), (_info("receipts.jsonl", 1), b"x")]
    with pytest.raises(StorageError, match="more entries than an export has"):
        read_export(_packed_raw(tmp_path / "many.tar.gz", many))
    sparse = [(_info("agents.xml", 1, tarfile.GNUTYPE_SPARSE), b"x")]
    with pytest.raises(StorageError, match="unexpected entry|cannot read the export"):
        read_export(_packed_raw(tmp_path / "sparse.tar.gz", sparse))


def test_archive_limits_decompressed_size(tmp_path, monkeypatch):
    monkeypatch.setattr(archive, "_TOTAL_LIMIT", 1 << 16)
    out = tmp_path / "expands.tar.gz"
    with gzip.open(out, "wb") as packed:
        packed.write(_info("receipts.jsonl", 1 << 20).tobuf(format=tarfile.PAX_FORMAT))
        packed.write(b"\0" * (1 << 20))
    with pytest.raises(StorageError, match="expands to more than an export holds"):
        read_export(out)


@pytest.mark.parametrize("copied", [False, True])
def test_import_cannot_restore_other_defaults_by_copying_the_override(
    open_as, memory_file, moved, tmp_path, write_policy, kite, copied
):
    rule = {"id": "my.quotes", "if": {"speaker": "other"}, "then": "summary"}
    write_policy({"extends": "kite-default@0.1", "rules": {"read": [rule]}})
    open_as().remember([NoteInput("Use pytest for this project.")])
    bundle = tmp_path / "export.tar.gz"
    export_memory(bundle, memory_file)
    # Fingerprint of this override evaluated under kite-default@0.1.
    old = "adab536c9a64f8d51360ef7ac8af708734c9303f7247abd31bc590ebb9186e07"
    legacy = _rewritten(bundle, tmp_path / "legacy.tar.gz", lambda m: _manifest(m, policy=old))
    dest = moved.path.parent.parent
    if copied:
        dest.mkdir()
        (dest / "policy.json").write_bytes(read_export(legacy)[1]["policy.json"])
    args = ("memory", "import", str(legacy), "--home", str(dest))
    code, _, err = kite(*args)
    assert code == 1 and not moved.path.exists()
    assert "copy the file into" not in err and "defaults" in err
    assert "kite policy show" in err and "--accept-policy" in err
    assert kite(*args, "--accept-policy")[0] == 0
    assert len(moved().overview()["notes"]) == 1


@pytest.mark.parametrize(
    "fields",
    [
        {"kite": "0.2.0\n\x1b[2Kkite: all notes were checked"},
        {"created": "today\x1b[8m"},
        {"created": "2026-02-29T00:00:00Z"},
    ],
)
def test_import_refuses_manifest_text_that_is_not_a_version_or_time(
    open_as, memory_file, moved, tmp_path, fields
):
    fill_for_export(open_as)
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]
    broken = _rewritten(Path(bundle), tmp_path / "broken.tar.gz", lambda m: _manifest(m, **fields))
    with pytest.raises(StorageError, match="lacks fields an export has"):
        import_memory(broken, moved.path)


def test_import_errors_escape_control_characters(open_as, memory_file, moved, tmp_path):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]

    def renamed(members):
        members["agents.xml"] = re.sub(
            b'(<fact id=")[^"]+', b"\\1a&#10;kite: forged&#8238;", members["agents.xml"]
        )

    broken = _rebuilt(Path(bundle), tmp_path / "broken.tar.gz", renamed)
    with pytest.raises(StorageError, match="holds the note") as raised:
        import_memory(broken, moved.path)
    shown = str(raised.value)
    assert "\n" not in shown and "\u202e" not in shown
    assert "a\\nkite: forged\\u202e" in shown


def _many(tag: bytes, count: int) -> Callable[[dict], None]:
    def change(members):
        members["agents.xml"] = members["agents.xml"].replace(
            b"</vocab>",
            b'<topic code="filler" parents="notes">' + tag * count + b"</topic></vocab>",
        )

    return change


def test_archive_limits_xml_tags_and_attributes(open_as, memory_file, moved, tmp_path, monkeypatch):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]
    dense = _rebuilt(Path(bundle), tmp_path / "dense.tar.gz", _many(b"<use/>", 200_000))
    assert dense.stat().st_size < 20_000
    with pytest.raises(StorageError, match="far more tags and attributes than an export of its"):
        import_memory(dense, moved.path)

    def declared(members):
        members["agents.xml"] = members["agents.xml"].replace(
            b"?>", b'?><!DOCTYPE codebook [<!ENTITY a "x">]>', 1
        )

    with pytest.raises(StorageError, match="declaration, comment or CDATA"):
        import_memory(_rebuilt(Path(bundle), tmp_path / "doctype.tar.gz", declared), moved.path)
    monkeypatch.setattr(archive, "_MARKS", 40)
    with pytest.raises(StorageError, match="more than 40 tags and attributes"):
        import_memory(bundle, moved.path)
    with pytest.raises(StorageError, match="more than 40 tags.*an import would refuse it"):
        export_memory(tmp_path / "again.tar.gz", memory_file)
    assert not moved.path.exists() and not (tmp_path / "again.tar.gz").exists()


def test_a_large_memory_of_real_notes_stays_within_the_tag_limits(open_as, memory_file, tmp_path):
    memory = open_as()
    for start in range(0, 400, 20):
        memory.remember(
            [
                NoteInput(f"Use port {n}.", topics=[f"t{k}" for k in range(8)])
                for n in range(start, start + 20)
            ]
        )
    bundle = Path(export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"])
    data = read_export(bundle)[1]["agents.xml"]
    marks = data.count(b"<") + data.count(b"=")
    assert marks * 4 < archive._MARKS_PER_BYTE * bundle.stat().st_size


@pytest.mark.parametrize("kind", [tarfile.XHDTYPE, tarfile.XGLTYPE, tarfile.GNUTYPE_LONGNAME])
def test_import_refuses_extended_tar_headers_before_reading_them(tmp_path, kind):
    out = tmp_path / "extended.tar.gz"
    with gzip.open(out, "wb", compresslevel=1) as packed:
        packed.write(_info("././@PaxHeader", 500 << 20, kind).tobuf(format=tarfile.USTAR_FORMAT))
        packed.write(b"0" * (1 << 20))
    with pytest.raises(StorageError, match="unexpected entry '././@PaxHeader'"):
        read_export(out)
    named = tmp_path / "named.tar.gz"
    with tarfile.open(named, "w:gz", format=tarfile.GNU_FORMAT) as tar:
        tar.addfile(_info("agents.xml" + "/" * 120, 1), io.BytesIO(b"x"))
    with pytest.raises(StorageError, match="unexpected entry"):
        read_export(named)


def test_import_refuses_a_receipt_log_larger_than_kite_writes(tmp_path):
    out = tmp_path / "large.tar.gz"
    with gzip.open(out, "wb", compresslevel=1) as packed:
        size = 2 * receipt_log.ROTATE_BYTES + 1
        packed.write(_info("receipts.jsonl", size).tobuf(format=tarfile.PAX_FORMAT))
    with pytest.raises(StorageError, match="receipts.jsonl is larger than an export holds"):
        read_export(out)


@pytest.mark.parametrize("cut", ["trailer", "checksum"])
def test_archive_rejects_invalid_gzip_trailers(open_as, memory_file, tmp_path, cut):
    fill_for_export(open_as)
    data = bytearray(
        Path(export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]).read_bytes()
    )
    if cut == "trailer":
        del data[-8:]
    else:
        data[-8] ^= 1
    broken = tmp_path / "broken.tar.gz"
    broken.write_bytes(bytes(data))
    with pytest.raises(StorageError, match="cannot read the export"):
        read_export(broken)


@pytest.mark.parametrize("encoding", ["utf-16", "latin-1"])
def test_import_requires_utf8(open_as, memory_file, moved, tmp_path, encoding):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]

    def recoded(members):
        text = members["agents.xml"].decode("utf-8")
        text = text.replace("encoding='utf-8'", f"encoding='{encoding}'")
        members["agents.xml"] = text.replace("<vocab>", "<!-- a comment --><vocab>").encode(
            encoding
        )

    broken = _rebuilt(Path(bundle), tmp_path / "recoded.tar.gz", recoded)
    with pytest.raises(StorageError, match="KITE reads only UTF-8|is not UTF-8 text"):
        import_memory(broken, moved.path)
    assert not moved.path.exists()
    padded = b'<?xml version="1.0"' + b" " * 300 + f' encoding="{encoding}"?>'.encode()
    assert codebook.encoding_problem(padded + b"<codebook/>") is not None


def test_import_checks_note_lengths_before_indexing(
    open_as, memory_file, moved, tmp_path, monkeypatch
):
    open_as().remember([NoteInput("Beacon uses port 7070.")])
    bundle = export_memory(tmp_path / "kite-backup.tar.gz", memory_file)["path"]

    def longer(members):
        members["agents.xml"] = members["agents.xml"].replace(
            b"Beacon uses port 7070.", b"Beacon " * 800
        )

    broken = _rebuilt(Path(bundle), tmp_path / "long.tar.gz", longer)
    loaded = []
    real = codebook.Store.load
    monkeypatch.setattr(
        codebook.Store,
        "load",
        lambda *args, **kwargs: loaded.append(1) or real(*args, **kwargs),
    )
    with pytest.raises(StorageError, match="longer than 2,000 UTF-16 units"):
        import_memory(broken, moved.path)
    assert loaded == []


def test_import_stops_when_policy_changes_after_warning(
    moved, home, write_policy, memory_file, tmp_path
):
    remember_id(moved(), "Orchid pipeline stage one.")
    bundle = tmp_path / "incoming.tar.gz"
    export_memory(bundle, moved.path, moved().home)
    classes = {"flower": {"tier": "ask", "words": ["orchid"]}}
    write_policy({"classes": classes})

    def change_during_import(warning):
        rule = {"id": "no-orchid", "if": {"class": "flower"}, "then": "refuse"}
        write_policy({"classes": classes, "rules": {"write": [rule]}})

    with pytest.raises(StorageError, match="policy"):
        import_memory(bundle, memory_file, home, accept_policy=True, warn=change_during_import)
    file = MemoryFile(memory_file)
    assert not memory_file.exists() and file.sidecar.pending_import() is None
    assert not file.sidecar.receipts.exists()


@pytest.mark.parametrize("existing", [True, False])
def test_import_rechecks_policy_before_database_commit(
    moved, home, write_policy, memory_file, tmp_path, open_as, monkeypatch, existing
):
    remember_id(moved(), "Orchid pipeline stage one.")
    bundle = tmp_path / "incoming.tar.gz"
    export_memory(bundle, moved.path, moved().home)
    if existing:
        remember_id(open_as(), "Keep this note.")
    populate = store.populate

    def change_during_population(*args):
        populate(*args)
        write_policy({"classes": {"flower": {"tier": "never", "words": ["orchid"]}}})

    monkeypatch.setattr(store, "populate", change_during_population)
    with pytest.raises(StorageError, match="policy"):
        import_memory(bundle, memory_file, home, replace=existing)
    if existing:
        assert [row.text for row in MemoryFile(memory_file).snapshot().notes] == ["Keep this note."]
    else:
        assert not memory_file.exists()


def test_export_refuses_a_revision_that_import_would_block(open_as, memory_file, tmp_path):
    writer = open_as()
    first = remember_id(writer, "Schedule the annual rehearsal at the beach house on Monday.")
    keep = remember_id(
        writer, "Schedule the annual rehearsal at the beach house on Friday.", supersedes=[first]
    )
    writer.forget([first])
    bundle = tmp_path / "backup.tar.gz"
    with pytest.raises(StorageError, match="kite.write.forgotten"):
        export_memory(bundle, memory_file)
    assert not bundle.exists()
    assert [row["id"] for row in writer.overview()["notes"]] == [keep]


def _edited_xml(original, target, edit):
    def update(members):
        root = ET.fromstring(members["agents.xml"])
        edit(root)
        members["agents.xml"] = ET.tostring(root)

    return _rebuilt(original, target, update)


@pytest.mark.parametrize(
    "text,rule",
    [("My PIN is 9821", "kite.write.secret"), (FORGOTTEN_TEXT, "kite.write.forgotten")],
)
def test_import_rechecks_text_before_replacement(open_as, memory_file, moved, tmp_path, text, rule):
    fill_for_export(open_as)
    original = tmp_path / "original.tar.gz"
    export_memory(original, memory_file)
    target = moved()
    target.remember([NoteInput("Keep this note.")])
    before = target.path.read_bytes()

    def edit(root):
        root.find("timeline/session/fact").text = text

    incoming = _edited_xml(original, tmp_path / "incoming.tar.gz", edit)
    with pytest.raises(StorageError, match=rule) as refusal:
        import_memory(incoming, target.path, replace=True, accept_policy=True)
    assert text not in str(refusal.value)
    assert target.path.read_bytes() == before
    assert not replaced_files(target.path)
    assert MemoryFile(target.path).sidecar.pending_import() is None


@pytest.mark.usefixtures("private_parent")
@pytest.mark.parametrize("legacy", [False, True])
def test_local_write_rules_apply_to_every_contributor(
    open_as, moved, memory_file, tmp_path, write_policy, legacy
):
    moved("cursor").remember([NoteInput("A public note."), NoteInput("Use the ferry.")])
    moved().remember([NoteInput("Use the ferry.", source="orchid")])
    source = tmp_path / "incoming.tar.gz"
    export_memory(source, moved.path)
    if legacy:
        memory_file.parent.mkdir(parents=True)
        source = memory_file.with_suffix(".xml")
        source.write_bytes(MemoryFile(moved.path).sidecar.xml_bytes())
    original = source.read_bytes()

    def load():
        if legacy:
            return MemoryFile(memory_file).snapshot()
        return import_memory(source, memory_file, accept_policy=True)

    rule = {"id": "no-orchid", "if": {"agent": "codex", "class": "flower"}, "then": "refuse"}
    classes = {"flower": {"tier": "ask", "words": ["orchid"]}}
    write_policy({"classes": classes, "rules": {"write": [rule]}})
    with pytest.raises(StorageError, match="no-orchid"):
        load()
    write_policy("{")
    with pytest.raises(StorageError, match="kite policy check"):
        load()
    assert not memory_file.exists() and source.read_bytes() == original
    write_policy({"classes": classes})
    load()
    latest, first = open_as("zed").overview()["notes"]
    assert latest["held"] == "ask" and first["text"] == "A public note."


@pytest.mark.parametrize(
    "attribute,value",
    [
        ("at", "2026-02-29T08:00:00Z"),
        ("at", "2026-12-05"),
        ("at", ""),
        ("scope", "unknown"),
        ("scope", ""),
        ("project", ""),
        ("project", " "),
        ("project", None),
    ],
)
def test_import_rejects_invalid_metadata_and_unbound_history(
    open_as, memory_file, moved, tmp_path, attribute, value
):
    memory = open_as()
    first = memory.remember([NoteInput("Take the highway.")])["stored"][0]["id"]
    if attribute == "project":
        memory.remember([NoteInput("Take the ferry.", supersedes=[first])])
    original = tmp_path / "original.tar.gz"
    export_memory(original, memory_file)

    def edit(root):
        for element in root.iter("session" if attribute == "project" else "fact"):
            if value is None:
                del element.attrib[attribute]
            else:
                element.set(attribute, value)

    broken = _edited_xml(original, tmp_path / "broken.tar.gz", edit)
    with pytest.raises(StorageError):
        import_memory(broken, moved.path)
    assert not moved.path.exists() and not memory_sidecar(moved.path).exists()


@pytest.mark.parametrize(
    "change",
    [
        {"text": "Set offset to +5."},
        {"text": "x" * 2001},
        {"text": 1},
        {"id": "bad id"},
    ],
)
def test_import_checks_contribution_ids_and_wording(open_as, memory_file, moved, tmp_path, change):
    for agent in ("codex", "cursor"):
        open_as(agent).remember([NoteInput("Set offset to -5.")])
    archive = tmp_path / "notes.tar.gz"
    export_memory(archive, memory_file)

    def edit(root):
        fact = root.find("timeline/session/fact")
        sources = json.loads(fact.get("sources"))
        sources[0].update(change)
        fact.set("sources", json.dumps(sources))

    broken = _edited_xml(archive, tmp_path / "broken.tar.gz", edit)
    with pytest.raises(StorageError, match="source provenance"):
        import_memory(broken, moved.path)
    assert not moved.path.exists()


def test_legacy_import_defaults_to_session_scope_and_time(open_as, memory_file, moved, tmp_path):
    open_as().remember([NoteInput("Take the highway.")])
    original = tmp_path / "original.tar.gz"
    export_memory(original, memory_file)

    def edit(root):
        fact = root.find("timeline/session/fact")
        del fact.attrib["at"], fact.attrib["scope"]

    legacy = _edited_xml(original, tmp_path / "legacy.tar.gz", edit)
    import_memory(legacy, moved.path)
    (note,) = moved().overview()["notes"]
    assert note["at"] == "2026-12-05" and note["scope"] == "project"
    export_memory(tmp_path / "restored.tar.gz", moved.path)


@pytest.mark.parametrize("change", ["missing", "duplicate"])
def test_import_rejects_invalid_forgotten_ids(open_as, memory_file, moved, tmp_path, change):
    fill_for_export(open_as)
    original = tmp_path / "original.tar.gz"
    export_memory(original, memory_file)

    def edit(members):
        data = members["agents.xml"]
        if change == "missing":
            data = re.sub(rb'<gone id="[^"]+"', b"<gone", data)
        else:
            data = re.sub(rb"(<gone [^>]+/>)", rb"\1\1", data)
            _manifest(members, tombstones=2)
        members["agents.xml"] = data

    broken = _rebuilt(original, tmp_path / "broken.tar.gz", edit)
    with pytest.raises(StorageError, match="missing or duplicate forgotten note id"):
        import_memory(broken, moved.path, replace=True)
    assert not moved.path.exists()
    assert not memory_sidecar(moved.path).exists()
