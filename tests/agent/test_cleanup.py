"""Agent memory cleanup uses the folder checked before the first removal."""

from __future__ import annotations

import os
import re
import stat

import pytest

from memoket_kite import StorageError
from memoket_kite import _durable as durable
from memoket_kite.agent.storage.store import MemoryFile

POSIX = pytest.mark.skipif(os.name == "nt", reason="POSIX directory descriptors and modes")


@POSIX
@pytest.mark.parametrize("single", [True, False])
def test_cleanup_ignores_replacement_folder(tmp_path, monkeypatch, single):
    folder, moved, outside = (tmp_path / name for name in ("snapshots", "moved", "outside"))
    name = "000001.sqlite3"
    for parent in (folder, outside):
        parent.mkdir()
        (parent / name).write_text("keep" if parent == outside else "remove")
    unlink = os.unlink

    def swapped(path, **kwargs):
        folder.rename(moved)
        folder.symlink_to(outside, target_is_directory=True)
        unlink(path, **kwargs)

    monkeypatch.setattr(os, "unlink", swapped)
    if single:
        durable.remove_file(folder / name)
    else:
        durable.remove_managed(folder, re.compile(re.escape(name)))
    assert (outside / name).read_text() == "keep"
    assert not (moved / name).exists()


@POSIX
def test_directory_swap_before_open_stops_cleanup(tmp_path, monkeypatch):
    folder, moved, outside = (tmp_path / name for name in ("sidecar", "moved", "outside"))
    name = "staging-abcdefgh.xml"
    for parent in (folder, outside):
        parent.mkdir()
        (parent / name).write_text("keep")
    open_file = os.open

    def swapped(path, flags):
        folder.rename(moved)
        outside.rename(folder)
        return open_file(path, flags)

    monkeypatch.setattr(os, "open", swapped)
    with pytest.raises(StorageError, match="folder changed"):
        durable.remove_staged(folder)
    assert (folder / name).read_text() == (moved / name).read_text() == "keep"


def test_cleanup_removes_staged_database_and_side_files(tmp_path):
    memory = MemoryFile(tmp_path / "agents.sqlite3")
    folder = memory.sidecar.directory
    folder.mkdir()
    name = "staging-abcdefgh.xml"
    for suffix in ("", "-wal", "-shm", "-journal", "-extra"):
        (folder / (name + suffix)).touch()
    memory.sidecar.remove_staged()
    assert list(folder.iterdir()) == [folder / (name + "-extra")]


@POSIX
def test_repair_preserves_hard_link_permissions(tmp_path):
    path = tmp_path / "receipts.jsonl"
    path.touch()
    path.chmod(0o644)
    os.link(path, tmp_path / "another")
    with pytest.raises(durable.UnsafeLocation):
        durable.private_file(path)
    assert stat.S_IMODE(path.stat().st_mode) == 0o644
