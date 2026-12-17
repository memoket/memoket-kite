"""Commands for continuing a conversation in Codex or Claude Code."""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

from memoket_kite._terminal import add_home, positive, print_json, print_table
from memoket_kite.agent.storage import receipt_log
from memoket_kite.governance import Policy, load_policy
from memoket_kite.handoff import (
    HandoffError,
    check_from_codex,
    check_to_codex,
    codex_threads,
    describe,
    from_codex,
    open_in_codex,
    receipts_path,
    thread_url,
    to_claude,
    to_codex,
)
from memoket_kite.handoff.codex import (
    IMPORT_TIMEOUT,
    execute,
    prepare_from_codex,
    prepare_to_codex,
    validate_prepared,
)
from memoket_kite.handoff.receipts import NOT_RECORDED
from memoket_kite.handoff.server import INCOMPLETE, AppServer, find_codex


def configure_handoff(handoff: argparse.ArgumentParser) -> None:
    handoff.set_defaults(is_handoff=True)
    moves = handoff.add_subparsers(required=True, metavar="ACTION")
    home_option = argparse.ArgumentParser(add_help=False)
    add_home(home_option)
    send = moves.add_parser(
        "to-codex", parents=[home_option], help="continue a Claude Code conversation in Codex"
    )
    send.add_argument(
        "--transcript", type=Path, required=True, help="the Claude Code session file (.jsonl)"
    )
    asked = send.add_mutually_exclusive_group()
    asked.add_argument(
        "--check", action="store_true", help="only print what would cross; import and keep nothing"
    )
    asked.add_argument(
        "--prepare", action="store_true", help="prepare approval with pane labels from stdin"
    )
    asked.add_argument("--yes", action="store_true", help="continue without asking")
    send.add_argument("--json", action="store_true", help="print the result as JSON")
    send.add_argument("--no-open", action="store_true", help="import without opening Codex")
    send.set_defaults(run=_handoff_to_codex)
    threads = moves.add_parser("codex-threads", help="list this folder's Codex conversations")
    threads.add_argument("--json", action="store_true", help="print the threads as JSON")
    threads.set_defaults(run=_handoff_threads)
    read = moves.add_parser(
        "from-codex", parents=[home_option], help="print a Codex conversation for Claude Code"
    )
    read.add_argument("thread", metavar="THREAD", help="the Codex thread id")
    read_mode = read.add_mutually_exclusive_group()
    read_mode.add_argument(
        "--prepare", action="store_true", help="prepare the exact packet for approval"
    )
    read_mode.add_argument(
        "--check", action="store_true", help="only print what would cross; keep no receipt"
    )
    read.add_argument("--json", action="store_true", help="print the packet as JSON")
    read.add_argument("--destination", help="the receiving Claude session id")
    read.add_argument("--provider", default="Anthropic", help="the receiving session's provider")
    read.set_defaults(run=_handoff_from_codex)
    move = moves.add_parser(
        "execute", parents=[home_option], help="execute the approved handoff from stdin"
    )
    move.add_argument("--no-open", action="store_true", help="import without opening Codex")
    move.add_argument("--json", action="store_true", help="print the result as JSON")
    move.set_defaults(run=_handoff_execute)
    back = moves.add_parser(
        "to-claude", help="open Claude Code ready to continue a Codex conversation"
    )
    back.add_argument("thread", metavar="THREAD", help="the Codex thread id")
    back.add_argument(
        "--via",
        choices=("desktop", "cli"),
        help="the Claude desktop app or the terminal (default: the app when installed)",
    )
    back.add_argument("--no-open", action="store_true", help="print the link without opening it")
    back.add_argument("--json", action="store_true", help="print the result as JSON")
    back.set_defaults(run=_handoff_to_claude)
    reopen = moves.add_parser("open", help="bring Codex to a conversation a handoff made")
    reopen.add_argument("thread", metavar="THREAD", help="the Codex thread id")
    reopen.add_argument("--json", action="store_true", help="print the result as JSON")
    reopen.set_defaults(run=_handoff_open)
    handoffs = moves.add_parser("receipts", parents=[home_option], help="show recent handoffs")
    handoffs.add_argument("--last", type=positive, default=20, help="number of receipts")
    handoffs.add_argument("--json", action="store_true", help="print the receipts as JSON lines")
    handoffs.set_defaults(run=_handoff_receipts)


def _handoff_policy(home: Path | None) -> Policy:
    policy, errors = load_policy(home)
    if errors:
        print(
            "kite: The handoff policy could not be loaded. Run kite policy check.",
            file=sys.stderr,
        )
    return policy


def _print_crossing(crossing: dict, as_json: bool) -> int:
    if as_json:
        print_json(crossing)
    else:
        print("\n".join(describe(crossing)))
    return 0


def _handoff_to_codex(args: argparse.Namespace) -> int:
    if args.prepare:
        labels = _handoff_input()
        if not isinstance(labels, list) or not all(isinstance(v, str) for v in labels):
            raise HandoffError(INCOMPLETE)
        with AppServer(find_codex()) as server:
            print_json(
                prepare_to_codex(server, args.transcript, _handoff_policy(args.home), labels)
            )
        return 0
    # The pane passes its own session's file, but a path typed in a terminal can be wrong.
    try:
        args.transcript.expanduser().open("rb").close()
    except OSError:
        raise HandoffError("cannot read the transcript file; check --transcript") from None
    if args.check:
        crossing = check_to_codex(args.transcript, policy=_handoff_policy(args.home))
        return _print_crossing(crossing, args.json)

    def confirm(crossing: dict) -> bool:
        if args.yes:
            return True
        for line in describe(crossing):
            print(line, file=sys.stderr)
        if not sys.stdin.isatty():
            raise HandoffError("cannot ask without a terminal; run again with --yes to continue")
        print("Continue in Codex? [y/N] ", end="", file=sys.stderr, flush=True)
        return sys.stdin.readline().strip().lower() in ("y", "yes")

    result = to_codex(
        args.transcript,
        policy=_handoff_policy(args.home),
        receipts=receipts_path(args.home),
        confirm=confirm,
        open_thread=not args.no_open,
    )
    if args.json:
        print_json(result)
    else:
        print(f"Continued in Codex: {result['title'] or result['thread']}")
        if not result["opened"]:
            print(f"open it: {thread_url(result['thread'])}")
    _warn_unrecorded(result)
    return 0


def _warn_unrecorded(result: dict) -> None:
    # A missing receipt cannot undo a completed handoff.
    if result.get("recorded") is False:
        print(f"kite: {NOT_RECORDED}", file=sys.stderr)


def _handoff_threads(args: argparse.Namespace) -> int:
    threads = codex_threads()
    if args.json:
        print_json(threads)
        return 0
    if not threads:
        print("no Codex conversations in this folder")
    for thread in threads:
        updated = time.strftime("%Y-%m-%d %H:%M", time.localtime(thread["updatedAt"] or 0))
        print(f"{thread['id']}  {updated}  {thread['title'] or ''}".rstrip())
    return 0


def _handoff_from_codex(args: argparse.Namespace) -> int:
    if args.prepare:
        if not args.destination or not args.provider:
            raise HandoffError(INCOMPLETE)
        with AppServer(find_codex()) as server:
            print_json(
                prepare_from_codex(
                    server, args.thread, _handoff_policy(args.home), args.destination, args.provider
                )
            )
        return 0
    if args.check:
        crossing = check_from_codex(
            args.thread, policy=_handoff_policy(args.home), provider=args.provider
        )
        return _print_crossing(crossing, args.json)
    packet = from_codex(
        args.thread,
        policy=_handoff_policy(args.home),
        receipts=receipts_path(args.home),
        provider=args.provider,
        destination=args.destination or "Claude Code",
    )
    if args.json:
        print_json(packet)
        return 0
    print(packet["text"])
    omitted = f"{packet['omitted']} turn" + "s" * (packet["omitted"] != 1)
    print(f"kite: masked {packet['masked']}, left out {omitted}", file=sys.stderr)
    return 0


def _handoff_input() -> object:
    try:
        return json.load(sys.stdin)
    except (ValueError, OSError):
        raise HandoffError(INCOMPLETE) from None


def _handoff_execute(args: argparse.Namespace) -> int:
    prepared = _handoff_input()
    validate_prepared(prepared)
    with AppServer(find_codex(), timeout=IMPORT_TIMEOUT) as server:
        result = execute(server, prepared, receipts_path(args.home), open_thread=not args.no_open)
    print_json(result)
    _warn_unrecorded(result)
    return 0


def _handoff_to_claude(args: argparse.Namespace) -> int:
    result = to_claude(args.thread, via=args.via, open_session=not args.no_open)
    if args.json:
        print_json(result)
    elif result["opened"]:
        print(f"Opened in Claude Code: press Enter there to continue {result['title']}")
    else:
        print(result["url"])
    return 0


def _handoff_open(args: argparse.Namespace) -> int:
    result = open_in_codex(args.thread)
    if args.json:
        print_json(result)
    return 0


def _handoff_receipts(args: argparse.Namespace) -> int:
    records, incomplete = receipt_log.read(receipts_path(args.home), strict=True)
    records = records[-args.last :]
    if incomplete:
        print(
            "kite: skipped the last line of the handoff receipts, which is incomplete",
            file=sys.stderr,
        )
    if args.json:
        for record in records:
            print(json.dumps(record, separators=(",", ":")))
        return 0
    if not records:
        print("no handoffs yet")
        return 0
    rows = [("TIME", "DIRECTION", "ID", "SECRETS", "CLASSES", "OUTCOME")]
    for record in records:
        classes = ", ".join(f"{name} {count}" for name, count in record.get("classes", {}).items())
        rows.append(
            (
                str(record.get("at", "")),
                str(record.get("direction", "")),
                str(record.get("session") or record.get("thread") or "-"),
                str(record.get("secrets", 0)),
                classes or "-",
                str(record.get("outcome", "")),
            )
        )
    print_table(rows)
    return 0
