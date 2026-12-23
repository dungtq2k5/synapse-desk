"""The real process, offline: how it stops while an answer is streaming.

Its generator is `offline.py`'s, slowed down so an answer takes about a second,
and ingestion's ledger is a stand-in served here. No provider is ever called.
"""

from __future__ import annotations

import asyncio
import os
import signal
import socket
import sys
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from typing import Any

import grpc
import pytest
from grpc_health.v1 import health_pb2, health_pb2_grpc

from rag_service.generated.synapsedesk.auth import common_pb2
from rag_service.generated.synapsedesk.ingestion import ledger_pb2, ledger_pb2_grpc
from rag_service.generated.synapsedesk.rag import rag_pb2, rag_pb2_grpc
from tests.conftest import FakeServicerContext

QUESTION = "annual leave carryover policy"
SERVING = health_pb2.HealthCheckResponse.SERVING
NOT_SERVING = health_pb2.HealthCheckResponse.NOT_SERVING

#: Runs the service with an answer of 10 pieces, 0.15 s apart.
SLOW = """
import asyncio, dataclasses
from rag_service import bootstrap, offline
quick = offline.OfflineGenerator.stream
async def stream(self, prompt, model, limit):
    async for delta in quick(self, prompt, model, limit):
        if delta.done:
            yield delta
            continue
        size = max(1, -(-len(delta.text) // 10))
        for at in range(0, len(delta.text), size):
            await asyncio.sleep(0.15)
            yield dataclasses.replace(delta, text=delta.text[at:at + size])
offline.OfflineGenerator.stream = stream
bootstrap.SHUTDOWN_GRACE_SECONDS = %g
asyncio.run(bootstrap.serve())
"""


class Ledger(ledger_pb2_grpc.AiLedgerServiceServicer):
    def __init__(self) -> None:
        self.recorded: list[ledger_pb2.RecordGenerationRequest] = []

    async def GetAiEntitlement(self, request, context):
        response = ledger_pb2.AiEntitlementResponse(
            budget_micros=10_000_000, ai_model_tier=common_pb2.AI_MODEL_TIER_FAST
        )
        response.billing_cycle_start.FromDatetime(datetime(2026, 12, 1, tzinfo=UTC))
        return response

    async def RecordGeneration(self, request, context):
        # Slower than the exit, so a write nobody waits for is never recorded.
        await asyncio.sleep(0.5)
        self.recorded.append(request)
        return ledger_pb2.RecordGenerationResponse(generation_id=request.generation_id)


class Service:
    def __init__(self, process, port, ledger) -> None:
        self.process, self.port, self.ledger = process, port, ledger
        self.log: list[str] = []
        self._logged = asyncio.Event()
        self.channel = grpc.aio.insecure_channel(f"127.0.0.1:{port}")
        # The health stubs' client class declares no methods.
        self.probe: Any = health_pb2_grpc.HealthStub(self.channel)
        self._reader = asyncio.ensure_future(self._read())

    async def _read(self) -> None:
        async for line in self.process.stderr:
            self.log.append(line.decode())
            self._logged.set()

    async def waits_for(self, text: str) -> None:
        async with asyncio.timeout(30):
            while not any(text in line for line in self.log):
                await self._logged.wait()
                self._logged.clear()

    def ask(self, tenant):
        metadata = FakeServicerContext(tenant.outsider()).invocation_metadata()
        return rag_pb2_grpc.RagServiceStub(self.channel).Chat(
            rag_pb2.ChatRequest(message=QUESTION), metadata=metadata, timeout=40
        )


@asynccontextmanager
async def started(grace: float = 30) -> AsyncIterator[Service]:
    # Only the two calls an answer makes; the stub declares the rest abstract.
    ledger = Ledger()  # pyrefly: ignore[bad-instantiation]
    ingestion = grpc.aio.server()
    ledger_pb2_grpc.add_AiLedgerServiceServicer_to_server(ledger, ingestion)
    ingestion_port = ingestion.add_insecure_port("127.0.0.1:0")
    await ingestion.start()
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    env = {
        **os.environ,
        "RAG_OFFLINE_MODEL": "true",
        "GEMINI_API_KEY": "",
        "GRPC_HOST": "127.0.0.1",
        "GRPC_PORT": str(port),
        "INGESTION_SERVICE_URL": f"127.0.0.1:{ingestion_port}",
    }
    process = await asyncio.create_subprocess_exec(
        sys.executable, "-c", SLOW % grace, env=env, stderr=asyncio.subprocess.PIPE
    )
    service = Service(process, port, ledger)
    try:
        await service.waits_for("listening on")
        yield service
    finally:
        if process.returncode is None:
            process.kill()
        await process.wait()
        await service.channel.close()
        await ingestion.stop(None)


@pytest.fixture
async def service(redis_client) -> AsyncIterator[Service]:
    async with started() as running:
        yield running


@pytest.mark.parametrize("sent", [signal.SIGTERM, signal.SIGINT])
async def test_a_stop_finishes_the_streaming_answer_refuses_the_rest_and_exits_0(
    service, seed, tenant_a, sent
) -> None:
    await seed(tenant_a.organization_id, text=QUESTION)
    watch = service.probe.Watch(health_pb2.HealthCheckRequest(service="readiness"))
    async with asyncio.timeout(20):
        while (await watch.read()).status != SERVING:
            pass
    answer = aiter(service.ask(tenant_a))
    frames = [await anext(answer)]
    assert frames[0].WhichOneof("payload") == "token"

    service.process.send_signal(sent)

    assert (await watch.read()).status == NOT_SERVING
    watch.cancel()
    await service.waits_for("Stopping")
    async with grpc.aio.insecure_channel(f"127.0.0.1:{service.port}") as late:
        with pytest.raises(grpc.aio.AioRpcError) as refused:
            await rag_pb2_grpc.RagServiceStub(late).Search(
                rag_pb2.SearchRequest(query=QUESTION), timeout=5
            )
    assert refused.value.code() == grpc.StatusCode.UNAVAILABLE

    frames += [frame async for frame in answer]
    assert frames[-1].WhichOneof("payload") == "completion"
    assert frames[-1].completion.content == "".join(f.token for f in frames[:-1])
    assert await asyncio.wait_for(service.process.wait(), 10) == 0
    # The last answer's spend reached the ledger before the process went.
    assert "CHAT_ANSWER" in [r.purpose for r in service.ledger.recorded]


async def test_a_second_signal_ends_it_at_once(service, seed, tenant_a) -> None:
    await seed(tenant_a.organization_id, text=QUESTION)
    await anext(aiter(service.ask(tenant_a)))

    service.process.send_signal(signal.SIGTERM)
    await service.waits_for("Stopping")
    service.process.send_signal(signal.SIGTERM)

    assert await asyncio.wait_for(service.process.wait(), 1) == 128 + signal.SIGTERM


async def test_past_the_grace_the_answer_is_cut_and_it_still_exits(
    seed, tenant_a, redis_client
) -> None:
    await seed(tenant_a.organization_id, text=QUESTION)
    async with started(grace=0.3) as service:
        answer = aiter(service.ask(tenant_a))
        await anext(answer)

        service.process.send_signal(signal.SIGTERM)

        with pytest.raises(grpc.aio.AioRpcError):
            async for _ in answer:
                pass
        assert await asyncio.wait_for(service.process.wait(), 10) == 0
        await service.waits_for("Cut off answers after 0.3 s")
        # What it cost until then was still charged and recorded.
        assert ("CHAT_ANSWER", "CANCELLED") in [
            (r.purpose, r.status) for r in service.ledger.recorded
        ]
