"""Local identities use the spelling on disk, including across XML replacements."""

import hashlib
import os
from types import SimpleNamespace

import pytest

from memoket_kite.agent import PERSON, Caller, NoteInput, open_memory
from memoket_kite.agent.access import keychain, secret_names
from memoket_kite.agent.hosts.project import find_project
from memoket_kite.agent.storage.store import MemoryFile

from .helpers import terminal as terminal


@pytest.fixture(params=["atlasCafé", "AtlasCafe\u0301"], ids=["case", "nfd"])
def spellings(tmp_path, request):
    project = tmp_path / "AtlasCafé"
    project.mkdir()
    return project, tmp_path / request.param


@pytest.mark.usefixtures("home")
def test_aliases_share_a_project_only_when_they_name_the_same_directory(spellings):
    project, alias = spellings
    if not alias.exists():
        alias.mkdir()
    owner = open_memory(PERSON, project=project, interactive=True)
    owner.remember([NoteInput("My dentist is available on Friday.")])
    grant = owner.add_grant("reader", ["health"])
    writer = Caller.agent("atlas")
    text = "The atlas uses blue contour lines."
    open_memory(writer, project=project).remember([NoteInput(text)])
    reader = open_memory(Caller.agent("reader"), project=alias)
    if alias.samefile(project):
        assert reader.project.id == grant.project
        assert reader.project.name == owner.project.name
        assert reader.project.name in os.listdir(project.parent)
        own = open_memory(writer, project=alias).recall("contour")["notes"][0]
        assert own["rule"] == "kite.read.own" and own["text"] == text
        assert reader.recall("dentist")["notes"][0]["rule"] == "kite.read.granted"
        assert find_project(alias, home=project) is None
    else:
        assert reader.project.id != grant.project
        assert not reader.overview()["notes"]
        assert reader.recall("health", all_projects=True)["notes"][0]["held"] == "ask"


def test_index_and_account_follow_memory_through_atomic_replacement(home, spellings):
    folder, alternate = spellings
    path = folder / f"{folder.name}.xml"
    alias = alternate / f"{alternate.name}.xml"
    owner = open_memory(PERSON, memory=path, project=folder, interactive=True)
    prefix = keychain.memory_id(path)
    items = {}
    owner.add_secret("staging", "fixture", "", SimpleNamespace(put=items.__setitem__))
    assert items == {"staging": "fixture"}
    if not alias.exists():
        alias.parent.mkdir(exist_ok=True)
        alias.touch()
        assert keychain.memory_id(alias) != prefix
        return
    assert path.samefile(alias)
    assert keychain.memory_id(alias) == prefix
    assert keychain.memory_id(alias.with_name("future.xml")) == keychain.memory_id(
        folder / "future.xml"
    )
    other = open_memory(PERSON, memory=alias, project=folder, interactive=True)
    other.remember([NoteInput("Run tests before publishing.")])
    for spelling in (alias, path):
        assert keychain.memory_id(spelling) == prefix
        assert keychain.Keychain(spelling, None)._account("staging") == f"{prefix}/staging"
        (item,) = secret_names.list_secrets(home, MemoryFile(spelling))
        assert item[0].name == "staging" and item[1]


def test_supplied_spelling_keeps_legacy_grants_notes_and_accounts(
    home, tmp_path, monkeypatch, terminal
):
    project = tmp_path / "Beacon"
    project.mkdir()
    alias = tmp_path / "beacon"
    if not alias.exists() or not alias.samefile(project):
        pytest.skip("case-sensitive filesystem")
    path = project / "Notes.xml"
    supplied = alias / "notes.xml"
    owner = open_memory(PERSON, memory=path, project=project, interactive=True)
    owner.remember([NoteInput("My dentist is available on Friday.")])
    grant = owner.add_grant("reader", ["health"])
    owner.add_secret("staging", "fixture", "", SimpleNamespace(put=lambda *_: None))

    legacy_project = hashlib.sha256(str(alias.resolve()).encode()).hexdigest()[:12]
    legacy_memory = hashlib.sha256(os.fsencode(supplied.resolve())).hexdigest()[:24]
    for file in (path, home / "grants.json"):
        file.write_text(file.read_text().replace(grant.project, legacy_project))
    index = home / "secrets.json"
    index.write_text(index.read_text().replace(keychain.memory_id(path), legacy_memory))

    reader = open_memory(Caller.agent("reader"), memory=supplied, project=alias)
    assert reader.project.id == grant.project
    assert reader.recall("dentist")["notes"][0]["rule"] == "kite.read.granted"
    assert secret_names.list_secrets(home, MemoryFile(supplied))[0][0].memory == legacy_memory
    items = {(legacy_memory, "staging"): "fixture"}

    def backend(memory, *, legacy=False):
        prefix = legacy_memory if legacy else keychain.memory_id(memory)
        return SimpleNamespace(
            available=lambda: True,
            get=lambda name: items[prefix, name],
            delete=lambda name: items.pop((prefix, name)),
        )

    monkeypatch.setattr(keychain, "backend", backend)
    args = ["staging", "--memory", str(supplied), "--project", str(alias)]
    code, out, _ = terminal("secret", "show", *args)
    assert code == 0 and out == "fixture\n"
    assert terminal("secret", "remove", *args)[0] == 0
    assert not items and not secret_names.load(home)
