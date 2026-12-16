"""Bind memory operations to a project, policy and caller."""

from __future__ import annotations

import os
from collections import Counter
from collections.abc import Callable, Iterator, Sequence
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from memoket_kite._durable import same_folder
from memoket_kite.agent.access import grants, keychain, secret_names, secret_offers
from memoket_kite.agent.access.reader import (
    AccessRequest,
    Reader,
    SessionScopes,
    approval_digest,
    visible_fields,
)
from memoket_kite.agent.hosts.project import Project, find_project, is_placeholder, launch_directory
from memoket_kite.agent.notes import (
    DEFAULT_LIMIT,
    FORGET_REASONS,
    MAX_LIMIT,
    MAX_NOTES,
    MAX_QUERY,
    NO_PROJECT,
    PERSON,
    Caller,
    NoteError,
    NoteInput,
    utc_stamp,
)
from memoket_kite.agent.operations import recall, writes
from memoket_kite.agent.operations.recall import GUIDANCE, REVIEW_SHOWN
from memoket_kite.agent.operations.screening import (
    InvalidField,
    classify,
    required_ids,
    screen,
    screen_batch,
)
from memoket_kite.agent.storage import receipt_log, receipts
from memoket_kite.agent.storage.accounts import index as access_index
from memoket_kite.agent.storage.erasure.fingerprint import Fingerprint
from memoket_kite.agent.storage.files import memory_location
from memoket_kite.agent.storage.notes.edit import Edit
from memoket_kite.agent.storage.notes.records import Note, Snapshot, xml_text
from memoket_kite.agent.storage.receipts import Receipt
from memoket_kite.agent.storage.store import MemoryFile
from memoket_kite.core.algebra import tokenize
from memoket_kite.errors import ConfigurationError, KiteError, StorageError
from memoket_kite.governance import Decision, Policy
from memoket_kite.governance._jstext import utf16_length
from memoket_kite.governance.policy import PolicySource, kite_home

_classify = classify

POLICY_BROKEN = "policy file has errors; run kite policy check"

FORGET_REACH = (
    "Removed from the shared memory file. Copies already read into agent transcripts "
    "or model context are not reached."
)


class PolicyFileError(KiteError):
    """The memory policy could not be read or validated."""


class AgentMemory:
    """Local shared memory for one caller and project."""

    def __init__(
        self,
        path: str | Path,
        *,
        caller: Caller,
        project: Project | None,
        home: str | Path | None = None,
        interactive: bool = False,
        clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
    ) -> None:
        self.caller = caller
        self.project = project
        self.interactive = interactive
        self.home = kite_home(home).absolute()
        located = Path(path).expanduser().absolute()
        own = same_folder(located.parent, self.home / "memory")
        self._file = MemoryFile(located, own_folder=own, home=self.home)
        self._policies = PolicySource(self.home)
        self._clock = clock
        # Caches are keyed by the whole note, so a note edited by hand is judged afresh.
        self._recognized: dict[Note, frozenset[str]] = {}
        self._recognized_by: Policy | None = None
        self._prints: dict[Note, Fingerprint] = {}
        self._keys: dict[Note, tuple[str, ...]] = {}
        self._bags: dict[tuple[object, ...], Counter[str]] = {}
        self._seen: Snapshot | None = None
        self._live: dict[str, Note] = {}
        self._usage: tuple[object, dict[str, str], str | None] = (None, {}, None)

    @property
    def path(self) -> Path:
        """Path to the shared memory database."""
        return self._file.path

    @property
    def receipts_path(self) -> Path:
        """Path to the JSON lines recording completed calls."""
        return self._file.sidecar.receipts

    def add_grant(self, agent: str, classes: Sequence[str]) -> grants.Grant:
        """Record one terminal grant for the bound project."""
        self._require_person()
        Caller.agent(agent)
        if self.project is None:
            raise NoteError("run this in a project or give --project PATH")
        policy = self._policy()
        for name in classes:
            if name not in policy.classes or policy.classes[name].tier == "never":
                raise NoteError(
                    "choose an existing class outside the never tier. See kite policy show"
                )
        self._file.sidecar.prepare()
        return grants.add(
            self._file, agent, classes, self.project, self._clock(), log=self.receipts_path
        )

    def revoke_grants(self, grant_id: str | None) -> list[grants.Grant]:
        """Pass None to revoke all grants in this home."""
        self._require_person()
        self._file.sidecar.prepare()
        return grants.revoke(self._file, grant_id, self._clock(), log=self.receipts_path)

    def _require_person(self) -> None:
        if self.caller != PERSON or not self.interactive:
            raise NoteError("this command requires an interactive terminal")

    def add_secret(self, name: str, value: str, note: str, backend: keychain.Keychain) -> str:
        """Screen the public placeholder before putting the value in the system keychain."""
        self._require_person()
        keychain.validate_name(name)
        if self.project is None:
            raise NoteError(NO_PROJECT)
        if not value or value in name or value in xml_text(note):
            raise NoteError("give a nonempty secret and keep it out of the name and note")
        policy = self._policy()
        text = f"A secret named {name} is kept in the system keychain."
        if note.strip():
            text += " " + note.strip()
        try:
            draft = screen(NoteInput(text, source=f"keychain:{name}"), policy)
        except InvalidField:
            raise NoteError("invalid secret placeholder. Check its length") from None
        if "secret" in classify(xml_text(note), None, (), policy)[0]:
            raise NoteError("the optional note holds a secret")
        memory = access_index.memory_id(self.path)
        with secret_names.locked(self._file), self._file.edit(policy=policy) as edit:
            entries = secret_names.committed(edit)
            if secret_names.find(entries, self.path, name) is not None:
                raise NoteError("that secret name is already in use")
            self._check_unindexed(name, edit.snapshot)
            decision, _ = writes.decide_write(self, draft, edit, policy)
            if decision.action != "store":
                raise NoteError(f"the policy refused the placeholder ({decision.rule})")
            at = self._now()
            note_id = edit.add(draft, writer=self.caller.writer, project=self.project, at=at)
            entry = secret_names.SecretName(memory, name, note_id, at)
            receipt = Receipt("remember", self.caller.name, self._project_id)
            receipt.decided(decision.rule)
            receipt.disclosed(note_id, "store", decision.rule)
            writes.commit_batch(self, edit, receipt, at, backend, entries, [(entry, value)])
        return note_id

    @staticmethod
    def _check_unindexed(name: str, snapshot: Snapshot) -> None:
        for saved, note_id in secret_names.placeholders(snapshot.notes):
            if saved == name:
                raise NoteError(
                    f"that name is in use by unindexed placeholder {note_id}. Check whether "
                    "another KITE folder manages it. To reuse the name on a new machine, run "
                    f"kite forget {note_id} --reason private in its project first"
                )

    def list_secrets(self) -> list[tuple[secret_names.SecretName, bool]]:
        """Report both terminal placeholders and inline agent placeholders."""
        self._require_person()
        return secret_names.list_secrets(self.home, self._file)

    def remove_secret(
        self, name: str, backend: keychain.Keychain | None = None, *, confirm_missing: bool = False
    ) -> None:
        """Remove the secret and its indexed placeholder, even in another project."""
        self._require_person()
        keychain.validate_name(name)
        if secret_names.resume(self._file, name, backend, confirm_missing):
            return
        with secret_names.locked(self._file):
            entries = secret_names.committed(self._file)
            entry = secret_names.find(entries, self.path, name)
            if entry is None:
                self._check_unindexed(name, self._file.snapshot())
                raise NoteError("no secret with that name in this memory")
            if confirm_missing:
                backend = None
            elif backend is None:
                backend = secret_names.backend_for(self.path, entry)
            with self._file.edit() as edit:
                request = secret_names.stage_removal(edit, entry, backend)
                matches = [note for note in edit.snapshot.notes if entry.matches(note)]
                if matches:
                    at = self._now()
                    edit.forget(matches, by=self.caller.name, at=at, reason="private")
                    receipt = Receipt("forget", self.caller.name, matches[0].project)
                    receipt.forgot = [entry.note]
                    self._drop({entry.note})
                    self._account(receipt, at, changed=edit.commit())
                else:
                    edit.commit()
                if request:
                    secret_names.finish_removal(self._file, request, backend)

    def secret_offer(self, notes: Sequence[NoteInput]) -> secret_offers.Offer | None:
        """Find values eligible for a keychain offer without holding locks during consent."""
        if self.caller.origin != "agent" or not 1 <= len(notes) <= MAX_NOTES:
            return None
        checked, _, rejected = screen_batch(notes, self._policy(), keep_repeated_topics=True)
        if self.project is None and any(note.scope == "project" for _, note in checked):
            return None
        offer = secret_offers.detect(checked, rejected)
        return offer if offer.spans else None

    def remember_offer(
        self,
        notes: Sequence[NoteInput],
        offer: secret_offers.Offer,
        *,
        once: SessionScopes | None = None,
    ) -> dict[str, list[object]]:
        """Screen the approved placeholders under the current policy before storing them."""
        backend = keychain.backend(self.path)
        reason = secret_offers.UNAVAILABLE_NOTICE
        if backend.available():
            with secret_names.locked(self._file):
                before = secret_names.committed(self._file)
                ids = access_index.memory_ids(self.path)
                taken = {entry.name for entry in secret_names.for_memory(before, ids)}
                taken.update(name for name, _ in secret_names.placeholders(self._snapshot().notes))
                public, values = offer.redact(self.caller.name, taken)
                redacted = list(notes)
                for index, draft in public.items():
                    redacted[index] = replace(
                        notes[index], text=draft.text, topics=draft.topics, source=draft.source
                    )
                try:
                    return writes.remember(
                        self, redacted, values, backend, before, offer.copies, once=once
                    )
                except secret_offers.StoreFailed as error:
                    reason = str(error)
        result = self.remember(notes, once=once)
        for row in result["refused"]:
            if isinstance(row, dict) and row.get("code") == "secret":
                row["notice"] = f"KITE did not store a secret. {reason}"
        return result

    def remember(
        self, notes: Sequence[NoteInput], *, once: SessionScopes | None = None
    ) -> dict[str, list[object]]:
        """Screen each note separately. Commit accepted notes and replacements together."""
        return writes.remember(self, notes, {}, None, [], once=once)

    def recall(
        self,
        query: str,
        *,
        all_projects: bool = False,
        limit: int = DEFAULT_LIMIT,
        once: SessionScopes | None = None,
    ) -> dict[str, object]:
        """Search visible notes by keyword. Set all_projects to include other projects."""
        if not isinstance(query, str) or not query.strip():
            raise NoteError("query must be non-empty text")
        if utf16_length(query) > MAX_QUERY:
            raise NoteError(f"query exceeds {MAX_QUERY:,} UTF-16 units")
        terms = frozenset(tokenize(query))
        if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= MAX_LIMIT:
            raise NoteError(f"limit must be a whole number from 1 to {MAX_LIMIT}")
        policy = self._policy()
        receipt = Receipt("recall", self.caller.name, self._project_id, crossing=all_projects)
        notes = self._candidates(self._snapshot().notes, all_projects)
        reader = Reader(self, policy, receipt, once)
        decided = reader.decisions(notes)
        views = reader.visible(decided)
        # A class search must still find a released note whose text omits that label.
        labels = {
            note.id: sorted(classes) for note, _, classes in decided if note.id in reader.covered
        }

        def bag(row: dict[str, Any]) -> Counter[str]:
            if row["id"] in labels:
                row = row | {"classes": labels[row["id"]]}
            return self._bag(row)

        return recall.answer(self, receipt, recall.ranked(views, terms, bag)[:limit], {})

    def access_request(
        self, ids: Sequence[str], *, once: SessionScopes | None = None
    ) -> AccessRequest:
        """Collect eligible local holds and any existing permissions for the requested ids."""
        wanted = required_ids(ids)
        if self.caller.origin != "agent" or self.project is None:
            return AccessRequest(eligible=(), excluded=wanted, wanted=wanted)
        receipt = Receipt("request_access", self.caller.name, self.project.id)
        reader = Reader(self, self._policy(), receipt, once)
        self._snapshot()
        candidates = [self._live[key] for key in wanted if key in self._live]
        local = (n for n in self._candidates(candidates, False) if n.scope == "project")
        decided = reader.decisions(local)
        eligible = [
            (note, decision.rule, sorted(decision.decided_by))
            for note, decision, _ in decided
            if decision.asked
        ]
        covered = tuple((key, *details) for key, details in reader.covered.items())
        found = tuple(note.id for note, _, _ in eligible)
        return AccessRequest(
            eligible=found,
            excluded=tuple(key for key in wanted if key not in found and key not in reader.covered),
            classes=tuple(sorted({name for _, _, classes in eligible for name in classes})),
            classless=tuple(
                approval_digest(note, rule) for note, rule, classes in eligible if not classes
            ),
            snapshot=approval_digest(eligible, [self._live[key] for key in reader.covered]),
            wanted=wanted,
            covered=covered,
        )

    def record_refusal(self, op: str, count: int = 1) -> None:
        """Record the refusal count without retaining the inputs."""
        self._record(Receipt(op, self.caller.name, self._project_id, refused=count))

    def answer_access(
        self,
        request: AccessRequest,
        answer: str,
        how: str | None = None,
        *,
        once: SessionScopes | None = None,
    ) -> dict[str, object]:
        """Release notes only if the request still matches the approved snapshot."""
        extra: dict[str, object] = {}
        if request.excluded:
            extra["not_requestable"] = list(request.excluded)
        approval = bool(request.eligible) and (
            answer == "once" or (answer == "always" and not request.classless)
        )
        covered = answer == "covered" and bool(request.covered) and not request.eligible
        if (approval or covered) and self.project is not None:
            current = self.access_request(request.wanted, once=once)
            if current == request:
                return self._release(current, answer, extra, once)
            extra["not_requestable"] = list(request.wanted)
        self.record_refusal("request_access", len(request.wanted))
        if how:
            extra["how"] = how
        return {"granted": False, **extra}

    def _describe_release(
        self, request: AccessRequest, answer: str, receipt: Receipt
    ) -> list[dict[str, Any]]:
        rows = []
        # Already covered notes retain their original permissions in a mixed request.
        allowed = {key: (rule, grant) for key, rule, grant in request.covered}
        permission = (
            ("kite.read.granted", receipt.grant) if answer == "always" else ("kite.read.once", None)
        )
        allowed.update(dict.fromkeys(request.eligible, permission))
        receipt.refused = len(request.excluded)
        for key in request.wanted:
            if key in allowed:
                rule, grant = allowed[key]
                receipt.decided(rule)
                receipt.disclosed(key, "share", rule, grant)
                rows.append(visible_fields(self._live[key], Decision("share", rule), frozenset()))
        return rows

    def _release(
        self,
        request: AccessRequest,
        answer: str,
        extra: dict[str, object],
        once: SessionScopes | None,
    ) -> dict[str, object]:
        assert self.project is not None
        agent = self.caller.name
        rows = []

        def describe(receipt: Receipt) -> None:
            rows.extend(self._describe_release(request, answer, receipt))

        if answer == "always":
            # Keep the pending marker until the disclosure receipt is durable.
            self._file.sidecar.prepare()
            grants.add(
                self._file,
                agent,
                request.classes,
                self.project,
                self._clock(),
                how="ask",
                log=self.receipts_path,
                describe=describe,
            )
        else:
            if answer == "once":
                receipt = Receipt(
                    "grant",
                    agent,
                    self.project.id,
                    classes=request.classes,
                    how="once",
                    grant=grants.new_id(),
                )
            else:
                receipt = Receipt("request_access", agent, self.project.id)
            describe(receipt)
            self._record(receipt)
            if answer == "once" and once is not None:
                if request.classes:
                    once.classes.add(frozenset(request.classes))
                once.classless.update(request.classless)
        return {
            "granted": True,
            "project": {"name": self.project.name, "id": self.project.id},
            "notes": rows,
            "guidance": GUIDANCE,
            **extra,
        }

    def overview(self, *, once: SessionScopes | None = None) -> dict[str, object]:
        """Return visible totals and recent notes, or the error count if the policy is broken."""
        policy, errors = self._policies.current()
        receipt = Receipt("overview", self.caller.name, self._project_id)
        status: dict[str, object] = {
            "profile": policy.profile,
            "version": policy.version,
            "errors": len(errors),
        }
        if errors:
            return recall.answer(self, receipt, [], {"policy": status | {"notice": POLICY_BROKEN}})
        reader = Reader(self, policy, receipt, once)
        decided = reader.decisions(self._candidates(self._snapshot().notes, False))
        views = reader.visible(decided)
        newest = views[::-1][:DEFAULT_LIMIT]
        due, likes = recall.due(decided, reader)
        extra = {"totals": recall.totals(views), "policy": status}
        return recall.answer(self, receipt, newest, extra, due[:REVIEW_SHOWN], len(due), likes)

    def review(self, *, all_projects: bool = False) -> dict[str, object]:
        """List visible old todos, near-duplicates and unused notes."""
        policy = self._policy()
        receipt = Receipt("review", self.caller.name, self._project_id, crossing=all_projects)
        notes = self._candidates(self._snapshot().notes, all_projects)
        reader = Reader(self, policy, receipt)
        decided = reader.decisions(notes)
        reader.visible(decided)
        due, likes = recall.due(decided, reader)
        recall.disclose(receipt, due, likes)
        self._record(receipt)
        here = {note.id for note in self._candidates([note for note, _, _ in decided], False)}
        return {
            "notes": due,
            "forgettable": [row["id"] for row in due if row["id"] in here],
            "usage_since": self._recalls()[2],
            "guidance": GUIDANCE,
        }

    def projects(self) -> list[dict[str, object]]:
        """List projects with notes, newest first."""
        found: dict[str, dict[str, object]] = {}
        for note in self._file.snapshot().notes:
            if note.project is None:
                continue
            entry = found.setdefault(note.project, {"id": note.project, "notes": 0, "newest": ""})
            entry["notes"] += 1
            if note.at >= entry["newest"]:
                entry["newest"], entry["name"] = note.at, note.project_name
        rows = sorted(found.values(), key=lambda entry: entry["newest"], reverse=True)
        bound = self.project.ids if self.project else ()
        return [row | {"bound": row["id"] in bound} for row in rows]

    def move_project(self, project_id: str) -> dict[str, object]:
        """Move all notes from another project to the bound project."""
        if self.project is None:
            raise NoteError("run this inside the project folder the notes should move to")
        if project_id == self.project.id:
            raise NoteError("those notes already belong to this project")
        at = self._now()
        receipt = Receipt("move", self.caller.name, self._project_id)
        with self._file.edit() as edit:
            moving = [note for note in edit.snapshot.notes if note.project == project_id]
            if not moving:
                raise NoteError("no notes belong to that project id; see kite memory projects")
            edit.rebind(moving, self.project)
            receipt.moved = [note.id for note in moving]
            self._account(receipt, at, changed=edit.commit())
        return {
            "moved": receipt.moved,
            "project": {"name": self.project.name, "id": self.project.id},
        }

    def forget(self, ids: Sequence[str], *, reason: str = "unspecified") -> dict[str, object]:
        """Remove reachable notes, even when a broken policy prevents reads and writes."""
        wanted = required_ids(ids)
        if reason not in FORGET_REASONS:
            raise NoteError(f"reason must be one of {', '.join(FORGET_REASONS)}")
        at = self._now()
        receipt = Receipt("forget", self.caller.name, self._project_id)
        policy, errors = self._policies.current()
        with self._file.edit() as edit:
            readable = None if errors else Reader(self, policy, receipt)
            gone = self._removable(edit, set(wanted), readable)
            receipt.forgot = self._remove(edit, list(gone.values()), reason, at)
            self._drop(set(receipt.forgot))
            self._account(receipt, at, changed=edit.commit())
        return {
            "forgot": receipt.forgot,
            "not_found": [note_id for note_id in wanted if note_id not in receipt.forgot],
            "guidance": FORGET_REACH,
        }

    @property
    def _project_id(self) -> str | None:
        return self.project.id if self.project is not None else None

    def _now(self) -> str:
        return utc_stamp(self._clock())

    def _policy(self) -> Policy:
        policy, errors = self._policies.current()
        if errors:
            raise PolicyFileError(POLICY_BROKEN)
        return policy

    def _candidates(self, notes: Sequence[Note], all_projects: bool) -> Iterator[Note]:
        """Include other projects only when the requesting caller has a project."""
        project_id = self._project_id
        for note in notes:
            if self.project and note.project != project_id and note.project in self.project.ids:
                # Treat notes saved under a path alias as local throughout the read.
                note = replace(note, project=project_id)
            if note.scope == "everywhere" or (
                project_id is not None and (all_projects or note.project == project_id)
            ):
                yield note

    def _removable(self, edit: Edit, ids: set[str], reader: Reader | None) -> dict[str, Note]:
        """Exclude session approvals when checking permission to remove another writer's notes."""
        if not ids:
            return {}
        targets = [note for note in self._candidates(edit.snapshot.notes, False) if note.id in ids]
        if self.caller.origin != "agent":
            return {note.id: note for note in targets}
        readable = reader.readable(targets) if reader else []
        allowed = {note.id for note, rule in readable if rule != "kite.read.once"}
        return {
            note.id: note
            for note in targets
            if note.id in allowed or (note.by == self.caller.name and note.origin == "agent")
        }

    def _remove(self, edit: Edit, gone: list[Note], reason: str, at: str) -> list[str]:
        if gone:
            edit.forget(gone, by=self.caller.name, at=at, reason=reason)
        return [note.id for note in gone]

    def _snapshot(self) -> Snapshot:
        return self._fresh(self._file.snapshot())

    def _fresh(self, snapshot: Snapshot) -> Snapshot:
        """Drop cached details of notes no longer in the file, such as forgotten ones."""
        if snapshot is not self._seen:
            live = {note.id: note for note in snapshot.notes}
            changed = {note_id for note_id, note in self._live.items() if live.get(note_id) != note}
            self._drop(changed)
            self._live, self._seen = live, snapshot
        return snapshot

    def _drop(self, ids: set[str]) -> None:
        """Discard cached fields for deleted or changed notes."""
        if not ids:
            return
        for note_id in ids:
            self._live.pop(note_id, None)
        self._seen = None
        for cache in (self._recognized, self._prints, self._keys):
            for note in [note for note in cache if note.id in ids]:
                del cache[note]
        for key in [key for key in self._bags if key[0] in ids]:
            del self._bags[key]

    def _key(self, note: Note) -> tuple[str, ...]:
        key = self._keys.get(note)
        if key is None:
            self._keys[note] = key = writes.match_key(note)
        return key

    def _bag(self, row: dict[str, Any]) -> Counter[str]:
        """A row's searchable words, cached by the fields they come from."""
        key = (
            row["id"],
            row["kind"],
            row["by"],
            row.get("project"),
            row.get("text"),
            row.get("source"),
            tuple(row.get("topics", ())),
            tuple(row.get("classes", ())),
        )
        if key not in self._bags:
            self._bags[key] = recall.terms_for(row)
        return self._bags[key]

    def _print(self, note: Note) -> Fingerprint:
        made = self._prints.get(note)
        if made is None:
            self._prints[note] = made = recall.comparison_print(note.text)
        return made

    def _recalls(self) -> tuple[object, dict[str, str], str | None]:
        """Cache last reads and coverage until the receipt logs change."""
        stamp = receipt_log.stamp(self._file.sidecar.receipts)
        if stamp != self._usage[0]:
            used: dict[str, str] = {}
            try:
                records, _ = receipt_log.read(self._file.sidecar.receipts)
            except StorageError:
                records = []
            dated = [record for record in records if receipts.well_formed(record)]
            for record in dated:
                if record.get("op") == "recall":
                    for note in record.get("notes", []):
                        if isinstance(note_id := note.get("id"), str):
                            used[note_id] = max(used.get(note_id, ""), record["at"])
            # An import brings notes whose use was recorded only as far back as its receipts.
            self._usage = (stamp, used, receipts.coverage(dated))
        return self._usage

    def _record(self, receipt: Receipt) -> None:
        """Record a read without taking the writer lock."""
        self._file.sidecar.prepare()
        self._account(receipt, self._now(), changed=False)

    def _account(self, receipt: Receipt, at: str, *, changed: bool) -> None:
        """Distinguish receipt errors after a committed write."""
        try:
            receipt_log.append(self._file.sidecar.receipts, receipt, at)
        except StorageError as error:
            if changed:
                raise StorageError(f"the memory was changed, but {error}") from error
            raise


def open_memory(
    caller: Caller,
    *,
    memory: str | Path | None = None,
    home: str | Path | None = None,
    project: str | Path | None = None,
    project_env: str | None = None,
    no_project: bool = False,
    interactive: bool = False,
) -> AgentMemory:
    """Bind the caller to the launch project, or only to global preferences if unbound."""
    if no_project:
        bound = None
    else:
        bound = find_project(launch_directory(project, project_env, os.environ, Path.cwd()))
        if project is not None and not is_placeholder(project) and bound is None:
            raise ConfigurationError(f"{project} is not a project folder (or cannot be read)")
    return AgentMemory(
        memory_location(memory, home),
        caller=caller,
        project=bound,
        home=home,
        interactive=interactive,
    )
