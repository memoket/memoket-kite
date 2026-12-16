"""A memory server binds one project when it starts: the git top level, shared by all worktrees."""

from __future__ import annotations

import hashlib
import os
import subprocess
import sys
from pathlib import Path

import pytest

from memoket_kite import ConfigurationError
from memoket_kite.agent import PERSON, Caller, open_memory
from memoket_kite.agent.hosts.project import Project, find_project


@pytest.fixture
def layout(tmp_path):
    """A fictional home holding a repository, one linked worktree, and a submodule."""
    home = tmp_path / "home"
    repo = home / "code" / "lighthouse"
    (repo / ".git" / "worktrees" / "feature").mkdir(parents=True)
    (repo / "src" / "app").mkdir(parents=True)
    (repo / ".git" / "worktrees" / "feature" / "commondir").write_text("../..\n")
    worktree = home / "code" / "lighthouse-feature"
    (worktree / "src").mkdir(parents=True)
    (worktree / ".git").write_text(f"gitdir: {repo / '.git' / 'worktrees' / 'feature'}\n")
    submodule = repo / "vendor" / "lamp"
    submodule.mkdir(parents=True)
    (repo / ".git" / "modules" / "lamp").mkdir(parents=True)
    (submodule / ".git").write_text("gitdir: ../../.git/modules/lamp\n")
    return home.resolve(), repo.resolve(), worktree.resolve(), submodule.resolve()


def test_a_checkout_and_its_worktrees_share_a_project_but_a_submodule_has_its_own(layout):
    home, repo, worktree, submodule = layout
    assert find_project(repo / "src" / "app", home) == Project(repo)
    assert find_project(worktree / "src", home) == Project(repo)
    (worktree / ".git").write_text("gitdir: ../lighthouse/.git/worktrees/feature\n")
    assert find_project(worktree, home) == Project(repo)
    assert find_project(submodule, home) == Project(submodule)


@pytest.mark.parametrize("layout", ["separate", "submodule"])
def test_real_gitfiles_bind_linked_checkouts_to_one_project(tmp_path, monkeypatch, layout):
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")

    def git(cwd, *args):
        subprocess.run(("git", *args), cwd=cwd, capture_output=True, check=True)

    main = tmp_path / "main"
    root = tmp_path / "metadata"
    linked = tmp_path / "linked"
    git(tmp_path, "init", "--separate-git-dir", root, main)
    git(main, "config", "user.name", "Test")
    git(main, "config", "user.email", "test@example.invalid")
    git(main, "commit", "--allow-empty", "-m", "Initial")
    if layout == "submodule":
        parent = tmp_path / "parent"
        git(tmp_path, "init", parent)
        git(parent, "-c", "protocol.file.allow=always", "submodule", "add", main, "vendor/lamp")
        main = parent / "vendor" / "lamp"
        root = main
        assert find_project(parent, tmp_path) == Project(parent.resolve())
    git(main, "worktree", "add", "--detach", linked)

    assert find_project(main, tmp_path) == Project(root.resolve())
    assert find_project(linked, tmp_path) == Project(root.resolve())


def test_a_repository_in_the_home_folder_itself_is_not_a_project_root(layout):
    home, _, _, _ = layout
    (home / ".git").mkdir()
    scratch = home / "scratch"
    scratch.mkdir()
    assert find_project(scratch, home) == Project(scratch)
    assert find_project(home, home) is None


def test_the_filesystem_root_and_a_missing_folder_are_no_project(layout):
    home, _, _, _ = layout
    assert find_project(Path(Path.cwd().anchor), home) is None
    assert find_project(home / "missing", home) is None


@pytest.mark.skipif(sys.platform == "win32" or os.geteuid() == 0, reason="POSIX permissions")
def test_an_unreadable_folder_is_no_project(layout):
    home, _, _, _ = layout
    locked = home / "locked"
    locked.mkdir(mode=0o000)
    try:
        assert find_project(locked, home) is None
    finally:
        locked.chmod(0o700)


def test_the_id_is_twelve_hex_of_the_root_path_and_the_name_its_base_name(layout):
    _, repo, _, _ = layout
    project = Project(repo)
    assert project.id == hashlib.sha256(str(repo).encode()).hexdigest()[:12]
    assert project.name == "lighthouse"


def test_a_variable_binds_only_when_named(home, monkeypatch, tmp_path):
    comet, lark = tmp_path / "comet", tmp_path / "lark"
    comet.mkdir()
    lark.mkdir()
    monkeypatch.chdir(comet)
    monkeypatch.setenv("CLAUDE_PROJECT_DIR", str(lark))
    assert open_memory(Caller.agent("codex")).project == Project(comet.resolve())
    assert open_memory(PERSON).project == Project(comet.resolve())
    named = open_memory(Caller.agent("claude-code"), project_env="CLAUDE_PROJECT_DIR")
    assert named.project == Project(lark.resolve())
    explicit = open_memory(PERSON, project=comet, project_env="CLAUDE_PROJECT_DIR")
    assert explicit.project == Project(comet.resolve())
    monkeypatch.delenv("CLAUDE_PROJECT_DIR")
    assert open_memory(PERSON, project_env="CLAUDE_PROJECT_DIR").project == Project(comet.resolve())


def test_an_explicit_project_must_be_a_project_folder(home, tmp_path):
    with pytest.raises(ConfigurationError, match="is not a project folder"):
        open_memory(PERSON, project=tmp_path / "missing")
    with pytest.raises(ConfigurationError, match="is not a project folder"):
        open_memory(PERSON, project="${workspaceFolder}/missing")


@pytest.mark.parametrize(
    "placeholder", ["", "${workspaceFolder}", "${env:LARK_ROOT}", "${COPILOT_SESSION_CWD}"]
)
def test_an_unexpanded_placeholder_falls_back_to_the_launch_folder(
    home, monkeypatch, tmp_path, placeholder
):
    lark, user = tmp_path / "lark", tmp_path / "user"
    lark.mkdir()
    user.mkdir()
    monkeypatch.chdir(lark)
    assert open_memory(PERSON, project=placeholder).project == Project(lark.resolve())
    monkeypatch.setenv("CLAUDE_PROJECT_DIR", placeholder)
    named = open_memory(Caller.agent("claude-code"), project_env="CLAUDE_PROJECT_DIR")
    assert named.project == Project(lark.resolve())
    # Launched from the home folder, nothing is bound, and that is not an error.
    monkeypatch.setenv("HOME", str(user))
    monkeypatch.setenv("USERPROFILE", str(user))
    monkeypatch.chdir(user)
    assert open_memory(Caller.agent("cursor"), project=placeholder).project is None


def test_a_folder_whose_name_merely_contains_a_placeholder_is_bound(home, monkeypatch, tmp_path):
    named = tmp_path / "input-${sample}"
    named.mkdir()
    launch = tmp_path / "terminal"
    launch.mkdir()
    monkeypatch.chdir(launch)
    assert open_memory(PERSON, project=named).project == Project(named.resolve())
    monkeypatch.setenv("CLAUDE_PROJECT_DIR", str(named))
    bound = open_memory(Caller.agent("claude-code"), project_env="CLAUDE_PROJECT_DIR")
    assert bound.project == Project(named.resolve())


def test_no_project_binds_nothing_even_inside_a_project(home, monkeypatch, demo):
    monkeypatch.chdir(demo.root)
    assert open_memory(Caller.agent("claude-desktop"), no_project=True).project is None
