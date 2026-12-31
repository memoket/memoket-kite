"""Read and manage shared agent memory from a terminal."""

from __future__ import annotations

import argparse
import sys
from collections.abc import Sequence
from contextlib import suppress
from pathlib import Path

from memoket_kite._terminal import (
    add_home,
    error_count,
    input_text,
    print_json,
    utf8_streams,
)
from memoket_kite.agent import PERSON, Caller, muse, open_memory
from memoket_kite.agent.commands import configure_memory
from memoket_kite.agent.hosts.agents import connect, print_grok_bot_connector
from memoket_kite.agent.hosts.catalog import NAMES
from memoket_kite.agent.mcp import create_server
from memoket_kite.agent.storage.store import open_file
from memoket_kite.errors import ConfigurationError, KiteError, StorageError
from memoket_kite.governance import NoteFacts, Request, load_policy, recognize
from memoket_kite.governance.conformance import run_cases
from memoket_kite.governance.policy import policy_path
from memoket_kite.governance.secrets import note_secret_spans
from memoket_kite.handoff import HandoffError
from memoket_kite.handoff.commands import configure_handoff
from memoket_kite.handoff.server import KITE_FOLDER, NO_ANSWER


def main(argv: Sequence[str] | None = None) -> int:
    """Run a kite command and return its exit status."""
    utf8_streams()
    args = _parser().parse_args(argv)
    try:
        _refresh_muse(args)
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


def _refresh_muse(args: argparse.Namespace) -> None:
    """Update Muse's file, except for a preview or --off. The command reports any bad path itself."""
    if muse.on_mac() and not (getattr(args, "print", False) or getattr(args, "off", False)):
        with suppress(KiteError, OSError, RuntimeError, ValueError):
            muse.refresh(open_file(getattr(args, "memory", None), getattr(args, "home", None)))


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="kite", description="Save and recall local notes shared by your coding agents."
    )
    commands = parser.add_subparsers(required=True, metavar="COMMAND")
    files = argparse.ArgumentParser(add_help=False)
    files.add_argument(
        "--memory",
        type=Path,
        help="shared memory database or legacy XML file (default: $KITE_MEMORY or $KITE_HOME/memory/agents.sqlite3)",
    )
    add_home(files)
    configure_memory(commands, files)

    policy = commands.add_parser("policy", help="show, check, explain or test the policy")
    actions = policy.add_subparsers(required=True, metavar="ACTION")
    show = actions.add_parser("show", help="print the merged policy")
    add_home(show, help=None)
    show.set_defaults(run=_policy_show)
    check = actions.add_parser("check", help="list the errors in policy.json")
    add_home(check, help=None)
    check.set_defaults(run=_policy_check)
    explain = actions.add_parser("explain", help="show which classes and rules apply to a note")
    explain.add_argument("text", help="the text, or - to read it from standard input")
    explain.add_argument("--agent", default="agent", help="agent name to use when evaluating rules")
    add_home(explain, help=None)
    explain.set_defaults(run=_policy_explain)
    test = actions.add_parser("test", help="test the policy engine against the shipped profile")
    test.add_argument("--cases", type=Path, help="a folder of case files (default: packaged)")
    test.set_defaults(run=_policy_test)

    serve = commands.add_parser("mcp", parents=[files], help="serve the memory over MCP")
    serve.add_argument("--agent", required=True, help="the agent this server runs for")
    serve.add_argument(
        "--read-only",
        action="store_true",
        help="offer overview, recall, query, history and access requests for this session",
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
        + ". Two apps are set up on their own. For Muse for Mac, which reads a file, run "
        "kite setup muse --share PATH. For Grok Bot, kite setup grok-bot prints a message "
        "to paste into its chat.",
    )
    setup.add_argument("agents", nargs="*", metavar="AGENT", help="only these agents")
    setup.add_argument("--print", action="store_true", help="only print what would change")
    setup.add_argument(
        "--force",
        action="store_true",
        help="replace an existing kite_memory entry or an edited skill",
    )
    # Kept as text: Path("") reads as ".", which would share the current folder.
    sharing = setup.add_mutually_exclusive_group()
    sharing.add_argument(
        "--share",
        metavar="PATH",
        help="with muse, keep a file of this project's shareable notes for Muse for Mac",
    )
    sharing.add_argument("--off", action="store_true", help="with muse, remove that file")
    setup.set_defaults(run=_setup, parser=setup)

    handoff = commands.add_parser(
        "handoff", help="continue a conversation in Codex or Claude Code, with a receipt"
    )
    configure_handoff(handoff)
    return parser


def _policy_show(args: argparse.Namespace) -> int:
    policy, errors = load_policy(args.home)
    if errors:
        print(
            f"kite: {policy_path(args.home)} has {error_count(len(errors))}. Showing the default profile. "
            "Run kite policy check.",
            file=sys.stderr,
        )
    print_json(policy.as_dict())
    return 0


def _policy_check(args: argparse.Namespace) -> int:
    path = policy_path(args.home)
    policy, errors = load_policy(args.home)
    for error in errors:
        # A policy key can contain a lone surrogate that UTF-8 cannot encode.
        print(str(error).encode("utf-8", "backslashreplace").decode("utf-8"))
    if errors:
        print(f"{path}: {error_count(len(errors))}", file=sys.stderr)
        return 1
    print(
        f"{path}: valid (extends {policy.profile}@{policy.version})"
        if path.exists()
        else f"{path}: using {policy.profile} {policy.version} (no policy file)"
    )
    if policy.declared_base == "kite-default@0.1":
        print(
            "With your kite-default@0.1 override, agents can read quotes marked "
            "speaker: other in full unless a rule limits access."
        )
    return 0


def _policy_explain(args: argparse.Namespace) -> int:
    agent = Caller.agent(args.agent)  # `user` is the person, never an agent: refused first
    policy, errors = load_policy(args.home)
    if errors:
        print("kite: policy.json has errors; explaining with the default profile", file=sys.stderr)
    text = input_text(args.text)
    found = recognize(text, policy, mode="note")
    reasons = dict(found.matched)
    if "secret" in found.classes:
        reasons["secret"] = tuple(sorted({kind for _, _, kind in note_secret_spans(text)}))
    named = []
    for name in sorted(found.classes):
        terms = reasons.get(name)
        detail = f"{name} ({', '.join(terms)})" if terms else name
        if signals := found.signals.get(name):
            detail += f" [{', '.join(signals)}]"
        named.append(detail)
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
    if "muse" in args.agents or args.share is not None or args.off:
        if args.agents != ["muse"]:
            args.parser.error(
                "set up muse on its own: kite setup muse --share PATH, or --off to stop"
            )
        muse.setup(args.share, off=args.off, print_only=args.print)
        return 0
    if "grok-bot" in args.agents:
        if args.agents != ["grok-bot"]:
            args.parser.error("set up grok-bot on its own: kite setup grok-bot")
        print_grok_bot_connector()
        return 0
    unknown = [name for name in args.agents if name not in NAMES]
    if unknown:
        print(
            f"kite setup: unknown agent {unknown[0]}; choose from {', '.join(NAMES)}"
            "; for Muse for Mac, run kite setup muse; for Grok Bot, run kite setup grok-bot",
            file=sys.stderr,
        )
        return 2
    return 0 if connect(args.agents, print_only=args.print, force=args.force) else 1


if __name__ == "__main__":
    sys.exit(main())
