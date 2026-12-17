"""Interrupted terminal and batch writes with a file-backed fake keychain."""

import multiprocessing
import os

import pytest

from memoket_kite import StorageError
from memoket_kite.agent import PERSON, Caller, NoteInput, open_memory
from memoket_kite.agent.access import keychain, secret_names
from memoket_kite.agent.access.secret_offers import StoreFailed
from memoket_kite.agent.storage.accounts import index as access_index
from memoket_kite.agent.storage.maintenance.health import check_memory
from memoket_kite.agent.storage.maintenance.recovery import repair_memory
from memoket_kite.agent.storage.notes.edit import Edit
from memoket_kite.governance.conformance import generated_key

from .helpers import FakeKeychain, assert_absent_from_files, join_children

VALUE = generated_key("github", "interrupted")


def _write(home, project, folder, stop, batch):
    def exit_at(step):
        if step == stop:
            os._exit(19)

    class Backend(FakeKeychain):
        def put(self, name, value):
            super().put(name, value)
            (folder / name).write_text(value, "utf-8")
            exit_at(f"put {self.put_count}")

    backend = Backend()
    keychain.backend = lambda path: backend
    record = secret_names.record_pending
    commit = Edit.commit

    def journal(file, entries):
        exit_at("before journal")
        record(file, entries)
        exit_at("pending" if entries else "complete")

    def publish(edit):
        exit_at("before commit")
        commit(edit)
        exit_at("committed")

    secret_names.record_pending = journal
    Edit.commit = publish
    caller = Caller.agent("codex") if batch else PERSON
    memory = open_memory(caller, project=project, home=home, interactive=not batch)
    if batch:
        notes = [NoteInput(f"Build {VALUE} and ship {VALUE}.")]
        memory.remember_offer(notes, memory.secret_offer(notes))
    else:
        memory.add_secret("staging", VALUE, "", backend)


def _interrupt(home, demo, tmp_path, monkeypatch, stop, batch=False):
    folder = tmp_path / "fake"
    folder.mkdir()
    child = multiprocessing.get_context("spawn").Process(
        target=_write, args=(home, demo.root, folder, stop, batch)
    )
    child.start()
    join_children([child], expected=19)
    fake = FakeKeychain()
    fake.values = {path.name: path.read_text("utf-8") for path in folder.iterdir()}
    monkeypatch.setattr(keychain, "backend", lambda path: fake)
    return fake


@pytest.mark.parametrize("batch", [False, True], ids=["terminal", "offer"])
@pytest.mark.parametrize(
    "stop", ["before journal", "pending", "put 1", "before commit", "committed", "complete"]
)
def test_repair_after_interrupted_write(home, demo, tmp_path, monkeypatch, stop, batch):
    fake = _interrupt(home, demo, tmp_path, monkeypatch, stop, batch)
    count = 2 if batch else 1
    saved = stop in ("committed", "complete")
    pending = stop not in ("before journal", "complete")
    puts = {"before journal": 0, "pending": 0, "put 1": 1}
    assert len(fake.values) == puts.get(stop, count)
    before = dict(fake.values)
    problems = check_memory(home=home)["problems"]
    assert any("pending keychain" in p for p in problems) == pending
    assert fake.values == before
    assert len(secret_names.committed(home)) == (count if saved else 0)
    assert len(secret_names.load(home)) == (0 if stop == "before journal" else count)
    assert_absent_from_files(home, VALUE)
    for _ in range(2):
        repair_memory(home=home)
        assert fake.values == (before if saved else {})
        assert not check_memory(home=home)["problems"]
        assert {entry.name for entry in secret_names.load(home)} == set(fake.named)
        assert len(open_memory(PERSON, home=home, project=demo.root).overview()["notes"]) == int(
            saved
        )


def test_failed_cleanup_retries_only_the_remaining_item(home, demo, tmp_path, monkeypatch):
    fake = _interrupt(home, demo, tmp_path, monkeypatch, "put 2", batch=True)
    first, second = secret_names.load(home)
    delete = fake.delete

    def fail(name):
        if name.endswith("." + second.name):
            raise StorageError("unavailable")
        delete(name)

    fake.delete = fail
    with pytest.raises(StorageError, match=second.name):
        repair_memory(home=home)
    assert first.name not in fake.named
    assert secret_names.load(home) == [second]
    with pytest.raises(StorageError, match="pending keychain"):
        open_memory(PERSON, home=home, project=demo.root, interactive=True).add_secret(
            "other", VALUE, "", fake
        )
    fake.delete = delete
    repair_memory(home=home)
    assert not fake.values and not secret_names.load(home)


def test_repair_respects_home_and_memory(home, demo, memory_file, tmp_path, monkeypatch):
    fake = _interrupt(home, demo, tmp_path, monkeypatch, "put 1")
    with pytest.raises(StorageError, match="another KITE home"):
        repair_memory(memory_file, tmp_path / "elsewhere")
    repair_memory(home / "memory" / "other.sqlite3", home)
    assert fake.named == {"staging": VALUE}
    repair_memory(memory_file.with_suffix(".xml"), home)
    assert not fake.values


def test_repair_keeps_a_committed_item_after_forget(home, demo, monkeypatch):
    fake = FakeKeychain()
    monkeypatch.setattr(keychain, "backend", lambda path: fake)
    owner = open_memory(PERSON, home=home, project=demo.root, interactive=True)
    note = owner.add_secret("staging", VALUE, "", fake)
    owner.forget([note])
    repair_memory(home=home)
    assert owner.list_secrets()[0][1] is False
    assert fake.named == {"staging": VALUE}


def _interrupt_repair(home, folder):
    class Backend(FakeKeychain):
        def get(self, name):
            return (folder / name).read_text("utf-8")

        def delete(self, name):
            (folder / name).unlink()
            os._exit(21)

    keychain.backend = lambda path: Backend()
    repair_memory(home=home)


def test_repair_resumes_after_delete(home, demo, tmp_path, monkeypatch):
    fake = _interrupt(home, demo, tmp_path, monkeypatch, "put 1")
    folder = tmp_path / "fake"
    child = multiprocessing.get_context("spawn").Process(
        target=_interrupt_repair, args=(home, folder)
    )
    child.start()
    join_children([child], expected=21)
    assert not list(folder.iterdir())
    fake.values.clear()
    assert "staging" in str(check_memory(home=home)["problems"])
    repair_memory(home=home)
    assert not secret_names.load(home)


def test_owner_can_confirm_absence_after_interruption(home, demo, tmp_path, monkeypatch):
    fake = _interrupt(home, demo, tmp_path, monkeypatch, "pending")
    fake.enabled = False
    with pytest.raises(StorageError, match="confirm-missing"):
        repair_memory(home=home)
    owner = open_memory(PERSON, home=home, project=demo.root, interactive=True)
    owner.remove_secret("staging", confirm_missing=True)
    assert not owner.list_secrets()
    assert not check_memory(home=home)["problems"]


def test_interrupted_batch_leaves_existing_accounts_intact(home, demo, tmp_path, monkeypatch):
    fake = FakeKeychain()
    owner = open_memory(PERSON, home=home, project=demo.root, interactive=True)
    owner.add_secret("existing", VALUE, "", fake)
    interrupted = _interrupt(home, demo, tmp_path, monkeypatch, "put 1", batch=True)
    interrupted.values.update(fake.values)
    repair_memory(home=home)
    assert interrupted.values == fake.values
    (entry,) = secret_names.load(home)
    assert entry.name == "existing"
    assert owner.list_secrets() == [(entry, True)]


def test_another_home_cannot_reserve_a_forgotten_name(home, demo, tmp_path, monkeypatch):
    fake = FakeKeychain()
    monkeypatch.setattr(keychain, "backend", lambda path: fake)
    owner = open_memory(PERSON, home=home, project=demo.root, interactive=True)
    note = owner.add_secret("existing", VALUE, "", fake)
    owner.forget([note])
    other = tmp_path / "other"
    visitor = open_memory(
        PERSON, home=other, project=demo.root, memory=owner.path, interactive=True
    )
    with pytest.raises(StorageError, match="another KITE home"):
        visitor.add_secret("existing", "different", "", fake)
    repair_memory(owner.path, other)
    assert fake.put_count == 1 and fake.named == {"existing": VALUE}


def test_repair_finds_a_name_silently_dropped_at_commit(home, demo, monkeypatch, observer):
    fake = FakeKeychain()
    monkeypatch.setattr(keychain, "backend", lambda path: fake)
    owner = open_memory(PERSON, home=home, project=demo.root, interactive=True)
    owner.remember([NoteInput("The harbor closes at sunset.")])
    with observer(owner.path) as db:
        db.execute(
            "CREATE TRIGGER drop_name AFTER UPDATE ON meta BEGIN DELETE FROM secret_names; END"
        )
        with pytest.raises(StorageError, match="Missing keychain names"):
            owner.add_secret("staging", VALUE, "", fake)
    assert fake.named == {"staging": VALUE}
    assert "staging" in str(check_memory(home=home)["problems"])
    repair_memory(home=home)
    assert not fake.values and not check_memory(home=home)["problems"]


def test_first_write_uses_the_xml_account_before_migration(home, demo, monkeypatch):
    folder = home / "memory"
    folder.mkdir(parents=True)
    xml = folder / "Notes.xml"
    xml.write_text(
        '<codebook id="agents" governed="kite-policy/0.1" format="1"><vocab><topic code="notes"/></vocab><timeline/></codebook>',
        "utf-8",
    )
    database = folder / "notes.sqlite3"
    expected = access_index.memory_id(database.with_suffix(".xml"))
    fake = FakeKeychain()
    accounts = []

    def backend(path):
        accounts.append(access_index.memory_id(path))
        return fake

    monkeypatch.setattr(keychain, "backend", backend)
    memory = open_memory(Caller.agent("codex"), home=home, project=demo.root, memory=database)
    notes = [NoteInput(f"Build {VALUE}.")]
    memory.remember_offer(notes, memory.secret_offer(notes))
    owner = open_memory(PERSON, home=home, project=demo.root, memory=database, interactive=True)
    ((entry, present),) = owner.list_secrets()
    assert present and accounts == [expected] == [entry.memory]


@pytest.mark.parametrize("forgotten", [False, True])
@pytest.mark.parametrize("after", [False, True])
def test_removal_intent_survives_interrupted_delete(home, demo, monkeypatch, after, forgotten):
    fake = FakeKeychain()
    monkeypatch.setattr(keychain, "backend", lambda path: fake)
    owner = open_memory(PERSON, home=home, project=demo.root, interactive=True)
    note = owner.add_secret("staging", VALUE, "", fake)
    if forgotten:
        owner.forget([note])
    delete = fake.delete

    def stop(name):
        if after:
            delete(name)
        raise KeyboardInterrupt

    with monkeypatch.context() as patch:
        patch.setattr(fake, "delete", stop)
        with pytest.raises(KeyboardInterrupt):
            owner.remove_secret("staging")
    assert "pending keychain" in str(check_memory(home=home)["problems"])
    assert owner.list_secrets()[0][1] is False
    for _ in range(2):
        repair_memory(home=home)
        assert not owner.list_secrets() and not fake.values
        assert not check_memory(home=home)["problems"]


@pytest.mark.parametrize("interrupted", [False, True])
def test_failed_add_preserves_unindexed_item(home, demo, monkeypatch, interrupted):
    fake = FakeKeychain()
    monkeypatch.setattr(keychain, "backend", lambda path: fake)
    owner = open_memory(PERSON, home=home, project=demo.root, interactive=True)
    fake.values["staging"] = "prior item"

    def stop(name, value):
        if interrupted:
            raise KeyboardInterrupt
        raise StorageError("unavailable")

    fake.put = stop
    with pytest.raises(KeyboardInterrupt if interrupted else StoreFailed):
        owner.add_secret("staging", VALUE, "", fake)
    repair_memory(home=home)
    assert fake.values == {"staging": "prior item"}
    assert not owner.list_secrets()


def _stop(*args, **kwargs):
    raise KeyboardInterrupt


@pytest.mark.parametrize("operation", ["add", "remove"])
def test_repair_never_deletes_a_replaced_item(home, demo, monkeypatch, operation):
    fake = FakeKeychain()
    monkeypatch.setattr(keychain, "backend", lambda path: fake)
    owner = open_memory(PERSON, home=home, project=demo.root, interactive=True)

    with monkeypatch.context() as patch:
        if operation == "add":
            patch.setattr(Edit, "commit", _stop)
            with pytest.raises(KeyboardInterrupt):
                owner.add_secret("staging", VALUE, "", fake)
        else:
            owner.add_secret("staging", VALUE, "", fake)
            patch.setattr(fake, "delete", _stop)
            with pytest.raises(KeyboardInterrupt):
                owner.remove_secret("staging")
    (account,) = fake.values
    fake.values[account] = VALUE + " changed"
    for _ in range(2):
        with pytest.raises(StorageError, match="staging"):
            repair_memory(home=home)
        assert fake.values == {account: VALUE + " changed"}
        assert "pending keychain" in str(check_memory(home=home)["problems"])


def test_missing_account_record_never_selects_a_legacy_item(home, demo, monkeypatch):
    fake = FakeKeychain()
    monkeypatch.setattr(keychain, "backend", lambda path: fake)
    owner = open_memory(PERSON, home=home, project=demo.root, interactive=True)
    fake.values["staging"] = "another account"
    owner.add_secret("staging", VALUE, "", fake)
    (record,) = owner._file.sidecar.directory.glob("account-*.json")
    record.unlink()
    with pytest.raises(StorageError, match="account"):
        secret_names.show(owner._file, "staging")
    with pytest.raises(StorageError, match="account"):
        owner.remove_secret("staging")
    repair_memory(home=home)
    assert len(fake.values) == 2 and fake.values["staging"] == "another account"
    assert owner.list_secrets()[0][1]


def test_repair_preserves_published_item_after_earlier_snapshot_restore(home, demo, monkeypatch):
    fake = FakeKeychain()
    monkeypatch.setattr(keychain, "backend", lambda path: fake)
    owner = open_memory(PERSON, home=home, project=demo.root, interactive=True)
    owner.remember([NoteInput("The harbor opens at six.")])

    with monkeypatch.context() as patch:
        patch.setattr(secret_names, "remove_file", _stop)
        with pytest.raises(KeyboardInterrupt):
            owner.add_secret("staging", VALUE, "", fake)
    owner._file.sidecar.versions()[0].unlink()
    owner.path.unlink()
    assert repair_memory(home=home)["state"] == "restored"
    assert secret_names.show(owner._file, "staging") == VALUE
    assert not check_memory(home=home)["problems"]


@pytest.mark.parametrize("state", ["same value", "other value", "unavailable"])
def test_only_confirmed_free_accounts_can_be_reserved(home, demo, state):
    class Occupied(FakeKeychain):
        def get(self, name):
            if state == "unavailable":
                raise StorageError("unavailable")
            return VALUE if state == "same value" else "different"

    fake = Occupied()
    owner = open_memory(PERSON, home=home, project=demo.root, interactive=True)
    with pytest.raises(StoreFailed):
        owner.add_secret("staging", VALUE, "", fake)
    assert not fake.put_count and not secret_names.pending(owner._file)
    assert not owner.list_secrets()
