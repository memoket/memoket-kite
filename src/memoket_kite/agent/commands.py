"""Configure and run commands for shared agent memory."""

from __future__ import annotations

import argparse
import getpass
import json
import os
import sys
import warnings
from argparse import ArgumentParser
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

from memoket_kite._terminal import (
    error_count,
    input_text,
    positive,
    print_json,
    print_table,
)
from memoket_kite.agent import PERSON, AgentMemory, NoteInput, open_memory
from memoket_kite.agent.access import grants, keychain, secret_names
from memoket_kite.agent.attached import attachment_memory
from memoket_kite.agent.diagnostics import command_line
from memoket_kite.agent.hosts.project import find_project
from memoket_kite.agent.notes import (
    DEFAULT_LIMIT,
    FORGET_REASONS,
    MAX_IDS,
    MAX_LIMIT,
    NOTE_KINDS,
    NOTE_SPEAKERS,
)
from memoket_kite.agent.operations.health import check_memory
from memoket_kite.agent.operations.recovery import (
    export_memory,
    export_notes,
    import_memory,
    prune_fingerprints,
    repair_memory,
)
from memoket_kite.agent.storage import receipt_log, receipts
from memoket_kite.agent.storage.files import memory_location
from memoket_kite.agent.storage.notes.codebook import printable
from memoket_kite.agent.storage.store import MemoryFile, open_file
from memoket_kite.errors import ConfigurationError
from memoket_kite.governance.policy import kite_home

FIELDS = {
    "text": "the text",
    "source": "the source",
    "topics": "a topic",
    "sensitive": "the list of sensitive classes",
    "kind": "the kind",
    "scope": "the scope",
    "speaker": "the speaker",
    "replaces": "replaces",
    "supersedes": "the list of earlier notes",
    "valid_until": "the end date (YYYY-MM-DD)",
    "note": "the note",
}
REFUSED = {
    "not_found": "contains an id that was not found",
    "read_only": "contains a read-only note id from attached memory",
    "invalid": "is empty, too long or not allowed here",
    "secret": "holds a secret",
    "never": "holds a class the policy never stores",
    "forgotten": "repeats a forgotten note",
    "policy": "is refused by a policy rule",
}


def configure_memory(commands: argparse._SubParsersAction, files: ArgumentParser) -> None:
    """Register note, access and maintenance commands."""
    location = ArgumentParser(add_help=False, parents=[files])
    location.add_argument(
        "--project", type=Path, help="project folder (default: current directory)"
    )
    _configure_notes(commands, location)
    _configure_grants(commands, files)
    _configure_secrets(commands, location)
    _configure_receipts(commands, files)
    _configure_maintenance(commands, files, location)


def _configure_notes(commands: argparse._SubParsersAction, location: ArgumentParser) -> None:
    remember = commands.add_parser("remember", parents=[location], help="store a note")
    remember.add_argument("text", help="the note, or - to read it from standard input")
    remember.add_argument("--kind", choices=NOTE_KINDS, default="fact")
    remember.add_argument(
        "--topic", action="append", default=[], help="topic label (repeat for more topics)"
    )
    remember.add_argument(
        "--sensitive",
        action="append",
        default=[],
        metavar="CLASS",
        help="mark a sensitive class (repeat for up to eight classes)",
    )
    remember.add_argument("--source", help="a quote, file:path or commit the note comes from")
    remember.add_argument(
        "--supersedes",
        action="append",
        default=[],
        metavar="ID",
        help="keep this earlier note in history (repeat for more notes)",
    )
    remember.add_argument(
        "--valid-until", metavar="YYYY-MM-DD", help="last day to show this note, in UTC"
    )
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

    history = commands.add_parser(
        "history", parents=[location], help="show the history of a decision, oldest first"
    )
    history.add_argument("id", metavar="ID", help="any note in the chain")
    history.add_argument("--all-projects", action="store_true", help="include other projects")
    history.add_argument("--json", action="store_true", help="print the JSON agents receive")
    history.set_defaults(run=_history)

    forget = commands.add_parser("forget", parents=[location], help="forget notes by id")
    forget.add_argument("ids", nargs="+", metavar="ID")
    forget.add_argument("--reason", choices=FORGET_REASONS, default="unspecified")
    forget.add_argument("--chain", action="store_true", help="forget each note's entire history")
    forget.add_argument(
        "--private",
        type=Path,
        metavar="PATH",
        help="forget private entries by session id for this codebook",
    )
    forget.set_defaults(run=_forget)

    overview = commands.add_parser(
        "overview", parents=[location], help="show recent notes, totals and policy status"
    )
    overview.add_argument("--json", action="store_true", help="print the result as JSON")
    overview.set_defaults(run=_overview)


def _configure_grants(commands: argparse._SubParsersAction, files: ArgumentParser) -> None:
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


def _configure_secrets(commands: argparse._SubParsersAction, location: ArgumentParser) -> None:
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


def _configure_receipts(commands: argparse._SubParsersAction, files: ArgumentParser) -> None:
    shown = commands.add_parser(
        "receipts", parents=[files], help="show a record of recent memory calls"
    )
    shown.add_argument("--project", type=Path, help="only this project folder's receipts")
    shown.add_argument("--last", type=positive, default=20, help="number of receipts (default 20)")
    shown.add_argument("--json", action="store_true", help="print the receipts as JSON lines")
    shown.set_defaults(run=_receipts)


def _configure_maintenance(
    commands: argparse._SubParsersAction,
    files: ArgumentParser,
    location: ArgumentParser,
) -> None:
    kept = commands.add_parser(
        "memory", help="attach, check, repair, back up, review or tidy shared memory"
    )
    upkeep = kept.add_subparsers(required=True, metavar="ACTION")
    health = upkeep.add_parser(
        "check", parents=[files], help="check memory and logs, and list expired and unused notes"
    )
    health.add_argument("--json", action="store_true", help="print the report as JSON")
    health.set_defaults(run=_memory_check)
    extend = upkeep.add_parser("extend", parents=[location], help="extend the end date of a note")
    extend.add_argument("id", metavar="ID")
    extend.add_argument(
        "--valid-until", required=True, metavar="YYYY-MM-DD", help="last valid day in UTC"
    )
    extend.set_defaults(run=_memory_extend)
    prune = upkeep.add_parser(
        "prune", parents=[files], help="prune eligible fingerprints and keep exact matches blocked"
    )
    prune.add_argument(
        "--every-days",
        type=positive,
        metavar="N",
        help="run only if due, for example with a daily scheduler and --every-days 30",
    )
    prune.add_argument("--json", action="store_true", help="print the result as JSON")
    prune.set_defaults(run=_memory_prune)
    repair = upkeep.add_parser(
        "repair",
        parents=[files],
        help="restore a damaged memory file from its newest good snapshot",
        description="Restore a damaged or missing memory file from its newest snapshot that "
        "loads, keeping the damaged file beside it. Also remove leftover staging copies, finish "
        "an interrupted receipt rotation or merge, make the files private again and prune "
        "eligible fingerprints. For an interrupted import, print the commands that finish "
        "or undo it.",
    )
    repair.add_argument(
        "--drop-fingerprints",
        action="store_true",
        help="when forgotten notes stop every write, as after the salt was lost, remove their "
        "fingerprints; agents can then write those forgotten texts again",
    )
    repair.add_argument("--json", action="store_true", help="print the result as JSON")
    repair.set_defaults(run=_memory_repair)
    _configure_archives(upkeep, files)
    _configure_attachments(upkeep, files, location)
    _configure_projects(upkeep, location)


def _configure_archives(upkeep: argparse._SubParsersAction, files: ArgumentParser) -> None:
    export = upkeep.add_parser(
        "export",
        parents=[files],
        help="write a private archive or export full notes as JSON lines",
        description="Back up notes, receipts and a checksum manifest in a private .tar.gz "
        "archive with salt and policy files when present. JSON lines include held text "
        "without read screening. PATH must not exist yet.",
    )
    export.add_argument("path", type=Path, metavar="PATH", help="the file to write")
    export.add_argument(
        "--jsonl",
        action="store_true",
        help="write full note text, including held notes, as JSON lines without receipts",
    )
    export.set_defaults(run=_memory_export)
    imported = upkeep.add_parser(
        "import",
        parents=[files],
        help="install an archive written by kite memory export",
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
        help="accept a policy mismatch only. All local write checks still apply",
    )
    imported.set_defaults(run=_memory_import)


def _configure_attachments(
    upkeep: argparse._SubParsersAction, files: ArgumentParser, location: ArgumentParser
) -> None:
    attach = upkeep.add_parser(
        "attach", parents=[files], help="attach memory for project reads and conversation writes"
    )
    attach.add_argument("path", type=Path, metavar="PATH")
    attach.add_argument("--name")
    attach.add_argument("--project", type=Path, metavar="DIR")
    attach.set_defaults(run=_memory_attach)
    detach = upkeep.add_parser("detach", parents=[files], help="detach memory by name")
    detach.add_argument("name", metavar="NAME")
    detach.set_defaults(run=_memory_detach)
    attached = upkeep.add_parser("attached", parents=[files], help="list attached memory")
    attached.set_defaults(run=_memory_attached)
    private = upkeep.add_parser(
        "private",
        parents=[location],
        help="show private entries for a codebook, including retained metadata",
    )
    private.add_argument("path", type=Path, metavar="PATH")
    private.set_defaults(run=_memory_private)


def _configure_projects(upkeep: argparse._SubParsersAction, location: ArgumentParser) -> None:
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


def _limit(value: str) -> int:
    number = positive(value)
    if number > MAX_LIMIT:
        raise argparse.ArgumentTypeError(f"must be at most {MAX_LIMIT}")
    return number


def _memory(args: argparse.Namespace, *, private: Path | None = None) -> AgentMemory:
    memory = args.memory
    interactive = _interactive()
    if interactive and private is not None and memory is None and not os.environ.get("KITE_MEMORY"):
        memory = attachment_memory(private, kite_home(args.home).absolute())
    return open_memory(
        PERSON,
        memory=memory,
        home=args.home,
        project=getattr(args, "project", None),
        interactive=interactive,
    )


def _interactive() -> bool:
    return all(stream is not None and stream.isatty() for stream in (sys.stdin, sys.stdout))


def _attachment_count(item: dict) -> str:
    count = item["notes"]
    return f"{item['name']}: {count} note{'s' if count != 1 else ''}"


def _preview_attachment(info: dict) -> None:
    print(
        f"{_attachment_count(info)}, {info['shared']} shared, "
        f"{info['summarized']} held, {info['withheld']} withheld"
    )
    print(
        "held by class: " + (", ".join(f"{key} {n}" for key, n in info["held"].items()) or "none")
    )
    for grant in info["grants"]:
        print(
            f"grant {grant.id}: {grant.agent} can read {', '.join(grant.classes)} until {grant.expires}"
        )
    print("Attach and let project agents append conversations? [y/N] ", end="", flush=True)
    if sys.stdin.readline().strip().lower() not in ("y", "yes"):
        raise ConfigurationError("Attachment cancelled.")


def _memory_attach(args: argparse.Namespace) -> int:
    name = _memory(args).attach(args.path, args.name, _preview_attachment)
    print(f"attached {name}")
    return 0


def _memory_detach(args: argparse.Namespace) -> int:
    _memory(args).detach(args.name)
    print(f"detached {args.name}")
    return 0


def _memory_attached(args: argparse.Namespace) -> int:
    rows = [("NAME", "PROJECT", "NOTES", "STATUS", "PATH")]
    for item in _memory(args).list_attached():
        rows.append(
            (
                item["name"],
                printable(item["project"]),
                str(item["notes"]),
                item["status"],
                printable(str(item["path"])),
            )
        )
        if item.get("detail"):
            print(f"{item['name']}: {printable(item['detail'])}", file=sys.stderr)
    print_table(rows)
    return 0


def _memory_private(args: argparse.Namespace) -> int:
    sentences = _memory(args, private=args.path).private_sentences(args.path)
    if not sentences:
        print("no private entries")
        return 0
    rows = [("SESSION", "LINE", "PLACEHOLDER", "ENTRY")]
    for item in sentences:
        rows.append(
            (
                printable(item.session_id),
                printable(item.line_id),
                printable(item.placeholder),
                printable(item.original),
            )
        )
    print_table(rows)
    return 0


def _grants(args: argparse.Namespace) -> int:
    if args.change is None:
        entries = grants.list_grants(
            open_file(args.memory, args.home), datetime.now(timezone.utc), strict=True
        )
        if not entries:
            print("no live grants")
            return 0
        rows = [("ID", "AGENT", "CLASSES", "PROJECT", "EXPIRES")]
        for entry in entries:
            project = f"{printable(entry.project_name)} ({entry.project})"
            rows.append((entry.id, entry.agent, ", ".join(entry.classes), project, entry.expires))
        print_table(rows)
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
    if args.action == "show":
        print(secret_names.show(open_file(memory.path, memory.home), name))
        return 0
    backend = secret_names.backend_for(memory.path, None)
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
        text=input_text(args.text),
        kind=args.kind,
        topics=args.topic,
        sensitive=args.sensitive,
        source=args.source,
        scope="everywhere" if args.everywhere else "project",
        speaker=args.speaker,
        supersedes=args.supersedes,
        valid_until=args.valid_until,
    )
    result = _memory(args).remember([note])
    if result["refused"]:
        refused = result["refused"][0]
        what = f"{FIELDS[refused['field']]} {REFUSED[refused['code']]}"
        print(f"refused: {what} ({refused['rule']})", file=sys.stderr)
        if "notice" in refused:
            print(refused["notice"], file=sys.stderr)
    for note_id in result["not_found"]:
        print(f"not found: {note_id}", file=sys.stderr)
    if result["refused"] or result["not_found"]:
        return 1
    stored = result["stored"][0]
    print(f"{'already stored' if stored.get('existing') else 'stored'} {stored['id']}")
    for note_id in result.get("superseded", []):
        print(f"superseded {note_id}")
    if stored.get("similar"):
        print(f"similar to {', '.join(stored['similar'])}")
    return 0


def _recall(args: argparse.Namespace) -> int:
    found = _memory(args).recall(args.query, all_projects=args.all_projects, limit=args.limit)
    if args.json:
        print_json(found)
        return 0
    if not found["notes"] and not found.get("omitted"):
        print("no matching notes")
    if found.get("expired"):
        print(f"expired: {found['expired']}")
    if found.get("held_matches"):
        print(f"held matches: {found['held_matches']}")
    _print_notes(found)
    return 0


def _history(args: argparse.Namespace) -> int:
    found = _memory(args).history(args.id, all_projects=args.all_projects)
    missing = not found["notes"] and not found.get("omitted")
    if args.json:
        print_json(found)
    elif missing:
        print(f"not found: {args.id}", file=sys.stderr)
    else:
        _print_notes(found)
    return 1 if missing else 0


def _overview(args: argparse.Namespace) -> int:
    seen = _memory(args).overview()
    if args.json:
        print_json(seen)
        return 0
    project = seen["project"]
    print(f"project: {project['name']} ({project['id']})" if project else "project: none")
    policy = seen["policy"]
    print(f"policy: {policy['profile']} {policy['version']}, {error_count(policy['errors'])}")
    if "notice" in policy:
        print(f"kite: {policy['notice']}", file=sys.stderr)
    if "totals" in seen:
        totals = seen["totals"]
        print(f"notes: {totals['shared']} shared, {totals['summarized']} held")
        if totals.get("expired"):
            print(f"expired: {totals['expired']}")
    if sources := seen.get("attached"):
        if sources["status"] != "ok":
            print(f"attached memory: {sources['status']}")
        for source in sources.get("attached", []):
            print(f"{_attachment_count(source)} ({source['status']})")
    if "review" in seen:
        print(f"due for review: {seen['review']['count']} (kite memory review lists them)")
    _print_notes(seen)
    return 0


def _forget(args: argparse.Namespace) -> int:
    if args.private:
        if args.chain:
            raise ConfigurationError("--chain applies only to notes")
        count = _memory(args, private=args.private).forget_private(
            args.private, args.ids, reason=args.reason
        )
        print(f"forgot {count} private {'entry' if count == 1 else 'entries'}")
        return 0 if count else 1
    result = _memory(args).forget(args.ids, reason=args.reason, chain=args.chain)
    for note_id in result["forgot"]:
        print(f"forgot {note_id}")
    for note_id in result["not_found"]:
        print(f"not found: {note_id}", file=sys.stderr)
    if result.get("read_only"):
        print(result["guidance"], file=sys.stderr)
        return 1
    return 1 if result["not_found"] else 0


def _receipts(args: argparse.Namespace) -> int:
    path = MemoryFile(memory_location(args.memory, args.home)).sidecar.receipts
    rows, incomplete = receipt_log.read(path, strict=True)
    records = [row for row in rows if receipts.well_formed(row)]
    damaged = len(rows) - len(records)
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
    print_table([("TIME", "AGENT", "CALL", "PROJECT", "RESULT"), *map(_receipt_row, records)])
    return 0


def _memory_check(args: argparse.Namespace) -> int:
    report = check_memory(args.memory, args.home)
    if args.json:
        print_json(report)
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
        print("no snapshot holds the current file yet. Repair or the next write will retry.")
    for reason in ("expired", "unused"):
        for note_id in report.get(reason, []):
            print(f"{reason}: {note_id}")
    for problem in report["problems"]:
        print(f"problem: {problem}", file=sys.stderr)
    if "repair" in report:
        print(report["repair"], file=sys.stderr)
    if not report["problems"]:
        print("no problems found")
    return 1 if report["problems"] else 0


def _memory_extend(args: argparse.Namespace) -> int:
    result = _memory(args).extend(args.id, args.valid_until)
    print(f"extended {args.id} through {result['valid_until']} UTC")
    return 0


def _memory_prune(args: argparse.Namespace) -> int:
    result = prune_fingerprints(args.memory, args.home, every_days=args.every_days)
    if args.json:
        print_json(result)
    elif result["skipped"]:
        print("pruning is not due yet")
    else:
        _print_pruning(result)
    return 0


def _print_pruning(result: dict) -> None:
    print(f"pruned fingerprints for {result['pruned']} tombstones, deferred {result['deferred']}")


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
        print(f"{_go_back(kept, result, args.home)}. The next forget or replace deletes this copy")
    if "earlier" in result:
        earlier = result["earlier"]
        print(
            f"an import kept an earlier memory, with {earlier['notes']} notes, at {earlier['path']}"
        )
        print(_go_back(earlier, result, args.home))
    if "damaged" in result:
        print(f"kept the previous damaged file at {result['damaged']}")
    print(f"merged the receipts with this memory's own: {result['receipts']} kept")
    if result["receipts_skipped"]:
        print(f"skipped {result['receipts_skipped']} lines of the export that are not receipts")
    return 0


def _go_back(kept: dict, result: dict, home: Path | None) -> str:
    words = ["kite", "memory", "import", "--replace", kept["path"], "--memory", result["path"]]
    words += ["--home", str(kite_home(home).absolute())]
    return f"to go back to it, run: {command_line(words)}"


def _memory_repair(args: argparse.Namespace) -> int:
    result = repair_memory(args.memory, args.home, drop_fingerprints=args.drop_fingerprints)
    failed = result["state"] in ("unrepaired", "import", "migration") or "not_dropped" in result
    if args.json:
        print_json(result)
        return 1 if failed else 0
    print(f"memory: {result['path']}")
    if result.get("import_ended"):
        print("ended an import that was cut short; it kept nothing to go back to")
    if result["state"] in ("import", "migration"):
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
        content = (
            ", ".join(result["tables"]) if "tables" in result else f"{restored['notes']} notes"
        )
        print(f"restored {content} from snapshot {restored['snapshot']}, taken {restored['taken']}")
        if "damaged" in result:
            damaged = result["damaged"]
            count = damaged["notes"]
            detail = f", with {count} note entries," if count is not None else ""
            print(f"kept the damaged file{detail} at {damaged['path']}")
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
    if result.get("erased"):
        print("erased the text of forgotten notes that another program had kept in the file")
    if "pruned" in result:
        _print_pruning(result)
    if count := result.get("removed_secrets"):
        print(f"cleared {count} pending keychain item(s)")
    tidied = result["tidied"]
    if tidied["staging"]:
        print(f"removed {tidied['staging']} leftover staging copies")
    if tidied.get("linked"):
        print(f"removed {tidied['linked']} snapshot names that were links KITE did not make")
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
    "unused": "no recent recall, history or query returned this note",
}


def _memory_review(args: argparse.Namespace) -> int:
    memory = _memory(args)
    found = memory.review(all_projects=args.all_projects)
    if args.json:
        print_json(found)
        return 0
    if not found["notes"]:
        print("nothing to review")
        return 0
    for note in found["notes"]:
        print(f"{WHY[note['why']].format(like=note.get('like', ''))}:")
        _print_note(note)
    local = found["forgettable"]
    elsewhere = len(found["notes"]) - len(local)
    flags = [
        word
        for name in ("memory", "home", "project")
        if (value := getattr(args, name))
        for word in (f"--{name}", str(value))
    ]
    print("\nto forget them:")
    for start in range(0, len(local), MAX_IDS):
        ids = local[start : start + MAX_IDS]
        print(command_line(["kite", "forget", *ids, *flags, "--reason", "outdated"]))
    if elsewhere:
        print(f"{elsewhere} are in other projects; run kite memory review in those folders")
    return 0


def _memory_projects(args: argparse.Namespace) -> int:
    projects = _memory(args).projects()
    if args.json:
        print_json(projects)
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
    print_table(rows)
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
    for key in ("withheld", "refused", "expired", "stopped"):
        if record.get(key):
            done.append(f"{record[key]} {key}")
    if count := record.get("private_sentences"):
        done.append(f"{count} private {'entry' if count == 1 else 'entries'}")
    if record["op"] == "prune":
        done.extend(f"{record.get(key, 0)} {key}" for key in ("pruned", "deferred"))
    for key in ("forgot", "moved", "superseded", "merged", "withdrawn", "extended"):
        if record.get(key):
            done.append(f"{len(record[key])} {'forgotten' if key == 'forgot' else key}")
    if receipts.is_aggregate_query(record):
        done.append("aggregate query")
    if record.get("attached"):
        done.append(record["attached"])
    if record.get("grant"):
        done.append(f"{record['grant']} ({record['how']}), {', '.join(record['classes'])}")
    if record.get("since"):
        done.append(f"use recorded since {record['since']}")
    call = record["op"]
    if record.get("crossing"):
        call += " (all projects)"
    return (
        record["at"],
        str(record.get("agent", "")),
        call,
        str(record.get("project") or "-"),
        ", ".join(done) or "nothing",
    )


def _print_notes(result: dict) -> None:
    for note in result["notes"]:
        _print_note(note)
    if omitted := result.get("omitted"):
        print(f"omitted {omitted} due to the response size limit")


def _print_note(note: dict) -> None:
    where = f"  {note['project']}" if "project" in note else ""
    whose = "  someone else's words" if note.get("speaker") == "other" else ""
    head = f"{note['id']}  {note['kind']}  {note['at'][:10]}  by {note['by']}{where}{whose}"
    if note.get("valid_until"):
        head += f"  valid through {note['valid_until']} UTC"
    if note.get("superseded_by"):
        head += (
            f"  superseded by {note['superseded_by']} "
            f"({note['superseded_by_agent']} at {note['superseded_at']})"
        )
    if note["action"] == "summary":
        print(f"{head}  held {', '.join(note['classes'])}".rstrip())
        return
    topics = f"  [{', '.join(note['topics'])}]" if note["topics"] else ""
    print(head + topics)
    print(f"    {note['text']}")
    if "source" in note:
        print(f"    source: {note['source']}")
    for source in note.get("sources", []):
        if source["by"] == note["by"]:
            if note.get("truncated") and source.get("source"):
                print(f"    source: {source['source']}")
            continue
        detail = f"  source: {source['source']}" if source.get("source") else ""
        print(f"    also by {source['by']} at {source['at']}{detail}")
    if note.get("truncated"):
        print("    some sources omitted")
