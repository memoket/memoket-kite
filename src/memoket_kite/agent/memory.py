"""Bind memory operations to a project, policy and caller."""

from __future__ import annotations

import os
from collections import Counter
from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from memoket_kite._durable import same_folder
from memoket_kite.agent.access import grants, keychain, secret_names, secret_offers, secrets
from memoket_kite.agent.access.reader import (
    AccessRequest,
    PartialReads,
    Reader,
    ReadGroups,
    SessionScopes,
    approval_digest,
    visible_fields,
)
from memoket_kite.agent.attached import AttachedNote, AttachedSources
from memoket_kite.agent.hosts.project import Project, find_project, is_placeholder, launch_directory
from memoket_kite.agent.notes import (
    DEFAULT_LIMIT,
    FORGET_REASONS,
    MAX_LIMIT,
    MAX_NOTES,
    MAX_QUERY,
    NO_DEADLINE,
    PERSON,
    QUERY_SECONDS,
    Caller,
    Deadline,
    NoteError,
    NoteInput,
    QueryTimeout,
    read_deadline,
    reading,
)
from memoket_kite.agent.operations import plan as plans
from memoket_kite.agent.operations import recall, writes
from memoket_kite.agent.operations.recall import GUIDANCE, REVIEW_SHOWN
from memoket_kite.agent.operations.screening import (
    classify,
    required_ids,
    screen_batch,
)
from memoket_kite.agent.storage import DamagedMemory, private, receipt_log, receipts
from memoket_kite.agent.storage.accounts import index as access_index
from memoket_kite.agent.storage.dates import utc_stamp, valid_day
from memoket_kite.agent.storage.erasure.fingerprint import Fingerprint
from memoket_kite.agent.storage.files import memory_location
from memoket_kite.agent.storage.notes.records import (
    Note,
    Snapshot,
    is_attached_id,
    valid_note_id,
)
from memoket_kite.agent.storage.notes.revisions import history_order, linked_notes
from memoket_kite.agent.storage.receipts import Receipt
from memoket_kite.agent.storage.store import MemoryFile
from memoket_kite.core.algebra import tokenize
from memoket_kite.errors import ConfigurationError, KiteError, StorageError
from memoket_kite.governance import Decision, Policy
from memoket_kite.governance._jstext import utf16_length
from memoket_kite.governance.policy import PolicySource, kite_home
from memoket_kite.memory import Memory
from memoket_kite.providers.llm import ensure_configured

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
        query_seconds: float = QUERY_SECONDS,
        clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
    ) -> None:
        self.caller = caller
        self.project = project
        self.interactive = interactive
        self.query_seconds = query_seconds
        self.home = kite_home(home).absolute()
        located = Path(path).expanduser().absolute()
        own = same_folder(located.parent, self.home / "memory")
        self._file = MemoryFile(located, own_folder=own, home=self.home)
        self._policies = PolicySource(self.home)
        self._attached = AttachedSources(self.home, self.receipts_path, memory=self.path)
        self._clock = clock
        # Caches are keyed by the whole note, so a note edited by hand is judged afresh.
        self._recognized: dict[Note, ReadGroups] = {}
        self._partial: PartialReads = {}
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

    @contextmanager
    def _evict_changed_attachments_on_exit(self) -> Iterator[None]:
        try:
            yield
        finally:
            self._uncache(self._attached.changed_ids())

    def list_attached(self) -> list[dict]:
        """List local files for the person at the terminal."""
        with self._evict_changed_attachments_on_exit():
            return self._attached.listing()

    def attach(self, path: str | Path, name: str | None, preview: Callable[[dict], None]) -> str:
        self._require_person()
        if self.project is None:
            raise NoteError("run this in a project or give --project PATH")

        @contextmanager
        def show(source: str, notes: tuple[AttachedNote, ...]) -> Iterator[None]:
            policy = self._policy()
            recognized: dict[Note, ReadGroups] = {}
            shown = self._attachment_preview(source, notes, policy, recognized)
            preview(shown)
            with access_index.locked_index(self.home, "grants"):
                if (
                    self._policy() != policy
                    or self._attachment_preview(source, notes, policy, recognized) != shown
                ):
                    raise NoteError("access changed during the preview. Try again")
                yield

        with self._evict_changed_attachments_on_exit():
            return self._attached.add(path, name, self.project, self._now(), show, self._record)

    def detach(self, name: str) -> None:
        self._require_person()
        with self._evict_changed_attachments_on_exit():
            self._attached.remove(name, self._record)

    def private_sentences(self, path: Path) -> list[private.PrivateSentence]:
        self._require_person()
        rows = private.read_private(path)
        self._record(
            Receipt("private", self.caller.name, self._project_id, private_sentences=len(rows))
        )
        return rows

    def forget_private(self, path: Path, sessions: Sequence[str], *, reason: str) -> int:
        self._require_person()
        if reason not in FORGET_REASONS:
            raise NoteError("invalid forget reason")
        receipt = Receipt("forget", self.caller.name, self._project_id)
        at = self._now()
        with self._file.edit() as edit:
            private.forget_private(path, sessions, edit, receipt, at, reason)
        return receipt.private_sentences

    def remember_conversation(
        self, messages: Sequence[dict[str, str]], *, title: str | None, memory: str | None
    ) -> dict[str, object]:
        """Append one screened session to a codebook chosen from this project."""
        from memoket_kite.mcp.conversation import remember_dialogue

        ensure_configured()
        op = "remember_conversation"
        try:
            policy = self._policy()
            if self.project is None:
                raise NoteError("conversation writes require a project")
            row = self._attached.target(self.project, memory)
            path = Path(row["path"])
            with (
                self._evict_changed_attachments_on_exit(),
                self._file.edit(policy=policy) as edit,
                self._attached.writing(row) as (notes, available),
            ):

                def validate() -> None:
                    self._attached.validate_target(row)
                    if policy != self._policy():
                        raise NoteError("the memory rules changed during extraction")

                validate()
                hidden = set()
                for note, decision, classes in self._attachment_decisions(
                    notes, policy, self.caller, self._recognition_cache(policy)
                ):
                    if (
                        decision.action != "share"
                        or policy.tier_of(classes, "same-project") == "ask"
                    ):
                        hidden.update(note.topic_labels)
                        hidden.update(note.entity_labels)
                receipt = Receipt(op, self.caller.name, self.project.id, attached=row["name"])
                return remember_dialogue(
                    Memory.load(path),
                    path,
                    messages,
                    title=title,
                    receipt=receipt,
                    log=self.receipts_path,
                    record=self._record,
                    attachment=row,
                    hidden=hidden,
                    validate=validate,
                    available=available,
                    policy=policy,
                    tombstones=edit.snapshot.tombstones,
                    salt=edit.salt,
                )
        except Exception as error:
            self.record_refusal(op)
            if isinstance(error, (NoteError, PolicyFileError, DamagedMemory)):
                raise
            raise KiteError("Could not remember the screened dialogue.") from None

    def _attachment_decisions(
        self,
        notes: tuple[AttachedNote, ...],
        policy: Policy,
        caller: Caller,
        recognized: dict[Note, ReadGroups],
        crossing: bool = False,
    ):
        """Evaluate attachment visibility without grants or session approvals."""
        return Reader(
            caller,
            self.project,
            False,
            self._clock,
            lambda _: (),
            recognized,
            policy,
            Receipt("attach", caller.name, self._project_id, crossing=crossing),
        ).decisions(notes)

    def _attachment_preview(
        self,
        name: str,
        notes: tuple[AttachedNote, ...],
        policy: Policy,
        recognized: dict[Note, ReadGroups],
    ) -> dict:
        """Count holds before grants and identify grants that can release them."""
        assert self.project is not None
        live = grants.list_grants(self._file, self._clock(), strict=True)

        rows = self._attachment_decisions(notes, policy, PERSON, recognized)
        held = Counter(
            label
            for _, decision, labels in rows
            if decision.action == "summary"
            for label in labels
        )
        covered = []
        for grant in live:
            if grant.project in self.project.ids and any(
                d.asked and d.decided_by and d.decided_by.issubset(grant.classes)
                for crossing in (False, True)
                for _, d, _ in self._attachment_decisions(
                    notes, policy, Caller.agent(grant.agent), recognized, crossing
                )
            ):
                covered.append(grant)
        return {
            "name": name,
            "notes": len(rows),
            "shared": sum(d.action == "share" for _, d, _ in rows),
            "held": dict(sorted(held.items())),
            "summarized": sum(d.action == "summary" for _, d, _ in rows),
            "withheld": sum(d.action == "withhold" for _, d, _ in rows),
            "grants": covered,
        }

    def add_secret(self, name: str, value: str, note: str, backend: keychain.Keychain) -> str:
        """Screen the public placeholder before putting the value in the system keychain."""
        self._require_person()
        return secrets.add(
            self._file,
            self.project,
            self._policy,
            self._now,
            self._account,
            name,
            value,
            note,
            backend,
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
        secrets.remove(
            self._file, self._now, self._account, self._drop, name, backend, confirm_missing
        )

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
                    return self._remember(
                        redacted, values, backend, before, offer.copies, once=once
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
        return self._remember(notes, {}, None, [], once=once)

    def _remember(
        self,
        notes: Sequence[NoteInput],
        values: dict[int, dict[str, str]],
        backend: keychain.Keychain | None,
        before: list[secret_names.SecretName],
        copies: dict[int, str] | None = None,
        *,
        once: SessionScopes | None = None,
    ) -> dict[str, list[object]]:
        if not notes:
            raise NoteError("give at least one note")
        if len(notes) > MAX_NOTES:
            raise NoteError(f"give at most {MAX_NOTES} notes per call")
        policy = self._policy()
        receipt = Receipt("remember", self.caller.name, self._project_id)
        batch = writes.Batch(self._reader(policy, receipt, once), notes, self.path, values, copies)
        if not batch.checked:
            result = batch.result([])
            self._record(receipt)
            return result
        at = self._now()
        with self._file.edit(policy=policy) as edit:
            candidates = list(self._candidates(self._fresh(edit.snapshot).notes, False))
            result = batch.apply(edit, candidates, at, self._key, self._print)
            self._drop(set(receipt.forgot) | set(receipt.withdrawn))
            secrets.commit_batch(self._account, edit, receipt, at, backend, before, batch.items)
        return result

    def _attached_notes(self, crossing: bool, deadline: Deadline = NO_DEADLINE) -> tuple[Note, ...]:
        with self._evict_changed_attachments_on_exit():
            return self._attached.notes(self.project, crossing, deadline)

    def _view(self, crossing: bool, deadline: Deadline) -> Iterator[Note]:
        return self._candidates(
            self._attached_notes(crossing, deadline) + self._snapshot().notes, crossing
        )

    def _lookup(self, key: str) -> Note | None:
        return self._attached.note(key) if is_attached_id(key) else self._live.get(key)

    def _visible_rows(self, receipt: Receipt, once: SessionScopes | None, deadline: Deadline):
        reader = self._reader(self._policy(), receipt, once, deadline)
        decided = reader.current(self._view(receipt.crossing, deadline))
        views = reader.visible(decided)
        # A class search must still find a released note whose text omits that label.
        labels = {
            note.id: sorted(classes) for note, _, classes in decided if note.id in reader.covered
        }

        def bag(row: dict[str, Any]) -> Counter[str]:
            if row["id"] in labels:
                row = row | {"classes": labels[row["id"]]}
            return self._bag(row)

        return views, labels, bag

    def query(self, plan: dict, *, once: SessionScopes | None = None) -> dict[str, object]:
        """Run a local plan over the same visible rows as recall."""
        parsed = plans.validate(plan)
        receipt = Receipt(
            "query",
            self.caller.name,
            self._project_id,
            crossing=parsed.all_projects,
            rules_only=parsed.select != "notes",
        )
        with self._read(receipt) as deadline:
            views, labels, bag = self._visible_rows(receipt, once, deadline)
            return plans.execute(
                parsed,
                self.project,
                receipt,
                views,
                labels,
                bag,
                self._attached.metadata,
                deadline,
            )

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
        receipt = Receipt("recall", self.caller.name, self._project_id, crossing=all_projects)
        with self._read(receipt) as deadline:
            views, _, bag = self._visible_rows(receipt, once, deadline)
            extra = {"expired": receipt.expired} if receipt.expired else {}
            ranked = recall.ranked(views, terms, bag, deadline)
            held = sum(row.get("held") == "ask" for row in ranked)
            if held:
                extra["held_matches"] = held
            payload = recall.answer(self.project, receipt, ranked[:limit], extra)
            if held and payload.get("held", {}).get("count", 0) == held:
                del payload["held_matches"]
            return payload

    def history(
        self, note_id: str, *, all_projects: bool = False, once: SessionScopes | None = None
    ) -> dict[str, object]:
        """Read linked revisions under the current policy, including expired notes."""
        if not valid_note_id(note_id):
            raise NoteError("give a valid note id")
        receipt = Receipt("history", self.caller.name, self._project_id, crossing=all_projects)
        with self._read(receipt) as deadline:
            reader = self._reader(self._policy(), receipt, once, deadline)
            if is_attached_id(note_id):
                self._attached_notes(all_projects, deadline)
                note = self._attached.note(note_id)
                notes = list(self._candidates([note], all_projects)) if note else []
            else:
                candidates = list(self._candidates(self._snapshot().notes, all_projects))
                notes = linked_notes(candidates, {note_id})
            decided = reader.decisions(history_order(notes))
            views = reader.visible(decided)
            visible = {view["id"]: view for view in views}
            if note_id not in visible:
                return recall.answer(self.project, receipt, [], {})
            for note in notes:
                if note.id in visible and note.superseded_by in visible:
                    visible[note.id].update(
                        superseded_by=note.superseded_by,
                        superseded_at=note.superseded_at,
                        superseded_by_agent=note.superseded_by_agent,
                    )
            return recall.answer(self.project, receipt, views, {}, anchor=note_id)

    def access_request(
        self, ids: Sequence[str], *, once: SessionScopes | None = None
    ) -> AccessRequest:
        """Collect eligible local holds and any existing permissions for the requested ids."""
        wanted = required_ids(ids)
        if self.caller.origin != "agent" or self.project is None:
            return AccessRequest(eligible=(), excluded=wanted, wanted=wanted)
        receipt = Receipt("request_access", self.caller.name, self.project.id)
        reader = self._reader(self._policy(), receipt, once)
        self._snapshot()
        self._attached_notes(False)
        revision = self._attached.revision(self.project)
        candidates = [note for key in wanted if (note := self._lookup(key)) is not None]
        local = (n for n in self._candidates(candidates, False) if n.scope == "project")
        decided = reader.decisions(local)
        eligible = {
            note.id: reader.holds[note.id] for note, decision, _ in decided if decision.asked
        }
        classes = {name for hold in eligible.values() for name in hold.classes}
        recognized = {name for _, decision, names in decided if decision.asked for name in names}
        broad = {name for hold in eligible.values() if not hold.specific for name in hold.classes}
        return AccessRequest(
            eligible=tuple(eligible),
            card_classes=tuple(
                (key, tuple(sorted(hold.classes))) for key, hold in eligible.items()
            ),
            excluded=tuple(key for key in wanted if key not in reader.holds),
            classes=tuple(sorted(classes)),
            specific_digests=tuple(hold.digest for hold in eligible.values() if hold.specific),
            class_scope=tuple(sorted(broad)),
            other_classes=tuple(sorted(recognized - classes)),
            writers=tuple(dict.fromkeys(note.by for note in candidates if note.id in eligible)),
            snapshot=approval_digest(self.caller, self.project, reader.holds, revision),
            wanted=wanted,
            covered=tuple((key, *details) for key, details in reader.covered.items()),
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
            answer == "once" or (answer == "always" and not request.specific_digests)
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
        self, request: AccessRequest, answer: str, receipt: Receipt, payload: dict[str, Any]
    ) -> None:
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
                rule, _ = allowed[key]
                note = self._lookup(key)
                assert note is not None
                rows.append(visible_fields(note, Decision("share", rule), frozenset()))
        recall.budget(payload, "notes", rows)
        for row in payload["notes"]:
            rule, grant = allowed[row["id"]]
            receipt.decided(rule)
            receipt.disclosed(row["id"], "share", rule, grant)

    def _release(
        self,
        request: AccessRequest,
        answer: str,
        extra: dict[str, object],
        once: SessionScopes | None,
    ) -> dict[str, object]:
        assert self.project is not None
        agent = self.caller.name
        payload = {
            "granted": True,
            "project": {"name": self.project.name, "id": self.project.id},
            "guidance": GUIDANCE,
            **extra,
        }

        def describe(receipt: Receipt) -> None:
            self._describe_release(request, answer, receipt, payload)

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
                if request.class_scope:
                    once.classes.add(frozenset(request.class_scope))
                once.specific_digests.update(request.specific_digests)
        return payload

    def overview(self, *, once: SessionScopes | None = None) -> dict[str, object]:
        """Return visible totals and recent notes, or the error count if the policy is broken."""
        receipt = Receipt("overview", self.caller.name, self._project_id)
        with self._read(receipt) as deadline:
            policy, errors = self._policies.current()
            status: dict[str, object] = {
                "profile": policy.profile,
                "version": policy.version,
                "errors": len(errors),
            }
            if errors:
                return recall.answer(
                    self.project, receipt, [], {"policy": status | {"notice": POLICY_BROKEN}}
                )
            reader = self._reader(policy, receipt, once, deadline)
            decided = reader.current(self._view(receipt.crossing, deadline))
            views = reader.visible(decided)
            newest = views[-DEFAULT_LIMIT:][::-1]
            agent_notes = [entry for entry in decided if not isinstance(entry[0], AttachedNote)]
            due, likes = recall.due(
                agent_notes, reader, self._clock(), self._print, *self._usage_snapshot()
            )
            totals = recall.totals(views)
            if receipt.expired:
                totals["expired"] = receipt.expired
            extra = {
                "totals": totals,
                "policy": status,
                "attached": self._attached.statuses(self.project),
            }
            return recall.answer(
                self.project, receipt, newest, extra, due[:REVIEW_SHOWN], len(due), likes
            )

    def review(self, *, all_projects: bool = False) -> dict[str, object]:
        """List visible old todos, near-duplicates and unused notes."""
        receipt = Receipt("review", self.caller.name, self._project_id, crossing=all_projects)
        with self._read(receipt) as deadline:
            reader = self._reader(self._policy(), receipt, deadline=deadline)
            decided = reader.current(self._candidates(self._snapshot().notes, receipt.crossing))
            reader.visible(decided)
            used, since = self._usage_snapshot()
            due, likes = recall.due(decided, reader, self._clock(), self._print, used, since)
            recall.disclose(receipt, due, likes)
            here = {note.id for note in self._candidates([note for note, _, _ in decided], False)}
            forgettable = [row["id"] for row in due if row["id"] in here]
        return {
            "notes": due,
            "forgettable": forgettable,
            "usage_since": since,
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

    def extend(self, note_id: str, valid_until: str) -> dict[str, object]:
        """Extend an end date without reviving a superseded note."""
        if self.caller != PERSON:
            raise NoteError("only the person can extend a note")
        at = self._now()
        if not valid_day(valid_until) or valid_until < at[:10]:
            raise NoteError("give today or a later date in YYYY-MM-DD form")
        receipt = Receipt("extend", self.caller.name, self._project_id)
        with self._file.edit() as edit:
            notes = self._candidates(edit.snapshot.notes, False)
            note = next((item for item in notes if item.id == note_id), None)
            if note is None or note.superseded_at is not None:
                raise NoteError("no current note with that id in reach")
            if note.valid_until is None or valid_until <= note.valid_until:
                raise NoteError("give a date later than the note's current end date")
            edit.extend(note, valid_until)
            receipt.extended.append(note.id)
            self._account(receipt, at, changed=edit.commit())
        return {"extended": receipt.extended, "valid_until": valid_until}

    def forget(
        self, ids: Sequence[str], *, reason: str = "unspecified", chain: bool = False
    ) -> dict[str, object]:
        """Remove reachable notes, even when a broken policy prevents reads and writes."""
        wanted = required_ids(ids)
        if not isinstance(chain, bool):
            raise NoteError("chain must be true or false")
        if reason not in FORGET_REASONS:
            raise NoteError(f"reason must be one of {', '.join(FORGET_REASONS)}")
        receipt = Receipt("forget", self.caller.name, self._project_id)
        read_only = [key for key in wanted if is_attached_id(key)]
        receipt.refused = len(read_only)
        writable = set(wanted).difference(read_only)
        if writable:
            at = self._now()
            policy, errors = self._policies.current()
            with self._file.edit() as edit:
                readable = None if errors else self._reader(policy, receipt)
                candidates = list(self._candidates(self._fresh(edit.snapshot).notes, False))
                targets = writes.removable(candidates, writable, self.caller, readable, chain=chain)
                reached = writes.remove(
                    edit, list(targets.values()), self.caller, reason, at, receipt
                )
                self._drop(reached)
                self._account(receipt, at, changed=edit.commit())
        else:
            reached = set()
            self._record(receipt)
        result = {
            "forgot": receipt.forgot,
            "not_found": [key for key in wanted if key in writable and key not in reached],
        }
        guidance = [FORGET_REACH] if receipt.forgot else []
        if receipt.withdrawn:
            result["withdrawn"] = receipt.withdrawn
            guidance.append("Only your provenance was removed from withdrawn notes.")
        if read_only:
            result["read_only"] = read_only
            guidance.append(
                "Notes from attached memory are read-only. The person can detach the memory with "
                "kite memory detach NAME."
            )
        result["guidance"] = " ".join(guidance) or FORGET_REACH
        return result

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

    def _recognition_cache(self, policy: Policy) -> dict[Note, ReadGroups]:
        if policy is not self._recognized_by:
            self._recognized.clear()
            self._partial.clear()
            self._recognized_by = policy
        return self._recognized

    def _reader(
        self,
        policy: Policy,
        receipt: Receipt,
        once: SessionScopes | None = None,
        deadline: Deadline = NO_DEADLINE,
    ) -> Reader:
        return Reader(
            caller=self.caller,
            project=self.project,
            interactive=self.interactive,
            clock=self._clock,
            load_grants=lambda at: grants.list_grants(self._file, at),
            recognized=self._recognition_cache(policy),
            partial=self._partial,
            policy=policy,
            receipt=receipt,
            once=once,
            deadline=deadline,
        )

    def query_deadline(self) -> Deadline:
        return Deadline(self.query_seconds)

    def record_stopped(self, op: str, *, crossing: bool = False) -> None:
        self._record(Receipt(op, self.caller.name, self._project_id, crossing=crossing, stopped=1))

    @contextmanager
    def _read(self, receipt: Receipt) -> Iterator[Deadline]:
        """Publish one receipt, discarding partial disclosures on timeout."""
        deadline = read_deadline.get() or self.query_deadline()
        with reading(deadline):
            try:
                deadline.check()
                yield deadline
                deadline.check()
                self._record(receipt)
            except QueryTimeout:
                self.record_stopped(receipt.op, crossing=receipt.crossing)
                raise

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

    def _snapshot(self) -> Snapshot:
        return self._fresh(self._file.snapshot(self._seen))

    def _fresh(self, snapshot: Snapshot) -> Snapshot:
        """Drop cached details of notes no longer in the file, such as forgotten ones."""
        if snapshot is not self._seen:
            live = {note.id: note for note in snapshot.notes}
            changed = {
                key
                for key, old in self._live.items()
                if (current := live.get(key)) is not old and current != old
            }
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
        self._uncache(ids)

    def _uncache(self, ids: set[str]) -> None:
        if not ids:
            return
        for cache in (self._recognized, self._partial, self._prints, self._keys):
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
            tuple((source["by"], source.get("source")) for source in row["sources"])
            if "sources" in row
            else (),
            tuple(row.get("topics", ())),
            tuple(row.get("classes", ())),
        )
        bag = self._bags.get(key)
        if bag is None:
            self._bags[key] = bag = recall.terms_for(row)
        return bag

    def _print(self, note: Note) -> Fingerprint:
        made = self._prints.get(note)
        if made is None:
            self._prints[note] = made = recall.comparison_print(note.text)
        return made

    def _usage_snapshot(self) -> tuple[dict[str, str], str | None]:
        """Cache last reads and coverage until the receipt logs change."""
        stamp = receipt_log.stamp(self._file.sidecar.receipts)
        if stamp != self._usage[0]:
            try:
                records, _ = receipt_log.read(self._file.sidecar.receipts)
            except StorageError:
                records = []
            self._usage = (stamp, *receipts.usage(records))
        return self._usage[1:]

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
