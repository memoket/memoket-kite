"""Keychain adapter command formats and error handling."""

import os
import secrets
import shlex
import subprocess
import sys
from types import SimpleNamespace

import pytest

from memoket_kite.agent.access import keychain
from memoket_kite.agent.storage.accounts import index as access_index
from memoket_kite.errors import ConfigurationError, StorageError


@pytest.fixture
def commands(monkeypatch):
    calls = []
    state = SimpleNamespace(calls=calls, value=b"", status=0, error=b"")

    def run(argv, *, input, stdout, stderr, timeout):
        assert (
            stdout == subprocess.PIPE
            and stderr in (subprocess.DEVNULL, subprocess.PIPE)
            and timeout > 0
        )
        calls.append((argv, input))
        return subprocess.CompletedProcess(
            argv, state.status, stdout=state.value, stderr=state.error
        )

    monkeypatch.setattr(keychain.subprocess, "run", run)
    monkeypatch.setattr(keychain.shutil, "which", lambda cmd: cmd)
    return state


def test_memory_id_uses_the_resolved_memory_path(tmp_path):
    path = tmp_path / "notes.xml"
    assert access_index.memory_id(path) == access_index.memory_id(
        tmp_path / "dir" / ".." / path.name
    )
    assert access_index.memory_id(path) != access_index.memory_id(tmp_path / "alternate.xml")


@pytest.mark.parametrize(
    "value",
    ["  a\"b\\\\c ' -T -w  ", "snow 雪", "kite-utf8:value", "0123af", "a\nquit", "a\rb\r\n"],
)
def test_macos_quotes_the_entire_value_in_one_stdin_command(tmp_path, monkeypatch, commands, value):
    monkeypatch.setattr(keychain, "sys", SimpleNamespace(platform="darwin"))
    memory = tmp_path / "notes.xml"
    store = keychain.backend(memory)
    assert store.available()
    store.put("Demo_key.1-2", value)
    account = f"{access_index.memory_id(memory)}/Demo_key.1-2"
    [(argv, data)] = commands.calls
    assert argv == ["/usr/bin/security", "-i"]
    assert data.endswith(b"\n") and data.count(b"\n") == 1
    words = shlex.split(data.decode("ascii"))
    flags = ["-s", "memoket-kite", "-a", account]
    assert words[:-1] == ["add-generic-password", *flags, "-w"]
    if value.isascii() and value.isprintable() and not value.startswith("kite-utf8:"):
        assert words[-1] == value
    commands.value = words[-1].encode("ascii") + b"\n"
    assert store.get("Demo_key.1-2") == value
    store.delete("Demo_key.1-2")
    assert commands.calls[1:] == [
        (["/usr/bin/security", "find-generic-password", *flags, "-w"], b""),
        (["/usr/bin/security", "delete-generic-password", *flags], b""),
    ]


@pytest.mark.parametrize("value", ["  snow 雪  ", "a\nb\r\n"])
def test_linux_pipe_has_exact_value_without_added_newline(tmp_path, monkeypatch, commands, value):
    monkeypatch.setattr(keychain, "sys", SimpleNamespace(platform="linux"))
    store = keychain.backend(tmp_path / "notes.xml")
    assert store.available()
    store.put("sample", value)
    commands.value = value.encode()
    assert store.get("sample") == value
    store.delete("sample")
    account = f"{access_index.memory_id(tmp_path / 'notes.xml')}/sample"
    attrs = ["service", "memoket-kite", "account", account]
    assert commands.calls == [
        (["secret-tool", "store", "--label=memoket-kite", *attrs], value.encode()),
        (["secret-tool", "lookup", *attrs], b""),
        (["secret-tool", "clear", *attrs], b""),
    ]


def test_bad_names_and_values_never_reach_the_command(tmp_path, monkeypatch, commands):
    monkeypatch.setattr(keychain, "sys", SimpleNamespace(platform="darwin"))
    store = keychain.backend(tmp_path / "notes.xml")
    keychain.validate_name("a" * 96)
    for name in ("", "-x", "../dir", "two words", "x\nquit", "雪", "a" * 97):
        with pytest.raises(ConfigurationError):
            store.put(name, "example")
        with pytest.raises(ConfigurationError):
            store.get(name)
        with pytest.raises(ConfigurationError):
            store.delete(name)
    for value in ("", "\0", "\ud800", "a" * 4100, '"' * 2048):
        with pytest.raises(ConfigurationError):
            store.put("test", value)
    assert commands.calls == []


@pytest.mark.parametrize("platform", ["win32", "freebsd", "linux", "darwin"])
def test_missing_keychain_refuses_storage_without_running_a_command(
    tmp_path, monkeypatch, commands, platform
):
    monkeypatch.setattr(keychain, "sys", SimpleNamespace(platform=platform))
    monkeypatch.setattr(keychain.shutil, "which", lambda cmd: None)

    def unavailable():
        raise OSError("Credential Manager is unavailable")

    monkeypatch.setattr(keychain.wincred, "_library", unavailable)
    store = keychain.backend(tmp_path / "notes.xml")
    assert not store.available()
    with pytest.raises(StorageError, match="unavailable"):
        store.put("sample", "example")
    assert commands.calls == []


def test_failure_messages_do_not_include_values(tmp_path, monkeypatch, commands):
    monkeypatch.setattr(keychain, "sys", SimpleNamespace(platform="darwin"))
    store = keychain.backend(tmp_path / "notes.xml")
    commands.value = b"example\n"
    commands.status = 1
    with pytest.raises(StorageError, match="could not store") as failed:
        store.put("sample", "example")
    assert "example" not in str(failed.value)
    commands.status = 0
    commands.value = b"example\xff"
    with pytest.raises(StorageError, match="unreadable") as failed:
        store.get("sample")
    assert "example" not in str(failed.value)

    def timeout(*args, **kwargs):
        raise subprocess.TimeoutExpired(args, 60, output=b"example")

    monkeypatch.setattr(keychain.subprocess, "run", timeout)
    with pytest.raises(StorageError, match="unavailable") as failed:
        store.delete("sample")
    assert "example" not in str(failed.value)


@pytest.mark.parametrize("platform,status", [("darwin", 44), ("linux", 1)])
def test_delete_status_alone_does_not_confirm_absence(
    tmp_path, monkeypatch, commands, platform, status
):
    monkeypatch.setattr(keychain, "sys", SimpleNamespace(platform=platform))
    commands.status = status
    store = keychain.backend(tmp_path / "notes.xml")
    with pytest.raises(StorageError) as error:
        store.delete("staging")
    assert not isinstance(error.value, keychain.ItemNotFound)


@pytest.mark.skipif(
    sys.platform != "darwin" or os.environ.get("KITE_TEST_KEYCHAIN") != "1",
    reason="the real macOS keychain requires KITE_TEST_KEYCHAIN=1",
)
def test_macos_keychain_round_trips_quoted_values(tmp_path, monkeypatch):
    monkeypatch.setattr(keychain, "SERVICE", f"memoket-kite-test-{secrets.token_hex(12)}")
    store = keychain.backend(tmp_path / "notes.xml")
    value = f'  "{secrets.token_hex(16)}" \\  '
    try:
        store.put("sample", value)
        assert store.get("sample") == value
    finally:
        store.delete("sample")


@pytest.mark.parametrize("platform,status", [("darwin", 44), ("linux", 1)])
def test_lookup_distinguishes_absence_from_backend_errors(
    tmp_path, monkeypatch, commands, platform, status
):
    monkeypatch.setattr(keychain, "sys", SimpleNamespace(platform=platform))
    store = keychain.backend(tmp_path / "notes.xml")
    commands.status = status
    with pytest.raises(keychain.ItemNotFound):
        store.get("staging")
    commands.error = b"service unavailable"
    commands.status = 1
    with pytest.raises(StorageError) as failure:
        store.get("staging")
    assert not isinstance(failure.value, keychain.ItemNotFound)
