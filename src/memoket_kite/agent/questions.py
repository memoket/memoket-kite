"""Per-server ownership of pending consent and overlapping access requests."""

from __future__ import annotations

import secrets
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import TYPE_CHECKING

from memoket_kite.agent.access.reader import AccessRequest, SessionScopes, approval_digest
from memoket_kite.agent.access.secret_offers import CommittedError

if TYPE_CHECKING:
    import anyio
    from mcp.server.mcpserver import Context
    from mcp.types import ElicitRequest, InputRequiredResult

Scope = frozenset[str | bytes]


@dataclass
class Session:
    tasks: anyio.abc.TaskGroup
    once: SessionScopes = field(default_factory=SessionScopes)


def session_for(ctx: Context) -> Session | None:
    try:
        return ctx.request_context.lifespan_context
    except ValueError:  # Direct calls have no connection or consent.
        return None


@dataclass
class Question:
    op: str
    fingerprint: bytes
    session: Session | None
    done: anyio.Event
    request: AccessRequest | None = None
    offered: bytes | None = None
    scope: Scope = frozenset()
    choices: tuple[str, ...] = ()
    token: str | None = None
    deadline: float = 0

    @property
    def once(self) -> SessionScopes | None:
        return self.session.once if self.session else None


class PendingQuestions:
    """An operation owns its question until it finishes or defers to a single-use token."""

    def __init__(self, sdk, record_refusal: Callable[[str], Awaitable[None]]) -> None:
        self._sdk = sdk
        self._record_refusal = record_refusal
        self._pending: dict[str, Question] = {}
        self._in_flight: dict[Scope, anyio.Event] = {}
        self.declined: set[str | bytes] = set()

    def reserve(
        self, question: Question, request: AccessRequest, scope: Scope
    ) -> anyio.Event | None:
        """Claim the scope or return the event to wait on before checking again."""
        for other, done in self._in_flight.items():
            if scope & other:
                return done
        question.request = request
        question.scope = scope
        self._in_flight[scope] = question.done
        return None

    def _finish(self, question: Question) -> None:
        if self._in_flight.get(question.scope) is question.done:
            del self._in_flight[question.scope]
        question.done.set()

    async def abandon(self, token: str | None) -> bool:
        if token is None or (question := self._pending.pop(token, None)) is None:
            return False
        self._finish(question)
        await self._record_refusal(question.op)
        return True

    async def _expire(self, token: str, question: Question) -> None:
        with self._sdk.anyio.move_on_at(question.deadline):
            await question.done.wait()
        await self.abandon(token)

    async def defer(
        self,
        question: Question,
        request: ElicitRequest,
        choices: tuple[str, ...],
        limit: int,
        timeout: float,
    ) -> InputRequiredResult:
        assert question.session is not None
        token = secrets.token_hex(16)
        result = self._sdk.InputRequiredResult(
            input_requests={"permission": request}, request_state=token
        )
        while len(self._pending) >= limit:
            await self.abandon(next(iter(self._pending)))
        question.choices = choices
        question.deadline = self._sdk.anyio.current_time() + timeout
        question.session.tasks.start_soon(self._expire, token, question)
        self._pending[token] = question
        question.token = token
        return result

    @asynccontextmanager
    async def lifespan(self, _server):
        async with self._sdk.anyio.create_task_group() as tasks:
            session = Session(tasks)
            try:
                yield session
            finally:
                for token, question in list(self._pending.items()):
                    if question.session is session:
                        await self.abandon(token)
                tasks.cancel_scope.cancel()

    @asynccontextmanager
    async def operation(self, ctx: Context, op: str, inputs: object):
        question = None
        try:
            session = session_for(ctx)
            digest = approval_digest(op, inputs)
            if ctx.request_state is not None or ctx.input_responses is not None:
                question = self._pending.pop(ctx.request_state or "", None)
                if question is None:
                    raise self._sdk.ToolError("the question is no longer pending")
                question.token = None
                if (
                    question.session is not session
                    or question.fingerprint != digest
                    or question.deadline <= self._sdk.anyio.current_time()
                ):
                    raise self._sdk.ToolError(
                        "the request changed or the question is no longer pending"
                    )
            else:
                question = Question(op, digest, session, self._sdk.anyio.Event())
            yield question
        except BaseException as error:
            if not isinstance(error.__cause__, CommittedError):
                await self._record_refusal(op)
            raise
        finally:
            if question is not None and question.token is None:
                self._finish(question)
