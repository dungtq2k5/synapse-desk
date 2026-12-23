"""The co-pilot's verdict parsing, routing and article ranking, against fakes."""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import datetime, timezone

import pytest

from rag_service.common.caller_context import CallerContext
from rag_service.enums import AiGenerationPurpose
from rag_service.generation import copilot
from rag_service.generation.boundary import compared_sources_instruction
from rag_service.generation.copilot import CopilotService
from rag_service.generation.corag import GenerationDelta
from rag_service.generation.parts import Attachment
from rag_service.pricing import estimate_cost_micros
from rag_service.retrieval.service import BudgetState, HydratedChunk
from rag_service.settings import resolve_ai_settings

CYCLE = datetime(2026, 8, 1, tzinfo=timezone.utc)


class Replying:
    """Answers every call with one text, recording what it was asked."""

    def __init__(self, reply: dict | str) -> None:
        self.reply = reply if isinstance(reply, str) else json.dumps(reply)
        self.calls: list[tuple[str, str, int]] = []

    async def stream(self, prompt, model, max_output_tokens):
        self.calls.append((prompt, model, max_output_tokens))
        yield GenerationDelta(text=self.reply)
        yield GenerationDelta(done=True, prompt_tokens=100, completion_tokens=10)


class Ledger:
    def __init__(self) -> None:
        self.entries: list = []

    async def record(self, entry, cycle_start=None, /) -> None:
        self.entries.append(entry)


class Quota:
    async def charge(self, *_args):
        return None


@pytest.fixture
def settings():
    return resolve_ai_settings("FAST")


@pytest.fixture
def budget():
    return BudgetState(organization_id="org", cycle_start=CYCLE, allows_embedding=True)


def service(reply, retrieval=None) -> tuple[CopilotService, Replying, Ledger]:
    generator, ledger = Replying(reply), Ledger()
    return CopilotService(generator, ledger, Quota(), retrieval), generator, ledger


async def judge(reply, settings, budget):
    svc, generator, _ = service(reply)
    verdict = await svc.judge_conflict(
        ("Leave Policy", "5 days"), ("Handbook", "10 days"), settings, budget=budget
    )
    return verdict, generator


class TestJudgeConflict:
    async def test_asks_the_cheap_model_with_its_ceiling_and_the_call_s_nonce(
        self, settings, budget, monkeypatch
    ):
        monkeypatch.setattr(copilot, "new_nonce", lambda: "n0nce")

        _, generator = await judge({"conflicting": False}, settings, budget)

        [(prompt, model, ceiling)] = generator.calls
        assert (model, ceiling) == (settings.cheap_model, copilot.CONFLICT_MAX_TOKENS)
        assert compared_sources_instruction("n0nce") in prompt

    async def test_a_non_conflict_reports_no_confidence_and_no_detail(
        self, settings, budget
    ):
        verdict, _ = await judge(
            {"conflicting": False, "confidence": 0.9, "detail": "They agree."},
            settings,
            budget,
        )

        assert (verdict.conflicting, verdict.confidence, verdict.detail) == (
            False,
            0.0,
            "",
        )

    @pytest.mark.parametrize("confidence", ["high", float("nan")])
    async def test_a_conflict_without_detail_or_a_number_reports_empty_and_zero(
        self, settings, budget, confidence
    ):
        verdict, _ = await judge(
            {"conflicting": True, "confidence": confidence}, settings, budget
        )

        assert (verdict.conflicting, verdict.confidence, verdict.detail) == (
            True,
            0.0,
            "",
        )


class TestClassify:
    async def test_records_the_classify_purpose_against_the_ticket_and_reads_confidence(
        self, settings, budget
    ):
        svc, _, ledger = service(
            {"department_id": "d1", "priority": "high", "confidence": 1.5}
        )

        result = await svc.classify(
            "ticket-1", "t", "b", [("d1", "Billing")], settings, budget=budget
        )

        assert (
            result.suggested_department_id,
            result.suggested_priority,
            result.confidence_score,
        ) == ("d1", "HIGH", 1.0)
        [entry] = ledger.entries
        assert (entry.purpose, entry.ticket_id) == (
            AiGenerationPurpose.CLASSIFY,
            "ticket-1",
        )

    async def test_reads_a_confidence_inside_the_range_as_given(self, settings, budget):
        svc, _, _ = service({"department_id": "d1", "confidence": 0.7})

        result = await svc.classify(
            "ticket-1", "t", "b", [("d1", "Billing")], settings, budget=budget
        )

        assert result.confidence_score == 0.7


@dataclass
class _Result:
    chunks: list


class _Retrieval:
    def __init__(self, chunks) -> None:
        self.chunks = chunks

    async def retrieve(self, query, ctx, settings, *, budget, limit):
        return _Result(self.chunks)


def _chunk(document: str, score: float) -> HydratedChunk:
    return HydratedChunk(
        chunk_id=f"{document}-{score}",
        document_id=document,
        document_title=document.title(),
        page_number=1,
        chunk_index=0,
        content_text="x",
        score=score,
        vector_point_id="p",
    )


async def test_articles_come_best_first_one_per_document(settings, budget):
    retrieval = _Retrieval(
        [_chunk("a", 0.2), _chunk("b", 0.9), _chunk("a", 0.5), _chunk("c", 0.7)]
    )
    svc, _, _ = service({}, retrieval)

    articles = await svc.suggest_articles(
        "t", "b", CallerContext(organization_id="org-1", sub="u-1"), settings, budget
    )

    assert [(a.document_id, a.score) for a in articles] == [
        ("b", 0.9),
        ("c", 0.7),
        ("a", 0.5),
    ]


class _NoUsageFrame:
    """A stream that ends without its final usage frame."""

    async def stream(self, prompt, model, max_output_tokens):
        yield GenerationDelta(text="Twelve chars")


async def test_a_copilot_call_without_a_usage_frame_is_charged_at_the_estimate(
    settings, budget, caplog
):
    charges: list = []

    class Charging:
        async def charge(self, *args):
            charges.append(args)

    ledger = Ledger()
    copilot = CopilotService(_NoUsageFrame(), ledger, Charging(), None)  # type: ignore[bad-argument-type]

    with caplog.at_level("ERROR", logger="rag_service.generation.corag"):
        text, generation_id = await copilot._spend(
            ["look at this: ", Attachment("image/png", b"x" * 4000, "a.png"), "x" * 26],
            settings.cheap_model,
            64,
            budget=budget,
            purpose="SUMMARY",
            user_id=None,
            ticket_id=None,
        )

    assert text == "Twelve chars"
    [entry] = ledger.entries
    assert generation_id == entry.generation_id
    # The text parts only (14 + 26 characters, at four a token); the
    # attachment's bytes are not counted.
    assert (entry.prompt_tokens, entry.completion_tokens) == (10, 3)
    assert charges == [
        ("org", CYCLE, estimate_cost_micros(settings.cheap_model, 10, 3))
    ]
    assert [r.getMessage() for r in caplog.records] == [
        f"SUMMARY stream from {settings.cheap_model} ended without its usage; "
        "charging an estimate"
    ]
