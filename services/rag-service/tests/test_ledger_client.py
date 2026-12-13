"""The ledger client and its outbox, against a real Redis and a faked stub.

What each write asks ingestion for, and what happens to the spend when
ingestion, Redis or both can't take it.
"""

from __future__ import annotations

import asyncio
import json
import logging
from datetime import UTC, datetime
from typing import Any

import grpc
import pytest

from rag_service.ledger.client import (
    OUTBOX_DEAD,
    OUTBOX_DUE,
    OUTBOX_ENQUEUED,
    OUTBOX_ENTRIES,
    GenerationEntry,
    LedgerClient,
    quota_pending_key,
    replay_dead,
)
from rag_service.ledger.quota import COUNTER_TTL_SECONDS
from rag_service.pricing import estimate_cost_micros
from rag_service.settings import resolve_ai_settings

CYCLE = datetime(2026, 8, 1, tzinfo=UTC)
MODEL = resolve_ai_settings("FAST").generation_model


def _rpc_error(code: grpc.StatusCode) -> grpc.aio.AioRpcError:
    return grpc.aio.AioRpcError(
        code, grpc.aio.Metadata(), grpc.aio.Metadata(), details="from the stub"
    )


class _Ledger:
    """Ingestion, as far as the client can tell: one row per id, as the real
    ledger keeps; optionally failing the next few calls."""

    def __init__(self, failures: list | None = None, delay: float = 0.0) -> None:
        self.requests: list = []
        self.rows: dict[str, object] = {}
        self.failures = list(failures or [])
        self.delay = delay

    async def RecordGeneration(self, request, **_options):
        self.requests.append(request)
        if self.delay:
            await asyncio.sleep(self.delay)
        if self.failures:
            raise self.failures.pop(0)
        self.rows.setdefault(request.generation_id, request)
        return None


class _DownRedis:
    """A Redis that refuses everything, as one that is unreachable does."""

    def register_script(self, _script):
        return None

    def pipeline(self, **_options):
        raise ConnectionError("Redis is down")


class _Channel:
    """A gRPC channel whose `RecordGeneration` is the fake ledger's."""

    def __init__(self, ledger: _Ledger) -> None:
        self.ledger = ledger

    def unary_unary(self, path, *_args, **_kwargs):
        if path == "/synapsedesk.ingestion.AiLedgerService/RecordGeneration":
            return self.ledger.RecordGeneration
        return None


def _client(redis_client, ledger: _Ledger) -> LedgerClient:
    return LedgerClient(_Channel(ledger), redis_client)  # type: ignore[bad-argument-type]


def _entry(**overrides) -> GenerationEntry:
    fields: dict[str, Any] = {
        "organization_id": "org-1",
        "purpose": "DRAFT",
        "model_name": MODEL,
        "prompt_tokens": 1_000,
        "completion_tokens": 200,
    } | overrides
    return GenerationEntry(**fields)


def _cost(entry: GenerationEntry) -> int:
    return estimate_cost_micros(
        entry.model_name, entry.prompt_tokens, entry.completion_tokens
    )


async def _settled(client: LedgerClient) -> None:
    await asyncio.gather(*client._pending)


# ------------------------------------------------------------------ the entry


def test_each_entry_mints_its_own_id_and_time():
    first, second = _entry(), _entry()

    assert first.generation_id != second.generation_id
    assert len(first.generation_id) == 36
    assert first.occurred_at.tzinfo is UTC


def test_the_pending_key_is_the_counter_s_twin():
    # Node's reconciliation reads it: the same literal pins both sides.
    assert quota_pending_key("org-1", CYCLE) == "quota-pending:org-1:1785542400"


# ------------------------------------------------------------------ delivered


async def test_a_delivered_entry_carries_its_id_and_time_and_leaves_no_trace(
    redis_client,
):
    ledger = _Ledger()
    client = _client(redis_client, ledger)
    occurred = datetime(2026, 8, 30, 23, 59, 59, 250_000, tzinfo=UTC)
    entry = _entry(occurred_at=occurred)

    await client.record(entry, CYCLE)
    await _settled(client)

    [request] = ledger.requests
    assert request.generation_id == entry.generation_id
    assert request.occurred_at.ToDatetime(tzinfo=UTC) == occurred
    assert await redis_client.hlen(OUTBOX_ENTRIES) == 0
    assert await redis_client.zcard(OUTBOX_DUE) == 0
    assert int(await redis_client.get(quota_pending_key("org-1", CYCLE))) == 0


async def test_a_recorded_entry_waits_in_the_outbox_with_its_cost_until_sent(
    redis_client,
):
    ledger = _Ledger(delay=0.2)
    client = _client(redis_client, ledger)
    entry = _entry()

    await client.record(entry, CYCLE)

    pending = quota_pending_key("org-1", CYCLE)
    stored = json.loads(await redis_client.hget(OUTBOX_ENTRIES, entry.generation_id))
    assert stored["entry"]["generation_id"] == entry.generation_id
    assert stored["cycle_start"] == CYCLE.isoformat()
    assert int(await redis_client.get(pending)) == _cost(entry)
    # Beside the counter, with its TTL: a cycle's keys expire together.
    assert (
        COUNTER_TTL_SECONDS - 5
        <= await redis_client.ttl(pending)
        <= COUNTER_TTL_SECONDS
    )
    await _settled(client)


# ------------------------------------------------------------------ retried


async def test_a_failed_send_stays_in_the_outbox_and_the_drainer_delivers_it(
    redis_client, caplog
):
    ledger = _Ledger(failures=[_rpc_error(grpc.StatusCode.UNAVAILABLE)])
    client = _client(redis_client, ledger)
    entry = _entry()

    with caplog.at_level(logging.ERROR):
        await client.record(entry, CYCLE)
        await _settled(client)

    assert ledger.rows == {}
    stored = json.loads(await redis_client.hget(OUTBOX_ENTRIES, entry.generation_id))
    assert stored["attempts"] == 1
    assert (
        "Ledger write for org-1 (DRAFT) failed, kept in the outbox: UNAVAILABLE"
        in caplog.text
    )
    # Backed off, not due at once.
    assert await client.drain_due() == 0

    await redis_client.zadd(OUTBOX_DUE, {entry.generation_id: 0})
    assert await client.drain_due() == 1

    assert list(ledger.rows) == [entry.generation_id]
    assert [r.generation_id for r in ledger.requests] == [entry.generation_id] * 2
    assert await redis_client.hlen(OUTBOX_ENTRIES) == 0
    assert int(await redis_client.get(quota_pending_key("org-1", CYCLE))) == 0


async def test_an_entry_s_first_failure_is_an_error_and_its_retries_warnings(
    redis_client, caplog
):
    unavailable = _rpc_error(grpc.StatusCode.UNAVAILABLE)
    ledger = _Ledger(failures=[unavailable, unavailable])
    client = _client(redis_client, ledger)
    entry = _entry()

    with caplog.at_level(logging.WARNING, logger="rag_service.ledger.client"):
        await client.record(entry, CYCLE)
        await _settled(client)
        await redis_client.zadd(OUTBOX_DUE, {entry.generation_id: 0})
        await client.drain_due()

    first, second = caplog.records
    assert (first.levelname, first.exc_info is not None) == ("ERROR", True)
    assert first.getMessage() == (
        "Ledger write for org-1 (DRAFT) failed, kept in the outbox: "
        "UNAVAILABLE from the stub"
    )
    assert (second.levelname, second.exc_info) == ("WARNING", None)
    assert second.getMessage() == (
        "Ledger write for org-1 (DRAFT) failed, kept in the outbox again, "
        "attempt 2: UNAVAILABLE from the stub"
    )


async def test_a_send_that_never_reaches_a_channel_is_retried_too(redis_client):
    ledger = _Ledger(failures=[RuntimeError("no channel")])
    client = _client(redis_client, ledger)
    entry = _entry()

    await client.record(entry, CYCLE)
    await _settled(client)

    assert await redis_client.hexists(OUTBOX_ENTRIES, entry.generation_id)
    assert not await redis_client.hexists(OUTBOX_DEAD, entry.generation_id)


@pytest.mark.parametrize("attempts", [0, 1, 6])
async def test_the_backoff_doubles_from_5_seconds_up_to_5_minutes(
    redis_client, attempts, monkeypatch
):
    from rag_service.ledger import client as client_module

    monkeypatch.setattr(client_module, "_now", lambda: 1_000.0)
    ledger = _Ledger(failures=[_rpc_error(grpc.StatusCode.UNAVAILABLE)])
    client = _client(redis_client, ledger)
    entry = _entry()

    await client._deliver(entry, CYCLE, attempts)

    due = await redis_client.zscore(OUTBOX_DUE, entry.generation_id)
    assert due == 1_000.0 + {0: 5, 1: 10, 6: 300}[attempts]


# ------------------------------------------------------------------ refused


@pytest.mark.parametrize(
    "code", [grpc.StatusCode.INVALID_ARGUMENT, grpc.StatusCode.ALREADY_EXISTS]
)
async def test_a_refusal_goes_to_the_dead_list_and_leaves_the_pending_sum(
    redis_client, code, caplog
):
    ledger = _Ledger(failures=[_rpc_error(code)])
    client = _client(redis_client, ledger)
    entry = _entry()

    with caplog.at_level(logging.ERROR):
        await client.record(entry, CYCLE)
        await _settled(client)

    assert not await redis_client.hexists(OUTBOX_ENTRIES, entry.generation_id)
    assert await redis_client.zcard(OUTBOX_DUE) == 0
    dead = json.loads(await redis_client.hget(OUTBOX_DEAD, entry.generation_id))
    assert dead["entry"]["generation_id"] == entry.generation_id
    # Out of the pending sum: reconciliation then sees the counter above the
    # ledger, and says so.
    assert int(await redis_client.get(quota_pending_key("org-1", CYCLE))) == 0
    assert (
        f"Ledger write for org-1 (DRAFT) refused, kept for an operator: {code.name}"
        in caplog.text
    )


# ------------------------------------------------------------------ Redis down


async def test_with_redis_down_the_entry_is_sent_directly_and_the_error_logged(caplog):
    ledger = _Ledger()
    client = _client(_DownRedis(), ledger)
    entry = _entry()

    with caplog.at_level(logging.ERROR):
        await client.record(entry, CYCLE)

    # Awaited: sent before record returns, with the same id.
    assert list(ledger.rows) == [entry.generation_id]
    assert "Ledger outbox unreachable for org-1 (DRAFT)" in caplog.text
    assert "Spend lost" not in caplog.text


async def test_with_redis_and_the_ledger_both_down_the_spend_is_logged_as_lost(
    caplog,
):
    ledger = _Ledger(failures=[_rpc_error(grpc.StatusCode.UNAVAILABLE)])
    client = _client(_DownRedis(), ledger)
    entry = _entry()

    with caplog.at_level(logging.ERROR):
        await client.record(entry, CYCLE)

    assert ledger.rows == {}
    assert (
        "Spend lost: Redis and ledger both unreachable for org-1 (DRAFT), "
        f"{_cost(entry)} micros"
    ) in caplog.text


# ------------------------------------------------------------------ two drainers


async def test_two_drainers_sending_one_entry_make_one_row_and_settle_once(
    redis_client,
):
    ledger = _Ledger(delay=0.05)
    first, second = _client(redis_client, ledger), _client(redis_client, ledger)
    entry = _entry()
    other = _entry()
    await first.record(entry, CYCLE)
    await first.record(other, CYCLE)
    await _settled(first)
    # `entry` is back in the outbox, as if its first send had been lost.
    pending = quota_pending_key("org-1", CYCLE)
    await redis_client.incrby(pending, _cost(entry))
    from rag_service.ledger.client import _dump

    await redis_client.hset(OUTBOX_ENTRIES, entry.generation_id, _dump(entry, CYCLE, 1))
    await redis_client.zadd(OUTBOX_DUE, {entry.generation_id: 0})

    await asyncio.gather(first.drain_due(), second.drain_due())

    assert sorted(ledger.rows) == sorted([entry.generation_id, other.generation_id])
    assert int(await redis_client.get(pending)) == 0


async def test_settling_one_entry_twice_decrements_its_pending_sum_once(redis_client):
    ledger = _Ledger(delay=0.2)
    client = _client(redis_client, ledger)
    entry, other = _entry(), _entry()
    await client.record(entry, CYCLE)
    await client.record(other, CYCLE)
    pending = quota_pending_key("org-1", CYCLE)
    keys = [OUTBOX_ENTRIES, OUTBOX_DUE, pending, OUTBOX_DEAD, OUTBOX_ENQUEUED]

    settled = [
        await client._settle(keys=keys, args=[entry.generation_id, _cost(entry), ""])
        for _ in range(2)
    ]

    assert settled == [1, 0]
    assert int(await redis_client.get(pending)) == _cost(other)
    await _settled(client)


# ------------------------------------------------------------------ shutdown


async def test_shutdown_with_nothing_in_flight_returns_at_once(redis_client):
    client = _client(redis_client, _Ledger())

    await asyncio.wait_for(client.drain(), timeout=1)


async def test_shutdown_waits_for_a_write_in_flight(redis_client):
    ledger = _Ledger(delay=0.05)
    client = _client(redis_client, ledger)
    entry = _entry()
    await client.record(entry, CYCLE)

    await client.drain(timeout=5)

    assert list(ledger.rows) == [entry.generation_id]


async def test_shutdown_leaves_an_unsent_entry_in_the_outbox(redis_client):
    ledger = _Ledger(delay=5.0)
    client = _client(redis_client, ledger)
    entry = _entry()
    await client.record(entry, CYCLE)

    await client.drain(timeout=0.05)

    assert await redis_client.hexists(OUTBOX_ENTRIES, entry.generation_id)
    for task in client._pending:
        task.cancel()


async def test_one_drain_pass_sends_at_most_100_entries(redis_client):
    unavailable = _rpc_error(grpc.StatusCode.UNAVAILABLE)
    ledger = _Ledger(failures=[unavailable] * 101)
    client = _client(redis_client, ledger)
    for _ in range(101):
        await client.record(_entry(), CYCLE)
    await _settled(client)
    due = {key: 0 for key in await redis_client.hkeys(OUTBOX_ENTRIES)}
    await redis_client.zadd(OUTBOX_DUE, due)

    assert await client.drain_due() == 100
    assert await client.drain_due() == 1


async def test_the_drainer_keeps_draining_past_a_failed_pass(redis_client, caplog):
    unavailable = _rpc_error(grpc.StatusCode.UNAVAILABLE)
    ledger = _Ledger(failures=[unavailable])
    client = _client(redis_client, ledger)
    entry = _entry()
    await client.record(entry, CYCLE)
    await _settled(client)
    await redis_client.zadd(OUTBOX_DUE, {entry.generation_id: 0})
    passes = 0
    real_drain_due = client.drain_due

    async def drain_due():
        nonlocal passes
        passes += 1
        if passes == 1:
            raise ConnectionError("Redis blinked")
        return await real_drain_due()

    client.drain_due = drain_due  # type: ignore[method-assign]

    with caplog.at_level(logging.ERROR, logger="rag_service.ledger.client"):
        drainer = asyncio.create_task(client.run_drainer(interval_s=0.01))
        try:
            for _ in range(200):
                if ledger.rows:
                    break
                await asyncio.sleep(0.01)
        finally:
            drainer.cancel()

    assert list(ledger.rows) == [entry.generation_id]
    assert passes >= 2
    assert "Ledger outbox drain failed" in caplog.messages


# ------------------------------------------------------------------ for operators


async def test_the_oldest_entry_s_age_and_the_counts_are_what_waits(
    redis_client, monkeypatch
):
    from rag_service.ledger import client as client_module

    clock = iter([1_000.0, 1_000.0, 1_060.0, 1_060.0, 1_090.0])
    monkeypatch.setattr(client_module, "_now", lambda: next(clock))
    ledger = _Ledger(delay=5.0)
    client = _client(redis_client, ledger)
    assert await client.health() == (0, 0, 0)
    await client.record(_entry(), CYCLE)  # enqueued at 1,000
    await client.record(_entry(), CYCLE)  # enqueued at 1,060
    await redis_client.hset(OUTBOX_DEAD, "refused-1", "{}")

    assert await client.health() == (2, 90, 1)
    for task in client._pending:
        task.cancel()


async def test_a_settled_entry_leaves_the_enqueued_set_too(redis_client):
    ledger = _Ledger(delay=0.2)
    client = _client(redis_client, ledger)
    entry = _entry()

    await client.record(entry, CYCLE)
    assert await redis_client.zscore(OUTBOX_ENQUEUED, entry.generation_id) is not None
    await _settled(client)

    assert await redis_client.zcard(OUTBOX_ENQUEUED) == 0
    assert await client.health() == (0, 0, 0)


async def test_a_replayed_dead_entry_is_due_again_with_its_cost_pending_once(
    redis_client,
):
    ledger = _Ledger(failures=[_rpc_error(grpc.StatusCode.INVALID_ARGUMENT)])
    client = _client(redis_client, ledger)
    entry = _entry()
    await client.record(entry, CYCLE)
    await _settled(client)
    pending = quota_pending_key("org-1", CYCLE)
    assert int(await redis_client.get(pending)) == 0

    assert await replay_dead(redis_client, entry.generation_id) is True
    assert await replay_dead(redis_client, entry.generation_id) is False

    assert not await redis_client.hexists(OUTBOX_DEAD, entry.generation_id)
    stored = json.loads(await redis_client.hget(OUTBOX_ENTRIES, entry.generation_id))
    assert stored["attempts"] == 0
    assert int(await redis_client.get(pending)) == _cost(entry)
    assert await redis_client.zscore(OUTBOX_ENQUEUED, entry.generation_id) is not None
    # Due now: the next drain sends it, and this time the ledger takes it.
    assert await client.drain_due() == 1
    assert list(ledger.rows) == [entry.generation_id]
    assert int(await redis_client.get(pending)) == 0


async def test_the_replay_tool_lists_and_replays_dead_entries(redis_client):
    from rag_service.ledger.replay import USAGE, run

    ledger = _Ledger(failures=[_rpc_error(grpc.StatusCode.INVALID_ARGUMENT)])
    client = _client(redis_client, ledger)
    assert await run(["list"], redis_client) == (0, "No dead entries.")
    entry, other = _entry(), _entry(purpose="SUMMARY")
    ledger.failures.append(_rpc_error(grpc.StatusCode.INVALID_ARGUMENT))
    await client.record(entry, CYCLE)
    await client.record(other, CYCLE)
    await _settled(client)

    code, listed = await run(["list"], redis_client)
    assert code == 0
    # One line per entry, by id, as stored.
    lines = listed.split("\n")
    assert [line.split(" ", 1)[0] for line in lines] == sorted(
        [entry.generation_id, other.generation_id]
    )
    purposes = {json.loads(line.split(" ", 1)[1])["entry"]["purpose"] for line in lines}
    assert purposes == {"DRAFT", "SUMMARY"}
    assert await run(["replay", entry.generation_id], redis_client) == (
        0,
        f"Replayed {entry.generation_id}: back in the outbox, due now.",
    )
    assert await run(["replay", entry.generation_id], redis_client) == (
        1,
        f"No dead entry {entry.generation_id}.",
    )
    assert await run([], redis_client) == (2, USAGE)
    assert await run(["replay"], redis_client) == (2, USAGE)


async def test_the_outbox_rpc_answers_the_three_numbers():
    from rag_service.generated.synapsedesk.rag import rag_pb2
    from rag_service.server import LedgerOutboxServicer

    class _Health:
        async def health(self):
            return 4, 120, 1

    response = await LedgerOutboxServicer(_Health()).GetLedgerOutbox(  # type: ignore[bad-argument-type]
        rag_pb2.LedgerOutboxRequest(),
        None,  # type: ignore[bad-argument-type]
    )

    assert (
        response.entries,
        response.oldest_age_seconds,
        response.dead_entries,
    ) == (4, 120, 1)


async def test_the_replay_tool_runs_with_only_redis_configured(redis_client, config):
    import os
    import sys

    async def tool(env: dict[str, str]) -> tuple[int | None, str, str]:
        child = await asyncio.create_subprocess_exec(
            sys.executable,
            "-m",
            "rag_service.ledger.replay",
            "list",
            env=env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        out, err = await asyncio.wait_for(child.communicate(), timeout=60)
        return child.returncode, out.decode(), err.decode()

    base = {"PATH": os.environ["PATH"]}
    listed = await tool(
        base | {"REDIS_URL": config.redis_url, "REDIS_DB": str(config.redis_db)}
    )
    refused = await tool(base)

    assert listed[:2] == (0, "No dead entries.\n")
    assert refused[0] == 1
    assert "REDIS_URL is not set" in refused[2]


async def test_two_operators_replaying_one_entry_at_once_put_its_cost_back_once(
    redis_client,
):
    ledger = _Ledger(failures=[_rpc_error(grpc.StatusCode.INVALID_ARGUMENT)])
    client = _client(redis_client, ledger)
    entry = _entry()
    await client.record(entry, CYCLE)
    await _settled(client)

    # Both read the dead entry before either moves it.
    replayed = await asyncio.gather(
        replay_dead(redis_client, entry.generation_id),
        replay_dead(redis_client, entry.generation_id),
    )

    assert sorted(replayed) == [False, True]
    pending = quota_pending_key("org-1", CYCLE)
    assert int(await redis_client.get(pending)) == _cost(entry)


async def test_the_replay_tool_s_entry_point_reads_redis_from_the_environment(
    redis_client, config, monkeypatch, capsys
):
    from rag_service.ledger.replay import USAGE, _main

    monkeypatch.setenv("REDIS_URL", config.redis_url)
    monkeypatch.setenv("REDIS_DB", str(config.redis_db))
    monkeypatch.setattr("sys.argv", ["replay", "list"])
    assert await _main() == 0
    assert capsys.readouterr() == ("No dead entries.\n", "")

    # A dead entry in the test database (not 0): listed from there, as text.
    client = _client(
        redis_client,
        _Ledger(failures=[_rpc_error(grpc.StatusCode.INVALID_ARGUMENT)]),
    )
    entry = _entry()
    await client.record(entry, CYCLE)
    await _settled(client)
    assert await _main() == 0
    out, err = capsys.readouterr()
    assert out.startswith(f"{entry.generation_id} {{")
    assert err == ""

    monkeypatch.setattr("sys.argv", ["replay"])
    assert await _main() == 2
    assert capsys.readouterr() == ("", USAGE + "\n")

    monkeypatch.delenv("REDIS_URL")
    with pytest.raises(
        SystemExit,
        match=r"^REDIS_URL is not set; load the service's environment first\.$",
    ):
        await _main()
