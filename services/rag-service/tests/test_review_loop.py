"""The co-pilot's review loop, and the two ways it must not fail.

The loop is the co-pilot's whole differentiator: the same generator Tier 1 chat
uses, with review passes an agent's latency budget can afford. The tests that
matter are not "does it improve the draft" — nothing here can judge that — but:

  - it is **BOUNDED**, because an unbounded refine loop is an unbounded bill;
  - **every pass is metered**, because one request making three generations is
    where a metering hole is widest.
"""

from __future__ import annotations

import dataclasses
from datetime import datetime, timezone
from typing import cast

import pytest

from rag_service.enums import AiGenerationPurpose
from rag_service.generation.corag import (
    DOC_MISSING_NO_HANDOFF,
    DOC_MISSING_WITH_HANDOFF,
    CoRagGenerator,
    GenerationDelta,
)
from rag_service.generation.parts import Prompt, prompt_text
from rag_service.generation.review import (
    ReviewVerdict,
    build_refine_prompt,
    parse_review,
)
from rag_service.ledger.client import LedgerClient
from rag_service.retrieval.service import BudgetState, HydratedChunk
from rag_service.settings import resolve_ai_settings

CYCLE = datetime(2026, 8, 1, tzinfo=timezone.utc)


def chunk(index: int) -> HydratedChunk:
    return HydratedChunk(
        chunk_id=f"chunk-{index}",
        document_id=f"doc-{index}",
        document_title="Handbook",
        page_number=4,
        chunk_index=index,
        content_text=f"Policy text number {index}.",
        score=1.0,
        vector_point_id=f"point-{index}",
    )


class ScriptedPasses:
    """Answers each pass from a script, so a whole loop is deterministic.

    Keyed on what the prompt IS rather than on call order: the loop makes
    review and refine calls in an order the test is trying to observe, so
    scripting by position would encode the answer into the fixture.
    """

    def __init__(self, reviews: list[str], refinements: list[str] | None = None):
        self.reviews = list(reviews)
        self.refinements = list(refinements or [])
        self.calls: list[tuple[str, str]] = []

    async def stream(self, prompt: Prompt, model: str, max_output_tokens: int):
        self.calls.append((_kind(prompt_text(prompt)), model))

        if _kind(prompt_text(prompt)) == "review":
            text = self.reviews.pop(0) if self.reviews else "COMPLETE\n"
        elif _kind(prompt_text(prompt)) == "refine":
            text = self.refinements.pop(0) if self.refinements else "Refined [1]."
        else:
            text = "The limit is 500 [1]."

        yield GenerationDelta(text=text)
        yield GenerationDelta(done=True, prompt_tokens=400, completion_tokens=20)


def _kind(prompt: str) -> str:
    if "REVIEW:" in prompt:
        return "review"
    if "IMPROVED REPLY:" in prompt:
        return "refine"
    return "draft"


class NullQuota:
    def __init__(self) -> None:
        self.charges: list[int] = []

    async def charge(self, _org, _cycle, cost_micros):
        self.charges.append(cost_micros)


@pytest.fixture
def settings():
    return resolve_ai_settings("FAST")


@pytest.fixture
def budget():
    return BudgetState(organization_id="org", cycle_start=CYCLE, allows_embedding=True)


@pytest.fixture
def quota():
    return NullQuota()


async def run_reviewed(generator, ledger, quota, settings, budget, max_retries):
    corag = CoRagGenerator(generator, ledger, quota)

    return await corag.generate_reviewed(
        "what is the limit?",
        [chunk(1)],
        settings,
        budget=budget,
        purpose=AiGenerationPurpose.DRAFT,
        retrieved_chunk_ids=["chunk-1"],
        max_retries=max_retries,
    )


class TestTheLoop:
    async def test_a_COMPLETE_review_stops_after_one_pass(
        self, ledger, quota, settings, budget
    ):
        generator = ScriptedPasses(reviews=["COMPLETE\n"])

        await run_reviewed(generator, ledger, quota, settings, budget, max_retries=2)

        assert [kind for kind, _ in generator.calls] == ["draft", "review"]

    async def test_PARTIAL_refines_and_re_reviews(
        self, ledger, quota, settings, budget
    ):
        # PARTIAL → refine → review, and COMPLETE on the second
        # pass ends it.
        generator = ScriptedPasses(
            reviews=["PARTIAL\nMissing the carryover limit.", "COMPLETE\n"],
            refinements=["The limit is 500, carried over once [1]."],
        )

        answer = await run_reviewed(
            generator, ledger, quota, settings, budget, max_retries=2
        )

        assert [kind for kind, _ in generator.calls] == [
            "draft",
            "review",
            "refine",
            "review",
        ]
        assert answer.content == "The limit is 500, carried over once [1]."

    async def test_the_loop_is_BOUNDED_by_max_retries(
        self, ledger, quota, settings, budget
    ):
        # A reviewer that never says COMPLETE — because the sources genuinely
        # do not answer the question — would otherwise spend until the cap
        # stopped it. The bound is the retry budget, not the reviewer's
        # opinion.
        generator = ScriptedPasses(reviews=["PARTIAL\nstill not right"] * 10)

        await run_reviewed(generator, ledger, quota, settings, budget, max_retries=2)

        assert [kind for kind, _ in generator.calls].count("review") == 2
        assert [kind for kind, _ in generator.calls].count("refine") == 2

    async def test_max_retries_ZERO_is_exactly_the_streamed_path(
        self, ledger, quota, settings, budget
    ):
        # Tier 1 chat's configuration. One generation on the hot path, no
        # review — and it must be the SAME code path, or the streamed answer
        # and the reviewed draft drift apart in what they record.
        generator = ScriptedPasses(reviews=["PARTIAL\nwould refine"])

        await run_reviewed(generator, ledger, quota, settings, budget, max_retries=0)

        assert [kind for kind, _ in generator.calls] == ["draft"]

    async def test_an_empty_retrieval_is_never_reviewed(
        self, ledger, quota, settings, budget
    ):
        # There is nothing to review against — the sources are the yardstick —
        # and paying a model to confirm that a canned refusal is a canned
        # refusal is spend with no possible finding.
        generator = ScriptedPasses(reviews=["PARTIAL\n"])
        corag = CoRagGenerator(generator, ledger, quota)

        answer = await corag.generate_reviewed(
            "what is the limit?",
            [],
            settings,
            budget=budget,
            purpose=AiGenerationPurpose.DRAFT,
            retrieved_chunk_ids=[],
            max_retries=2,
        )

        assert answer.status == "DOC_MISSING"
        assert generator.calls == []


class TestMetering:
    async def test_EVERY_pass_is_charged_and_recorded(
        self, ledger, quota, settings, budget
    ):
        # Three generations for one draft is three ledger rows and three
        # charges. Counting only the final one is the metering hole at its
        # widest — one request, the most calls.
        generator = ScriptedPasses(
            reviews=["PARTIAL\nfix it", "COMPLETE\n"],
            refinements=["Refined [1]."],
        )

        await run_reviewed(generator, ledger, quota, settings, budget, max_retries=2)

        assert len(ledger.entries) == len(generator.calls) == 4
        assert len(quota.charges) == 4
        assert all(cost > 0 for cost in quota.charges)

    async def test_review_passes_are_recorded_under_their_OWN_purpose(
        self, ledger, quota, settings, budget
    ):
        # A distinct purpose because it is a distinct cost: folding reviews
        # under DRAFT would make the per-draft price look like one call,
        # understating the co-pilot by exactly the factor that makes it worth
        # having.
        generator = ScriptedPasses(
            reviews=["PARTIAL\nfix it", "COMPLETE\n"],
            refinements=["Refined [1]."],
        )

        await run_reviewed(generator, ledger, quota, settings, budget, max_retries=2)

        purposes = [entry.purpose for entry in ledger.entries]
        assert purposes.count(AiGenerationPurpose.REVIEW) == 2
        # The refine is recorded as a DRAFT — it IS the draft the agent sees,
        # and the acceptance loop needs the last one to carry that content.
        assert purposes.count(AiGenerationPurpose.DRAFT) == 2

    async def test_the_review_runs_on_the_CHEAP_model(
        self, ledger, quota, settings, budget
    ):
        # Judging "is this grounded in these passages" is a comparison rather
        # than a composition, and scaling it with the tier would multiply a
        # premium tenant's bill on the pass least likely to benefit.
        generator = ScriptedPasses(reviews=["COMPLETE\n"])

        await run_reviewed(generator, ledger, quota, settings, budget, max_retries=1)

        review_calls = [model for kind, model in generator.calls if kind == "review"]
        assert review_calls == [settings.cheap_model]

    async def test_the_LAST_draft_is_what_the_ledger_carries(
        self, ledger, quota, settings, budget
    ):
        # The acceptance loop compares the sent text against the stored draft.
        # Storing the FIRST one would report every accepted refinement as
        # EDITED — understating the metric the whole feature is judged on.
        generator = ScriptedPasses(
            reviews=["PARTIAL\nfix it", "COMPLETE\n"],
            refinements=["The refined answer [1]."],
        )

        await run_reviewed(generator, ledger, quota, settings, budget, max_retries=2)

        drafts = [
            entry.content
            for entry in ledger.entries
            if entry.purpose == AiGenerationPurpose.DRAFT
        ]
        assert drafts[-1] == "The refined answer [1]."


class TestVerdictParsing:
    @pytest.mark.parametrize(
        ("text", "expected"),
        [
            ("COMPLETE\n", ReviewVerdict.COMPLETE),
            ("PARTIAL\nneeds the limit", ReviewVerdict.PARTIAL),
            ("UNGROUNDED\ninvented a number", ReviewVerdict.UNGROUNDED),
            ("  partial  \nlowercase", ReviewVerdict.PARTIAL),
        ],
    )
    def test_reads_the_verdict_from_the_first_line(self, text, expected):
        assert parse_review(text).verdict is expected

    def test_reads_PARTIALLY_UNGROUNDED_as_the_WORSE_of_the_two(self):
        # A model writing both words should be read as the more serious
        # finding, not as whichever appears first in the string.
        assert (
            parse_review("PARTIALLY UNGROUNDED\n").verdict is ReviewVerdict.UNGROUNDED
        )

    def test_an_unparseable_review_defaults_to_COMPLETE(self):
        # The opposite of the usual instinct, and deliberate: an unparseable
        # review means the REVIEWER failed, not that the draft is bad. Treating
        # it as PARTIAL would spend another generation on every malformed
        # response, turning one flaky model into a doubled bill — and the draft
        # still reaches a human before it reaches a customer.
        assert parse_review("I think it looks fine!").verdict is ReviewVerdict.COMPLETE
        assert parse_review("").verdict is ReviewVerdict.COMPLETE

    def test_carries_the_critique_into_the_refine_prompt(self):
        review = parse_review("PARTIAL\nMissing the carryover limit.")
        prompt = build_refine_prompt("q", "draft", review.critique, [chunk(1)])

        assert "Missing the carryover limit." in prompt
        # The sources are REPEATED. Each pass is an independent call with no
        # shared state, so a refine prompt without them asks the model to
        # improve a text from general knowledge — the behavior the grounding rule forbids,
        # arriving through the quality mechanism.
        assert "Policy text number 1." in prompt


class TestUngroundedDowngrade:
    async def test_a_draft_that_stays_UNGROUNDED_is_reported_as_DOC_MISSING(
        self, ledger, quota, settings, budget
    ):
        # Rather than shipped as an answer with a green tick on it. The sources
        # did not support it, and saying so is what the grounding rule asks for.
        generator = ScriptedPasses(reviews=["UNGROUNDED\ninvented"] * 5)

        answer = await run_reviewed(
            generator, ledger, quota, settings, budget, max_retries=1
        )

        assert answer.status == "DOC_MISSING"

    async def test_citations_are_RE_DERIVED_from_the_final_text(
        self, ledger, quota, settings, budget
    ):
        # A refined draft cites different sources from the one it replaced.
        # Carrying the old list forward would report the model as having used
        # passages it no longer mentions — and `cited ⊆ retrieved` would still
        # hold while being wrong.
        generator = ScriptedPasses(
            reviews=["PARTIAL\nfix", "COMPLETE\n"],
            refinements=["No citation markers at all here."],
        )

        answer = await run_reviewed(
            generator, ledger, quota, settings, budget, max_retries=2
        )

        assert answer.citations == []


class TestDecline:
    async def test_a_REFINED_draft_that_is_the_marker_is_DOC_MISSING(
        self, ledger, quota, settings, budget
    ):
        generator = ScriptedPasses(
            reviews=["PARTIAL\nfix", "COMPLETE\n"], refinements=["NO_ANSWER."]
        )

        answer = await run_reviewed(
            generator, ledger, quota, settings, budget, max_retries=2
        )

        assert answer.status == "DOC_MISSING"
        assert answer.content == DOC_MISSING_WITH_HANDOFF
        assert answer.citations == []

    async def test_a_REFINED_draft_ending_in_the_marker_keeps_its_answer(
        self, ledger, quota, settings, budget
    ):
        generator = ScriptedPasses(
            reviews=["PARTIAL\nfix", "COMPLETE\n"],
            refinements=["Refined [1]. NO_ANSWER"],
        )

        answer = await run_reviewed(
            generator, ledger, quota, settings, budget, max_retries=2
        )

        assert answer.status == "DOC_ANSWER"
        assert answer.content == "Refined [1]."
        assert [citation.chunk_id for citation in answer.citations] == ["chunk-1"]

    async def test_a_DRAFT_that_is_the_marker_is_never_reviewed(
        self, ledger, quota, settings, budget
    ):
        class Declines(ScriptedPasses):
            async def stream(self, prompt, model, max_output_tokens):
                self.calls.append((_kind(prompt_text(prompt)), model))
                yield GenerationDelta(text="NO_ANSWER")
                yield GenerationDelta(done=True, prompt_tokens=400, completion_tokens=2)

        generator = Declines(reviews=[])

        answer = await run_reviewed(
            generator, ledger, quota, settings, budget, max_retries=2
        )

        assert answer.status == "DOC_MISSING"
        assert [kind for kind, _ in generator.calls] == ["draft"]


class _NumberedLedger:
    """Keeps each entry in the order the passes recorded them."""

    def __init__(self) -> None:
        self.entries: list = []

    async def record(self, entry, cycle_start=None, /) -> None:
        self.entries.append(entry)


def _corag(generator, ledger: _NumberedLedger, quota) -> CoRagGenerator:
    """A generator over the numbered ledger, which stands in for a `LedgerClient`."""
    return CoRagGenerator(generator, cast(LedgerClient, ledger), quota)


class _AllArgsQuota:
    def __init__(self) -> None:
        self.charges: list[tuple] = []

    async def charge(self, org, cycle, cost_micros):
        self.charges.append((org, cycle, cost_micros))


class _SplitPasses(ScriptedPasses):
    """ScriptedPasses, each text in two deltas, recording the output ceiling."""

    def __init__(self, *args, fail_reviews: bool = False, **kwargs):
        super().__init__(*args, **kwargs)
        self.ceilings: list[tuple[str, int]] = []
        self.fail_reviews = fail_reviews

    async def stream(self, prompt: Prompt, model: str, max_output_tokens: int):
        kind = _kind(prompt_text(prompt))
        self.ceilings.append((kind, max_output_tokens))
        if kind == "review" and self.fail_reviews:
            raise RuntimeError("provider down")
        async for delta in super().stream(prompt, model, max_output_tokens):
            if delta.text:
                half = len(delta.text) // 2
                yield GenerationDelta(text=delta.text[:half])
                yield GenerationDelta(text=delta.text[half:])
            else:
                yield delta


class _Clock:
    """Each read is 1.5 s after the last, so every pass measures 1500 ms."""

    def __init__(self) -> None:
        self.now = 100.0

    def monotonic(self) -> float:
        self.now += 1.5
        return self.now


async def _refined_once(ledger, quota, settings, budget, **kwargs):
    generator = _SplitPasses(
        reviews=["PARTIAL\nfix it", "COMPLETE\n"],
        refinements=["Refined [1]."],
        **kwargs,
    )
    corag = CoRagGenerator(generator, ledger, quota)
    answer = await corag.generate_reviewed(
        "what is the limit?",
        [chunk(1)],
        settings,
        budget=budget,
        purpose=AiGenerationPurpose.DRAFT,
        retrieved_chunk_ids=["chunk-1"],
        max_retries=2,
        user_id="user-1",
        ticket_id="ticket-1",
    )
    return generator, answer


class TestPassRecords:
    async def test_each_pass_records_its_own_row_and_charges_the_org(
        self, settings, budget, monkeypatch
    ):
        from rag_service.generation import corag as corag_module
        from rag_service.ledger.client import GenerationEntry
        from rag_service.pricing import estimate_cost_micros

        monkeypatch.setattr(corag_module, "time", _Clock())
        ledger, quota = _NumberedLedger(), _AllArgsQuota()

        generator, answer = await _refined_once(ledger, quota, settings, budget)

        def row(purpose, model, **extra):
            return GenerationEntry(
                organization_id="org",
                user_id="user-1",
                ticket_id="ticket-1",
                purpose=purpose,
                model_name=model,
                prompt_tokens=400,
                completion_tokens=20,
                latency_ms=1500,
                **extra,
            )

        def minted_dropped(entry):
            # Each entry mints its own id and time; the rest is what's compared.
            return dataclasses.replace(
                entry, generation_id="", occurred_at=datetime.min
            )

        review = minted_dropped(row(AiGenerationPurpose.REVIEW, settings.cheap_model))
        assert [minted_dropped(entry) for entry in ledger.entries[1:]] == [
            review,
            minted_dropped(
                row(
                    AiGenerationPurpose.DRAFT,
                    settings.generation_model,
                    content="Refined [1].",
                    retrieved_chunk_ids=["chunk-1"],
                    cited_chunk_ids=["chunk-1"],
                )
            ),
            review,
        ]
        assert quota.charges[1:] == [
            ("org", CYCLE, estimate_cost_micros(settings.cheap_model, 400, 20)),
            ("org", CYCLE, estimate_cost_micros(settings.generation_model, 400, 20)),
            ("org", CYCLE, estimate_cost_micros(settings.cheap_model, 400, 20)),
        ]
        assert generator.ceilings == [
            ("draft", 1024),
            ("review", 256),
            ("refine", 1024),
            ("review", 256),
        ]

    async def test_the_refined_draft_keeps_the_draft_s_usage_and_takes_the_refine_s_id(
        self, settings, budget
    ):
        ledger, quota = _NumberedLedger(), _AllArgsQuota()

        _, answer = await _refined_once(ledger, quota, settings, budget)

        assert (
            answer.content,
            answer.status,
            answer.generation_id,
            answer.prompt_tokens,
            answer.completion_tokens,
            [c.chunk_id for c in answer.citations],
        ) == (
            "Refined [1].",
            "DOC_ANSWER",
            ledger.entries[2].generation_id,
            400,
            20,
            ["chunk-1"],
        )

    async def test_a_failed_review_pass_is_logged_and_read_as_COMPLETE(
        self, settings, budget, caplog
    ):
        ledger, quota = _NumberedLedger(), _AllArgsQuota()

        with caplog.at_level("WARNING", logger="rag_service.generation.corag"):
            generator, answer = await _refined_once(
                ledger, quota, settings, budget, fail_reviews=True
            )

        assert [kind for kind, _ in generator.ceilings] == ["draft", "review"]
        assert answer.status == "DOC_ANSWER"
        assert len(ledger.entries) == 1  # a failed pass is neither charged nor recorded
        assert [r.getMessage() for r in caplog.records] == [
            "REVIEW pass failed: provider down"
        ]

    async def test_attachments_reach_the_draft_and_its_row(self, settings, budget):
        from rag_service.generation.parts import Attachment

        ledger, quota = _NumberedLedger(), _AllArgsQuota()
        generator = _SplitPasses(reviews=[])
        corag = _corag(generator, ledger, quota)

        await corag.generate_reviewed(
            "q",
            [chunk(1)],
            settings,
            budget=budget,
            purpose=AiGenerationPurpose.DRAFT,
            retrieved_chunk_ids=["chunk-1"],
            max_retries=0,
            attachments=[Attachment("image/png", b"x", "a.png")],
        )

        assert ledger.entries[0].attachment_count == 1


class _NoUsageFrame:
    """A stream that ends without its final usage frame: an adapter breaking
    its contract (both real ones raise instead)."""

    async def stream(self, prompt, model, max_output_tokens):
        yield GenerationDelta(text="Forty characters of answer, give or take.")


async def test_a_pass_without_a_usage_frame_is_charged_and_recorded_at_the_estimate(
    settings, budget, caplog
):
    from rag_service.pricing import estimate_cost_micros

    ledger, quota = _NumberedLedger(), _AllArgsQuota()
    corag = _corag(_NoUsageFrame(), ledger, quota)

    with caplog.at_level("ERROR", logger="rag_service.generation.corag"):
        text = await corag._one_pass(
            "x" * 403,
            settings.cheap_model,
            256,
            budget=budget,
            purpose=AiGenerationPurpose.REVIEW,
            user_id=None,
            ticket_id=None,
        )

    # The answer still goes out.
    assert text == "Forty characters of answer, give or take."
    estimate = len(text) // 4
    [entry] = ledger.entries
    # The prompt was sent whole: 403 characters, at four a token.
    assert (entry.prompt_tokens, entry.completion_tokens) == (100, estimate)
    assert quota.charges == [
        ("org", CYCLE, estimate_cost_micros(settings.cheap_model, 100, estimate))
    ]
    assert [r.getMessage() for r in caplog.records] == [
        f"REVIEW stream from {settings.cheap_model} ended without its usage; "
        "charging an estimate"
    ]


class TestDeclineAfterRefine:
    async def test_a_refined_marker_keeps_the_draft_s_usage_and_the_refine_s_id(
        self, settings, budget
    ):
        ledger, quota = _NumberedLedger(), _AllArgsQuota()
        generator = _SplitPasses(
            reviews=["PARTIAL\nfix it", "COMPLETE\n"], refinements=["NO_ANSWER."]
        )

        answer = await _corag(generator, ledger, quota).generate_reviewed(
            "what is the limit?",
            [chunk(1)],
            settings,
            budget=budget,
            purpose=AiGenerationPurpose.DRAFT,
            retrieved_chunk_ids=["chunk-1"],
            max_retries=2,
        )

        assert (
            answer.status,
            answer.generation_id,
            answer.prompt_tokens,
            answer.completion_tokens,
            answer.citations,
        ) == ("DOC_MISSING", ledger.entries[2].generation_id, 400, 20, [])

    async def test_a_surface_that_cannot_escalate_gets_the_reply_without_a_handoff(
        self, ledger, quota, settings, budget
    ):
        generator = ScriptedPasses(
            reviews=["PARTIAL\nfix", "COMPLETE\n"], refinements=["NO_ANSWER"]
        )

        answer = await CoRagGenerator(generator, ledger, quota).generate_reviewed(
            "what is the limit?",
            [chunk(1)],
            settings,
            budget=budget,
            purpose=AiGenerationPurpose.CHAT_ANSWER,
            retrieved_chunk_ids=["chunk-1"],
            max_retries=2,
        )

        assert answer.content == DOC_MISSING_NO_HANDOFF
