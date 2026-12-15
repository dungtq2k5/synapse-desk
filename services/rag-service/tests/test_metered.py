"""`MeteredGenerator.generate`: one provider call, charged and recorded."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime

from rag_service.ledger.metered import GenerationOutput, MeteredGenerator
from rag_service.pricing import estimate_cost_micros
from rag_service.retrieval.service import BudgetState
from rag_service.settings import resolve_ai_settings

MODEL = resolve_ai_settings("FAST").generation_model
CYCLE = datetime(2026, 11, 17, 9, 30, tzinfo=UTC)
BUDGET = BudgetState(organization_id="org-1", cycle_start=CYCLE, allows_embedding=True)


class _Generator:
    """A provider that takes 20 ms and reports its usage."""

    async def generate(self, prompt, model, max_output_tokens):
        await asyncio.sleep(0.02)
        return GenerationOutput(text="ok", prompt_tokens=1_000, completion_tokens=200)


class _Ledger:
    def __init__(self) -> None:
        self.recorded: list = []

    async def record(self, entry, cycle_start, /) -> None:
        self.recorded.append((entry, cycle_start))


class _Quota:
    def __init__(self) -> None:
        self.charged: list = []

    async def charge(self, organization_id, cycle_start, cost_micros) -> None:
        self.charged.append((organization_id, cycle_start, cost_micros))


async def test_charges_and_records_the_call_for_the_tenant_and_its_cycle():
    ledger, quota = _Ledger(), _Quota()

    output = await MeteredGenerator(_Generator(), ledger, quota).generate(
        "a prompt", MODEL, 100, purpose="DRAFT", budget=BUDGET, user_id="u-1"
    )

    assert output == GenerationOutput(
        text="ok", prompt_tokens=1_000, completion_tokens=200
    )
    assert quota.charged == [("org-1", CYCLE, estimate_cost_micros(MODEL, 1_000, 200))]
    [(entry, cycle)] = ledger.recorded
    assert cycle == CYCLE
    assert (
        entry.organization_id,
        entry.user_id,
        entry.purpose,
        entry.model_name,
        entry.prompt_tokens,
        entry.completion_tokens,
    ) == ("org-1", "u-1", "DRAFT", MODEL, 1_000, 200)
    # The provider took 20 ms; the entry says so in milliseconds.
    assert 20 <= entry.latency_ms < 5_000
