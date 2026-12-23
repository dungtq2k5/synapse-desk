"""A tenant's AI allowance and model tier, read from ingestion and cached briefly.

The budget gate and the quota counter both need it: the counter is keyed by the
tenant's billing-cycle start, the same key ingestion's gate, charge and
reconciliation read, so rag-service's spend lands on the counter they see.
"""

from __future__ import annotations

import logging
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime

import grpc

from rag_service.common.metadata import system_metadata
from rag_service.generated.synapsedesk.auth import common_pb2
from rag_service.generated.synapsedesk.ingestion import ledger_pb2, ledger_pb2_grpc
from rag_service.settings import DEFAULT_AI_MODEL_TIER, AiModelTier

logger = logging.getLogger(__name__)

#: How long a tenant's allowance is served from the cache.
ENTITLEMENT_TTL_SECONDS = 60.0
#: How long past its expiry a cached allowance is still served while the
#: lookup fails. Each such use is logged.
STALE_GRACE_SECONDS = 600.0
#: The lookup's deadline.
ENTITLEMENT_DEADLINE_SECONDS = 5.0
#: What a caller is told when the allowance cannot be learned: ingestion's
#: gate says the same.
ALLOWANCE_REFUSAL = "Could not verify the AI allowance"


class AllowanceUnavailableError(Exception):
    """The tenant's allowance could not be learned, and nothing usable is cached.

    The servicer's interceptor answers it as UNAVAILABLE `ALLOWANCE_REFUSAL`:
    an unknown allowance never means unlimited.
    """


@dataclass(frozen=True)
class Entitlement:
    """A tenant's budget, the start of the billing cycle it applies to, and tier."""

    cycle_start: datetime
    budget_micros: int
    tier: AiModelTier


_TIERS: dict[int, AiModelTier] = {
    common_pb2.AI_MODEL_TIER_FAST: "FAST",
    common_pb2.AI_MODEL_TIER_QUALITY: "QUALITY",
}


def _tier_of(sent: int, organization_id: str) -> AiModelTier:
    """The tier ingestion sent. One it left out, or one this build doesn't know, is
    the default (the cheaper model), logged as an error naming the tenant."""
    tier = _TIERS.get(sent)
    if tier is None:
        logger.error(
            "Answering %s with the %s model: its AI model tier arrived as %s",
            organization_id,
            DEFAULT_AI_MODEL_TIER,
            sent,
        )
        return DEFAULT_AI_MODEL_TIER
    return tier


class EntitlementReader:
    """Each tenant's allowance, from ingestion's `GetAiEntitlement`.

    **Cached per tenant for `ENTITLEMENT_TTL_SECONDS` (60 s).** A plan change
    shows within a minute, in the budget and the model alike. At a cycle
    rollover, up to a minute of spend is charged to the old cycle's counter
    key; the ledger rows still carry `occurred_at`, so billing is unaffected.

    **When the lookup fails**, the last cached value is served for up to
    `STALE_GRACE_SECONDS` (10 minutes) past its expiry, each use logged; after
    that, or for a tenant never cached, `AllowanceUnavailableError`.

    Example:
        entitlement = await reader.entitlement(organization_id)
    """

    def __init__(
        self,
        channel: grpc.aio.Channel,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._stub = ledger_pb2_grpc.AiLedgerServiceStub(channel)
        self._clock = clock
        # ponytail: one entry per tenant ever asked about, never evicted; add
        # eviction when the tenant count makes the memory matter.
        self._cache: dict[str, tuple[float, Entitlement]] = {}

    async def entitlement(self, organization_id: str) -> Entitlement:
        """The tenant's allowance, cached or freshly read; see the class."""
        now = self._clock()
        cached = self._cache.get(organization_id)
        if cached is not None and now - cached[0] < ENTITLEMENT_TTL_SECONDS:
            return cached[1]

        try:
            fresh = await self._read(organization_id)
        except (grpc.aio.AioRpcError, ValueError) as error:
            age = None if cached is None else now - cached[0]
            if age is not None and age < ENTITLEMENT_TTL_SECONDS + STALE_GRACE_SECONDS:
                logger.warning(
                    "Serving the AI allowance of %s from a value %.0f s old; "
                    "the lookup failed: %s",
                    organization_id,
                    age,
                    _describe(error),
                )
                return cached[1]  # type: ignore[index]
            logger.exception(
                "Refusing AI work for %s: its allowance could not be read (%s), and %s",
                organization_id,
                _describe(error),
                "nothing is cached"
                if cached is None
                else f"the cached value is {age:.0f} s old",
            )
            raise AllowanceUnavailableError(ALLOWANCE_REFUSAL) from error

        self._cache[organization_id] = (now, fresh)
        return fresh

    async def _read(self, organization_id: str) -> Entitlement:
        response = await self._stub.GetAiEntitlement(
            ledger_pb2.AiEntitlementRequest(organization_id=organization_id),
            timeout=ENTITLEMENT_DEADLINE_SECONDS,
            metadata=system_metadata(organization_id),
        )
        # A missing cycle start would key every cycle's counter alike.
        if not response.HasField("billing_cycle_start"):
            raise ValueError("the answer carried no billing cycle start")

        return Entitlement(
            cycle_start=response.billing_cycle_start.ToDatetime(tzinfo=UTC),
            budget_micros=response.budget_micros,
            tier=_tier_of(response.ai_model_tier, organization_id),
        )


def _describe(error: Exception) -> str:
    if isinstance(error, grpc.aio.AioRpcError):
        return f"{error.code().name} {error.details()}"
    return str(error)
