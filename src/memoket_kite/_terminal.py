"""Shared command line arguments and output."""

from __future__ import annotations

import argparse
import io
import json
import sys
from collections.abc import Sequence
from pathlib import Path

from memoket_kite import _platform


def positive(value: str) -> int:
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("must be 1 or more")
    return number


def print_table(rows: Sequence[Sequence[str]]) -> None:
    widths = [max(map(len, column)) for column in zip(*rows)]
    for row in rows:
        print("  ".join(cell.ljust(width) for cell, width in zip(row, widths)).rstrip())


def print_json(value: object) -> None:
    print(json.dumps(value, ensure_ascii=False, indent=2))


def add_home(
    parser: argparse.ArgumentParser,
    *,
    help: str | None = "KITE folder (default: $KITE_HOME or ~/.local/share/kite)",
) -> None:
    parser.add_argument("--home", type=Path, help=help)


def utf8_streams() -> None:
    """Use UTF-8 for redirected Windows streams."""
    if not _platform.windows():
        return
    for name, errors in (("stdin", "strict"), ("stdout", "replace"), ("stderr", "replace")):
        stream = getattr(sys, name, None)
        if not isinstance(stream, io.TextIOWrapper):
            continue
        try:
            if stream.isatty():
                continue
            stream.reconfigure(encoding="utf-8", errors=errors)
        except (OSError, ValueError):
            continue


def input_text(value: str) -> str:
    return sys.stdin.read() if value == "-" else value


def error_count(count: int) -> str:
    return f"{count} error" if count == 1 else f"{count} errors"
