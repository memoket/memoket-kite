"""Read and manage shared agent memory from a terminal."""

from __future__ import annotations

import argparse
import getpass
import json
import shlex
import sys
import time
import warnings
from collections import Counter
from collections.abc import Sequence
from datetime import datetime, timezone
from pathlib import Path

from memoket_kite.agent import (
    PERSON,
    AgentMemory,
    Caller,
    NoteInput,
    check_memory,
    open_memory,
    repair_memory,
)
from memoket_kite.agent.access import grants, keychain, secret_names
from memoket_kite.agent.hosts.agents import NAMES, connect
from memoket_kite.agent.hosts.project import find_project
from memoket_kite.agent.mcp import create_server
from memoket_kite.agent.memory import (
    DEFAULT_LIMIT,
    FORGET_REASONS,
    MAX_IDS,
    MAX_LIMIT,
    NOTE_KINDS,
    NOTE_SPEAKERS,
)
from memoket_kite.agent.storage import receipts
from memoket_kite.agent.storage.recovery import export_memory, export_notes, import_memory
from memoket_kite.agent.storage.store import MemoryFile, command_line, memory_location, printable
from memoket_kite.errors import ConfigurationError, KiteError, StorageError
from memoket_kite.governance import NoteFacts, Policy, Request, load_policy, recognize
from memoket_kite.governance.conformance import run_cases
from memoket_kite.governance.policy import kite_home, policy_path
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
from memoket_kite.handoff.server import (
    INCOMPLETE,
    KITE_FOLDER,
    NO_ANSWER,
    AppServer,
    find_codex,
)

FIELDS = {
    "text": "the text",
    "source": "the source",
    "topics": "a topic",
    "kind": "the kind",
    "scope": "the scope",
    "speaker": "the speaker",
    "replaces": "replaces",
    "note": "the note",
}
REFUSED = {
    "invalid": "is empty, too long or not allowed here",
    "secret": "holds a secret",
    "never": "holds a class the policy never stores",
    "forgotten": "repeats a forgotten note",
    "policy": "is refused by a policy rule",
}


def main(argv: Sequence[str] | None = None) -> int:
    """Run a kite command and return its exit status."""
    args = _parser().parse_args(argv)
    try:
        return args.run(args)
    except HandoffError as error:
        print(f"kite: {error}", file=sys.stderr)
        return 1
    except Exception as error:
        if getattr(args, "is_handoff", False):
            # The plugins show only fixed lines, and a broken KITE folder is not Codex's fault.
            local = isinstance(error, (ConfigurationError, StorageError, OSError))
            print(f"kite: {KITE_FOLDER if local else NO_ANSWER}", file=sys.stderr)
        elif isinstance(error, KiteError):
            print(f"kite: {error}", file=sys.stderr)
        else:
            raise
        return 1


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="kite", description="Save and recall local notes shared by your coding agents."
    )
    commands = parser.add_subparsers(required=True, metavar="COMMAND")
    files = argparse.ArgumentParser(add_help=False)
    files.add_argument(
        "--memory",
        type=Path,
        help="shared memory XML file (default: $KITE_MEMORY or $KITE_HOME/memory/agents.xml)",
    )
    files.add_argument(
        "--home", type=Path, help="KITE folder (default: $KITE_HOME or ~/.local/share/kite)"
    )
    location = argparse.ArgumentParser(add_help=False, parents=[files])
    location.add_argument(
        "--project", type=Path, help="project folder (default: current directory)"
    )

    remember = commands.add_parser("remember", parents=[location], help="store a note")
    remember.add_argument("text", help="the note, or - to read it from standard input")
    remember.add_argument("--kind", choices=NOTE_KINDS, default="fact")
    remember.add_argument(
        "--topic", action="append", default=[], help="topic label (repeat for more topics)"
    )
    remember.add_argument("--source", help="a quote, file:path or commit the note comes from")
    remember.add_argument(
        "--everywhere", action="store_true", help="a preference for every project"
    )
    remember.add_argument(
        "--speaker",
        choices=NOTE_SPEAKERS,
        default="self",
        help="other when the note records what someone else said (default: self)",
    )
    remember.set_defaults(run=_remember)

    recall = commands.add_parser(
        "recall", parents=[location], help="search shared memory for matching notes"
    )
    recall.add_argument("query", help="keywords to search for")
    recall.add_argument(
        "--all-projects", action="store_true", help="include notes from other projects"
    )
    recall.add_argument(
        "--limit",
        type=_limit,
        default=DEFAULT_LIMIT,
        help=f"maximum notes (1 to {MAX_LIMIT}, default {DEFAULT_LIMIT})",
    )
    recall.add_argument("--json", action="store_true", help="print the result as JSON")
    recall.set_defaults(run=_recall)

    forget = commands.add_parser("forget", parents=[location], help="forget notes by id")
    forget.add_argument("ids", nargs="+", metavar="ID")
    forget.add_argument("--reason", choices=FORGET_REASONS, default="unspecified")
    forget.set_defaults(run=_forget)

    overview = commands.add_parser(
        "overview", parents=[location], help="show recent notes, totals and policy status"
    )
    overview.add_argument("--json", action="store_true", help="print the result as JSON")
    overview.set_defaults(run=_overview)

    access = commands.add_parser(
        "grants", parents=[files], help="list live grants or change agent access"
    )
    access.set_defaults(run=_grants)
    changes = access.add_subparsers(dest="change", metavar="ACTION")
    add = changes.add_parser("add", help="allow one agent in one project for 182 days")
    add.add_argument("--agent", required=True, metavar="NAME")
    add.add_argument("--class", dest="classes", action="append", required=True, metavar="CLASS")
    add.add_argument("--project", type=Path, help="project folder (default: current directory)")
    revoke = changes.add_parser("revoke", help="withdraw one grant or every grant")
    target = revoke.add_mutually_exclusive_group(required=True)
    target.add_argument("id", nargs="?", metavar="ID")
    target.add_argument("--all", action="store_true", help="revoke grants in all projects")
    for command in (add, revoke):
        for option in ("--home", "--memory"):
            command.add_argument(option, type=Path, default=argparse.SUPPRESS)

    secret = commands.add_parser("secret", help="manage secrets in the system keychain")
    secret.set_defaults(run=_secret)
    items = secret.add_subparsers(dest="action", required=True, metavar="ACTION")
    for action, help_text in (
        ("add", "read a value privately and store a placeholder in this project"),
        ("show", "show the value at the terminal"),
        ("list", "list names and mark missing placeholders"),
        ("remove", "remove the value and its placeholder"),
    ):
        item = items.add_parser(action, parents=[location], help=help_text)
        if action != "list":
            item.add_argument("name", metavar="NAME")
        if action == "add":
            item.add_argument("--note", metavar="TEXT", default="", help="public placeholder text")
        if action == "remove":
            item.add_argument(
                "--confirm-missing",
                action="store_true",
                help="remove only local records after verifying the keychain item is absent",
            )

    shown = commands.add_parser(
        "receipts", parents=[files], help="show a record of recent memory calls"
    )
    shown.add_argument("--project", type=Path, help="only this project folder's receipts")
    shown.add_argument("--last", type=_positive, default=20, help="number of receipts (default 20)")
    shown.add_argument("--json", action="store_true", help="print the receipts as JSON lines")
    shown.set_defaults(run=_receipts)

    kept = commands.add_parser(
        "memory", help="check, repair, back up, review or tidy the shared memory"
    )
    upkeep = kept.add_subparsers(required=True, metavar="ACTION")
    health = upkeep.add_parser("check", parents=[files], help="check the memory file and its logs")
    health.add_argument("--json", action="store_true", help="print the report as JSON")
    health.set_defaults(run=_memory_check)
    repair = upkeep.add_parser(
        "repair",
        parents=[files],
        help="restore a damaged memory file from its newest good snapshot",
        description="Restore a damaged or missing memory file from its newest snapshot that "
        "loads, keeping the damaged file beside it. Also remove leftover staging copies, finish "
        "an interrupted receipt rotation or merge and make the files private again. While an "
        "import is cut short, print the commands that finish or undo it.",
    )
    repair.add_argument(
        "--drop-fingerprints",
        action="store_true",
        help="when forgotten notes stop every write, as after the salt was lost, remove their "
        "fingerprints; agents can then write those forgotten texts again",
    )
    repair.add_argument("--json", action="store_true", help="print the result as JSON")
    repair.set_defaults(run=_memory_repair)
    export = upkeep.add_parser(
        "export",
        parents=[files],
        help="write the memory, its salt, its receipts and the policy to one private file",
        description="Write one private .tar.gz file with the memory file, its salt, its "
        "receipts, the policy file and a manifest of checksums, for a backup or another "
        "computer. The file holds the salt and the full text of every note. PATH must not "
        "exist yet.",
    )
    export.add_argument("path", type=Path, metavar="PATH", help="the file to write")
    export.add_argument(
        "--jsonl",
        action="store_true",
        help="instead write every note with its full text as JSON lines, one note per line",
    )
    export.set_defaults(run=_memory_export)
    imported = upkeep.add_parser(
        "import",
        parents=[files],
        help="install a file written by kite memory export",
        description="Check an export's manifest, checksums and memory file, then install it. "
        "A memory without notes takes it directly. A memory with notes is replaced only with "
        "--replace, which first keeps the current memory as an export in its sidecar folder, "
        "until the next forget or replace. Two memories are never merged. An export made under "
        "other policy rules is refused unless --accept-policy is given. Running an import of "
        "the same export again finishes one that was cut short.",
    )
    imported.add_argument("path", type=Path, metavar="PATH", help="the export to install")
    imported.add_argument(
        "--replace",
        action="store_true",
        help="replace a memory that has notes; the current memory is kept as an export",
    )
    imported.add_argument(
        "--accept-policy",
        action="store_true",
        help="when the export was made under other policy rules, let agents read its notes "
        "under the rules of this KITE folder",
    )
    imported.set_defaults(run=_memory_import)
    due = upkeep.add_parser(
        "review", parents=[location], help="list old todos, near-duplicates and unused notes"
    )
    due.add_argument("--all-projects", action="store_true", help="include other projects")
    due.add_argument("--json", action="store_true", help="print the notes as JSON")
    due.set_defaults(run=_memory_review)
    listed = upkeep.add_parser(
        "projects", parents=[location], help="list the projects that have notes"
    )
    listed.add_argument("--json", action="store_true", help="print the projects as JSON")
    listed.set_defaults(run=_memory_projects)
    move = upkeep.add_parser(
        "move", parents=[location], help="move a project's notes here after its folder moved"
    )
    move.add_argument("id", metavar="PROJECT_ID", help="the old id from kite memory projects")
    move.set_defaults(run=_memory_move)

    policy = commands.add_parser("policy", help="show, check, explain or test the policy")
    actions = policy.add_subparsers(required=True, metavar="ACTION")
    show = actions.add_parser("show", help="print the merged policy")
    show.add_argument("--home", type=Path)
    show.set_defaults(run=_policy_show)
    check = actions.add_parser("check", help="list the errors in policy.json")
    check.add_argument("--home", type=Path)
    check.set_defaults(run=_policy_check)
    explain = actions.add_parser("explain", help="show which classes and rules apply to a note")
    explain.add_argument("text", help="the text, or - to read it from standard input")
    explain.add_argument("--agent", default="agent", help="agent name to use when evaluating rules")
    explain.add_argument("--home", type=Path)
    explain.set_defaults(run=_policy_explain)
    test = actions.add_parser("test", help="test the policy engine against the shipped profile")
    test.add_argument("--cases", type=Path, help="a folder of case files (default: packaged)")
    test.set_defaults(run=_policy_test)

    serve = commands.add_parser("mcp", parents=[files], help="serve the memory over MCP")
    serve.add_argument("--agent", required=True, help="the agent this server runs for")
    serve.add_argument(
        "--read-only",
        action="store_true",
        help="offer overview, recall and access requests for this session",
    )
    # Kept as text: Path("") reads as ".", which would hide an empty placeholder.
    serve.add_argument(
        "--project",
        help="project folder (default: current directory; an unexpanded ${...} is ignored)",
    )
    serve.add_argument(
        "--project-env",
        metavar="VARIABLE",
        help="bind the project folder this environment variable names, when set "
        "(kite setup claude uses CLAUDE_PROJECT_DIR)",
    )
    serve.add_argument(
        "--no-project",
        action="store_true",
        help="bind no project, for hosts that start servers outside any project; "
        "only preferences saved for every project apply",
    )
    serve.set_defaults(run=_mcp, parser=serve)

    setup = commands.add_parser(
        "setup",
        help="connect the coding agents on this computer to the shared memory",
        description="With no AGENT, connect every supported agent found on this computer: "
        + ", ".join(NAMES)
        + ".",
    )
    setup.add_argument("agents", nargs="*", metavar="AGENT", help="only these agents")
    setup.add_argument("--print", action="store_true", help="only print what would change")
    setup.add_argument(
        "--force",
        action="store_true",
        help="replace an existing kite_memory entry or an edited skill",
    )
    setup.set_defaults(run=_setup)

    handoff = commands.add_parser(
        "handoff", help="continue a conversation in Codex or Claude Code, with a receipt"
    )
    handoff.set_defaults(is_handoff=True)
    moves = handoff.add_subparsers(required=True, metavar="ACTION")
    home_option = argparse.ArgumentParser(add_help=False)
    home_option.add_argument(
        "--home", type=Path, help="KITE folder (default: $KITE_HOME or ~/.local/share/kite)"
    )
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
    handoffs.add_argument("--last", type=_positive, default=20, help="number of receipts")
    handoffs.add_argument("--json", action="store_true", help="print the receipts as JSON lines")
    handoffs.set_defaults(run=_handoff_receipts)
    return parser


def _positive(value: str) -> int:
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("must be 1 or more")
    return number


def _limit(value: str) -> int:
    number = _positive(value)
    if number > MAX_LIMIT:
        raise argparse.ArgumentTypeError(f"must be at most {MAX_LIMIT}")
    return number


def _text(value: str) -> str:
    return sys.stdin.read() if value == "-" else value


def _memory(args: argparse.Namespace) -> AgentMemory:
    return open_memory(
        PERSON,
        memory=args.memory,
        home=args.home,
        project=getattr(args, "project", None),
        interactive=_interactive(),
    )


def _interactive() -> bool:
    return all(stream is not None and stream.isatty() for stream in (sys.stdin, sys.stdout))


def _grants(args: argparse.Namespace) -> int:
    if args.change is None:
        entries = grants.list_grants(kite_home(args.home), datetime.now(timezone.utc), strict=True)
        if not entries:
            print("no live grants")
            return 0
        rows = [("ID", "AGENT", "CLASSES", "PROJECT", "EXPIRES")]
        for entry in entries:
            project = f"{printable(entry.project_name)} ({entry.project})"
            rows.append((entry.id, entry.agent, ", ".join(entry.classes), project, entry.expires))
        _print_table(rows)
        return 0
    if not _interactive():
        raise ConfigurationError("changing grants requires an interactive terminal")
    memory = _memory(args)
    if args.change == "add":
        entry = memory.add_grant(args.agent, args.classes)
        print(f"granted {entry.id} to {entry.agent} until {entry.expires}")
        return 0
    removed = memory.revoke_grants(args.id)
    if not removed and args.id is not None:
        raise ConfigurationError("no live grant with that id. Run kite grants")
    noun = "grant" if len(removed) == 1 else "grants"
    print(f"revoked {len(removed)} {noun}")
    return 0


def _list_secrets(memory: AgentMemory) -> int:
    file = MemoryFile(memory.path)
    names = memory.list_secrets()
    indexed = {(entry.name, entry.note) for entry, present in names if present}
    unindexed = [
        pair for pair in secret_names.placeholders(file.snapshot().notes) if pair not in indexed
    ]
    if not names and not unindexed:
        print("no secrets")
    for entry, present in names:
        print(entry.name if present else f"{entry.name} (placeholder missing)")
    for name, note_id in unindexed:
        print(f"{name} (unindexed placeholder {note_id})")
    return 0


def _secret(args: argparse.Namespace) -> int:
    if not _interactive():
        raise ConfigurationError("secret commands require an interactive terminal")
    memory = _memory(args)
    if args.action == "list":
        return _list_secrets(memory)
    name = args.name
    keychain.validate_name(name)
    if args.action == "remove":
        memory.remove_secret(name, confirm_missing=args.confirm_missing)
        print(f"removed local records for {name}" if args.confirm_missing else f"removed {name}")
        return 0
    entry = None
    if args.action == "show":
        entry = secret_names.find(secret_names.load(memory.home), memory.path, name)
    backend = secret_names.backend_for(memory.path, entry)
    if args.action == "show":
        print(backend.get(name))
        return 0
    try:
        with warnings.catch_warnings():
            # Refuse input if the terminal cannot suppress echo.
            warnings.simplefilter("error", getpass.GetPassWarning)
            value = getpass.getpass("Secret value: ")
    except (getpass.GetPassWarning, EOFError, KeyboardInterrupt, OSError):
        raise ConfigurationError("could not read the secret privately") from None
    note_id = memory.add_secret(name, value, args.note, backend)
    print(f"stored {name} in the system keychain. Placeholder {note_id}")
    return 0


def _remember(args: argparse.Namespace) -> int:
    note = NoteInput(
        text=_text(args.text),
        kind=args.kind,
        topics=args.topic,
        source=args.source,
        scope="everywhere" if args.everywhere else "project",
        speaker=args.speaker,
    )
    result = _memory(args).remember([note])
    if result["refused"]:
        refused = result["refused"][0]
        what = f"{FIELDS[refused['field']]} {REFUSED[refused['code']]}"
        print(f"refused: {what} ({refused['rule']})", file=sys.stderr)
        if "notice" in refused:
            print(refused["notice"], file=sys.stderr)
        return 1
    stored = result["stored"][0]
    print(f"{'already stored' if stored.get('existing') else 'stored'} {stored['id']}")
    if stored.get("similar"):
        print(f"similar to {', '.join(stored['similar'])}; forget them if this replaces them")
    return 0


def _recall(args: argparse.Namespace) -> int:
    found = _memory(args).recall(args.query, all_projects=args.all_projects, limit=args.limit)
    if args.json:
        _print_json(found)
        return 0
    if not found["notes"] and not found.get("omitted"):
        print("no matching notes")
    _print_notes(found)
    return 0


def _overview(args: argparse.Namespace) -> int:
    seen = _memory(args).overview()
    if args.json:
        _print_json(seen)
        return 0
    project = seen["project"]
    print(f"project: {project['name']} ({project['id']})" if project else "project: none")
    policy = seen["policy"]
    print(f"policy: {policy['profile']} {policy['version']}, {_errors(policy['errors'])}")
    if "notice" in policy:
        print(f"kite: {policy['notice']}", file=sys.stderr)
    if "totals" in seen:
        totals = seen["totals"]
        print(f"notes: {totals['shared']} shared, {totals['summarized']} held")
    if "review" in seen:
        print(f"due for review: {seen['review']['count']} (kite memory review lists them)")
    _print_notes(seen)
    return 0


def _forget(args: argparse.Namespace) -> int:
    result = _memory(args).forget(args.ids, reason=args.reason)
    for note_id in result["forgot"]:
        print(f"forgot {note_id}")
    for note_id in result["not_found"]:
        print(f"not found: {note_id}", file=sys.stderr)
    return 1 if result["not_found"] else 0


def _receipts(args: argparse.Namespace) -> int:
    path = MemoryFile(memory_location(args.memory, args.home)).receipts
    records, incomplete = receipts.read(path)
    damaged = sum(not receipts.well_formed(record) for record in records)
    records = [record for record in records if receipts.well_formed(record)]
    if damaged:
        print(
            f"kite: skipped {damaged} damaged receipts; kite memory check lists them",
            file=sys.stderr,
        )
    if args.project is not None:
        project = find_project(args.project)
        if project is None:
            raise ConfigurationError(f"{args.project} is not a project folder (or cannot be read)")
        records = [record for record in records if record.get("project") in project.ids]
    records = records[-args.last :]
    if incomplete:
        print(
            "kite: skipped the last line of the receipts, which is incomplete "
            "(a call may still be writing it)",
            file=sys.stderr,
        )
    if args.json:
        for record in records:
            print(json.dumps(record, separators=(",", ":")))
        return 0
    if not records:
        print("no receipts yet")
        return 0
    _print_table([("TIME", "AGENT", "CALL", "PROJECT", "RESULT"), *map(_receipt_row, records)])
    return 0


def _print_table(rows: Sequence[Sequence[str]]) -> None:
    widths = [max(map(len, column)) for column in zip(*rows)]
    for row in rows:
        print("  ".join(cell.ljust(width) for cell, width in zip(row, widths)).rstrip())


def _memory_check(args: argparse.Namespace) -> int:
    report = check_memory(args.memory, args.home)
    if args.json:
        _print_json(report)
        return 1 if report["problems"] else 0
    print(f"memory: {report['path']}")
    if not report.get("exists", True):
        print(
            f"memory file missing, snapshots: {report['snapshots']}"
            if report["snapshots"]
            else "no notes yet"
        )
    elif "projects" in report:
        print(
            f"{report['notes']} notes in {report['projects']} projects, "
            f"{report['tombstones']} forgotten, {_bytes(report['bytes'])}"
        )
    elif "bytes" in report:
        print(f"notes unknown, {_bytes(report['bytes'])}")
    if "bytes" in report:
        print(f"receipts: {_bytes(report['receipt_bytes'])}, snapshots: {report['snapshots']}")
    if report.get("snapshot_current") is False:
        print("no snapshot holds the current file yet; the next write keeps one")
    for problem in report["problems"]:
        print(f"problem: {problem}", file=sys.stderr)
    if "repair" in report:
        print(report["repair"], file=sys.stderr)
    if not report["problems"]:
        print("no problems found")
    return 1 if report["problems"] else 0


def _memory_export(args: argparse.Namespace) -> int:
    if args.jsonl:
        written = export_notes(args.path, args.memory, args.home)
        print(f"wrote {written['notes']} notes with their full text to {written['path']}")
        print("the file holds the text of every note; keep it as private as the memory itself")
    else:
        written = export_memory(args.path, args.memory, args.home)
        print(
            f"exported {written['notes']} notes and {written['tombstones']} forgotten notes "
            f"to {written['path']} ({_bytes(written['bytes'])})"
        )
        print(
            "the export holds the salt and the full text of every note; "
            "keep it as private as the memory itself"
        )
    if "warning" in written:
        print(f"kite: {written['warning']}", file=sys.stderr)
    return 0


def _memory_import(args: argparse.Namespace) -> int:
    result = import_memory(
        args.path,
        args.memory,
        args.home,
        replace=args.replace,
        accept_policy=args.accept_policy,
        warn=lambda text: print(f"kite: {text}", file=sys.stderr, flush=True),
    )
    if result.get("went_back"):
        print("went back to the memory that an import cut short was replacing")
    elif result["resumed"]:
        print("finished an import that was cut short, with the copy it kept then")
    if result.get("unchanged"):
        print(f"{result['path']} already holds this export, so nothing was replaced")
    else:
        print(
            f"imported {result['notes']} notes and {result['tombstones']} forgotten notes "
            f"into {result['path']}, exported {result['created']} by KITE {result['kite']}"
        )
    if "kept" in result:
        kept = result["kept"]
        print(f"kept the previous memory, with {kept['notes']} notes, at {kept['path']}")
        print(f"{_go_back(kept, result)}. The next forget or replace deletes this copy")
    if "earlier" in result:
        earlier = result["earlier"]
        print(
            f"an import kept an earlier memory, with {earlier['notes']} notes, at {earlier['path']}"
        )
        print(_go_back(earlier, result))
    if "damaged" in result:
        print(f"kept the previous damaged file at {result['damaged']}")
    print(f"merged the receipts with this memory's own: {result['receipts']} kept")
    if result["receipts_skipped"]:
        print(f"skipped {result['receipts_skipped']} lines of the export that are not receipts")
    return 0


def _go_back(kept: dict, result: dict) -> str:
    words = ["kite", "memory", "import", "--replace", kept["path"], "--memory", result["path"]]
    return f"to go back to it, run: {command_line(words)}"


def _memory_repair(args: argparse.Namespace) -> int:
    result = repair_memory(args.memory, args.home, drop_fingerprints=args.drop_fingerprints)
    failed = result["state"] in ("unrepaired", "import") or "not_dropped" in result
    if args.json:
        _print_json(result)
        return 1 if failed else 0
    print(f"memory: {result['path']}")
    if result.get("import_ended"):
        print("ended an import that was cut short; it kept nothing to go back to")
    if result["state"] == "import":
        print(f"kite: {result['problem']}", file=sys.stderr)
    elif result["state"] == "unrepaired":
        print(f"kite: {result['problem']}", file=sys.stderr)
        print(
            "kite: no snapshot passes the checks, so nothing was replaced. Restore the file "
            "from a backup, or from an export with kite memory import --replace",
            file=sys.stderr,
        )
    elif result["state"] == "restored":
        restored = result["restored"]
        print(f"found: {result['problem']}")
        print(
            f"restored {restored['notes']} notes from snapshot {restored['snapshot']}, "
            f"taken {restored['taken']}"
        )
        if "damaged" in result:
            damaged = result["damaged"]
            print(
                f"kept the damaged file, with {damaged['notes']} note entries, at {damaged['path']}"
            )
    elif result["state"] == "empty":
        print("no memory file yet; nothing to restore")
    elif "salt" in result:
        print(
            f"put back the salt kept as {result['salt']['restored']}, which matches the "
            "forgotten notes, so writes work again and their fingerprints are kept"
        )
        if "kept" in result["salt"]:
            print(f"kept the salt it replaced at {result['salt']['kept']}")
    else:
        print("the memory file is whole; nothing to restore")
    tidied = result["tidied"]
    if tidied["staging"]:
        print(f"removed {tidied['staging']} leftover staging copies")
    if tidied["rotation"]:
        print("finished an interrupted receipt rotation or merge")
    if tidied["private"]:
        print(f"made {tidied['private']} files and folders private again")
    if "not_dropped" in result:
        print(f"kite: {result['not_dropped']}", file=sys.stderr)
    elif result.get("dropped") or result.get("salt_removed"):
        print(
            f"dropped the fingerprints of {result['dropped']} forgotten notes, so writes work "
            "again. Agents can now write the text of those forgotten notes back; forget such "
            "a note again if it returns"
        )
    return 1 if failed else 0


WHY = {
    "old-todo": "todo older than 30 days",
    "similar": "nearly repeats {like}",
    "unused": "not recalled in 90 days",
}


def _memory_review(args: argparse.Namespace) -> int:
    memory = _memory(args)
    found = memory.review(all_projects=args.all_projects)
    if args.json:
        _print_json(found)
        return 0
    if not found["notes"]:
        print("nothing to review")
        return 0
    for note in found["notes"]:
        print(f"{WHY[note['why']].format(like=note.get('like', ''))}:")
        _print_note(note)
    local = found["forgettable"]
    elsewhere = len(found["notes"]) - len(local)
    flags = "".join(
        f" --{name} {shlex.quote(str(value))}"
        for name in ("memory", "home", "project")
        if (value := getattr(args, name))
    )
    print("\nto forget them:")
    for start in range(0, len(local), MAX_IDS):
        print(f"kite forget {' '.join(local[start : start + MAX_IDS])}{flags} --reason outdated")
    if elsewhere:
        print(f"{elsewhere} are in other projects; run kite memory review in those folders")
    return 0


def _memory_projects(args: argparse.Namespace) -> int:
    projects = _memory(args).projects()
    if args.json:
        _print_json(projects)
        return 0
    if not projects:
        print("no project notes yet")
        return 0
    rows = [("ID", "NAME", "NOTES", "NEWEST", "")]
    for project in projects:
        here = "this folder" if project["bound"] else ""
        rows.append(
            (
                project["id"],
                str(project.get("name") or "-"),
                str(project["notes"]),
                str(project["newest"])[:10],
                here,
            )
        )
    _print_table(rows)
    return 0


def _memory_move(args: argparse.Namespace) -> int:
    moved = _memory(args).move_project(args.id)
    print(
        f"moved {len(moved['moved'])} notes to {moved['project']['name']} ({moved['project']['id']})"
    )
    return 0


def _bytes(count: int) -> str:
    return f"{count / 1_048_576:.1f} MB" if count >= 1_048_576 else f"{count / 1024:.0f} KB"


DONE = {
    "share": "shared",
    "summary": "held",
    "store": "stored",
    "existing": "already stored",
}


def _receipt_row(record: dict) -> tuple[str, str, str, str, str]:
    """One receipt as a table row; keys an older receipt lacks count as absent."""
    actions = Counter(note.get("action", "") for note in record.get("notes", []))
    done = [f"{count} {DONE.get(action, action)}" for action, count in actions.items()]
    for key in ("withheld", "refused"):
        if record.get(key):
            done.append(f"{record[key]} {key}")
    if record.get("forgot"):
        done.append(f"{len(record['forgot'])} forgotten")
    if record.get("moved"):
        done.append(f"{len(record['moved'])} moved")
    if record.get("grant"):
        done.append(f"{record['grant']} ({record['how']}), {', '.join(record['classes'])}")
    if record.get("since"):
        done.append(f"use recorded since {record['since']}")
    call = str(record.get("op", ""))
    if record.get("crossing"):
        call += " (all projects)"
    return (
        str(record.get("at", "")),
        str(record.get("agent", "")),
        call,
        str(record.get("project") or "-"),
        ", ".join(done) or "nothing",
    )


def _policy_show(args: argparse.Namespace) -> int:
    policy, errors = load_policy(args.home)
    if errors:
        print(
            f"kite: {policy_path(args.home)} has {_errors(len(errors))}. Showing the default profile. "
            "Run kite policy check.",
            file=sys.stderr,
        )
    _print_json(policy.as_dict())
    return 0


def _policy_check(args: argparse.Namespace) -> int:
    path = policy_path(args.home)
    policy, errors = load_policy(args.home)
    for error in errors:
        # A policy key can contain a lone surrogate that UTF-8 cannot encode.
        print(str(error).encode("utf-8", "backslashreplace").decode("utf-8"))
    if errors:
        print(f"{path}: {_errors(len(errors))}", file=sys.stderr)
        return 1
    print(
        f"{path}: valid (extends {policy.profile}@{policy.version})"
        if path.exists()
        else f"{path}: using {policy.profile} {policy.version} (no policy file)"
    )
    if policy.declared_base == "kite-default@0.1":
        print(
            "Your kite-default@0.1 override no longer inherits kite.read.others-words, "
            "so agents read other people's words in full unless another rule limits access."
        )
    return 0


def _policy_explain(args: argparse.Namespace) -> int:
    agent = Caller.agent(args.agent)  # `user` is the person, never an agent: refused first
    policy, errors = load_policy(args.home)
    if errors:
        print("kite: policy.json has errors; explaining with the default profile", file=sys.stderr)
    found = recognize(_text(args.text), policy, mode="note")
    named = [
        f"{name} ({', '.join(found.matched[name])})" if found.matched.get(name) else name
        for name in sorted(found.classes)
    ]
    print(f"classes: {', '.join(named) or 'none'}")
    print(f"tier: {policy.tier_of(found.classes, 'same-project')}")
    for label, writer in (("written by an agent", agent), ("written by you", PERSON)):
        facts = _facts(found.classes, "same-project", writer)
        decision = policy.decide_write(facts, Request(writer.name))
        print(f"{label}: {decision.action} ({decision.rule})")
    other = Caller.agent("other" if agent.name != "other" else "writer")
    print(f"Simulating {agent.name!r} without grants.")
    for label, place in (
        ("in this project", "same-project"),
        ("from another project", "other-project"),
    ):
        request = Request(agent.name, crossing=place == "other-project")
        for note, writer in (("own note", agent), ("another agent's note", other)):
            decision = policy.decide_read(_facts(found.classes, place, writer), request)
            print(f"read {note} {label}: {decision.action} ({decision.rule})")
    return 0


def _facts(classes: frozenset[str], place: str, writer: Caller) -> NoteFacts:
    recorded = writer.writer
    return NoteFacts(
        classes=classes,
        place=place,
        by=recorded.by,
        speaker=recorded.speaker,
        origin=recorded.origin,
        trust=recorded.trust,
    )


def _policy_test(args: argparse.Namespace) -> int:
    try:
        scores = run_cases(cases_dir=args.cases)
    except (OSError, ValueError) as error:
        print(f"kite: cannot run the cases: {error}", file=sys.stderr)
        return 1
    print(scores.report())
    return 0 if scores.ok else 1


def _mcp(args: argparse.Namespace) -> int:
    if args.no_project and (args.project is not None or args.project_env):
        args.parser.error(
            "argument --no-project: not allowed with argument --project or --project-env"
        )
    memory = open_memory(
        Caller.agent(args.agent),
        memory=args.memory,
        home=args.home,
        project=args.project,
        project_env=args.project_env,
        no_project=args.no_project,
    )
    create_server(memory, read_only=args.read_only).run(transport="stdio")
    return 0


def _setup(args: argparse.Namespace) -> int:
    unknown = [name for name in args.agents if name not in NAMES]
    if unknown:
        print(
            f"kite setup: unknown agent {unknown[0]}; choose from {', '.join(NAMES)}",
            file=sys.stderr,
        )
        return 2
    return 0 if connect(args.agents, print_only=args.print, force=args.force) else 1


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
        _print_json(crossing)
    else:
        print("\n".join(describe(crossing)))
    return 0


def _handoff_to_codex(args: argparse.Namespace) -> int:
    if args.prepare:
        labels = _handoff_input()
        if not isinstance(labels, list) or not all(isinstance(v, str) for v in labels):
            raise HandoffError(INCOMPLETE)
        with AppServer(find_codex()) as server:
            _print_json(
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
        _print_json(result)
    else:
        print(f"Continued in Codex: {result['title'] or result['thread']}")
        if not result["opened"]:
            print(f"open it: {thread_url(result['thread'])}")
    _warn_unrecorded(result)
    return 0


def _warn_unrecorded(result: dict) -> None:
    # The import cannot be taken back, so it still succeeds; the missing receipt is named apart.
    if result.get("recorded") is False:
        print(f"kite: {NOT_RECORDED}", file=sys.stderr)


def _handoff_threads(args: argparse.Namespace) -> int:
    threads = codex_threads()
    if args.json:
        _print_json(threads)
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
            _print_json(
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
        _print_json(packet)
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
    _print_json(result)
    _warn_unrecorded(result)
    return 0


def _handoff_to_claude(args: argparse.Namespace) -> int:
    result = to_claude(args.thread, via=args.via, open_session=not args.no_open)
    if args.json:
        _print_json(result)
    elif result["opened"]:
        print(f"Opened in Claude Code: press Enter there to continue {result['title']}")
    else:
        print(result["url"])
    return 0


def _handoff_open(args: argparse.Namespace) -> int:
    result = open_in_codex(args.thread)
    if args.json:
        _print_json(result)
    return 0


def _handoff_receipts(args: argparse.Namespace) -> int:
    records, incomplete = receipts.read(receipts_path(args.home))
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
    _print_table(rows)
    return 0


def _print_json(value: object) -> None:
    print(json.dumps(value, ensure_ascii=False, indent=2))


def _errors(count: int) -> str:
    return f"{count} error" if count == 1 else f"{count} errors"


def _print_notes(result: dict) -> None:
    for note in result["notes"]:
        _print_note(note)
    if omitted := result.get("omitted"):
        print(f"omitted {omitted} due to the response size limit")


def _print_note(note: dict) -> None:
    where = f"  {note['project']}" if "project" in note else ""
    whose = "  someone else's words" if note.get("speaker") == "other" else ""
    head = f"{note['id']}  {note['kind']}  {note['at'][:10]}  by {note['by']}{where}{whose}"
    if note["action"] == "summary":
        print(f"{head}  held {', '.join(note['classes'])}".rstrip())
        return
    topics = f"  [{', '.join(note['topics'])}]" if note["topics"] else ""
    print(head + topics)
    print(f"    {note['text']}")
    if "source" in note:
        print(f"    source: {note['source']}")


if __name__ == "__main__":
    sys.exit(main())
