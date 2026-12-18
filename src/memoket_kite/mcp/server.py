"""Serve one XML memory over MCP stdio for engine evaluation.

The SDK is imported only when constructing a server, so the base library and
module imports remain usable without the optional ``mcp`` extra.
"""

import argparse
import os
import re
import sys
import xml.etree.ElementTree as ET
from collections.abc import Callable
from concurrent.futures import Future
from contextlib import nullcontext, suppress
from datetime import datetime, timezone
from importlib import metadata
from importlib.util import find_spec
from pathlib import Path
from threading import Lock, Thread
from typing import TYPE_CHECKING, Annotated, Sequence, TypeVar

from memoket_kite import ConfigurationError, Fact, KiteError, Memory, ProviderError, __version__
from memoket_kite._durable import folds_case, sidecar_folder
from memoket_kite.agent.attached import attached_name, unattached
from memoket_kite.agent.diagnostics import command_line
from memoket_kite.agent.memory import POLICY_BROKEN, PolicyFileError
from memoket_kite.agent.storage import receipt_log
from memoket_kite.agent.storage.database import is_sqlite
from memoket_kite.agent.storage.dates import utc_stamp
from memoket_kite.agent.storage.files import locate, memory_location
from memoket_kite.agent.storage.receipts import Receipt
from memoket_kite.agent.storage.store import open_file
from memoket_kite.governance.policy import kite_home, load_policy
from memoket_kite.mcp.conversation import remember_dialogue
from memoket_kite.providers.llm import ensure_configured
from memoket_kite.storage import GovernedMemoryError, book_lock, is_governed

if TYPE_CHECKING:
    from mcp.server import MCPServer

_MCP_INSTALL_HINT = (
    'KITE requires mcp>=2.3,<3, available with python -m pip install "memoket-kite[mcp]".'
)
_DEFAULT_MODEL = "gpt-4.1-mini"
_DEFAULT_TIMEOUT = 60.0
_MAX_TIMEOUT = 3600
_T = TypeVar("_T")


def _serialize_fact(fact: Fact) -> dict[str, object]:
    return {
        "id": fact.id,
        "content": fact.content,
        "kind": fact.kind,
        "subject": fact.subject,
        "topics": list(fact.topics),
        "entities": list(fact.entities),
        "event_time": fact.event_time,
        "source_time": fact.source_time,
        "confidence": fact.confidence,
        "sources": [dict(source) for source in fact.sources],
    }


def _governed_error(path: str | Path) -> ConfigurationError:
    # This server hands out text without the policy's read rules.
    serve = command_line(["kite", "mcp", "--agent", "NAME", "--memory", str(path)])
    return ConfigurationError(
        f"memory {path} is a shared agent memory governed by a KITE policy; serve it with: {serve}"
    )


def _check_attachment(path: Path, *, diagnostic: bool) -> None:
    try:
        name = attached_name(path, home=kite_home())
    except (KiteError, OSError) as exc:
        detail = f" ({exc})" if diagnostic else ""
        raise ConfigurationError(
            f"could not check attached.json{detail}. kite-mcp serves nothing until it can."
        ) from exc
    if name is None:
        return
    guidance = "Agents use it through kite mcp --agent NAME"
    if not diagnostic:
        raise ConfigurationError(f"This file is attached to agent memory. {guidance}.")
    target = "NAME" if name == "<unknown>" else name
    raise ConfigurationError(
        f'File {path} is attached to agent memory as "{name}". {guidance}. '
        f"To detach it, run kite memory detach {target} with the right KITE_HOME. "
        f"If only a stale marker remains, delete the marker at {path}.kite/attached."
    )


def _same_location(path: Path, target: Path) -> bool:
    """Compare existing entries by identity and missing components by host case rules."""
    while True:
        try:
            return path == target or path.samefile(target)
        except FileNotFoundError:
            if not path.name or path.name.casefold() != target.name.casefold():
                return False
            if path.name != target.name and not folds_case(path.parent):
                return False
            path, target = path.parent, target.parent


def _check_agent_path(path: Path) -> None:
    configured = memory_location()
    database, _ = locate(configured)
    for target in {configured.resolve(), database.resolve()}:
        if _same_location(path, target):
            raise _governed_error(database)


def _validate_memory_path(memory_path: str | Path, *, read_only: bool = False) -> Path:
    try:
        source = Path(memory_path).expanduser()
        try:
            path = source.resolve(strict=True)
        except FileNotFoundError:
            _check_agent_path(source.resolve())
            raise
        if not path.is_file():
            raise ConfigurationError(f"memory must be an existing XML file: {path}")
        _check_attachment(path, diagnostic=True)
        _check_agent_path(path)
        if is_sqlite(path):
            raise _governed_error(path)
        access_mode = os.R_OK if read_only else os.R_OK | os.W_OK
        if not os.access(path, access_mode):
            required = "readable" if read_only else "readable and writable"
            raise ConfigurationError(f"memory file must be {required}: {path}")
        if not read_only and not os.access(path.parent, os.W_OK | os.X_OK):
            raise ConfigurationError(f"memory directory must be writable: {path.parent}")
        if is_governed(path):
            raise _governed_error(path)
        return path
    except ConfigurationError:
        raise
    except (OSError, RuntimeError, KiteError) as exc:
        raise ConfigurationError(f"could not configure memory {memory_path!s}: {exc}") from exc


def _load_memory(
    memory_path: str | Path, *, read_only: bool = False, **models: str
) -> tuple[Path, Memory]:
    try:
        path = _validate_memory_path(memory_path, read_only=read_only)
        lock = read_only or os.path.lexists(sidecar_folder(path) / "lock")
        with book_lock(path, read_only=read_only) if lock else nullcontext():
            return path, Memory.load(path, **models)
    except ConfigurationError:
        raise
    except GovernedMemoryError as exc:
        # The memory as loaded decides, not the file as it was when validated.
        raise _governed_error(memory_path) from exc
    except (OSError, RuntimeError, KiteError) as exc:
        raise ConfigurationError(f"could not configure memory {memory_path!s}: {exc}") from exc


def _check_xml(memory_path: str | Path, path: Path) -> None:
    """Catch a truncated or malformed file without loading the memory.

    Startup also checks the memory's structure, which this does not.
    """
    try:
        for _, element in ET.iterparse(path):
            element.clear()
    except (ET.ParseError, LookupError, ValueError, OSError) as exc:
        raise ConfigurationError(
            f"could not configure memory {memory_path!s}: the file is not well-formed XML: {exc}"
        ) from exc


def _mcp_version() -> str | None:
    try:
        return metadata.version("mcp")
    except metadata.PackageNotFoundError:
        return None


def _mcp_supported(found: str) -> bool:
    """Whether `found` meets mcp>=2.3,<3, judged by its major and minor numbers."""
    release = re.match(r"(\d+)\.(\d+)", found)
    return release is not None and (2, 3) <= (int(release[1]), int(release[2])) < (3, 0)


def _check_configuration(
    memory_path: str | Path,
    *,
    model: str | None = None,
    answer_model: str | None = None,
    read_only: bool = False,
) -> None:
    """Check local settings without calling the provider or importing the MCP SDK."""
    print("KITE MCP configuration\n")
    print(f"Memory: {memory_path}")
    print(f"Mode: {'read-only' if read_only else 'read-write'}")
    errors = []
    try:
        path = _validate_memory_path(memory_path, read_only=read_only)
        with book_lock(path, read_only=True):
            _check_xml(memory_path, path)
    except (KiteError, OSError) as exc:
        print("Memory status: unusable")
        errors.append(str(exc))
    else:
        status = "exists, readable" if read_only else "exists, readable, writable (parent writable)"
        print(f"Memory status: {status}")
    model = model or _DEFAULT_MODEL
    print(f"Model: {model}")
    print(f"Answer model: {answer_model or model}")
    base_url = os.environ.get("OPENAI_BASE_URL")
    base_status = "not set"
    if base_url is not None:
        base_status = "set" if base_url.strip() else "empty (ignored)"
    print(f"OPENAI_BASE_URL: {base_status}")
    print(f"OPENAI_API_KEY: {'set' if os.environ.get('OPENAI_API_KEY', '').strip() else 'not set'}")
    try:
        ensure_configured(model)
    except ProviderError as exc:
        errors.append(str(exc))
    found = _mcp_version()
    if find_spec("mcp") is None:
        print("MCP SDK: not installed")
        errors.append(_MCP_INSTALL_HINT)
    elif found is None or not _mcp_supported(found):
        print(f"MCP SDK: incompatible ({f'found {found}' if found else 'version unknown'})")
        errors.append(_MCP_INSTALL_HINT)
    else:
        print("MCP SDK: installed")
    if errors:
        raise ConfigurationError("; ".join(errors))
    # An install whose version is supported can still fail to import; only startup imports it.
    print(
        "\nConfiguration looks valid. "
        "The MCP SDK was checked by version only, without importing it."
    )


class _MemoryCalls:
    """Serialize access to one memory and admit at most one outstanding read."""

    def __init__(self, path: Path, timeout: float):
        import anyio

        self._path = path
        self._timeout = timeout
        self._memory_lock = Lock()
        self._read_slot = Lock()
        self._writers = anyio.CapacityLimiter(1)

    def _call(self, action: Callable[[], _T]) -> _T:
        from mcp.server.mcpserver.exceptions import ToolError

        with self._memory_lock:
            try:
                _check_attachment(self._path, diagnostic=False)
                return action()
            except KiteError as exc:
                raise ToolError(f"{type(exc).__name__}: {exc}") from exc

    async def write(self, action: Callable[[], _T]) -> _T:
        """Queue writes before dispatch so waiting calls never fill the SDK worker pool."""
        import anyio

        return await anyio.to_thread.run_sync(self._call, action, limiter=self._writers)

    async def read(self, action: Callable[[], _T]) -> _T:
        """Bound the wait while keeping the instance locked until the provider finishes."""
        import anyio
        from mcp.server.mcpserver.exceptions import ToolError

        result: Future[_T] = Future()
        done = anyio.Event()

        def run() -> None:
            try:
                value = self._call(action)
            except BaseException as exc:
                result.set_exception(exc)
            else:
                result.set_result(value)
            finally:
                self._read_slot.release()
            # The client can time out or disconnect before the provider returns.
            with suppress(RuntimeError):
                portal.start_task_soon(done.set)

        async with anyio.from_thread.BlockingPortal() as portal:
            admitted = self._read_slot.acquire(blocking=False)
            if admitted:
                deadline = anyio.current_time() + self._timeout
                try:
                    Thread(target=run, daemon=True).start()
                except BaseException:
                    self._read_slot.release()
                    raise
                with anyio.move_on_at(deadline) as wait:
                    await done.wait()
        if not admitted:
            raise ToolError("KITE cannot start this query: an earlier query is still running.")
        if wait.cancel_called:
            raise ToolError(
                f"KITE stopped waiting after {self._timeout:g} seconds. "
                "The query is still running in the background. Further recall and answer "
                "calls fail immediately and writes wait until it ends."
            )
        return result.result()


def _model_options(model: str | None, answer_model: str | None) -> dict[str, str]:
    return {
        key: value
        for key, value in (("model", model), ("answer_model", answer_model))
        if value is not None
    }


def create_server(
    memory_path: str | Path,
    *,
    model: str | None = None,
    answer_model: str | None = None,
    read_only: bool = False,
    timeout: float = _DEFAULT_TIMEOUT,
) -> "MCPServer":
    """Load one artifact and register the selected public Memory operations."""
    if type(timeout) not in (float, int) or not 0 < timeout <= _MAX_TIMEOUT:
        raise ConfigurationError(f"timeout must be positive and at most {_MAX_TIMEOUT} seconds")
    try:
        from mcp.server import MCPServer
    except ImportError as exc:
        if exc.name not in ("mcp", "mcp.server"):
            raise
        raise ConfigurationError(_MCP_INSTALL_HINT) from exc

    from mcp.server.mcpserver.exceptions import ToolError
    from mcp.server.mcpserver.tools import Tool
    from mcp.types import ToolAnnotations
    from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError

    models = _model_options(model, answer_model)
    path, memory = _load_memory(memory_path, read_only=read_only, **models)
    calls = _MemoryCalls(path, timeout)

    nonempty_text = Annotated[str, StringConstraints(strict=True, min_length=1, pattern=r"\S")]
    positive_limit = Annotated[int, Field(strict=True, ge=1)]

    class Message(BaseModel):
        model_config = ConfigDict(extra="forbid")

        role: nonempty_text
        content: nonempty_text

    async def kite_remember(
        messages: Annotated[list[Message], Field(min_length=1)],
        session_id: Annotated[
            str,
            StringConstraints(strict=True, pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]*$"),
        ]
        | None = None,
        date: Annotated[str, StringConstraints(strict=True, pattern=r"^\d{4}-\d{2}-\d{2}$")]
        | None = None,
        title: Annotated[str, Field(strict=True)] | None = None,
    ) -> dict[str, object]:
        """Screen a dialogue locally and store it in the configured XML memory.

        Roles may be speaker names. Date is YYYY-MM-DD. Omitted dates use KITE's
        current date. Returns the session ID and counts of screened values and
        private entries. The private_sentences count includes retained titles
        and speaker names.
        """

        def write() -> dict[str, object]:
            nonlocal memory
            sidecar = open_file().sidecar
            home = kite_home()

            def record(receipt: Receipt) -> None:
                receipt_log.append(sidecar.receipts, receipt, utc_stamp(datetime.now(timezone.utc)))

            def validate() -> None:
                _check_attachment(path, diagnostic=False)
                current, errors = load_policy()
                if errors or policy != current:
                    raise PolicyFileError("The policy changed during extraction.")

            with unattached(path, home), book_lock(path):
                policy, errors = load_policy()
                if errors:
                    raise PolicyFileError(POLICY_BROKEN)
                sidecar.prepare()
                memory = Memory.load(path, **models)
                return remember_dialogue(
                    memory,
                    path,
                    [message.model_dump() for message in messages],
                    session_id=session_id,
                    date=date,
                    title=title,
                    receipt=Receipt("remember_conversation", "kite-mcp", None),
                    record=record,
                    validate=validate,
                    policy=policy,
                    log=sidecar.receipts,
                )

        return await calls.write(write)

    class RememberTool(Tool):
        async def run(self, arguments, context, convert_result=False):
            try:
                return await super().run(arguments, context, convert_result)
            except ToolError as error:
                if isinstance(error.__cause__, ValidationError):
                    raise ToolError("Invalid arguments for kite_remember.") from None
                raise

    tools = []
    if not read_only:
        tools.append(
            RememberTool.from_function(
                kite_remember,
                annotations=ToolAnnotations(
                    read_only_hint=False, destructive_hint=False, open_world_hint=True
                ),
            )
        )
    server = MCPServer("KITE Memory", version=__version__, tools=tools)

    @server.tool(annotations=ToolAnnotations(read_only_hint=True, open_world_hint=True))
    async def kite_recall(query: nonempty_text, limit: positive_limit = 10) -> dict[str, object]:
        """Recall KITE facts with source IDs, dates, roles, and original content.

        Uses KITE's existing query planner and provider. No matches returns an
        empty facts list. Limit must be a positive integer.
        """
        facts = await calls.read(lambda: memory.recall(query, limit=limit))
        return {"query": query, "facts": [_serialize_fact(fact) for fact in facts]}

    @server.tool(annotations=ToolAnnotations(read_only_hint=True, open_world_hint=True))
    async def kite_answer(question: nonempty_text, limit: positive_limit = 10) -> dict[str, object]:
        """Answer through KITE's provider and return its citations and evidence.

        Evidence facts retain source IDs, dates, roles, and original content.
        Citations may also name raw lines or instances absent from Fact evidence.
        Evidence lists the facts the reader saw.
        """
        result = await calls.read(lambda: memory.answer_with_evidence(question, limit=limit))
        return {
            "answer": result.text,
            "citations": list(result.citations),
            "evidence": [_serialize_fact(fact) for fact in result.evidence],
        }

    return server


def _model_name(value: str) -> str:
    if not value.strip():
        raise argparse.ArgumentTypeError("model cannot be empty")
    return value.strip()


def main(argv: Sequence[str] | None = None) -> None:
    """Check configuration or start the local stdio server."""
    parser = argparse.ArgumentParser(
        description="Evaluate one local KITE XML memory over MCP stdio."
    )
    parser.add_argument(
        "--memory", type=Path, required=True, help="Existing XML memory file (writable by default)"
    )
    parser.add_argument(
        "--read-only",
        action="store_true",
        help="Expose recall and answer only; require read access",
    )
    parser.add_argument("--model", type=_model_name, help="KITE model (default: KITE's default)")
    parser.add_argument(
        "--answer-model", type=_model_name, help="Answer model (default: selected KITE model)"
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=_DEFAULT_TIMEOUT,
        metavar="SECONDS",
        help=f"Wait for recall and answer for 1 to {_MAX_TIMEOUT} seconds (default: %(default)g)",
    )
    parser.add_argument("--check", action="store_true", help="Check local configuration and exit")
    args = parser.parse_args(argv)
    if not 1 <= args.timeout <= _MAX_TIMEOUT:
        parser.error(f"--timeout must be between 1 and {_MAX_TIMEOUT} seconds")
    models = _model_options(args.model, args.answer_model)
    try:
        if args.check:
            _check_configuration(args.memory, read_only=args.read_only, **models)
            return
        server = create_server(
            args.memory, read_only=args.read_only, timeout=args.timeout, **models
        )
    except ConfigurationError as exc:
        parser.error(str(exc))
    if sys.stdin is not None and not sys.stdin.isatty():
        print(
            "kite-mcp is for evaluation. Connect agents with kite mcp --agent NAME.",
            file=sys.stderr,
            flush=True,
        )
    server.run(transport="stdio")


if __name__ == "__main__":
    main()
