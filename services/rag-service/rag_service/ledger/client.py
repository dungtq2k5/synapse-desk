"""The durable ledger row, written through `ingestion-service`.

`ai_generations` has ONE writer. Service-per-database means this service does
not reach into postgres_ingestion to append its own spend — it asks the owner,
over `AiLedgerService.RecordGeneration`.

**Every write here is shielded from cancellation**, and that is not defensive
habit: it closes a metering hole that hides inside the metering design. When a
user cancels a streamed answer, the request task is canceled, and with
`asyncio.create_task` the cancellation propagates to children — so the ledger
write is exactly the thing that dies. Partial generation is real spend, and the
natural implementation is the one that fails to record it.
"""

from __future__ import annotations

import asyncio
import dataclasses
import enum
import json
import logging
import time
import uuid
from dataclasses import dataclass, field
from datetime import UTC, datetime

import grpc

from rag_service.common.metadata import system_metadata
from rag_service.generated.synapsedesk.ingestion import ledger_pb2, ledger_pb2_grpc
from rag_service.ledger.quota import COUNTER_TTL_SECONDS
from rag_service.pricing import estimate_cost_micros

logger = logging.getLogger(__name__)

#: Longer than a normal deadline would be, because this call is made AFTER the
#: work is done and its failure costs a ledger row rather than a response.
LEDGER_DEADLINE_SECONDS = 5.0


@dataclass
class GenerationEntry:
    organization_id: str
    purpose: str
    model_name: str
    prompt_tokens: int = 0
    completion_tokens: int = 0
    user_id: str | None = None
    ticket_id: str | None = None
    latency_ms: int | None = None
    status: str = "SUCCESS"
    content: str | None = None
    retrieved_chunk_ids: list[str] = field(default_factory=list)
    cited_chunk_ids: list[str] = field(default_factory=list)
    #: How many attachment PARTS the generation was given.
    #:
    #: The axis `empty_retrieval_rate` was missing. An answer grounded in a
    #: user's own file retrieves nothing correctly -- the corpus was never the
    #: intended source -- and without this the row is indistinguishable from one
    #: where the corpus should have answered and did not.
    #:
    #: Parts, not files attached: a skipped attachment did not ground anything.
    attachment_count: int = 0
    #: Minted here, so the caller knows the row's id without waiting for the
    #: ledger, and a write retried with it is the same row.
    generation_id: str = field(default_factory=lambda: str(uuid.uuid4()))
    #: When the generation happened: the row's created_at, so a write that
    #: lands late still counts toward the cycle it was charged in.
    occurred_at: datetime = field(default_factory=lambda: datetime.now(UTC))


#: The outbox: every entry waits here until ingestion has committed its row.
#: A hash of id -> entry, a sorted set of id -> when it is next due, and a hash
#: of entries ingestion refused for good, kept for an operator.
OUTBOX_ENTRIES = "ai-outbox:entries"
OUTBOX_DUE = "ai-outbox:due"
OUTBOX_DEAD = "ai-outbox:dead"
#: id -> when the entry first entered the outbox, for the oldest entry's age.
OUTBOX_ENQUEUED = "ai-outbox:enqueued"

#: How long the request's own send has before the drainer may also try it.
INLINE_GRACE_SECONDS = 30
#: The drainer's backoff: 5 s doubling, at most 5 minutes between attempts.
BACKOFF_BASE_SECONDS = 5
BACKOFF_MAX_SECONDS = 300

#: Refusals a retry can never turn into a row: the request itself is wrong.
#: Every other failure (no channel, a deadline, UNAVAILABLE) is retried.
NON_RETRYABLE = frozenset(
    {
        grpc.StatusCode.INVALID_ARGUMENT,
        grpc.StatusCode.ALREADY_EXISTS,
        grpc.StatusCode.PERMISSION_DENIED,
        grpc.StatusCode.UNAUTHENTICATED,
        grpc.StatusCode.FAILED_PRECONDITION,
        grpc.StatusCode.NOT_FOUND,
        grpc.StatusCode.UNIMPLEMENTED,
    }
)


def quota_pending_key(organization_id: str, billing_cycle_start: datetime) -> str:
    """What the outbox still owes the ledger for one tenant's cycle, in micros.

    Beside the counter (`quota_counter_key`) and with its TTL, so the pair
    expires together. Reconciliation reads it: the counter minus this is what
    the ledger should already hold. An entry can outlive its key only after 70
    days of ledger outage.
    """
    return f"quota-pending:{organization_id}:{int(billing_cycle_start.timestamp())}"


#: Removes a delivered (or dead) entry and its cost from the pending sum, once:
#: two drainers settling the same id decrement once, because only the one whose
#: HDEL removed it goes on. KEYS: entries, due, pending, dead, enqueued.
#: ARGV: id, cost, dead record or "".
_SETTLE = """
if redis.call('HDEL', KEYS[1], ARGV[1]) == 0 then return 0 end
redis.call('ZREM', KEYS[2], ARGV[1])
redis.call('ZREM', KEYS[5], ARGV[1])
redis.call('DECRBY', KEYS[3], ARGV[2])
if ARGV[3] ~= '' then redis.call('HSET', KEYS[4], ARGV[1], ARGV[3]) end
return 1
"""


#: Moves a dead entry back to the outbox, due now, and its cost back into the
#: pending sum; once, because only the call whose HDEL removed it goes on.
#: KEYS: dead, entries, due, enqueued, pending. ARGV: id, entry, now, cost, TTL.
_REPLAY = """
if redis.call('HDEL', KEYS[1], ARGV[1]) == 0 then return 0 end
redis.call('HSET', KEYS[2], ARGV[1], ARGV[2])
redis.call('ZADD', KEYS[3], ARGV[3], ARGV[1])
redis.call('ZADD', KEYS[4], ARGV[3], ARGV[1])
redis.call('INCRBY', KEYS[5], ARGV[4])
redis.call('EXPIRE', KEYS[5], ARGV[5])
return 1
"""


class LedgerClient:
    """Writes to the one ledger, through an outbox in Redis.

    The generation already happened and already cost money, so a write that
    fails never fails the request: the entry waits in the outbox, and a drainer
    retries it until ingestion commits it. The caller minted its id, so a retry
    is the same row however often it is sent.

    **What can still be lost, and who says so.** The site charges the counter,
    then awaits `record`, which puts the entry in the outbox: two Redis
    commands in a row. A process that dies between them loses that one entry,
    with the counter keeping its charge; reconciliation then finds the counter
    above the ledger plus the pending sum, and logs it at error. When Redis
    itself refuses the outbox, the entry is sent directly instead, and lost only
    if the ledger is down too, logged at error as spend lost.
    """

    def __init__(self, channel: grpc.aio.Channel, redis_client) -> None:
        self._stub = ledger_pb2_grpc.AiLedgerServiceStub(channel)
        self._redis = redis_client
        self._settle = redis_client.register_script(_SETTLE)
        #: Held so a shutdown can await them. Without a reference, a task that
        #: nothing awaits can be garbage-collected mid-flight.
        self._pending: set[asyncio.Task] = set()

    async def record(self, entry: GenerationEntry, cycle_start: datetime, /) -> None:
        """Puts the entry in the outbox, then sends it in the background.

        Shielded: canceling the request must not cancel the bookkeeping for a
        generation it already paid for.
        """
        await asyncio.shield(self._record(entry, cycle_start))

    async def _record(self, entry: GenerationEntry, cycle_start: datetime) -> None:
        cost = _cost(entry)
        pending = quota_pending_key(entry.organization_id, cycle_start)
        stored = _dump(entry, cycle_start, attempts=0)
        try:
            async with self._redis.pipeline(transaction=True) as pipe:
                pipe.hset(OUTBOX_ENTRIES, entry.generation_id, stored)
                pipe.zadd(
                    OUTBOX_DUE, {entry.generation_id: _now() + INLINE_GRACE_SECONDS}
                )
                pipe.zadd(OUTBOX_ENQUEUED, {entry.generation_id: _now()})
                pipe.incrby(pending, cost)
                pipe.expire(pending, COUNTER_TTL_SECONDS)
                await pipe.execute()
        except Exception as error:
            logger.exception(
                "Ledger outbox unreachable for %s (%s): %s; sending directly",
                entry.organization_id,
                entry.purpose,
                error,
            )
            if await self._send(entry) is not _Sent.OK:
                logger.exception(
                    "Spend lost: Redis and ledger both unreachable for %s (%s), %d micros",
                    entry.organization_id,
                    entry.purpose,
                    cost,
                )
            return

        task = asyncio.create_task(self._deliver(entry, cycle_start, attempts=0))
        self._pending.add(task)
        task.add_done_callback(self._pending.discard)

    async def drain_due(self, limit: int = 100) -> int:
        """Sends every outbox entry whose time has come. Returns how many."""
        ids = await self._redis.zrangebyscore(
            OUTBOX_DUE, "-inf", _now(), start=0, num=limit
        )
        for generation_id in ids:
            stored = await self._redis.hget(OUTBOX_ENTRIES, generation_id)
            if stored is None:
                # Settled by another drainer since the read.
                await self._redis.zrem(OUTBOX_DUE, generation_id)
                continue
            entry, cycle_start, attempts = _load(stored)
            await self._deliver(entry, cycle_start, attempts)
        return len(ids)

    async def health(self) -> tuple[int, int, int]:
        """(entries waiting, the oldest one's age in seconds, dead entries)."""
        async with self._redis.pipeline(transaction=False) as pipe:
            pipe.hlen(OUTBOX_ENTRIES)
            pipe.zrange(OUTBOX_ENQUEUED, 0, 0, withscores=True)
            pipe.hlen(OUTBOX_DEAD)
            entries, oldest, dead = await pipe.execute()
        age = int(_now() - oldest[0][1]) if oldest else 0
        return entries, max(0, age), dead

    async def run_drainer(self, interval_s: float = 5.0) -> None:
        """Drains the outbox until canceled; a failed pass is logged and retried."""
        while True:
            try:
                await self.drain_due()
            except Exception:
                logger.exception("Ledger outbox drain failed")
            await asyncio.sleep(interval_s)

    async def _deliver(
        self, entry: GenerationEntry, cycle_start: datetime, attempts: int
    ) -> None:
        outcome = await self._send(entry, attempts)
        pending = quota_pending_key(entry.organization_id, cycle_start)
        keys = [OUTBOX_ENTRIES, OUTBOX_DUE, pending, OUTBOX_DEAD, OUTBOX_ENQUEUED]
        cost = _cost(entry)
        if outcome is _Sent.OK:
            await self._settle(keys=keys, args=[entry.generation_id, cost, ""])
        elif outcome is _Sent.REFUSED:
            await self._settle(
                keys=keys,
                args=[
                    entry.generation_id,
                    cost,
                    _dump(entry, cycle_start, attempts + 1),
                ],
            )
        else:
            delay = min(BACKOFF_MAX_SECONDS, BACKOFF_BASE_SECONDS * 2**attempts)
            async with self._redis.pipeline(transaction=True) as pipe:
                pipe.hset(
                    OUTBOX_ENTRIES,
                    entry.generation_id,
                    _dump(entry, cycle_start, attempts + 1),
                )
                pipe.zadd(OUTBOX_DUE, {entry.generation_id: _now() + delay})
                await pipe.execute()

    async def _send(self, entry: GenerationEntry, attempts: int = 0) -> _Sent:
        request = ledger_pb2.RecordGenerationRequest(
            organization_id=entry.organization_id,
            purpose=entry.purpose,
            model_name=entry.model_name,
            prompt_tokens=entry.prompt_tokens,
            completion_tokens=entry.completion_tokens,
            status=entry.status,
            retrieved_chunk_ids=entry.retrieved_chunk_ids,
            cited_chunk_ids=entry.cited_chunk_ids,
            attachment_count=entry.attachment_count,
            generation_id=entry.generation_id,
        )
        request.occurred_at.FromDatetime(entry.occurred_at)
        if entry.user_id:
            request.user_id = entry.user_id
        if entry.ticket_id:
            request.ticket_id = entry.ticket_id
        if entry.latency_ms is not None:
            request.latency_ms = entry.latency_ms
        if entry.content is not None:
            request.content = entry.content

        try:
            await self._stub.RecordGeneration(
                request,
                timeout=LEDGER_DEADLINE_SECONDS,
                # The ledger serves system callers only: this service, for
                # the tenant it generated for.
                metadata=system_metadata(entry.organization_id),
            )
        except grpc.aio.AioRpcError as error:
            refused = error.code() in NON_RETRYABLE
            self._log_failure(
                entry,
                attempts,
                refused,
                f"{error.code().name} {error.details()}",
            )
            return _Sent.REFUSED if refused else _Sent.RETRY
        except Exception as error:
            self._log_failure(entry, attempts, False, str(error))
            return _Sent.RETRY
        return _Sent.OK

    @staticmethod
    def _log_failure(
        entry: GenerationEntry, attempts: int, refused: bool, reason: str
    ) -> None:
        """An entry's first failure, or a refusal, at error with its traceback;
        a later retry at warning, counted. A long outage repeats the same
        failure for every entry every few minutes, and that would bury the line
        that matters: the outbox's depth and age gauges keep it loud instead.
        """
        what = (
            "refused, kept for an operator" if refused else "failed, kept in the outbox"
        )
        if refused or attempts == 0:
            logger.exception(
                "Ledger write for %s (%s) %s: %s",
                entry.organization_id,
                entry.purpose,
                what,
                reason,
            )
            return
        logger.warning(
            "Ledger write for %s (%s) %s again, attempt %d: %s",
            entry.organization_id,
            entry.purpose,
            what,
            attempts + 1,
            reason,
        )

    async def drain(self, timeout: float = 5.0) -> None:  # noqa: ASYNC109  # NOSONAR S7483 — see docstring
        """Waits for in-flight writes at shutdown.

        Without it, a graceful shutdown drops exactly the rows that recorded the
        last requests before it — the ones most likely to be under
        investigation when someone restarts a service.

        ASYNC109 asks for `asyncio.timeout()` at the call site instead of a
        `timeout` parameter, and that advice is WRONG here — it would invert
        what this method is for. `asyncio.timeout()` CANCELS the operation it
        wraps; `asyncio.wait(..., timeout=)` merely stops waiting and hands back
        whatever is still pending. Verified: with the current form an in-flight
        write completes after the wait returns, and under either
        `asyncio.timeout()` refactor (wrapping a `gather` or awaiting the task)
        the same write is canceled.
        """
        if not self._pending:
            return

        await asyncio.wait(set(self._pending), timeout=timeout)


class _Sent(enum.Enum):
    OK = "ok"
    RETRY = "retry"
    REFUSED = "refused"


def _now() -> float:
    return time.time()


def _cost(entry: GenerationEntry) -> int:
    """What the site charged for this entry: the same estimate from the same tokens."""
    return estimate_cost_micros(
        entry.model_name, entry.prompt_tokens, entry.completion_tokens
    )


def _dump(entry: GenerationEntry, cycle_start: datetime, attempts: int) -> str:
    fields: dict[str, object] = {
        **dataclasses.asdict(entry),
        "occurred_at": entry.occurred_at.isoformat(),
    }
    return json.dumps(
        {"entry": fields, "cycle_start": cycle_start.isoformat(), "attempts": attempts}
    )


def _load(stored: str) -> tuple[GenerationEntry, datetime, int]:
    record = json.loads(stored)
    fields = record["entry"]
    fields["occurred_at"] = datetime.fromisoformat(fields["occurred_at"])
    return (
        GenerationEntry(**fields),
        datetime.fromisoformat(record["cycle_start"]),
        record["attempts"],
    )


async def dead_entries(redis_client) -> dict[str, str]:
    """Every entry the ledger refused, by id, as stored: what an operator reads."""
    return await redis_client.hgetall(OUTBOX_DEAD)


async def replay_dead(redis_client, generation_id: str) -> bool:
    """Puts a refused entry back in the outbox, due now, with its attempts reset
    and its cost back in the pending sum, once its cause is fixed. False when
    no dead entry has that id. Redis only: the drainer does the sending.
    """
    stored = await redis_client.hget(OUTBOX_DEAD, generation_id)
    if stored is None:
        return False
    entry, cycle_start, _ = _load(stored)
    pending = quota_pending_key(entry.organization_id, cycle_start)
    replay = redis_client.register_script(_REPLAY)
    return bool(
        await replay(
            keys=[OUTBOX_DEAD, OUTBOX_ENTRIES, OUTBOX_DUE, OUTBOX_ENQUEUED, pending],
            args=[
                generation_id,
                _dump(entry, cycle_start, attempts=0),
                _now(),
                _cost(entry),
                COUNTER_TTL_SECONDS,
            ],
        )
    )
