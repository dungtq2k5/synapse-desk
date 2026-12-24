"""The gRPC server — `grpc.aio`, one servicer, wired at boot.

`grpc.aio` rather than the threaded server, and not as a style preference: every
dependency here is async (asyncpg, the Qdrant async client, redis.asyncio, the
Gemini aio client), and running them under a thread-pool server means an event
loop per request or a pool of loops nobody manages. The reranker is the one
CPU-bound step and it runs over a handful of candidates.
"""

from __future__ import annotations

import asyncio
import logging
import os
from dataclasses import dataclass, field
from datetime import datetime
from typing import Protocol

import asyncpg
import grpc
import redis.asyncio as redis

# **`_async` is UNTYPED and stays that way**, unlike its siblings below.
#
# `types-grpcio-health-checking` stubs `health`, `health_pb2` and
# `health_pb2_grpc` — it ships no `_async.pyi`, and `grpc_health` has no
# `py.typed`, so this module is invisible to a checker whatever is installed.
#
# **Do not "fix" it by importing the stubbed `health.HealthServicer` instead.**
# That is the THREADED implementation: its `set()` is synchronous and its
# `Check` blocks a thread this `grpc.aio` server does not have. The stub would
# make that swap type-check cleanly while breaking the health service at
# runtime — a green checker paying for a probe timeout, which reads as the
# process being unhealthy.
from grpc_health.v1 import (
    # The stubs have no `_async.pyi` (above): the one ignore this file needs.
    _async as health_aio,  # pyright: ignore[reportAttributeAccessIssue]
)

# Typed, via `types-grpcio-health-checking` in `requirements-dev.txt`.
from grpc_health.v1 import health_pb2
from qdrant_client import AsyncQdrantClient

from rag_service.common.caller_context import MissingTenantError, require_tenant
from rag_service.common.metadata import (
    MalformedCallerContextError,
    unpack_caller_context,
)
from rag_service.embeddings import EmbeddingClient
from rag_service.enums import AiGenerationPurpose, AnswerStatus
from rag_service.generated.synapsedesk.ops import ops_pb2, ops_pb2_grpc
from rag_service.generated.synapsedesk.rag import rag_pb2, rag_pb2_grpc
from rag_service.generation.copilot import CopilotService, SuggestedArticle
from rag_service.generation.corag import (
    CoRagGenerator,
    GeneratedAnswer,
    StreamingGenerator,
)
from rag_service.generation.parts import Attachment
from rag_service.ledger.client import LedgerClient
from rag_service.ledger.entitlement import (
    ALLOWANCE_REFUSAL,
    AllowanceUnavailableError,
    EntitlementReader,
)
from rag_service.ledger.quota import QuotaCounter
from rag_service.preprocess.greeting import Intent, refusal_reply
from rag_service.preprocess.injection import InjectionGuard
from rag_service.preprocess.pipeline import (
    PreprocessPipeline,
    TextGenerator,
    Turn,
)
from rag_service.qdrant.collection import KnowledgeBase, KnowledgeBaseRebuilding
from rag_service.retrieval.rerank import Reranker
from rag_service.retrieval.service import BudgetState, RetrievalService
from rag_service.settings import (
    AiSettingsResolver,
    with_co_rag_retries,
)

logger = logging.getLogger(__name__)


class ProviderClient(TextGenerator, StreamingGenerator, Protocol):
    """One provider client, BOTH capabilities.

    `Dependencies.generator` feeds three collaborators that want two different
    protocols — `PreprocessPipeline` calls `.generate`, `CoRagGenerator` calls
    `.stream`, and `CopilotService` calls `.generate`. Typing the field as their
    intersection is what lets a checker verify each of those hand-offs.

    It was `object`, which satisfies nothing and therefore checked nothing: a
    client missing `.stream` would have been accepted here and failed on the
    first streamed chat, at runtime, in production. `GeminiGenerator` and the
    suite's `ScriptedGenerator` both already implement both halves — this states
    the requirement they were already meeting.
    """


#: Clamped server-side no matter what the caller asks for. An unclamped limit
#: is a direct path to enormous prompts and a blown budget, and
#: the value that gets there does not have to arrive from a tenant.
MAX_SEARCH_LIMIT = 50

#: The escalation summary's grace past the cap — RDM §1.14, mirroring
#: `AT_CAP_POLICY[ESCALATION_SUMMARY].graceRatio` in `@synapsedesk/contracts`.
#:
#: Duplicated across the language boundary like the quota key, and bounded for
#: the same reason it exists: at the cap, ticket volume spikes, and an
#: exemption with no ceiling would let the spike spend without limit.
ESCALATION_GRACE_RATIO = 0.1


def with_http_status(
    status_code: int, message: str, retry_after_seconds: int | None = None
) -> str:
    """The `[http:NNN]` marker the gateway's filter reads, optionally with
    `;retry-after=S`, which the gateway sends as `Retry-After`.

    402 has no faithful gRPC code — `RESOURCE_EXHAUSTED` maps to 429 and
    legitimately so, since OTP throttling uses it to say "slow down", which is
    a different instruction from "buy more". The marker carries the intent
    across a hop that would otherwise flatten it.

    Mirrors `withHttpStatus` in `@synapsedesk/core`; the format is duplicated
    here for the same reason the quota key is.
    """
    wait = "" if retry_after_seconds is None else f";retry-after={retry_after_seconds}"
    return f"[http:{status_code}{wait}] {message}"


#: The injection refusal `Draft` aborts with.
#:
#: **`Draft` refuses by NOT returning a draft**, which is why this is an abort
#: rather than an empty `DraftResponse`. `ticket-service.generateDraft` maps
#: `content` and drops `status`, so a refused draft returned as a field would
#: reach the agent as an empty box that reads "the assistant had nothing to
#: say" — and the agent would then write the reply the injected text was
#: steering them toward, having been told nothing.
#:
#: 422 rather than 402: the request was understood and rejected on its content.
#: The marker survives both hops because `rag-client.service.ts` passes a gRPC
#: code and its details through unchanged, which is the same route the at-cap
#: 402 already takes.
DRAFT_REFUSAL_CODE = grpc.StatusCode.FAILED_PRECONDITION
DRAFT_REFUSAL = with_http_status(
    422, "This message was refused and no draft was produced"
)

#: The at-cap refusal, formed once.
#:
#: Four surfaces refuse identically — Ask, Draft, Summarize and Classify — and
#: they must keep refusing identically: the gateway matches on the `[http:402]`
#: marker, so a message that drifted on ONE surface would turn a "buy more"
#: into a bare 500 for that surface alone, and nothing would fail until a user
#: hit exactly it. One binding is what makes that impossible. (`Suggest`
#: degrades at the cap instead of refusing — see its servicer.)
AT_CAP_REFUSAL = with_http_status(402, "This workspace has used its AI allowance")


@dataclass
class Dependencies:
    """Everything the servicer needs, constructed once at boot.

    A dataclass rather than module-level globals, so tests build their own with
    substitutes for the two collaborators that cost money — and get the real
    Qdrant, the real Postgres and the real `tenant_scope()` for free.
    """

    qdrant: AsyncQdrantClient
    pool: asyncpg.Pool
    redis: redis.Redis
    embeddings: EmbeddingClient
    reranker: Reranker
    #: Serves BOTH the preprocessing steps and Co-RAG. One provider client
    #: rather than two, so the cheap-model calls and the answer share a
    #: connection pool and a single place where usage is read — which is why
    #: the type is the intersection of what they each need.
    generator: ProviderClient
    ledger: LedgerClient
    settings: AiSettingsResolver
    #: Each tenant's budget and billing-cycle start, from ingestion.
    entitlements: EntitlementReader

    #: Prompt-injection detection.
    #:
    #: **Defaulted, and the default is the point.** A guard that every test and
    #: the eval harness had to remember to pass is a guard that is absent
    #: wherever somebody forgot, so the default is a working Layer A. The boot
    #: wiring below overrides it with one that also has Layer B.
    #:
    #: Nothing here can fail at boot: Layer B is a call to a provider whose
    #: credential the embedding client already validates at startup (
    #: run-open). An earlier design loaded a local model and needed a boot-time
    #: check; that approach was measured and rejected.
    injection: InjectionGuard = field(default_factory=InjectionGuard)

    #: The configured embedding model's collection, by its alias. `None` in
    #: tests, which address Gemini's alias directly.
    knowledge: KnowledgeBase | None = None

    def retrieval(self) -> RetrievalService:
        return RetrievalService(
            qdrant=self.qdrant,
            pool=self.pool,
            embeddings=self.embeddings,
            reranker=self.reranker,
            quota=QuotaCounter(self.redis),
            ledger=self.ledger,
            knowledge=self.knowledge,
        )


class RagServicer(rag_pb2_grpc.RagServiceServicer):
    def __init__(self, deps: Dependencies) -> None:
        self._deps = deps
        self._retrieval = deps.retrieval()
        self._preprocess = PreprocessPipeline(
            deps.generator, deps.ledger, QuotaCounter(deps.redis)
        )
        # **One guard, three surfaces**. Constructed here rather
        # than inside the pipeline because the pipeline serves `Chat` alone,
        # and `Ask` and `Draft` are two thirds of what needs defending.
        self._injection = deps.injection
        self._corag = CoRagGenerator(
            deps.generator, deps.ledger, QuotaCounter(deps.redis)
        )
        self._copilot = CopilotService(
            deps.generator,
            deps.ledger,
            QuotaCounter(deps.redis),
            # **The collaborator this class did not have**. The
            # same retriever the answering path uses, so the article sidebar is
            # scoped by the same `tenant_scope()` and cannot see further than a
            # `Chat` answer can.
            self._retrieval,
        )

    async def drain(self) -> None:
        """Waits, at shutdown, for the spend of the answers it cut off or finished."""
        # In this order: a canceled answer hands its row to the ledger.
        await self._corag.drain(limit_s=2)
        await self._deps.ledger.drain()

    # -----------------------------------------------------------------
    # Retrieval
    # -----------------------------------------------------------------

    async def Search(
        self,
        request: rag_pb2.SearchRequest,
        context: grpc.aio.ServicerContext,
    ) -> rag_pb2.SearchResponse:
        """Retrieval with NO generation — the test seam.

        **At the cap this degrades to lexical-only rather than returning 402.**
        The FTS arm needs no embedding and therefore costs nothing, so a
        Knowledge Manager keeps their corpus diagnostics at precisely the moment
        someone is trying to work out what happened. And "degraded" has to mean
        CHEAPER, not merely relabeled — the embedding client is not called at
        all on that path.
        """
        ctx = await self._caller(context)

        try:
            organization_id = require_tenant(ctx)
        except MissingTenantError as error:
            await context.abort(grpc.StatusCode.FAILED_PRECONDITION, str(error))
            raise  # unreachable: abort() never returns. See _prepare.

        settings = await self._deps.settings.settings_for(organization_id)

        query = (request.query or "").strip()
        if not query:
            await context.abort(
                grpc.StatusCode.INVALID_ARGUMENT, "A search query is required"
            )

        budget = await self._budget_state(organization_id)

        result = await self._retrieval.retrieve(
            query,
            ctx,
            settings,
            budget=budget,
            limit=_clamped_limit(request.limit, settings.final_context_k),
            skip_rerank=request.skip_rerank,
        )

        return rag_pb2.SearchResponse(
            chunks=[
                rag_pb2.RetrievedChunk(
                    chunk_id=chunk.chunk_id,
                    document_id=chunk.document_id,
                    document_title=chunk.document_title,
                    page_number=chunk.page_number,
                    chunk_index=chunk.chunk_index,
                    content_text=chunk.content_text,
                    score=chunk.score,
                    vector_point_id=chunk.vector_point_id,
                )
                for chunk in result.chunks
            ],
            degraded=(
                rag_pb2.SEARCH_DEGRADATION_LEXICAL_ONLY
                if result.lexical_only
                else rag_pb2.SEARCH_DEGRADATION_UNSPECIFIED
            ),
        )

    # -----------------------------------------------------------------
    # Generation
    # -----------------------------------------------------------------
    async def Chat(
        self,
        request: rag_pb2.ChatRequest,
        context: grpc.aio.ServicerContext,
    ):
        """Tier 1 chat, STREAMED — the hot path.

        The order below is load-bearing and each step was wrong in an earlier
        draft:

          1. **Layer 1 greeting detection runs FIRST**, ahead of the budget
             check, so a greeting costs nothing at all and is answered even at
             the cap.
          2. **The budget check comes next**, and at the cap this
             auto-escalates rather than erroring — a user asking a real
             question gets a human, not a 402.
          3. Layer 2, then reformulation, then retrieval, then generation.
        """
        ctx = await self._caller(context)

        try:
            organization_id = require_tenant(ctx)
        except MissingTenantError as error:
            await context.abort(grpc.StatusCode.FAILED_PRECONDITION, str(error))
            return

        settings = await self._deps.settings.settings_for(organization_id)
        budget = await self._budget_state(organization_id)

        history = [
            Turn(role=turn.role, content=turn.content) for turn in request.history
        ]
        ticket_id = request.ticket_id if request.HasField("ticket_id") else None

        # The files that came with THIS message. History turns
        # contribute their text and nothing else.
        attachments = _attachments_of(request)

        preprocessed = await self._preprocess.run(
            request.message,
            history,
            settings,
            budget=budget,
            user_id=ctx.sub,
            attachments=attachments,
            # **What the message CARRIED, not what survived.** `attachments` is
            # already filtered — ineligible types, oversize files and failed
            # extractions are all gone by here — so a message that arrived with
            # a file the caller could not turn into a part looks identical to
            # one with no file at all. The greeting rule needs to tell them
            # apart; nothing else here does.
            attachment_count=request.attachment_count,
        )

        if preprocessed.reply is not None:
            # A canned reply — a greeting or a refusal. No LLM call, no ledger
            # row, no citations, and it works at the cap.
            #
            # **The status distinguishes the two, and it has to**.
            # The gateway persists any completion that is not AT_CAP as an AI
            # message and passes the label onward, so a refusal reported as
            # GREETING is wrong in the ticket thread and wrong in the frame the
            # client renders.
            yield rag_pb2.ChatChunk(token=preprocessed.reply)
            yield rag_pb2.ChatChunk(
                completion=rag_pb2.ChatCompletion(
                    status=(
                        rag_pb2.ANSWER_STATUS_REFUSED
                        if preprocessed.intent is Intent.REFUSED
                        else rag_pb2.ANSWER_STATUS_GREETING
                    ),
                    content=preprocessed.reply,
                )
            )
            return

        if not budget.allows_embedding:
            # AT THE CAP. The caller escalates to the default department; this
            # says so rather than erroring, because a 402 mid-conversation is
            # a dead end for a user who cannot buy anything.
            yield rag_pb2.ChatChunk(
                completion=rag_pb2.ChatCompletion(status=rag_pb2.ANSWER_STATUS_AT_CAP)
            )
            return

        result = await self._retrieval.retrieve(
            preprocessed.query, ctx, settings, budget=budget
        )

        # **The rewrite searches; the answer is to the user's own words.** With
        # a file, the rewrite is search terms lifted from it, and answering
        # those as the question answered the file's text in the file's
        # language. With history, the rewrite is what resolves "tell me more
        # about it", and the answering call gets no history, so it stays.
        question = preprocessed.query if history else request.message

        async for item in self._corag.stream_answer(
            question,
            result.chunks,
            settings,
            budget=budget,
            purpose=AiGenerationPurpose.CHAT_ANSWER,
            retrieved_chunk_ids=result.retrieved_chunk_ids,
            user_id=ctx.sub,
            ticket_id=ticket_id,
            # The answering call sees the file too. Reformulation
            # turned it into search terms; this is where it becomes something
            # the answer can describe.
            attachments=attachments,
            searched=preprocessed.query,
        ):
            if isinstance(item, GeneratedAnswer):
                yield rag_pb2.ChatChunk(completion=_completion(item))
            else:
                yield rag_pb2.ChatChunk(token=item.text)

    async def Ask(
        self,
        request: rag_pb2.ChatRequest,
        context: grpc.aio.ServicerContext,
    ) -> rag_pb2.ChatResponse:
        """One-shot Q&A. **Not Tier 1 chat with the persistence removed.**

        One difference matters: there is no conversation to escalate into, so
        `DOC_MISSING` returns an explicit "nothing covers this" rather than
        offering a handoff it cannot perform. And at the cap it aborts
        PERMISSION_DENIED carrying the `[http:402]` marker rather than
        degrading — retrieval could degrade, but there is no free version of an
        ANSWER. Not FAILED_PRECONDITION: that is the missing-tenant arm twelve
        lines below, and one name for two failures is a wrong turn in the one
        place a reader would check.
        """
        ctx = await self._caller(context)

        try:
            organization_id = require_tenant(ctx)
        except MissingTenantError as error:
            await context.abort(grpc.StatusCode.FAILED_PRECONDITION, str(error))

        settings = await self._deps.settings.settings_for(organization_id)
        budget = await self._budget_state(organization_id)

        if not budget.allows_embedding:
            await context.abort(
                grpc.StatusCode.PERMISSION_DENIED,
                AT_CAP_REFUSAL,
            )

        # **The guard, called here because `Ask` never touches the preprocess
        # pipeline**. Both layers at once: there is no greeting
        # check on this surface to split them around, and greetings do not
        # arrive at a programmatic one.
        #
        # **No attachments here, and none possible**.
        # `/knowledge/ask` has no ticket and no message, so there is nothing to
        # attach. Adding the parameter would advertise a capability the RPC
        # cannot carry.
        verdict = await self._injection.scan(
            request.message, settings=settings, budget=budget, user_id=ctx.sub
        )
        if verdict.refused:
            return rag_pb2.ChatResponse(
                content=refusal_reply(verdict.language),
                status=rag_pb2.ANSWER_STATUS_REFUSED,
            )

        result = await self._retrieval.retrieve(
            request.message, ctx, settings, budget=budget
        )
        answer = await self._corag.generate(
            request.message,
            result.chunks,
            settings,
            budget=budget,
            purpose=AiGenerationPurpose.CHAT_ANSWER,
            retrieved_chunk_ids=result.retrieved_chunk_ids,
            user_id=ctx.sub,
            # NULL, deliberately: this surface creates no ticket, so attributing
            # its spend to one would be inventing an association.
            ticket_id=None,
            # **No handoff offer**. There is no conversation to
            # escalate into, so offering one promises something this surface
            # cannot perform, and a user who accepts gets nothing.
            can_escalate=False,
        )

        return rag_pb2.ChatResponse(
            content=answer.content,
            status=_status_of(answer),
            citations=_citations(answer),
            generation_id=answer.generation_id,
        )

    async def Draft(
        self,
        request: rag_pb2.DraftRequest,
        context: grpc.aio.ServicerContext,
    ) -> rag_pb2.DraftResponse:
        """The co-pilot's draft. **Never auto-sent** — this persists nothing.

        `ticket-service` owns `ticket_messages` and this service could not
        write one if it tried, which is a structural version of the product's
        human-approves promise rather than a rule someone has to remember.
        """
        ctx = await self._caller(context)
        _, settings, budget = await self._prepare(ctx, context)

        if not budget.allows_embedding:
            await context.abort(
                grpc.StatusCode.PERMISSION_DENIED,
                AT_CAP_REFUSAL,
            )

        question = _last_user_message(request.history)

        # **The guard, on the surface that most needs it**. This
        # "question" is the last message on a ticket, and with inbound email
        # that can be an email from outside the organization: an agent clicks
        # *suggest a reply* and a stranger's text becomes the question in a
        # prompt whose output the agent is about to send back to them.
        #
        # **The attachments go to the guard on this surface above all** —
        # The file was chosen by whoever wrote that last message, and
        # after 31/32 that can be a stranger who never authenticated. An
        # instruction painted into their screenshot reaches a prompt whose
        # output an agent is about to send back to them.
        draft_attachments = _attachments_of(request)

        refusal = await self._injection.scan(
            question,
            settings=settings,
            budget=budget,
            user_id=ctx.sub,
            attachments=draft_attachments,
        )
        if refusal.refused:
            await context.abort(DRAFT_REFUSAL_CODE, DRAFT_REFUSAL)

        result = await self._retrieval.retrieve(question, ctx, settings, budget=budget)

        answer = await self._corag.generate_reviewed(
            question,
            result.chunks,
            settings,
            budget=budget,
            purpose=AiGenerationPurpose.DRAFT,
            retrieved_chunk_ids=result.retrieved_chunk_ids,
            # Clamped, and through the SAME clamp every other setting uses. An
            # unbounded retry count from a caller is an unbounded bill, and the
            # co-pilot is the one surface where a caller can ask for more
            # passes at all.
            max_retries=with_co_rag_retries(
                settings, request.max_retries or settings.co_rag_max_retries
            ).co_rag_max_retries,
            user_id=ctx.sub,
            ticket_id=request.ticket_id,
            # The drafting pass only — the review passes judge the answer
            # against the SOURCES, and re-sending an image on every retry would
            # multiply the cost of the one surface that retries.
            attachments=draft_attachments,
        )

        return rag_pb2.DraftResponse(
            draft=answer.content,
            citations=_citations(answer),
            # Returned so the client can hand it back as `generatedFromId` when
            # the agent posts — which is what closes the acceptance loop and
            # makes acceptance rate computable at all.
            generation_id=answer.generation_id,
            status=_status_of(answer),
        )

    async def Summarize(
        self,
        request: rag_pb2.SummaryRequest,
        context: grpc.aio.ServicerContext,
    ) -> rag_pb2.SummaryResponse:
        """A ticket summary — the ONE surface with a grace at the cap.

        RDM §1.14, and it is deliberately not uniform. At the cap deflection
        stops, so ticket volume spikes 3-5x; without this exemption every one
        of those tickets reaches an agent with no context, and the two failures
        compound. It is the cheapest call the system makes and it is worth most
        exactly when the queue floods.
        **Bounded at 10%, because an unbounded exemption is not a cap** — and
        only for the ESCALATION-triggered call. A manual summary is
        discretionary and refuses like everything else.
        """
        ctx = await self._caller(context)
        organization_id, settings, budget = await self._prepare(ctx, context)

        if not budget.allows_embedding and not await self._within_grace(
            organization_id, request.triggered_by_escalation
        ):
            await context.abort(
                grpc.StatusCode.PERMISSION_DENIED,
                AT_CAP_REFUSAL,
            )

        summary = await self._copilot.summarize(
            request.ticket_id,
            _transcript(request.history),
            settings,
            budget=budget,
            triggered_by_escalation=request.triggered_by_escalation,
            user_id=ctx.sub,
        )

        return rag_pb2.SummaryResponse(
            summary_text=summary.summary_text,
            suggested_action=summary.suggested_action,
            confidence_score=summary.confidence_score,
            model_name=summary.model_name,
            generation_id=summary.generation_id,
        )

    async def JudgeConflict(
        self,
        request: rag_pb2.JudgeConflictRequest,
        context: grpc.aio.ServicerContext,
    ) -> rag_pb2.JudgeConflictResponse:
        """Whether two passages from different documents disagree.

        Called by ingestion-service's conflict check as the system. **The tenant
        is a field, not the caller's**, as on the ledger's RPCs: there is no
        user, and this is service-to-service only, never routed by the gateway.
        At the cap it is refused like `Classify`; the check then leaves the
        document unchecked for the next night.
        """
        organization_id = request.organization_id
        if not organization_id:
            await context.abort(
                grpc.StatusCode.INVALID_ARGUMENT, "organization_id is required"
            )
            raise AssertionError("unreachable: abort raises")

        settings = await self._deps.settings.settings_for(organization_id)
        budget = await self._budget_state(organization_id)
        if not budget.allows_embedding:
            await context.abort(grpc.StatusCode.PERMISSION_DENIED, AT_CAP_REFUSAL)

        verdict = await self._copilot.judge_conflict(
            (request.first.document_title, request.first.text),
            (request.second.document_title, request.second.text),
            settings,
            budget=budget,
        )

        return rag_pb2.JudgeConflictResponse(
            conflicting=verdict.conflicting,
            confidence=verdict.confidence,
            detail=verdict.detail,
        )

    async def Classify(
        self,
        request: rag_pb2.ClassifyRequest,
        context: grpc.aio.ServicerContext,
    ) -> rag_pb2.ClassifyResponse:
        """Routes a ticket, choosing only from departments the caller supplied."""
        ctx = await self._caller(context)
        _, settings, budget = await self._prepare(ctx, context)

        if not budget.allows_embedding:
            await context.abort(
                grpc.StatusCode.PERMISSION_DENIED,
                AT_CAP_REFUSAL,
            )

        result = await self._copilot.classify(
            request.ticket_id,
            request.title,
            request.body,
            [(option.id, option.name) for option in request.departments],
            settings,
            budget=budget,
            user_id=ctx.sub,
            # The ticket's EARLIEST message's files — the third selection rule.
            # Empty for a ticket opened by email, which has no message until
            # somebody replies.
            attachments=_attachments_of(request),
        )

        return rag_pb2.ClassifyResponse(
            suggested_department_id=result.suggested_department_id,
            suggested_priority=result.suggested_priority,
            confidence_score=result.confidence_score,
            generation_id=result.generation_id,
        )

    async def Suggest(
        self,
        request: rag_pb2.SuggestionsRequest,
        context: grpc.aio.ServicerContext,
    ) -> rag_pb2.SuggestionsResponse:
        ctx = await self._caller(context)
        _, settings, budget = await self._prepare(ctx, context)

        if not budget.allows_embedding:
            # **No generation may run on this branch.** `_spend` books the
            # charge AFTER the model call, so the only thing keeping money inside
            # the cap is this branch never reaching `suggest()` — it is the
            # reason the branch exists at all.
            #
            # The articles still come back: keyword retrieval, no embedding, a
            # local reranker, no ledger row — the trade `Search` makes, on the
            # sidebar an agent is using because the tenant is busy enough to have
            # hit the cap.
            articles = await self._copilot.suggest_articles(
                request.title, request.body, ctx, settings, budget
            )

            return rag_pb2.SuggestionsResponse(
                suggestions=[],
                generation_id="",
                articles=[_suggested_article(article) for article in articles],
                degraded=rag_pb2.SEARCH_DEGRADATION_LEXICAL_ONLY,
            )

        suggestions, generation_id, articles = await self._copilot.suggest(
            request.ticket_id,
            _transcript(request.history),
            settings,
            budget=budget,
            user_id=ctx.sub,
            # The retrieval query. What the ticket IS, not where the
            # conversation got to, so the sidebar holds still while the thread
            # moves.
            title=request.title,
            body=request.body,
            # Retrieval is tenant- and department-scoped through this, and it is
            # the only thing that scopes it.
            ctx=ctx,
        )

        return rag_pb2.SuggestionsResponse(
            suggestions=[
                rag_pb2.Suggestion(
                    title=suggestion.title,
                    body=suggestion.body,
                    confidence_score=suggestion.confidence_score,
                )
                for suggestion in suggestions
            ],
            generation_id=generation_id,
            articles=[_suggested_article(article) for article in articles],
            degraded=rag_pb2.SEARCH_DEGRADATION_UNSPECIFIED,
        )

    async def _within_grace(
        self, organization_id: str, triggered_by_escalation: bool
    ) -> bool:
        """Whether an escalation summary may still run past the cap.

        The grace is applied HERE rather than by the caller, so a surface
        cannot grant itself one by passing a flag — `triggered_by_escalation`
        decides ELIGIBILITY, and the 10% ceiling decides whether the eligible
        call actually proceeds.
        """
        if not triggered_by_escalation:
            return False

        cycle_start, limit_micros = await self._entitlement(organization_id)
        spent = await QuotaCounter(self._deps.redis).spent(organization_id, cycle_start)

        # Fails CLOSED on an unreadable counter, like every other gate. The
        # grace is an exemption from the cap, not from knowing where the cap is.
        if spent is None:
            return False

        return spent < limit_micros + int(limit_micros * ESCALATION_GRACE_RATIO)

    async def _caller(self, context):
        """The caller context, or INTERNAL naming a malformed metadata key."""
        try:
            return unpack_caller_context(context.invocation_metadata())
        except MalformedCallerContextError as error:
            await context.abort(grpc.StatusCode.INTERNAL, str(error))
            raise  # Unreachable: abort() raises. See _prepare.

    async def _prepare(self, ctx, context):
        try:
            organization_id = require_tenant(ctx)
        except MissingTenantError as error:
            await context.abort(grpc.StatusCode.FAILED_PRECONDITION, str(error))
            # Unreachable. `ServicerContext.abort` raises rather than returning,
            # but it is not annotated `NoReturn`, so without this a checker
            # reads `organization_id` below as possibly-unbound — and it is
            # right to, on the evidence available to it.
            raise

        return (
            organization_id,
            await self._deps.settings.settings_for(organization_id),
            await self._budget_state(organization_id),
        )

    async def _budget_state(self, organization_id: str) -> BudgetState:
        """Reads the counter once, for the whole request.

        **Fails CLOSED**: an unreadable counter means the embedding is skipped
        and search degrades, never that it proceeds unmetered. That is the one
        place a cache miss must not mean "allow", and here
        the cost of failing closed is a keyword search rather than an error.
        """
        cycle_start, limit_micros = await self._entitlement(organization_id)
        spent = await QuotaCounter(self._deps.redis).spent(organization_id, cycle_start)

        return BudgetState(
            organization_id=organization_id,
            cycle_start=cycle_start,
            allows_embedding=spent is not None and spent < limit_micros,
        )

    async def _entitlement(self, organization_id: str) -> tuple[datetime, int]:
        """The tenant's billing-cycle start and budget, from ingestion.

        Raises `AllowanceUnavailableError` when it cannot be learned, which the
        interceptor answers as UNAVAILABLE: never a default allowance.
        """
        entitlement = await self._deps.entitlements.entitlement(organization_id)

        return entitlement.cycle_start, entitlement.budget_micros


def _clamped_limit(requested: int, default: int) -> int:
    """The caller's limit, bounded. Zero means "use the default".

    Clamped rather than rejected: refusing a request over a number that has a
    perfectly serviceable safe answer fails a user for a client-side mistake,
    and the bound IS that answer.
    """
    if requested <= 0:
        return default

    return min(requested, MAX_SEARCH_LIMIT)


#: What a retrieval call answers while the configured embedding model has no
#: complete collection. UNAVAILABLE, marked so the gateway forwards the text
#: and adds `Retry-After`.
def rebuilding_refusal(error: KnowledgeBaseRebuilding) -> str:
    return with_http_status(503, str(error), REBUILDING_RETRY_AFTER_SECONDS)


#: How long a caller is told to wait while the knowledge base is rebuilt.
REBUILDING_RETRY_AFTER_SECONDS = 60


class KnowledgeBaseInterceptor(grpc.aio.ServerInterceptor):
    """Turns `KnowledgeBaseRebuilding` and `AllowanceUnavailableError`, from any
    handler, into a marked UNAVAILABLE.

    One place rather than one `try` per handler: `retrieve()` raises it, and
    whichever RPC was retrieving (Search, Chat, Ask, Draft) answers the same
    way. A handler that already catches retrieval failures (Suggest's
    articles) keeps doing so.
    """

    async def intercept_service(self, continuation, handler_call_details):
        handler = await continuation(handler_call_details)
        # The health service raises neither, and its Watch writes to the stream
        # itself rather than yielding, which `stream` below can't wrap.
        if handler is None or handler_call_details.method.startswith("/grpc.health."):
            return handler

        if handler.unary_unary is not None:
            inner_unary = handler.unary_unary

            async def unary(request, context):
                try:
                    return await inner_unary(request, context)
                except KnowledgeBaseRebuilding as error:
                    await context.abort(
                        grpc.StatusCode.UNAVAILABLE, rebuilding_refusal(error)
                    )
                except AllowanceUnavailableError:
                    await context.abort(grpc.StatusCode.UNAVAILABLE, ALLOWANCE_REFUSAL)

            return grpc.unary_unary_rpc_method_handler(
                unary, handler.request_deserializer, handler.response_serializer
            )

        if handler.unary_stream is not None:
            inner_stream = handler.unary_stream

            async def stream(request, context):
                try:
                    async for item in inner_stream(request, context):
                        yield item
                except KnowledgeBaseRebuilding as error:
                    await context.abort(
                        grpc.StatusCode.UNAVAILABLE, rebuilding_refusal(error)
                    )
                except AllowanceUnavailableError:
                    await context.abort(grpc.StatusCode.UNAVAILABLE, ALLOWANCE_REFUSAL)

            return grpc.unary_stream_rpc_method_handler(
                stream, handler.request_deserializer, handler.response_serializer
            )

        return handler


#: The sub-service name a READINESS probe asks for — matches
#: `READINESS_SERVICE` in `packages/grpc-proto/src/constants.ts`. `""` is the
#: standard's "the server as a whole" and is what a liveness probe sends, so one
#: port answers two genuinely different questions.
READINESS_SERVICE = "readiness"

#: How long the whole readiness sweep may take. A dependency that has stopped
#: answering usually accepts the connection and never replies, so an unbounded
#: check would hold the refresh loop open indefinitely and leave the cached
#: status stale at whatever it last was — reporting SERVING throughout an outage.
READINESS_TIMEOUT_SECONDS = 2.0

#: How often the cached status is recomputed. Half the TTL a kubelet would
#: tolerate, so a genuine failure is visible within one probe interval.
READINESS_REFRESH_SECONDS = 5.0


class LedgerOutboxServicer(rag_pb2_grpc.LedgerOutboxServiceServicer):
    """The AI-spend outbox's state, for the gateway's `/metrics`.

    Counts only, nothing a tenant wrote: what waits, how long the oldest has
    waited, and how many the ledger refused.
    """

    def __init__(self, ledger: LedgerClient) -> None:
        self._ledger = ledger

    async def GetLedgerOutbox(
        self,
        request: rag_pb2.LedgerOutboxRequest,
        context: grpc.aio.ServicerContext,
    ) -> rag_pb2.LedgerOutboxResponse:
        entries, oldest_age_seconds, dead_entries = await self._ledger.health()
        return rag_pb2.LedgerOutboxResponse(
            entries=entries,
            oldest_age_seconds=oldest_age_seconds,
            dead_entries=dead_entries,
        )


class OpsServicer(ops_pb2_grpc.OpsServiceServicer):
    """`/version` for the Python peer

    **Every service serves it, not just the gateway.** A rolling deploy where one
    service lagged is exactly the state this diagnoses, and a gateway-only
    version endpoint reports the new SHA while the peer still running the old
    code is the one causing the incident.

    Read from the environment, never from git: a container has no `.git`, so a
    runtime lookup returns nothing and the natural fallback is `"unknown"` — the
    answer you get at exactly the moment you need the real one. The Dockerfile's
    `test -n "$GIT_SHA"` guard is what makes the environment reliable.
    """

    async def GetVersion(
        self,
        request: ops_pb2.VersionRequest,
        context: grpc.aio.ServicerContext,
    ) -> ops_pb2.VersionResponse:
        return ops_pb2.VersionResponse(
            version=os.environ.get("APP_VERSION", ""),
            sha=os.environ.get("BUILD_SHA", ""),
            built_at=os.environ.get("BUILD_TIME", ""),
        )


async def _readiness_status(
    deps: Dependencies,
) -> health_pb2.HealthCheckResponse.ServingStatus:
    """What this service OWNS: Qdrant, Postgres, Redis

    **No peer is checked**, and that is the rule rather than an omission. This
    service is called by the gateway and calls ingestion-service's ledger; making
    either part of readiness would let one service's database failure take this
    one out of rotation too, which is the readiness cascade one level down.

    Every probe is bounded and reuses a connection the process already holds. A
    probe every five seconds that dials is a connection leak with a schedule.
    """

    async def qdrant_ok() -> bool:
        await deps.qdrant.get_collections()
        return True

    async def postgres_ok() -> bool:
        async with deps.pool.acquire() as connection:
            await connection.execute("SELECT 1")
        return True

    async def redis_ok() -> bool:
        return bool(await deps.redis.ping())

    checks = (qdrant_ok(), postgres_ok(), redis_ok())
    try:
        results = await asyncio.wait_for(
            asyncio.gather(*checks, return_exceptions=True),
            timeout=READINESS_TIMEOUT_SECONDS,
        )
    except asyncio.TimeoutError:
        return health_pb2.HealthCheckResponse.NOT_SERVING

    if all(result is True for result in results):
        return health_pb2.HealthCheckResponse.SERVING

    for name, result in zip(("qdrant", "postgres", "redis"), results, strict=True):
        if result is not True:
            logger.warning("Readiness: %s is not available (%s)", name, result)

    return health_pb2.HealthCheckResponse.NOT_SERVING


async def _refresh_readiness(
    deps: Dependencies, servicer: health_aio.HealthServicer
) -> None:
    """Keeps the health servicer's cached status current.

    **The status is PUSHED on a timer rather than computed inside `Check`.**
    `grpc_health.v1.health.HealthServicer` answers from a stored value, which is
    the shape the standard implementation has — and it is the right one here for
    a second reason: a probe that ran three network checks inline would let a
    slow dependency turn every readiness call into a timeout, on a path the
    kubelet calls every few seconds per pod.
    """
    while True:
        status_now = await _readiness_status(deps)
        await servicer.set(READINESS_SERVICE, status_now)
        await asyncio.sleep(READINESS_REFRESH_SECONDS)


# ---------------------------------------------------------------------------
# Proto mapping
# ---------------------------------------------------------------------------


def _completion(answer: GeneratedAnswer) -> rag_pb2.ChatCompletion:
    return rag_pb2.ChatCompletion(
        status=_status_of(answer),
        citations=_citations(answer),
        generation_id=answer.generation_id,
        content=answer.content,
    )


def _citations(answer: GeneratedAnswer) -> list[rag_pb2.Citation]:
    return [
        rag_pb2.Citation(
            chunk_id=citation.chunk_id,
            document_id=citation.document_id,
            document_title=citation.document_title,
            page_number=citation.page_number,
            vector_point_id=citation.vector_point_id,
        )
        for citation in answer.citations
    ]


def _status_of(answer: GeneratedAnswer) -> rag_pb2.AnswerStatus:
    """The proto enum, NOT a bare `int`.

    `AnswerStatus` subclasses `int`, so the loose annotation type-checked
    against nothing while every proto constructor here declares the narrow
    type — meaning any int at all satisfied the old signature, including one
    from a different proto enum entirely.
    """
    return (
        rag_pb2.ANSWER_STATUS_DOC_MISSING
        if answer.status == AnswerStatus.DOC_MISSING
        else rag_pb2.ANSWER_STATUS_DOC_ANSWER
    )


def _attachments_of(request) -> list[Attachment]:
    """The request's attachment parts as domain objects

    **Filtered and capped before they got here.** Ticket-service decided
    eligibility from the `message_attachments` row and refused anything past
    `MAX_AI_ATTACHMENT_BYTES`, so this is a shape change and not a policy one —
    which is why there is no validation to do at this boundary.

    `file_name` is carried for the log and the boundary label. **Never for the
    contents**: it is attacker-chosen text, exactly like `error_log` and
    `DocumentFlag.detail`.
    """
    return [
        Attachment(
            mime_type=part.mime_type,
            data=part.data,
            file_name=part.file_name,
        )
        for part in request.attachments
    ]


def _last_user_message(history) -> str:
    """The question a draft is answering.

    Reads BACKWARDS for the last user turn rather than taking the last message
    outright: the last message on a ticket is frequently an agent's own note,
    and drafting a reply to your own note produces confident nonsense.
    """
    for turn in reversed(list(history)):
        if turn.role == "user":
            return turn.content

    return history[-1].content if history else ""


def _suggested_article(article: SuggestedArticle) -> rag_pb2.SuggestedArticle:
    """One recommended article, as the wire carries it.

    Shared by both branches of `Suggest`, so the at-cap response and the normal
    one cannot drift in what an article contains.
    """
    return rag_pb2.SuggestedArticle(
        document_id=article.document_id,
        document_title=article.document_title,
        page_number=article.page_number,
        score=article.score,
    )


def _transcript(history) -> str:
    """The conversation, oldest first, as plain text.

    Roles are kept. A transcript that flattened who said what would ask a model
    to summarize a conversation without knowing which half was the customer,
    and the summaries come out attributing the agent's questions to the user.
    """
    return "\n".join(f"{turn.role}: {turn.content}" for turn in history)
