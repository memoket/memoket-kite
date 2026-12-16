"""Owner-only secret commands with an in-memory keychain."""

import json
import stat
import sys
import tarfile
from collections import defaultdict
from dataclasses import asdict

import pytest

from memoket_kite.agent import Caller, NoteInput, open_memory
from memoket_kite.agent.access import keychain, secret_names
from memoket_kite.agent.storage.accounts import index as access_index
from memoket_kite.agent.storage.maintenance.health import check_memory
from memoket_kite.agent.storage.maintenance.recovery import export_memory, import_memory
from memoket_kite.cli import main
from memoket_kite.errors import StorageError
from memoket_kite.governance.conformance import generated_key

from .helpers import FakeKeychain, assert_absent_from_files
from .helpers import terminal as terminal

VALUE = generated_key("github", "terminal#0")


@pytest.fixture
def stores(monkeypatch, terminal):
    stores = defaultdict(FakeKeychain)
    monkeypatch.setattr(keychain, "backend", lambda memory: stores[memory])
    monkeypatch.setattr("getpass.getpass", lambda prompt: VALUE)
    return stores


@pytest.fixture
def secret(stores, terminal):
    def run(*args, stdin=True, stdout=True):
        code, out, err = terminal("secret", *args, stdin=stdin, stdout=stdout)
        if args[0] != "show" or code:
            assert VALUE not in out + err
        return code, out, err

    return run


@pytest.mark.parametrize("stdin,stdout", [(False, True), (True, False), (False, False)])
def test_all_secret_commands_refuse_redirection(secret, stores, stdin, stdout, home, monkeypatch):
    monkeypatch.setattr("getpass.getpass", lambda prompt: pytest.fail("prompted"))
    for command in (
        ("list",),
        ("add", "build"),
        ("show", "build"),
        ("remove", "build"),
        ("remove", "build", "--confirm-missing"),
    ):
        code, out, err = secret(*command, stdin=stdin, stdout=stdout)
        assert not out and code == 1 and "terminal" in err and len(err.splitlines()) == 1
    assert not stores and not home.exists()


def test_only_the_name_and_placeholder_enter_the_memory(
    secret, stores, memory_file, home, tmp_path
):
    assert secret("list")[:2] == (0, "no secrets\n")
    assert secret("add", "build", "--note", "For release builds.")[0] == 0
    assert secret("add", "build")[0] == 1
    assert secret("list")[:2] == (0, "build\n")
    assert stores[memory_file].named == {"build": VALUE}
    reader = open_memory(Caller.agent("codex"))
    (placeholder,) = reader.recall("keychain")["notes"]
    assert (
        placeholder["text"]
        == "A secret named build is kept in the system keychain. For release builds."
    )
    assert placeholder["source"] == "keychain:build" and placeholder["by"] == "user"
    assert not (home / "secrets.json").exists()
    (entry,) = secret_names.load(home)
    assert asdict(entry) == {
        "name": "build",
        "memory": access_index.memory_id(memory_file),
        "note": placeholder["id"],
        "created": placeholder["at"],
    }
    if sys.platform != "win32":
        assert stat.S_IMODE(memory_file.stat().st_mode) == 0o600
    assert_absent_from_files(home, VALUE)
    bundle = tmp_path / "backup.tar.gz"
    export_memory(bundle)
    with tarfile.open(bundle) as tar:
        assert "secrets.json" not in tar.getnames()
        for info in tar:
            assert VALUE.encode() not in tar.extractfile(info).read()
    assert secret("show", "build") == (0, VALUE + "\n", "")
    reader.forget([placeholder["id"]])
    assert "placeholder missing" in secret("list")[1]
    assert secret("show", "build")[1] == VALUE + "\n"
    assert secret("remove", "build")[0] == 0
    assert not stores[memory_file].values and not secret_names.load(home)
    assert secret("remove", "build")[0] == 1
    assert not check_memory(home=home)["problems"]


@pytest.mark.usefixtures("private_parent")
def test_removal_from_another_project_only_affects_the_selected_memory(
    secret, stores, memory_file, other, tmp_path
):
    alternate = tmp_path / "more.xml"
    assert secret("add", "prod-token")[0] == 0
    assert secret("add", "prod-token", "--memory", str(alternate))[0] == 0
    assert secret("remove", "prod-token", "--project", str(other.root))[0] == 0
    assert not stores[memory_file].values and stores[alternate.with_suffix(".sqlite3")].values
    assert not open_memory(Caller.agent("cursor")).overview()["notes"]
    assert "prod-token" in secret("list", "--memory", str(alternate))[1]
    assert secret("list")[1] == "no secrets\n"


def test_refused_placeholder_never_stores_a_value(secret, stores, memory_file, write_policy):
    for text in ("pin: 8341", VALUE, "x" * 2000):
        assert secret("add", "vault", "--note", text)[0] == 1
    assert secret("add", "bad/name")[0] == 1
    assert secret("add", VALUE)[0] == 1
    write_policy({"rules": {"write": [{"id": "closed", "then": "refuse"}]}})
    assert secret("add", "vault")[0] == 1
    assert not stores[memory_file].values and not memory_file.exists()


def test_unavailable_backend_or_interrupted_prompt_leaves_no_secret(
    secret, stores, memory_file, monkeypatch
):
    stores[memory_file].enabled = False
    assert "unavailable" in secret("add", "vault")[2]
    stores[memory_file].enabled = True

    def interrupted(_prompt):
        raise EOFError

    monkeypatch.setattr("getpass.getpass", interrupted)
    assert "privately" in secret("add", "vault")[2]
    assert not stores[memory_file].values and not memory_file.exists()


def test_index_failure_prevents_put_and_bad_index_is_never_overwritten(
    secret, stores, memory_file, home, monkeypatch
):
    def fail(*args, **kwargs):
        raise StorageError("could not write the index")

    monkeypatch.setattr(secret_names, "save", fail)
    assert secret("add", "vault")[0] == 1
    assert stores[memory_file].put_count == 0
    assert not stores[memory_file].values and not memory_file.exists()
    path = home / "secrets.json"
    path.write_text('{"version":1,"secrets":[{"name":"x","value":"bad"}]}')
    assert "damaged" in secret("list")[2]
    assert secret("add", "vault")[0] == 1
    assert stores[memory_file].put_count == 0
    assert not stores[memory_file].values and "bad" in path.read_text()


def test_agent_secrets_are_refused_with_owner_guidance_only(stores):
    memory = open_memory(Caller.agent("codex"))
    result = memory.remember([NoteInput("Keep for deployment", source=VALUE)])
    (refusal,) = result["refused"]
    assert refusal["notice"] == (
        "KITE did not store a secret. The person can keep it in the system keychain with: kite secret add NAME"
    )
    assert not stores and VALUE not in json.dumps(result)


def test_failed_keychain_command_restores_index(secret, stores, memory_file, home, monkeypatch):
    backend = stores[memory_file]

    def fail(*args):
        raise StorageError("keychain unavailable")

    with monkeypatch.context() as patch:
        patch.setattr(backend, "put", fail)
        assert secret("add", "staging")[0] == 1
        assert not secret_names.load(home)
        assert not memory_file.exists()
    assert secret("add", "staging")[0] == 0
    with monkeypatch.context() as patch:
        patch.setattr(backend, "delete", fail)
        assert secret("remove", "staging")[0] == 1
        assert "placeholder missing" in secret("list")[1]
        assert secret("show", "staging")[1] == VALUE + "\n"
    assert secret("remove", "staging")[0] == 0


def test_a_second_home_cannot_overwrite_an_indexed_placeholder(
    secret, memory_file, stores, tmp_path, monkeypatch
):
    assert secret("add", "staging")[0] == 0
    monkeypatch.setattr("getpass.getpass", lambda prompt: "another value")
    location = ["--memory", str(memory_file), "--home", str(tmp_path / "another")]
    for action in (("add", "staging"), ("remove", "staging", "--confirm-missing")):
        code, _, err = secret(*action, *location)
        assert code == 1 and "in use" in err
    assert stores[memory_file].named == {"staging": VALUE}
    assert secret("list")[1] == "staging\n"


def test_imported_placeholder_can_be_forgotten_before_local_setup(
    secret, stores, home, memory_file, tmp_path, monkeypatch
):
    assert secret("add", "staging")[0] == 0
    (entry,) = secret_names.load(home)
    archive = tmp_path / "backup.tar.gz"
    export_memory(archive)
    destination = tmp_path / "restored"
    monkeypatch.setenv("KITE_HOME", str(destination))
    import_memory(archive)
    local = destination / "memory" / "agents.sqlite3"
    assert not secret_names.load(destination)
    listed = secret("list")[1]
    assert "staging" in listed and entry.note in listed and "unindexed" in listed
    for action in ("add", "remove"):
        code, _, error = secret(action, "staging")
        assert code == 1 and f"kite forget {entry.note}" in error
        assert not stores[local].values and not stores[local].put_count
    assert main(["forget", entry.note, "--reason", "private"]) == 0
    assert secret("add", "staging")[0] == 0
    assert secret("list")[1] == "staging\n"
    assert stores[local].named == stores[memory_file].named == {"staging": VALUE}
    assert secret_names.load(home) == [entry]


def test_agent_sources_do_not_reserve_secret_names(secret):
    reader = open_memory(Caller.agent("codex"))
    assert reader.remember([NoteInput("Release workflow", source="keychain:staging")])["stored"]
    assert secret("list")[1] == "no secrets\n"
    assert secret("add", "staging")[0] == 0
    assert secret("list")[1] == "staging\n"


def test_confirmed_absence_releases_the_secret_name(secret, stores, home, memory_file):
    assert secret("add", "staging")[0] == 0
    stores[memory_file].values.clear()
    assert secret("remove", "staging")[0] == 0
    assert not secret_names.load(home)
    assert not open_memory(Caller.agent("codex")).overview()["notes"]
    assert secret("add", "staging")[0] == 0


def test_uncertain_lookup_blocks_removal_until_owner_confirms(
    secret, stores, memory_file, home, monkeypatch
):
    def failed_get(_name):
        raise StorageError("missing item")

    assert secret("add", "staging")[0] == 0
    backend = stores[memory_file]
    backend.values.clear()
    get = backend.get
    monkeypatch.setattr(backend, "get", failed_get)
    for _ in range(2):
        code, _, error = secret("remove", "staging")
        assert code == 1 and "--confirm-missing" in error
        assert secret_names.load(home)
        assert secret("add", "staging")[0] == 1
    assert secret("remove", "staging", "--confirm-missing")[0] == 0
    assert not secret_names.load(home)
    assert secret("add", "staging")[0] == 1
    monkeypatch.setattr(backend, "get", get)
    assert secret("add", "staging")[0] == 0
