"""Small repositories for tests that record Git provenance."""

import subprocess
from pathlib import Path


def init_test_repo(repo: Path):
    def git(*args: str):
        return subprocess.run(("git", *args), cwd=repo, check=True, capture_output=True, text=True)

    git("init", "-q")
    git("config", "user.email", "provenance@example.invalid")
    git("config", "user.name", "provenance")
    return git
