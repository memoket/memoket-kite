"""Find Codex and speak JSON-RPC to a private `codex app-server` over its standard streams."""

from __future__ import annotations

import itertools
import json
import os
import queue
import signal
import subprocess
import sys
import threading
import time
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path

from memoket_kite import __version__, _platform, _process
from memoket_kite.errors import KiteError

APP_CODEX = Path("/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex")
REQUEST_TIMEOUT = 30.0

# Both plugins show a failure only when it equals one of these lines, so they list them verbatim.
CHANGED = "This conversation changed; press again"
NO_ANSWER = "Codex did not answer. Try again."
TIMEOUT = "Codex timed out. Try again."
NOT_FOUND = "Codex did not find this session. Check the conversation and try again."
DIVERGED = "This conversation already continued in Codex. Open its Codex thread."
GONE = (
    "The Codex conversation this one continued in was archived or deleted. "
    "Restore it in Codex, or start a new Claude Code session."
)
NOT_INSTALLED = "Codex is not installed. Install the Codex app or CLI and try again."
INCOMPLETE = "The handoff check was incomplete. Press again."
CODEX_NOT_OPENED = "Codex did not open. Open the conversation in Codex."
CLAUDE_NOT_OPENED = "Claude Code did not open. Install Claude Code and try again."
KITE_FOLDER = "KITE could not use its folder. Check KITE_HOME and the folder's permissions."


class HandoffError(KiteError):
    """A conversation could not be handed between Claude Code and Codex."""


class MissingThread(HandoffError):
    """Codex no longer has the requested thread."""

    def __init__(self) -> None:
        super().__init__(NOT_FOUND)


def find_codex(environ: Mapping[str, str] = os.environ) -> list[str]:
    """`$KITE_CODEX`, else `codex` on PATH, else the command inside the Codex app."""
    configured = environ.get("KITE_CODEX")
    if configured:
        return [configured]
    found = _process.which("codex", environ)
    if found:
        return [found]
    if not _platform.windows() and APP_CODEX.is_file():
        return [str(APP_CODEX)]
    raise HandoffError(NOT_INSTALLED)


def open_url(url: str, *, timeout: float = REQUEST_TIMEOUT) -> bool:
    """Open `url` with the platform's opener; say whether it started."""
    if timeout <= 0:
        return False
    if sys.platform == "win32":
        try:
            os.startfile(url)  # type: ignore[attr-defined]  # Windows only
        except OSError:
            return False
        return True
    opener = "open" if sys.platform == "darwin" else "xdg-open"
    try:
        return subprocess.run([opener, url], capture_output=True, timeout=timeout).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


class AppServer:
    """One `codex app-server` process for one command, stopped when the `with` block ends."""

    def __init__(
        self, codex: Sequence[str], *, cwd: Path | None = None, timeout: float = REQUEST_TIMEOUT
    ) -> None:
        self.command = [*codex, "app-server"]
        self.cwd = cwd
        self._messages: queue.Queue[dict | None] = queue.Queue()
        self._notifications: list[dict] = []
        self._ids = itertools.count(1)
        self.timeout = timeout
        self._terminated = False

    def __enter__(self) -> AppServer:
        self.deadline = time.monotonic() + self.timeout
        try:
            command, env = _process.launch(self.command)
            self._process = subprocess.Popen(
                command,
                env=env,
                cwd=self.cwd,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                start_new_session=os.name == "posix",
                text=True,
                encoding="utf-8",
                errors="replace",
            )
        except (OSError, ValueError) as error:
            raise HandoffError(NOT_INSTALLED) from error
        # A wrapper may stop reading stdin, even before it can answer a request.
        self._watchdog = threading.Timer(max(0, self.deadline - time.monotonic()), self._terminate)
        self._watchdog.daemon = True
        self._watchdog.start()
        threading.Thread(target=self._read, daemon=True).start()
        try:
            client = {"name": "kite", "title": "KITE", "version": __version__}
            self.request(
                "initialize", {"clientInfo": client, "capabilities": {"experimentalApi": True}}
            )
            self._send({"jsonrpc": "2.0", "method": "initialized"})
        except BaseException:
            self._stop()
            raise
        return self

    def __exit__(self, *exc_info: object) -> None:
        self._stop()

    def request(self, method: str, params: object = None) -> dict:
        """The result of `method`; host diagnostics stay inside the process boundary."""
        number = next(self._ids)
        self._send({"jsonrpc": "2.0", "id": number, "method": method, "params": params})
        reply = self._next(lambda m: m.get("id") == number and "method" not in m)
        if "error" in reply:
            reason = (
                str(reply["error"].get("message", "")).lower()
                if isinstance(reply["error"], dict)
                else ""
            )
            if method == "thread/read" and any(
                word in reason
                for word in ("not found", "not loaded", "no rollout", "unknown thread")
            ):
                raise MissingThread()
            raise HandoffError(NO_ANSWER)
        result = reply.get("result")
        if not isinstance(result, dict):
            raise HandoffError(NO_ANSWER)
        return result

    def notification(self, method: str, accept: Callable[[dict], bool]) -> dict:
        """Wait for the completion belonging to this request within the operation deadline."""
        for seen in self._notifications:
            if seen["method"] == method and accept(seen.get("params") or {}):
                return seen["params"]
        return self._next(lambda m: m.get("method") == method and accept(m.get("params") or {}))[
            "params"
        ]

    def _next(self, wanted: Callable[[dict], bool]) -> dict:
        while (remaining := self.deadline - time.monotonic()) > 0:
            try:
                message = self._messages.get(timeout=remaining)
            except queue.Empty:
                break
            if message is None:
                raise HandoffError(TIMEOUT if time.monotonic() >= self.deadline else NO_ANSWER)
            if wanted(message):
                return message
            if "method" in message and "id" in message:
                error = {"code": -32601, "message": "not supported by kite"}
                self._send({"jsonrpc": "2.0", "id": message["id"], "error": error})
            elif "method" in message:
                self._notifications.append(message)
        raise HandoffError(TIMEOUT)

    def _send(self, message: dict) -> None:
        if time.monotonic() >= self.deadline:
            raise HandoffError(TIMEOUT)
        try:
            self._process.stdin.write(json.dumps(message) + "\n")
            self._process.stdin.flush()
        except (BrokenPipeError, ValueError, OSError) as error:
            raise HandoffError(
                TIMEOUT if time.monotonic() >= self.deadline else NO_ANSWER
            ) from error

    def _read(self) -> None:
        try:
            for line in self._process.stdout:
                try:
                    message = json.loads(line)
                except ValueError:
                    continue
                if isinstance(message, dict):
                    self._messages.put(message)
        finally:
            self._messages.put(None)

    def _terminate(self) -> None:
        # A wrapper's children can outlive their parent and keep our pipes open.
        if self._terminated:
            return
        process = self._process
        if os.name == "posix":
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            except PermissionError:
                if process.poll() is None:
                    raise
        else:
            subprocess.run(
                ["taskkill", "/T", "/F", "/PID", str(process.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
            )

        self._terminated = True

    def _stop(self) -> None:
        self._watchdog.cancel()
        self._watchdog.join()
        self._terminate()
        self._process.wait()
        try:
            self._process.stdin.close()
        except BrokenPipeError:
            pass
