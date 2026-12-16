#!/bin/sh
# Run with the wheel installed in the active virtual environment.
set -eu
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
cd "$scratch"
mkdir project
cd project
export KITE_HOME="$scratch/kite" KITE_MEMORY="$scratch/kite/memory/agents.xml"
export CLAUDE_CONFIG_DIR="$scratch/claude" CODEX_HOME="$scratch/codex"

python -I - <<'PY'
import importlib
import os
import pkgutil
from importlib import resources
from importlib.metadata import version

import memoket_kite

assert memoket_kite.__version__ == version("memoket-kite")
if "EXPECTED_VERSION" in os.environ:
    assert memoket_kite.__version__ == os.environ["EXPECTED_VERSION"]
modules = list(pkgutil.walk_packages(memoket_kite.__path__, prefix="memoket_kite."))
assert len(modules) >= 20
for module in modules:
    importlib.import_module(module.name)
assert memoket_kite.Memory and memoket_kite.Answer and memoket_kite.KiteError
assert (resources.files("memoket_kite") / "py.typed").is_file(), "missing py.typed"
data = resources.files("memoket_kite.governance") / "data"
for name in ("policy.schema.json", "default-policy.json",
             "cases/decisions.json", "cases/recognition.json", "cases/policies.json"):
    assert (data / name).is_file(), name
assert (resources.files("memoket_kite.agent.hosts") / "skill" / "SKILL.md").is_file()
PY
python -m pip check
kite policy test
kite setup claude --print
kite setup codex --print

kite overview
kite remember "Cut releases from main on Thursdays." --kind decision --topic release --source file:docs/release.md
kite recall "release day" --json > result.json
kite receipts --last 2 --json > receipts.jsonl
python -I - <<'PY'
import json
from pathlib import Path

result = json.loads(Path("result.json").read_text())
note, = result["notes"]
assert result["project"]["name"] == "project"
assert note["text"] == "Cut releases from main on Thursdays."
assert note["source"] == "file:docs/release.md" and note["by"] == "user"
receipts = [json.loads(line) for line in Path("receipts.jsonl").read_text().splitlines()]
assert [entry["op"] for entry in receipts] == ["remember", "recall"]
assert receipts[-1]["notes"] == [{"id": note["id"], "action": "share", "rule": note["rule"]}]
PY
