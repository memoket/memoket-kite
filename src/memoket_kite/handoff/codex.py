"""Prepare a crossing once, then move the approved conversation through Codex's app server."""

from __future__ import annotations

import json
import os
import re
import sys
import time
from collections.abc import Callable, Sequence
from functools import partial
from pathlib import Path
from urllib.parse import quote

from memoket_kite.agent.hosts.project import find_project
from memoket_kite.errors import StorageError
from memoket_kite.governance import Policy
from memoket_kite.handoff import conversation
from memoket_kite.handoff.provider import provider_name
from memoket_kite.handoff.receipts import ensure_writable, record
from memoket_kite.handoff.server import (
    CHANGED,
    CLAUDE_NOT_OPENED,
    CODEX_NOT_OPENED,
    DIVERGED,
    GONE,
    INCOMPLETE,
    NO_ANSWER,
    NOT_FOUND,
    AppServer,
    HandoffError,
    MissingThread,
    find_codex,
    open_url,
)

ANTHROPIC = "Anthropic"
IMPORT_TIMEOUT = 60.0
THREAD_LIMIT = 20
THREAD_SCAN = 100
PACKET_BUDGET = 40_000
# Codex's record of what it imported, which keeps an imported session's own title.
IMPORT_LEDGER = "external_agent_session_imports.json"
LEDGER_LIMIT = 16 * 1024 * 1024
DETECT_LIMITS = {"maxSessions": 100_000, "maxSessionAgeDays": 36_500}
# Claude Code refuses a cwd with these invisible characters, which `str.isprintable` accepts.
INVISIBLE = re.compile("[\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\uffa0]")


def _stamp(path: Path) -> dict:
    try:
        stat = path.stat()
    except OSError as error:
        raise HandoffError(CHANGED) from error
    # JSON numbers in the host cannot represent a nanosecond timestamp exactly.
    return {"size": stat.st_size, "mtime": str(stat.st_mtime_ns)}


def _thread(server: AppServer, thread_id: str, *, turns: bool) -> dict:
    thread = server.request("thread/read", {"threadId": thread_id, "includeTurns": turns}).get(
        "thread"
    )
    if not isinstance(thread, dict) or thread.get("id") != thread_id:
        raise HandoffError(NOT_FOUND)
    if turns and not isinstance(thread.get("turns"), list):
        raise HandoffError(NO_ANSWER)
    return _named(thread, _imported_titles())


def _imported_titles() -> dict[str, str]:
    """The titles imported sessions carried, by the thread each became; empty when unreadable."""
    home = Path(os.environ.get("CODEX_HOME") or "~/.codex").expanduser()
    try:
        path = home / IMPORT_LEDGER
        if path.stat().st_size > LEDGER_LIMIT:
            return {}
        records = json.loads(path.read_text("utf-8")).get("records")
    except (OSError, ValueError, AttributeError):
        return {}
    titles: dict[str, str] = {}
    for entry in records if isinstance(records, list) else []:
        if not isinstance(entry, dict):
            continue
        thread, title = entry.get("imported_thread_id"), entry.get("title")
        # Codex can cut a first-message title mid-credential; such a title is not used.
        if isinstance(thread, str) and isinstance(title, str) and title.strip():
            if not title.rstrip().endswith(("...", "…")):
                titles[thread.lower()] = title.strip()
    return titles


def _named(thread: dict, titles: dict[str, str]) -> dict:
    """The thread with the name the Codex pane shows: its own, else the imported session's."""
    if thread.get("name") or not isinstance(thread.get("id"), str):
        return thread
    title = titles.get(thread["id"].lower())
    return thread | {"name": title} if title else thread


def _earlier(server: AppServer, target: str, *, turns: bool) -> dict:
    """The thread an earlier import made. Once it is archived or deleted, Codex imports nothing."""
    try:
        return _thread(server, target, turns=turns)
    except MissingThread:
        raise HandoffError(GONE) from None


def _revision(thread: dict) -> dict:
    turns = thread["turns"]
    last = next((item for turn in reversed(turns) for item in reversed(turn["items"])), None)
    if last is not None and not isinstance(last.get("id"), str):
        raise HandoffError(NO_ANSWER)
    return {"turns": len(turns), "lastItem": last["id"] if last is not None else None}


def _destination(server: AppServer, source: str) -> tuple[str | None, str]:
    """The thread an earlier import of `source` made, if any, and the provider it would use."""
    config = server.request("config/read", {"cwd": os.getcwd()})["config"]
    histories = server.request("externalAgentConfig/import/readHistories")["data"]
    target = next(
        (
            row["target"]
            for history in sorted(histories, key=lambda h: -(h.get("completedAtMs") or 0))
            for row in history.get("successes", [])
            if _same_file(row.get("source"), source) and row.get("target")
        ),
        None,
    )
    if target and not conversation.SESSION_ID.fullmatch(target):
        raise HandoffError(NO_ANSWER)
    provider_id = _earlier(server, target, turns=False)["modelProvider"] if target else None
    return target, provider_name(config, provider_id, os.environ.get("CODEX_OSS_BASE_URL"))


def prepare_to_codex(
    server: AppServer, transcript: Path, policy: Policy, labels: Sequence[str] = ()
) -> dict:
    """Bind the full transcript check and masked pane labels to the same file revision."""
    path = Path(transcript).expanduser().absolute()
    revision = _stamp(path)
    transcript_data = conversation.read_transcript(path)
    target, provider = _destination(server, str(path))
    title, summary, masked = transcript_data.crossing(provider, policy, labels)
    if _stamp(path) != revision:
        raise HandoffError(CHANGED)
    return {
        "direction": "to-codex",
        "source": str(path),
        "revision": revision,
        "destination": "Codex",
        "provider": provider,
        "target": target,
        "session": transcript_data.session,
        "crossing": summary,
        "title": title,
        "labels": masked,
    }


def prepare_from_codex(
    server: AppServer,
    thread_id: str,
    policy: Policy,
    destination: str,
    provider: str,
    budget: int = PACKET_BUDGET,
) -> dict:
    """Keep the exact masked packet in memory while the person decides."""
    if not conversation.SESSION_ID.fullmatch(thread_id) or (
        destination != "Claude Code" and not conversation.SESSION_ID.fullmatch(destination)
    ):
        raise HandoffError(INCOMPLETE)
    thread = _thread(server, thread_id, turns=True)
    packet = conversation.packet(thread, provider, policy, budget)
    crossing = packet.pop("crossing")
    return {
        "direction": "from-codex",
        "source": thread_id,
        "revision": _revision(thread),
        "destination": destination,
        "provider": provider,
        "crossing": crossing,
        "title": packet["title"],
        "packet": packet,
    }


def _count(value: object) -> bool:
    return type(value) is int and value >= 0


def validate_prepared(p: dict) -> None:
    """Reject incomplete approval input before opening an app server."""
    try:
        common = all(
            isinstance(p[k], str) and p[k] for k in ("source", "destination", "provider", "title")
        )
        c, r = p["crossing"], p["revision"]
        valid = (
            common
            and c["to"] == p["provider"]
            and _count(c["secrets"])
            and isinstance(c["classes"], dict)
            and all(k and _count(v) for k, v in c["classes"].items())
            and isinstance(c["items"], list)
            and sum(row["class"] == "secret" for row in c["items"]) == c["secrets"]
            and all(
                all(isinstance(i[k], str) and i[k] for k in ("class", "label")) for i in c["items"]
            )
        )
        if p["direction"] == "to-codex":
            valid = (
                valid
                and p["destination"] == "Codex"
                and Path(p["source"]).is_absolute()
                and _count(r["size"])
                and isinstance(r["mtime"], str)
                and r["mtime"].lstrip("-").isdigit()
                and all(
                    p[k] is None
                    or isinstance(p[k], str)
                    and conversation.SESSION_ID.fullmatch(p[k])
                    for k in ("session", "target")
                )
                and isinstance(p["labels"], list)
                and all(isinstance(v, str) for v in p["labels"])
            )
        elif p["direction"] == "from-codex":
            packet = p["packet"]
            valid = (
                valid
                and conversation.SESSION_ID.fullmatch(p["destination"])
                and conversation.SESSION_ID.fullmatch(p["source"])
                and _count(r["turns"])
                and (r["lastItem"] is None or isinstance(r["lastItem"], str))
                and packet["thread"] == p["source"]
                and packet["title"] == p["title"]
                and isinstance(packet["text"], str)
                and isinstance(packet["tools"], list)
                and all(
                    all(isinstance(t[k], str) for k in ("name", "input")) for t in packet["tools"]
                )
                and all(_count(packet[k]) for k in ("turns", "omitted", "masked"))
                and packet["turns"] + packet["omitted"] <= r["turns"]
                and packet["masked"] == c["secrets"]
            )
        else:
            valid = False
    except (KeyError, TypeError, AttributeError):
        valid = False
    if not valid:
        raise HandoffError(INCOMPLETE)


def execute(
    server: AppServer,
    prepared: dict,
    receipts: Path,
    *,
    open_thread: bool = True,
    opener: Callable[[str], bool] | None = None,
) -> dict:
    """Recheck the approval's endpoints immediately before importing or releasing the packet.

    An import cannot be undone, so its receipt's folder is checked first. Should the receipt
    still fail afterwards, the result says so with `recorded` instead of hiding the thread.
    """
    source, summary = prepared["source"], prepared["crossing"]
    if prepared["direction"] == "from-codex":
        try:
            revision = _revision(_thread(server, source, turns=True))
        except MissingThread:
            raise HandoffError(CHANGED) from None
        if revision != prepared["revision"]:
            raise HandoffError(CHANGED)
        return _export(prepared, receipts)
    ids = {"session": prepared["session"]}
    ensure_writable(receipts)
    try:
        target, provider = _destination(server, source)
        if (target, provider) != (prepared["target"], prepared["provider"]):
            raise HandoffError(CHANGED)
        thread, outcome = _import(server, source, target, prepared["revision"])
    except HandoffError:
        record(receipts, "to-codex", ids, summary, "failed")
        raise
    try:
        record(receipts, "to-codex", ids | {"thread": thread}, summary, outcome)
        recorded = True
    except (OSError, StorageError):
        recorded = False
    if opener is None:
        opener = partial(open_url, timeout=server.deadline - time.monotonic())
    return {
        "thread": thread,
        "title": prepared["title"],
        "opened": open_thread and opener(thread_url(thread)),
        "recorded": recorded,
        "crossing": summary,
    }


def _export(prepared: dict, receipts: Path) -> dict:
    ids = {"thread": prepared["source"]}
    if prepared["destination"] != "Claude Code":
        ids["session"] = prepared["destination"]
    record(receipts, "from-codex", ids, prepared["crossing"], "exported")
    return prepared["packet"] | {"crossing": prepared["crossing"]}


def _import(server: AppServer, source: str, target: str | None, revision: dict) -> tuple[str, str]:
    found = server.request(
        "externalAgentConfig/detect", {"includeHome": True, "cwds": [os.getcwd()], **DETECT_LIMITS}
    )
    for item in found["items"]:
        if item.get("itemType") != "SESSIONS":
            continue
        mine = [one for one in item["details"]["sessions"] if _same_file(one.get("path"), source)]
        if not mine:
            continue
        if target and any(
            not conversation.IMPORT_TURN.fullmatch(turn["id"])
            for turn in _earlier(server, target, turns=True)["turns"]
        ):
            raise HandoffError(DIVERGED)
        if _stamp(Path(source)) != revision:
            raise HandoffError(CHANGED)
        started = server.request(
            "externalAgentConfig/import",
            {"migrationItems": [item | {"details": {"sessions": mine[:1]}}]},
        )
        import_id = started["importId"]
        done = server.notification(
            "externalAgentConfig/import/completed",
            lambda params: params.get("importId") == import_id,
        )
        results = done["itemTypeResults"]
        for result in results:
            for success in result.get("successes", []):
                if _same_file(success.get("source"), source) and conversation.SESSION_ID.fullmatch(
                    success["target"]
                ):
                    return success["target"], "imported"
        # Codex skips, without a failure, a session whose earlier thread is archived.
        silent = not any(r.get("successes") or r.get("failures") for r in results)
        raise HandoffError(GONE if target and silent else NO_ANSWER)
    if _stamp(Path(source)) != revision:
        raise HandoffError(CHANGED)
    if target:
        return target, "reopened"
    raise HandoffError(NOT_FOUND)


def _same_file(path: object, source: str) -> bool:
    return isinstance(path, str) and os.path.realpath(path) == os.path.realpath(source)


def thread_url(thread: str) -> str:
    """The link that opens a thread with Continue waiting in its composer."""
    return f"codex://threads/{quote(thread, safe='')}?prompt=Continue"


def open_in_codex(thread: str, *, opener: Callable[[str], bool] | None = None) -> dict:
    """Retry the platform opener when Codex did not come to the front."""
    if not (opener or open_url)(thread_url(thread)):
        raise HandoffError(CODEX_NOT_OPENED)
    return {"thread": thread, "opened": True}


def claude_url(thread_id: str, cwd: object, via: str) -> str:
    """A link that opens Claude Code with `/kite continue <id>` waiting for the person's Enter."""
    prompt = quote(f"/kite continue {thread_id}", safe="")
    if via == "desktop":
        return f"claude://code/new?q={prompt}"
    # Claude Code refuses a relative cwd or one with `..`; without one it opens the home folder.
    folder = (
        f"cwd={quote(cwd, safe='/')}&"
        if isinstance(cwd, str)
        and os.path.isabs(cwd)
        and ".." not in Path(cwd).parts
        and cwd.isprintable()
        and not INVISIBLE.search(cwd)
        else ""
    )
    return f"claude-cli://open?{folder}q={prompt}"


def to_claude(
    thread_id: str,
    *,
    via: str | None = None,
    open_session: bool = True,
    codex: Sequence[str] | None = None,
    opener: Callable[[str], bool] | None = None,
) -> dict:
    """Open Claude Code on this thread; the export and its receipt happen when the person sends it.

    The desktop app is tried first when it is installed, then the terminal link.
    """
    if not conversation.SESSION_ID.fullmatch(thread_id):
        raise HandoffError(NOT_FOUND)
    with AppServer(codex or find_codex()) as server:
        thread = _thread(server, thread_id, turns=False)
    ways = [via] if via else [*(["desktop"] if claude_desktop() else []), "cli"]
    result = {"thread": thread_id, "title": conversation.list_title(thread), "opened": False}
    for way in ways:
        url = claude_url(thread_id, thread.get("cwd"), way)
        result |= {"via": way, "url": url}
        if not open_session:
            return result
        if (opener or open_url)(url):
            return result | {"opened": True}
    raise HandoffError(CLAUDE_NOT_OPENED)


def claude_desktop() -> bool:
    """Whether the Claude desktop app, which handles `claude://` links, is installed."""
    if sys.platform != "darwin":
        return False
    return any(
        (folder / "Claude.app").is_dir()
        for folder in (Path("/Applications"), Path.home() / "Applications")
    )


def codex_threads(*, codex: Sequence[str] | None = None) -> list[dict]:
    """Recent conversations of this project, newest first, without reading any of them.

    Codex records the exact folder a conversation started in, while a project spans its
    parent folders, subfolders and worktrees, so the list is filtered here instead.
    """
    related = _related_to(Path.cwd())
    params = {
        "limit": THREAD_SCAN,
        "sortKey": "updated_at",
        "sortDirection": "desc",
        "modelProviders": [],
    }
    with AppServer(codex or find_codex()) as server:
        listed = server.request("thread/list", params)
        found = [t for t in listed["data"] if related(t.get("cwd"))]
        cursor = listed.get("nextCursor")
        if len(found) < THREAD_LIMIT and isinstance(cursor, str) and cursor:
            listed = server.request("thread/list", params | {"cursor": cursor})
            found += [t for t in listed["data"] if related(t.get("cwd"))]
    titles = _imported_titles()
    return [
        {
            "id": t["id"],
            "title": conversation.list_title(_named(t, titles)),
            "updatedAt": t.get("updatedAt"),
        }
        for t in found[:THREAD_LIMIT]
    ]


def _related_to(here: Path) -> Callable[[object], bool]:
    """Same folder, a parent below home, a subfolder, or a folder or worktree of the same project."""
    home = Path.home().resolve()
    folder = here.resolve()
    broad = folder == home or folder in home.parents or folder == Path(folder.anchor)
    project = find_project(folder)
    projects: dict[Path, object] = {}

    def related(cwd: object) -> bool:
        if not isinstance(cwd, str) or not os.path.isabs(cwd):
            return False
        there = Path(os.path.realpath(cwd))
        if there == folder:
            return True
        if broad:
            return False
        if there in folder.parents and home in there.parents:
            return True
        if folder in there.parents:
            return True
        if project is None:
            return False
        if there not in projects:
            projects[there] = find_project(there)
        return projects[there] == project

    return related


def to_codex(
    transcript: Path,
    *,
    policy: Policy,
    receipts: Path,
    confirm: Callable[[dict], bool],
    open_thread: bool = True,
    codex: Sequence[str] | None = None,
    opener: Callable[[str], bool] | None = None,
    timeout: float = IMPORT_TIMEOUT,
) -> dict:
    """Prepare, ask, then import the approved transcript.

    The import gets its own Codex session and deadline, however long the person takes to answer;
    `execute` checks the transcript and destination again before importing.
    """
    command = codex or find_codex()
    with AppServer(command, timeout=timeout) as server:
        p = prepare_to_codex(server, transcript, policy)
    if not confirm(p["crossing"]):
        record(receipts, "to-codex", {"session": p["session"]}, p["crossing"], "cancelled")
        raise HandoffError("Handoff cancelled.")
    with AppServer(command, timeout=timeout) as server:
        return execute(server, p, receipts, open_thread=open_thread, opener=opener)


def check_to_codex(transcript: Path, *, policy: Policy) -> dict:
    """Check what would cross with the resolved Codex provider."""
    with AppServer(find_codex()) as server:
        return prepare_to_codex(server, transcript, policy)["crossing"]


def from_codex(
    thread_id: str,
    *,
    policy: Policy,
    receipts: Path,
    codex: Sequence[str] | None = None,
    budget: int = PACKET_BUDGET,
    provider: str = ANTHROPIC,
    destination: str = "Claude Code",
) -> dict:
    """Prepare and export the packet in one step, with no confirmation in between."""
    with AppServer(codex or find_codex()) as server:
        return _export(
            prepare_from_codex(server, thread_id, policy, destination, provider, budget),
            receipts,
        )


def check_from_codex(
    thread_id: str,
    *,
    policy: Policy,
    codex: Sequence[str] | None = None,
    budget: int = PACKET_BUDGET,
    provider: str = ANTHROPIC,
) -> dict:
    """Return the crossing summary without exporting the packet."""
    with AppServer(codex or find_codex()) as server:
        return prepare_from_codex(server, thread_id, policy, "Claude Code", provider, budget)[
            "crossing"
        ]
