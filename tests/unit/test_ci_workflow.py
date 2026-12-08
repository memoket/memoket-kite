"""CI and publishing use the same revisions of their shared GitHub actions."""

import re
from pathlib import Path

import pytest


@pytest.mark.parametrize("action", ["checkout", "setup-python"])
def test_ci_uses_the_release_workflows_pinned_action(action):
    workflows = Path(__file__).resolve().parents[2] / ".github" / "workflows"
    uses = rf"uses: actions/{action}@([^\s]+)"
    release_pins = re.findall(uses, (workflows / "release.yml").read_text())
    assert len(set(release_pins)) == 1 and re.fullmatch(r"[a-f0-9]{40}", release_pins[0])
    assert set(re.findall(uses, (workflows / "ci.yml").read_text())) == set(release_pins)


def test_every_workflow_pins_one_setup_node_release_that_runs_on_node_24():
    workflows = Path(__file__).resolve().parents[2] / ".github" / "workflows"
    pins = {
        pin
        for workflow in workflows.glob("*.yml")
        for pin in re.findall(
            r"uses: actions/setup-node@([a-f0-9]{40}) # v(\d+)", workflow.read_text()
        )
    }
    # setup-node runs on Node 24 from release 5; earlier releases run on the retiring Node 20.
    assert len(pins) == 1 and int(next(iter(pins))[1]) >= 5
