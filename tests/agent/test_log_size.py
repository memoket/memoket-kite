"""The receipt byte count describes the generation read during health checks."""

import os

import pytest

from memoket_kite.agent import NoteInput
from memoket_kite.agent.storage import receipt_log
from memoket_kite.agent.storage.maintenance.health import check_memory


@pytest.mark.skipif(os.name != "posix", reason="POSIX log modes")
@pytest.mark.parametrize("state", ["rotating", "merging"])
def test_health_counts_and_checks_selected_receipt_files(open_as, memory_file, state):
    memory = open_as()
    memory.remember([NoteInput("The beacon closes at sunset.")])
    path = memory.receipts_path
    line = path.read_bytes()
    if state == "rotating":
        loose = receipt_log._rotating(path)
        path.rename(loose)
        path.write_bytes(line * 2)
    else:
        receipt_log._stage_generation(path, [line, line * 2])
        loose = receipt_log._merging(path) / path.name
    loose.chmod(0o644)
    report = check_memory(memory_file)
    assert report["receipt_bytes"] == 3 * len(line)
    assert any(str(loose) in problem for problem in report["problems"])
    assert loose.read_bytes() == line
