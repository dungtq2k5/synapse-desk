"""A tenant's AI allowance: read from ingestion, cached 60 s, served stale for
10 minutes when the lookup fails, then refused; and what the servicer does
with it."""

from __future__ import annotations

import json
import logging
from datetime import UTC, datetime

import grpc
import pytest

from rag_service.common.metadata import CONTEXT_METADATA, system_metadata
from rag_service.generated.synapsedesk.ingestion import ledger_pb2
from rag_service.generated.synapsedesk.rag import rag_pb2, rag_pb2_grpc
from rag_service.ledger.entitlement import (
    ALLOWANCE_REFUSAL,
    AllowanceUnavailableError,
    Entitlement,
    EntitlementReader,
)
from rag_service.ledger.quota import quota_counter_key
from rag_service.server import KnowledgeBaseInterceptor
from tests.conftest import FakeServicerContext
from tests.fakes import FakeAbort

ORG = "11111111-1111-4111-8111-111111111111"
#: A cycle that does not start on the 1st, as most real tenants' don't.
CYCLE = datetime(2026, 11, 17, 9, 30, tzinfo=UTC)
NEXT_CYCLE = datetime(2026, 12, 17, 9, 30, tzinfo=UTC)
TICKET_ID = "77777777-7777-4777-8777-777777777777"


def answer(
    cycle: datetime, budget: int, tier: str = "FAST"
) -> ledger_pb2.AiEntitlementResponse:
    response = ledger_pb2.AiEntitlementResponse(
        budget_micros=budget,
        ai_model_tier=f"AI_MODEL_TIER_{tier}",
    )
    response.billing_cycle_start.FromDatetime(cycle)
    return response


def down() -> grpc.aio.AioRpcError:
    return grpc.aio.AioRpcError(
        grpc.StatusCode.UNAVAILABLE,
        grpc.aio.Metadata(),
        grpc.aio.Metadata(),
        details="ingestion is down",
    )


class Ingestion:
    """`GetAiEntitlement`, answering each call with the next queued outcome."""

    def __init__(self, *outcomes) -> None:
        self.outcomes = list(outcomes)
        self.calls: list[tuple] = []

    async def __call__(self, request, **options):
        self.calls.append(
            (request.organization_id, options["metadata"], options["timeout"])
        )
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome


class Channel:
    """A gRPC channel whose `GetAiEntitlement` is `ingestion`."""

    def __init__(self, ingestion: Ingestion) -> None:
        self.ingestion = ingestion

    def unary_unary(self, path, *_args, **_kwargs):
        if path == "/synapsedesk.ingestion.AiLedgerService/GetAiEntitlement":
            return self.ingestion
        return None


#: Where the clock starts: away from 0, so a reading's age is a difference.
T0 = 1_000.0


def reader_of(ingestion: Ingestion) -> tuple[EntitlementReader, dict]:
    clock = {"now": T0}
    reader = EntitlementReader(
        Channel(ingestion),  # type: ignore[arg-type]
        clock=lambda: clock["now"],
    )
    return reader, clock


class TestTheReader:
    async def test_reads_once_and_serves_the_cache_for_60_seconds(self):
        ingestion = Ingestion(answer(CYCLE, 5_000_000))
        reader, clock = reader_of(ingestion)

        first = await reader.entitlement(ORG)
        clock["now"] = T0 + 59.9
        second = await reader.entitlement(ORG)

        assert (
            first
            == second
            == Entitlement(cycle_start=CYCLE, budget_micros=5_000_000, tier="FAST")
        )
        assert len(ingestion.calls) == 1

    async def test_reads_again_at_60_seconds_and_serves_the_change(self):
        ingestion = Ingestion(answer(CYCLE, 5_000_000), answer(NEXT_CYCLE, 9_000_000))
        reader, clock = reader_of(ingestion)
        await reader.entitlement(ORG)

        clock["now"] = T0 + 60.0
        changed = await reader.entitlement(ORG)

        assert changed == Entitlement(
            cycle_start=NEXT_CYCLE, budget_micros=9_000_000, tier="FAST"
        )
        assert len(ingestion.calls) == 2

    @pytest.mark.parametrize("sent", [0, 99])
    async def test_a_tier_it_cannot_read_is_FAST_and_an_error_naming_the_tenant(
        self, caplog, sent
    ):
        response = answer(CYCLE, 1)
        response.ai_model_tier = sent
        reader, _ = reader_of(Ingestion(response))

        with caplog.at_level(logging.ERROR):
            entitlement = await reader.entitlement(ORG)
            await reader.entitlement(ORG)

        assert entitlement.tier == "FAST"
        # Once per reading, not once per request.
        assert caplog.messages == [
            f"Answering {ORG} with the FAST model: its AI model tier arrived as {sent}"
        ]

    async def test_asks_for_the_tenant_as_a_system_caller(self):
        ingestion = Ingestion(answer(CYCLE, 1))
        reader, _ = reader_of(ingestion)

        await reader.entitlement(ORG)

        # As the system caller for the tenant, under a 5 s deadline.
        assert ingestion.calls == [(ORG, system_metadata(ORG), 5.0)]

    async def test_a_failed_lookup_serves_the_stale_value_within_10_minutes_past_expiry(
        self, caplog
    ):
        ingestion = Ingestion(answer(CYCLE, 5_000_000), down())
        reader, clock = reader_of(ingestion)
        await reader.entitlement(ORG)

        clock["now"] = T0 + 659.9
        with caplog.at_level(logging.WARNING):
            stale = await reader.entitlement(ORG)

        assert stale == Entitlement(
            cycle_start=CYCLE, budget_micros=5_000_000, tier="FAST"
        )
        assert caplog.messages == [
            f"Serving the AI allowance of {ORG} from a value 660 s old; "
            "the lookup failed: UNAVAILABLE ingestion is down"
        ]

    async def test_past_the_grace_a_failed_lookup_is_refused(self, caplog):
        ingestion = Ingestion(answer(CYCLE, 5_000_000), down())
        reader, clock = reader_of(ingestion)
        await reader.entitlement(ORG)

        clock["now"] = T0 + 660.0
        with pytest.raises(AllowanceUnavailableError, match=ALLOWANCE_REFUSAL):
            await reader.entitlement(ORG)

        assert caplog.messages == [
            f"Refusing AI work for {ORG}: its allowance could not be read "
            "(UNAVAILABLE ingestion is down), and the cached value is 660 s old"
        ]

    async def test_a_tenant_never_cached_is_refused_at_once(self, caplog):
        reader, _ = reader_of(Ingestion(down()))

        with (
            caplog.at_level(logging.ERROR),
            pytest.raises(AllowanceUnavailableError, match=ALLOWANCE_REFUSAL),
        ):
            await reader.entitlement(ORG)

        assert caplog.messages == [
            f"Refusing AI work for {ORG}: its allowance could not be read "
            "(UNAVAILABLE ingestion is down), and nothing is cached"
        ]

    async def test_an_answer_without_a_cycle_start_is_refused_never_keyed_at_epoch(
        self, caplog
    ):
        reader, _ = reader_of(
            Ingestion(ledger_pb2.AiEntitlementResponse(budget_micros=1))
        )

        with caplog.at_level(logging.ERROR), pytest.raises(AllowanceUnavailableError):
            await reader.entitlement(ORG)

        assert caplog.messages == [
            f"Refusing AI work for {ORG}: its allowance could not be read "
            "(the answer carried no billing cycle start), and nothing is cached"
        ]

    async def test_a_refusal_is_not_cached(self):
        ingestion = Ingestion(down(), answer(CYCLE, 1))
        reader, _ = reader_of(ingestion)
        with pytest.raises(AllowanceUnavailableError):
            await reader.entitlement(ORG)

        assert await reader.entitlement(ORG) == Entitlement(
            cycle_start=CYCLE, budget_micros=1, tier="FAST"
        )


class RealCycle:
    """The tenant's allowance as ingestion would answer it: a mid-month cycle."""

    def __init__(self, budget: int) -> None:
        self.budget = budget

    async def entitlement(self, _organization_id: str) -> Entitlement:
        return Entitlement(cycle_start=CYCLE, budget_micros=self.budget, tier="FAST")


class Refusing:
    async def entitlement(self, _organization_id: str) -> Entitlement:
        raise AllowanceUnavailableError(ALLOWANCE_REFUSAL)


def summary_request(**fields) -> rag_pb2.SummaryRequest:
    request = rag_pb2.SummaryRequest(ticket_id=TICKET_ID, **fields)
    request.history.add(role="user", content="My order never arrived")
    return request


class TestTheServicer:
    async def test_spend_is_charged_to_the_real_cycles_counter(
        self, servicer, tenant_a, generator, redis_client
    ):
        servicer._deps.entitlements = RealCycle(2**62)
        generator.answer = json.dumps({"summary": "s", "action": "a", "confidence": 1})

        await servicer.Summarize(
            summary_request(), FakeServicerContext(tenant_a.outsider())
        )

        real = await redis_client.get(
            quota_counter_key(tenant_a.organization_id, CYCLE)
        )
        month_start = await redis_client.get(
            quota_counter_key(
                tenant_a.organization_id, datetime(2026, 11, 1, tzinfo=UTC)
            )
        )
        assert int(real or 0) > 0
        assert month_start is None

    async def test_the_gate_refuses_at_the_real_cap(
        self, servicer, tenant_a, redis_client
    ):
        servicer._deps.entitlements = RealCycle(1_000)
        await redis_client.set(
            quota_counter_key(tenant_a.organization_id, CYCLE), "1000"
        )

        with pytest.raises(FakeAbort) as raised:
            await servicer.Summarize(
                summary_request(), FakeServicerContext(tenant_a.outsider())
            )

        assert "[http:402]" in raised.value.details


@pytest.fixture
async def refusing_stub(servicer, tenant_a):
    servicer._deps.entitlements = Refusing()
    server = grpc.aio.server(interceptors=[KnowledgeBaseInterceptor()])
    rag_pb2_grpc.add_RagServiceServicer_to_server(servicer, server)
    port = server.add_insecure_port("127.0.0.1:0")
    await server.start()
    channel = grpc.aio.insecure_channel(f"127.0.0.1:{port}")
    metadata = (
        (CONTEXT_METADATA["organization_id"], tenant_a.organization_id),
        (CONTEXT_METADATA["user_id"], "00000000-0000-0000-0000-000000000001"),
    )
    try:
        yield rag_pb2_grpc.RagServiceStub(channel), metadata
    finally:
        await channel.close()
        await server.stop(None)


class TestAnUnknownAllowance:
    async def test_search_answers_unavailable_with_the_allowance_text(
        self, refusing_stub
    ):
        client, metadata = refusing_stub

        with pytest.raises(grpc.aio.AioRpcError) as raised:
            await client.Search(
                rag_pb2.SearchRequest(query="refund"), metadata=metadata
            )

        assert raised.value.code() == grpc.StatusCode.UNAVAILABLE
        assert raised.value.details() == ALLOWANCE_REFUSAL

    async def test_the_chat_stream_ends_with_the_same_status(self, refusing_stub):
        client, metadata = refusing_stub

        with pytest.raises(grpc.aio.AioRpcError) as raised:
            async for _ in client.Chat(
                rag_pb2.ChatRequest(message="What is the refund policy?"),
                metadata=metadata,
            ):
                pass

        assert raised.value.code() == grpc.StatusCode.UNAVAILABLE
        assert raised.value.details() == ALLOWANCE_REFUSAL
