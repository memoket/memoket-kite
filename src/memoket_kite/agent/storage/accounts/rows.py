"""Decode local grants and secret names from SQLite rows and legacy indexes."""

from __future__ import annotations

import json
import re
import sqlite3
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path

from memoket_kite.agent.storage import DamagedMemory, database, receipts
from memoket_kite.agent.storage.notes.records import NAME, Note
from memoket_kite.agent.storage.receipts import Receipt, valid_grant
from memoket_kite.errors import ConfigurationError, StorageError

INDEX_LIMIT = 4 << 20


class DamagedAccess(DamagedMemory):
    """Invalid access rows in a readable database."""


class MigrationError(StorageError):
    """A legacy index cannot be applied to this memory."""


_FORMAT = "%Y-%m-%dT%H:%M:%SZ"
LIFETIME = timedelta(days=182)
_FIELDS = {"id", "agent", "classes", "project", "projectName", "granted", "expires", "how"}


@dataclass(frozen=True)
class Grant:
    id: str
    agent: str
    classes: tuple[str, ...]
    project: str
    project_name: str
    granted: str
    expires: str
    how: str

    def receipt(self, op: str) -> Receipt:
        return Receipt(
            op,
            self.agent,
            self.project,
            classes=self.classes,
            how="cli" if op == "revoke" else self.how,
            grant=self.id,
        )

    def as_dict(self) -> dict:
        return {
            "id": self.id,
            "agent": self.agent,
            "classes": list(self.classes),
            "project": self.project,
            "projectName": self.project_name,
            "granted": self.granted,
            "expires": self.expires,
            "how": self.how,
        }


def parse_time(value: str) -> datetime:
    # strptime accepts missing zeroes, but grant dates must sort chronologically as text.
    parsed = datetime.strptime(value, _FORMAT)
    if parsed.strftime(_FORMAT) != value:
        raise ValueError
    return parsed


def decode_grants(rows: list[dict]) -> list[Grant]:
    """Reject the entire index if any entry is invalid or ambiguous."""
    found = {}
    for row in rows:
        if (
            row.keys() != _FIELDS
            or not valid_grant(row["agent"], row["project"], row["classes"], row["id"])
            or row["id"] in found
            or not re.fullmatch(r"[0-9a-f]{12}", row["project"])
            or not isinstance(row["projectName"], str)
            or not row["projectName"]
            or not isinstance(row["granted"], str)
            or row["how"] not in ("cli", "ask")
        ):
            raise ValueError
        row["projectName"].encode("utf-8")
        granted = parse_time(row["granted"])
        if (granted + LIFETIME).strftime(_FORMAT) != row["expires"]:
            raise ValueError
        found[row["id"]] = Grant(
            row["id"],
            row["agent"],
            tuple(row["classes"]),
            row["project"],
            row["projectName"],
            row["granted"],
            row["expires"],
            row["how"],
        )
    return list(found.values())


SECRET_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,95}")


def validate_name(name: str) -> None:
    if not isinstance(name, str) or not SECRET_NAME.fullmatch(name):
        raise ConfigurationError(
            "a secret name is 1 to 96 letters, digits, '.', '_' or '-', starting with a "
            "letter or digit"
        )


def placeholder(name: str) -> str:
    return f"[secret {name} in the system keychain]"


@dataclass(frozen=True)
class SecretName:
    memory: str
    name: str
    note: str
    created: str

    def matches(self, note: Note) -> bool:
        """Check the placeholder as well as the id, which an import can reuse."""
        if note.id != self.note:
            return False
        if note.source == f"keychain:{self.name}":
            return True
        marker = placeholder(self.name)
        return note.origin == "agent" and (marker in note.text or marker in (note.source or ""))


def decode_secret_names(rows: list[dict]) -> list[SecretName]:
    entries = []
    seen = set()
    for row in rows:
        entry = SecretName(**row)
        validate_name(entry.name)
        pair = (entry.memory, entry.name)
        if (
            not re.fullmatch(r"[a-f0-9]{24}", entry.memory)
            or not NAME.fullmatch(entry.note)
            or not receipts.valid_stamp(entry.created)
            or pair in seen
        ):
            raise ValueError
        datetime.strptime(entry.created, "%Y-%m-%dT%H:%M:%SZ")
        entries.append(entry)
        seen.add(pair)
    return entries


TABLES = {
    "grants": ("grants", "id agent classes project project_name granted expires how"),
    "secrets": ("secret_names", "memory name note created"),
}


def check_rows(key: str, rows: list[dict], label: object) -> None:
    try:
        if key == "grants":
            decode_grants(rows)
        else:
            decode_secret_names(rows)
    except (ConfigurationError, ValueError, TypeError, OverflowError, RecursionError):
        if isinstance(label, Path):
            raise MigrationError(
                f"{label} is damaged. Move the file aside before writing."
            ) from None
        raise DamagedMemory(f"{label} is damaged") from None


def fields(key: str) -> tuple[str, str, list[str]]:
    table, columns = TABLES[key]
    return table, ", ".join(columns.split()), columns.replace("project_name", "projectName").split()


def read_groups(db: sqlite3.Connection, key: str) -> dict[str, list[dict]]:
    table, columns, names = fields(key)
    grouped: dict[str, list[dict]] = {}
    try:
        for home, *values in db.execute(f"SELECT home, {columns} FROM main.{table} ORDER BY rowid"):
            if not re.fullmatch("[a-f0-9]{24}", home):
                raise ValueError
            row = dict(zip(names, values))
            if key == "grants":
                row["classes"] = json.loads(row["classes"])
            grouped.setdefault(home, []).append(row)
        for rows in grouped.values():
            check_rows(key, rows, table)
    except sqlite3.OperationalError as error:
        if not database.invalid_data(error):
            raise
        raise DamagedAccess(f"the {table} table is damaged") from error
    except (ValueError, TypeError, RecursionError, DamagedMemory):
        raise DamagedAccess(f"the {table} table is damaged") from None
    return grouped


def validate(db: sqlite3.Connection) -> None:
    """Check every home, including those outside the current caller's scope."""
    if (
        db.execute("PRAGMA main.user_version").fetchone() == (1,)
        and not db.execute(
            "SELECT 1 FROM main.sqlite_master WHERE name IN ('grants','secret_names')"
        ).fetchone()
    ):
        return
    for key in TABLES:
        read_groups(db, key)
