"""Co-RAG generation, and the two decisions that shape it.

**Co-RAG, not Self-RAG, and streaming is what decides it.** Self-RAG generates
N candidates, judges them, then picks a winner — you cannot stream an answer you
have not chosen. Co-RAG's Mode A draft is a single generation, streamable from
the first token. Tier 1 chat runs it with `max_retries = 0`: one LLM call on the
hot path. The co-pilot runs the same generator with 1-2 review passes, because an
agent absorbs the latency and gets quality in exchange.

**No-documents does not mean improvise.** `DOC_MISSING` offers the human handoff
and records the gap; it does not fall back to general knowledge.
An enterprise support bot inventing a policy is worse than one that escalates,
and the notebook app this pipeline came from did the opposite.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from typing import Protocol

from rag_service.enums import AiGenerationPurpose, AiGenerationStatus, AnswerStatus
from rag_service.generation.boundary import (
    attachment_instruction,
    boundary_instruction,
    new_nonce,
    scrub_boundary,
    wrap_attachments,
    wrap_question,
    wrap_sources,
)
from rag_service.generation.parts import (
    Attachment,
    Prompt,
    attachments_of,
    prompt_text,
)
from rag_service.generation.review import (
    REFINE_MAX_TOKENS,
    REVIEW_MAX_TOKENS,
    Review,
    ReviewVerdict,
    build_refine_prompt,
    build_review_prompt,
    parse_review,
)
from rag_service.ledger.client import GenerationEntry, LedgerClient
from rag_service.retrieval.service import BudgetState, HydratedChunk
from rag_service.settings import AiSettings

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class Citation:
    chunk_id: str
    document_id: str
    document_title: str
    page_number: int | None
    #: The id a citation RESOLVES THROUGH.
    #:
    #: Carried even though `chunk_id` would also find the row, because it is
    #: the key the two arms fuse on and the one Qdrant returns natively. A
    #: citation that could only be resolved by `chunk_id` would be resolvable
    #: from Postgres alone, and the point of the bridge is that a hit in
    #: either store leads back to the same passage.
    vector_point_id: str = ""


@dataclass
class GeneratedAnswer:
    content: str
    status: AnswerStatus
    citations: list[Citation] = field(default_factory=list)
    generation_id: str = ""
    prompt_tokens: int = 0
    completion_tokens: int = 0


class StreamingGenerator(Protocol):
    """Generation, streamed. The unary case is this consumed to exhaustion."""

    def stream(
        self,
        prompt: Prompt,
        model: str,
        max_output_tokens: int,
        # Unquoted despite GenerationDelta being defined below: the
        # `from __future__ import annotations` above makes every annotation lazy.
    ) -> AsyncIterator[GenerationDelta]: ...


@dataclass(frozen=True)
class GenerationDelta:
    """One frame. The final frame carries the usage; earlier ones carry text."""

    text: str = ""
    prompt_tokens: int = 0
    completion_tokens: int = 0
    done: bool = False


#: The answer given when retrieval found nothing, PER SURFACE.
#:
#: A constant rather than a generation: paying a model to say "I don't know" is
#: spend on the one answer that needs no intelligence, and a generated version
#: would vary — sometimes hedging into a guess, which is exactly what the grounding rule
#: forbids.
#:
#: **Two of them, because the surfaces differ in one important way** (
#: the co-pilot). Tier 1 chat sits in a conversation that can be escalated, so it offers
#: the handoff. `/knowledge/ask` has no conversation and no ticket — there is
#: nothing to escalate INTO — so offering a handoff there is promising something
#: the system cannot perform, and a user who accepts the offer gets nothing.
DOC_MISSING_WITH_HANDOFF = (
    "I could not find anything in your organization's knowledge base that "
    "covers this. I can hand this over to a human colleague who can help."
)

DOC_MISSING_NO_HANDOFF = (
    "Nothing in your organization's knowledge base covers this. Try rephrasing "
    "the question, or ask a colleague who owns this area."
)

#: The surfaces that CAN escalate. Everything else gets the plain refusal.
#:
#: A set rather than a boolean argument, so adding a surface is a decision made
#: here — where the reason is written down — rather than at a call site that
#: copied whichever flag the neighboring call used.
HANDOFF_CAPABLE_PURPOSES = frozenset({"CHAT_ANSWER_TICKET", "DRAFT"})


#: The longest run of reformulated text that may appear in a refusal.
#:
#: The terms are a MODEL's output derived from a user's file, so the length is
#: whatever the cheap tier felt like producing. A refusal is a short sentence a
#: human skims; a paragraph of model output pasted into a support thread is
#: neither useful nor obviously bounded.
MAX_REPORTED_TERMS = 120


def doc_missing_answer(
    *,
    can_escalate: bool,
    search_terms: str | None = None,
) -> str:
    """The refusal text for a surface. Never invents, never over-promises.

    **With an attachment it also says what the file appeared to show**
    Retrieval can genuinely find nothing: the knowledge base may have no
    article on that error, and improvising a policy stays worse than admitting
    the gap. But by this point the system has computed something an agent wants
    — the error code lifted out of the screenshot — and dropping it means a
    human opens the ticket, opens the image, and reads the code the system
    already read.

    **In the answer, not in the escalation RPC.** `EscalateTicket` takes a
    ticket id and nothing else; adding a text field would be a proto change for
    a string with a better home. This text is already persisted by `appendAi`,
    so putting it here puts it in the thread, where the agent is already
    looking.
    """

    base = DOC_MISSING_WITH_HANDOFF if can_escalate else DOC_MISSING_NO_HANDOFF
    if not search_terms:
        return base

    # **Scrubbed and fenced, because this is untrusted text going to a human.**
    # It came out of a model that read a user's file, and it lands in a support
    # thread rendered as Markdown. `scrub_boundary` removes any delimiter the
    # model echoed — a `</question id="…">` surfacing in a support reply is a
    # leak of the prompt's shape — and the backticks stop the rest being read as
    # formatting.
    terms = scrub_boundary(search_terms).strip()[:MAX_REPORTED_TERMS].strip()
    if not terms:
        return base

    return f"{base} The file appears to show `{terms}`."


MAX_ANSWER_TOKENS = 1_024

#: What the grounding prompt asks the model to reply with, and nothing else,
#: when the sources don't answer the question.
#:
#: A fixed word rather than a sentence, so the server can tell a decline from an
#: answer in any language: a decline written in prose ("the sources don't
#: cover this [1, 2]") was shipped as an answer, with every source cited.
NO_ANSWER_MARKER = "NO_ANSWER"

#: The marker at the start of a reply, with whitespace before it. `\b` keeps
#: `NO_ANSWERS` or `NO_ANSWER_CODE` from counting.
_DECLINE = re.compile(rf"^\s*{NO_ANSWER_MARKER}\b")

#: The marker ending a reply after some text, with a trailing period. Not a
#: decline: a full answer the model signed off with the marker is still an
#: answer, and turning it into a refusal is the worse mistake. It is stripped.
_TRAILING_MARKER = re.compile(rf"\s*\b{NO_ANSWER_MARKER}\s*\.?\s*$")


def without_trailing_marker(text: str) -> str:
    """The reply with a marker that ends it removed.

    @example without_trailing_marker("Five days [1]. NO_ANSWER") # "Five days [1]."
    """
    return _TRAILING_MARKER.sub("", text)


def is_decline(text: str) -> bool:
    """Whether a reply is the model saying the sources don't answer: the
    marker opens it.

    @example is_decline(" NO_ANSWER.") # True
    @example is_decline("The limit is 500 [1]. NO_ANSWER") # False
    """
    return _DECLINE.search(text) is not None


def _opening(text: str) -> str | None:
    """How a streamed reply opens: `"declined"`, `"answer"`, or None while its
    first characters could still be the marker.

    Only the opening is held back: a reply is decided as soon as it diverges
    from the marker, which for a real answer is its first word.
    """
    lead = text.lstrip()
    if len(lead) <= len(NO_ANSWER_MARKER):
        return None if NO_ANSWER_MARKER.startswith(lead) else "answer"
    after = lead[len(NO_ANSWER_MARKER)]
    if lead.startswith(NO_ANSWER_MARKER) and not (after.isalnum() or after == "_"):
        return "declined"
    return "answer"


def build_prompt(
    query: str,
    chunks: list[HydratedChunk],
    attachments: list[Attachment] | None = None,
) -> Prompt:
    """The grounding prompt.

    Each chunk is numbered so the model can cite by index, and the instruction
    to refuse rather than improvise is repeated in the prompt as well as being
    enforced by the caller. Belt and braces on purpose: the caller's check
    catches an empty retrieval, and this catches the case where chunks were
    retrieved but none of them actually answer the question — which no amount
    of retrieval logic can detect.

    **Attachments arrive as PARTS, listed inside the boundary**.
    The user asked about the screenshot, so the answering call has to see it;
    what the block and its instruction add is that it is material to read rather
    than an instruction to follow, and — the half that matters — **never a
    source to cite**.

    Returns a `Prompt`: a bare `str` when there are no attachments, so every
    existing caller and every existing test is unchanged.
    """
    context = "\n\n".join(
        f'[{index + 1}] (from "{chunk.document_title}"'
        + (f", page {chunk.page_number}" if chunk.page_number else "")
        + f")\n{chunk.content_text}"
        for index, chunk in enumerate(chunks)
    )

    parts = attachments or []
    nonce = new_nonce()

    text = (
        "You are a support assistant. Answer the user's question using ONLY the "
        "numbered sources below.\n" + boundary_instruction(nonce) +
        # The boundary, stated where the grounding rules are,
        # because it is the rule that says which text the grounding rules apply
        # to. Without this line the delimiters below are decoration.
        # The one confirmed prompt defect, and the highest-value
        # line available.
        #
        # Everything around this is multilingual BY DESIGN: Layer 1's greeting
        # regex covers several languages on purpose, `canned_reply` is keyed by
        # detected language, and the FTS index uses `'simple'` rather than
        # `'english'` specifically because the corpus is multilingual. The
        # generation prompt was the one place that assumption stopped.
        #
        # Without this line, a Vietnamese question against an English handbook
        # retrieves correctly — the embedding model is multilingual — and then
        # the model takes its cue from the English instruction and the English
        # sources and answers in English. Deflection fails, and no metric
        # attributes it correctly: retrieval hit, generation succeeded, citation
        # present, user gave up.
        "Answer in the same language as the question, even when the sources "
        "are in another language.\n"
        "Cite the sources you use as [1], [2] and so on, inline.\n"
        # A fixed marker, not prose: the server turns it into the surface's
        # DOC_MISSING reply, with its handoff offer and no citations. Worded
        # so a source that answers even part of the question is used: a bare
        # "if the sources do not answer" made the small local model decline
        # questions it had answered before (measured on the Ollama eval).
        "Answer only from the sources; do not answer from general knowledge — "
        "a wrong policy is worse than no answer. Answer whenever any source is "
        "relevant to the question, even partly. Only when none of the sources "
        "has anything to do with the question, reply with exactly "
        f"{NO_ANSWER_MARKER} and nothing else.\n"
        # The output CONTRACT.
        #
        # Markdown already came out of this prompt without being asked for,
        # because the training data is full of it. That is a property of the
        # MODEL, not of the system: a model version change, a tier change
        # (FAST -> QUALITY) or an edit to the lines above can silently produce a
        # wall of plain text into a renderer expecting structure, and nothing
        # fails. Stating it makes it a contract that can be tested.
        #
        # Kept short on purpose — every instruction here competes with the
        # grounding rules above for attention, and those matter more.
        #
        # Three of these clauses are DEFENSIVE rather than stylistic:
        #
        #   - No headings: the answer renders inside a chat bubble that already
        #     sits under a page heading, so an <h1> breaks the document outline
        #     and is enormous in most themes.
        #   - Never fence the whole answer: models asked for markdown do this
        #     surprisingly often, and it turns the entire reply into an
        #     unrendered gray block.
        #   - Backticks for exact values is the one that improves USEFULNESS
        #     rather than appearance. A policy number or error code in prose
        #     gets reformatted by the model; inside backticks it survives
        #     verbatim, which is what a user copies.
        "Format the answer as GitHub-flavored Markdown. Use bullet lists for "
        "steps or options, `code` for exact values, commands and error "
        "strings, and **bold** for the single most important fact. Do not use "
        "headings — the answer is rendered inside an existing page. Never wrap "
        "the whole answer in a code fence.\n\n"
        + (attachment_instruction(nonce) if parts else "")
        + f"{wrap_sources(context, nonce)}\n\n"
        + (
            f"{wrap_attachments([part.file_name for part in parts], nonce)}\n\n"
            if parts
            else ""
        )
        + f"{wrap_question(query, nonce)}\n\nANSWER:"
    )

    # The parts follow the text, so the boundary and its instruction are already
    # in view when the file arrives — the same ordering `_reformulate` and the
    # fused Layer 2 use.
    return [text, *parts] if parts else text


def strip_code_spans(markdown: str) -> str:
    """Blanks fenced blocks and inline code, preserving everything else.

    **The collision the markdown contract creates**. Asking for
    markdown means more code in answers, and a code sample containing
    ``array[0]`` or ``items[2]`` parses as a citation of source 2 under the
    ``\\[(\\d+)\\]`` pattern below. It is bounds-checked so it cannot crash — it
    can only attribute an answer to a document the model never used, which is
    worse than an uncited answer: an operator reading the trail sees a source
    that was never consulted, and `UNCITED` stops meaning what it says.

    Replaced with spaces rather than removed, so the result has the same length
    as the input. Nothing depends on that today, and it makes this safe to use
    for offset-based work later without a second pass.

    Fences are handled before inline spans because an unmatched backtick inside
    a fenced block would otherwise open a spurious inline span and swallow the
    prose after it.

    **Written as a linear scan rather than a regex, deliberately.** The natural
    expressions for both halves — ``^```.*?^```$`` for fences and
    ``(`+)(?:(?!\\1).)*\\1`` for inline spans — are super-linear on
    backtracking, and this input is a MODEL's output: untrusted, occasionally
    pathological, and reachable by anyone who can upload a document. This
    codebase has already paid for that lesson -- the regression test in
    ingestion-service's ``document-parser.service.spec.ts`` ("bounded time on
    pathological input") outlived the code that earned it; another instance is
    not worth the four lines a regex would save.
    """
    lines = markdown.split("\n")
    in_fence = False
    fence_marker = ""

    for index, line in enumerate(lines):
        stripped = line.lstrip()

        if not in_fence:
            marker = _fence_marker(stripped)
            if marker:
                in_fence, fence_marker = True, marker
                lines[index] = " " * len(line)
                continue
        else:
            # A closing fence is the same marker with nothing after it. An
            # answer that ends mid-fence simply never closes, and everything
            # after it stays blanked — which is correct: a truncated code block
            # is still a code block, and its contents are still not prose.
            lines[index] = " " * len(line)
            if stripped.rstrip() == fence_marker:
                in_fence, fence_marker = False, ""
            continue

        lines[index] = _blank_inline_spans(line)

    return "\n".join(lines)


def _fence_marker(stripped_line: str) -> str:
    """The ``` or ~~~ opening a fence, or empty when the line opens none."""
    for char in ("`", "~"):
        run = len(stripped_line) - len(stripped_line.lstrip(char))
        if run >= 3:
            return char * run

    return ""


def _backtick_runs(line: str) -> list[tuple[int, int]]:
    """Every maximal run of backticks, as `(start, length)`. One pass."""
    runs: list[tuple[int, int]] = []
    index = 0

    while index < len(line):
        if line[index] != "`":
            index += 1
            continue

        start = index
        while index < len(line) and line[index] == "`":
            index += 1
        runs.append((start, index - start))

    return runs


def _blank_inline_spans(line: str) -> str:
    """Replaces `code` runs with spaces, leaving an unterminated one alone.

    A span opens at a run of N backticks and closes at the next run of exactly
    N — CommonMark's rule, and the reason ``` ``a`b`` ``` is one span rather
    than two.

    **An unmatched opener stays as prose**, which is both what CommonMark does
    and what a mid-stream answer needs: a half-written span is the normal case
    while tokens are still arriving, not an error.
    """
    runs = _backtick_runs(line)
    out = list(line)
    index = 0

    while index < len(runs):
        start, run = runs[index]
        closer = next(
            (other for other in range(index + 1, len(runs)) if runs[other][1] == run),
            None,
        )

        if closer is None:
            index += 1
            continue

        close_start, close_run = runs[closer]
        for position in range(start, close_start + close_run):
            out[position] = " "

        index = closer + 1

    return "".join(out)


def extract_citations(answer: str, chunks: list[HydratedChunk]) -> list[Citation]:
    """The chunks the answer actually referenced, by their `[n]` markers.

    **A subset of what was retrieved, always** — which is what makes `UNCITED`
    mean anything (RDM Table 27). A citation list built from everything
    retrieved would say the model used all five sources when it used one, and
    the flag that finds context-polluting documents would never fire.

    **Extracted from the PROSE only**: code spans are blanked
    first, so `items[2]` in a code sample is not read as a citation. The
    original answer is what gets rendered and stored — only the citation scan
    sees the stripped copy.
    """
    import re

    prose = strip_code_spans(answer)

    referenced = {
        int(marker)
        for marker in re.findall(r"\[(\d+)\]", prose)
        # Bounds-checked: a model that invents `[9]` over five sources must not
        # produce an IndexError, and must not silently cite the wrong document.
        if marker.isdigit() and 1 <= int(marker) <= len(chunks)
    }

    return [
        Citation(
            chunk_id=chunks[index - 1].chunk_id,
            document_id=chunks[index - 1].document_id,
            document_title=chunks[index - 1].document_title,
            page_number=chunks[index - 1].page_number,
            vector_point_id=chunks[index - 1].vector_point_id,
        )
        for index in sorted(referenced)
    ]


class CoRagGenerator:
    def __init__(
        self,
        generator: StreamingGenerator,
        ledger: LedgerClient,
        quota,
    ) -> None:
        self._generator = generator
        self._ledger = ledger
        self._quota = quota
        self._canceled_writes: set[asyncio.Task] = set()
        #: One per answer being generated, resolved when its stream ends.
        self._answering: set[asyncio.Future[None]] = set()
        self._last_generation_id: str = ""

    async def stream_answer(
        self,
        query: str,
        chunks: list[HydratedChunk],
        settings: AiSettings,
        *,
        budget: BudgetState,
        purpose: str,
        retrieved_chunk_ids: list[str],
        user_id: str | None = None,
        ticket_id: str | None = None,
        can_escalate: bool = True,
        attachments: list[Attachment] | None = None,
        searched: str | None = None,
    ) -> AsyncIterator[GenerationDelta | GeneratedAnswer]:
        """Yields token deltas, then ONE `GeneratedAnswer` as the last item.

        Two terminal behaviors matter more than the streaming itself:

        **An empty retrieval never reaches the model.** It yields the canned
        `DOC_MISSING` answer and still writes a ledger row — with EMPTY
        `retrieved_chunk_ids`, which is the knowledge-gap signal (
        test 4). Skipping the row would make gaps invisible precisely where
        they matter.

        **A canceled stream still charges and still records.** Partial
        generation is real spend, and the natural implementation is the broken
        one: with `asyncio.create_task`, canceling the request cancels its
        children, so the ledger write is exactly what dies — the metering hole
        hides inside the metering design.

        `query` is the question the model answers. `searched`, when given, is
        the text retrieval searched with (the rewrite, with a file's terms),
        and it is what a DOC_MISSING reply says the file appeared to show.
        """
        # The terms the file appeared to show: only when a file was sent, and
        # then the searched text, which is where the rewrite put them.
        file_terms = (searched or query) if attachments else None

        if not chunks:
            answer = GeneratedAnswer(
                content=doc_missing_answer(
                    can_escalate=can_escalate,
                    # The reformulated query, and ONLY when a file was sent —
                    # Without an attachment the query is the user's
                    # own question, and repeating it back to them says nothing.
                    search_terms=file_terms,
                ),
                status=AnswerStatus.DOC_MISSING,
                citations=[],
            )
            answer.generation_id = await self._record(
                answer,
                settings,
                budget,
                purpose=purpose,
                retrieved_chunk_ids=[],
                user_id=user_id,
                ticket_id=ticket_id,
                # **The row this column exists for.** Empty retrieval plus an
                # attachment is a question the corpus was never expected to
                # answer, and without this it is indistinguishable from one it
                # should have answered and did not.
                attachment_count=len(attachments or []),
                # No model call happened, so no tokens were consumed. Recorded
                # anyway: the row IS the gap signal, and a gap that costs
                # nothing still needs to be findable.
                charge=False,
            )
            yield answer
            return

        def doc_missing() -> str:
            return doc_missing_answer(
                can_escalate=can_escalate, search_terms=file_terms
            )

        prompt = build_prompt(query, chunks, attachments)
        parts: list[str] = []
        # The opening deltas, held until the reply has either begun with the
        # marker (and nothing is sent) or diverged from it (and they are sent).
        held: list[GenerationDelta] = []
        opening: str | None = None
        prompt_tokens = 0
        completion_tokens = 0
        started_at = time.monotonic()
        status = AnswerStatus.DOC_ANSWER
        ended: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        self._answering.add(ended)

        try:
            async for delta in self._generator.stream(
                prompt, settings.generation_model, MAX_ANSWER_TOKENS
            ):
                if delta.text:
                    parts.append(delta.text)
                    if opening is None:
                        held.append(delta)
                        opening = _opening("".join(parts))
                        if opening == "answer":
                            for waiting in held:
                                yield waiting
                            held = []
                    elif opening == "answer":
                        yield delta
                if delta.done:
                    prompt_tokens = delta.prompt_tokens
                    completion_tokens = delta.completion_tokens
        except (asyncio.CancelledError, GeneratorExit):
            # The user closed the tab. The tokens produced so far were still
            # generated and still cost money.
            #
            # **Both exceptions, and the second one is the trap.** When the
            # consuming task is canceled while suspended at a `yield`, Python
            # does not throw CancelledError in here — it throws GeneratorExit
            # during `aclose()`. Catching only CancelledError produces a
            # handler that looks correct, passes a naive test, and never runs
            # in production.
            #
            # **Nothing is awaited in this handler**, which is the other half:
            # awaiting during GeneratorExit raises "async generator ignored
            # GeneratorExit" and loses the write anyway. The charge and the row
            # are scheduled as an INDEPENDENT task — `create_task` does not
            # inherit the canceler's fate — and the exception is re-raised
            # immediately, because swallowing it would leave the caller's task
            # believing it completed normally.
            answer = GeneratedAnswer(
                content="".join(parts),
                status=AnswerStatus.CANCELLED,
                citations=extract_citations("".join(parts), chunks),
                prompt_tokens=prompt_tokens or _estimate_prompt(prompt),
                completion_tokens=completion_tokens or _estimate(parts),
            )
            self._schedule_canceled_record(
                answer,
                settings,
                budget,
                purpose=purpose,
                retrieved_chunk_ids=retrieved_chunk_ids,
                user_id=user_id,
                ticket_id=ticket_id,
                attachment_count=len(attachments or []),
                latency_ms=int((time.monotonic() - started_at) * 1000),
            )
            raise
        finally:
            self._answering.discard(ended)
            ended.set_result(None)

        content = scrub_boundary("".join(parts))
        if is_decline(content):
            # The sources don't answer: the surface's DOC_MISSING reply, as for
            # an empty retrieval. Nothing was streamed.
            answer = GeneratedAnswer(
                content=doc_missing(),
                status=AnswerStatus.DOC_MISSING,
                citations=[],
                prompt_tokens=prompt_tokens,
                completion_tokens=completion_tokens,
            )
        else:
            # A reply shorter than the marker's opening is still held.
            for waiting in held:
                yield waiting
            # A marker ending an answer is dropped from what is stored; the
            # stream may have shown it for a moment.
            content = without_trailing_marker(content)
            answer = GeneratedAnswer(
                content=content,
                status=status,
                citations=extract_citations(content, chunks),
                prompt_tokens=prompt_tokens,
                completion_tokens=completion_tokens,
            )
        answer.generation_id = await self._record(
            answer,
            settings,
            budget,
            purpose=purpose,
            retrieved_chunk_ids=retrieved_chunk_ids,
            user_id=user_id,
            ticket_id=ticket_id,
            attachment_count=len(attachments or []),
            latency_ms=int((time.monotonic() - started_at) * 1000),
        )

        yield answer

    async def generate(self, *args, **kwargs) -> GeneratedAnswer:
        """The unary form — the stream consumed to exhaustion.

        One implementation rather than two, so the streamed path and the
        co-pilot path cannot diverge in what they record, what they charge or
        how they treat an empty retrieval.
        """
        answer: GeneratedAnswer | None = None

        async for item in self.stream_answer(*args, **kwargs):
            if isinstance(item, GeneratedAnswer):
                answer = item

        assert answer is not None
        return answer

    async def generate_reviewed(
        self,
        query: str,
        chunks: list[HydratedChunk],
        settings: AiSettings,
        *,
        budget: BudgetState,
        purpose: str,
        retrieved_chunk_ids: list[str],
        max_retries: int,
        user_id: str | None = None,
        ticket_id: str | None = None,
        attachments: list[Attachment] | None = None,
    ) -> GeneratedAnswer:
        """Draft, review, refine, the co-pilot's differentiator.

        The same generator Tier 1 chat uses, with review passes on top. Chat
        runs this with `max_retries = 0`, which makes it exactly `generate()` —
        one code path, so the streamed answer and the reviewed draft cannot
        drift apart in what they record or how they treat an empty retrieval.

        **Bounded by the retry budget, not by the reviewer.** A reviewer that
        never says COMPLETE — because the sources genuinely do not answer the
        question — would otherwise spend until the cap stopped it.

        **Every pass is metered.** Three generations is three ledger rows and
        three charges; counting only the last one is the metering hole that
        would be widest exactly here, where one request makes the most calls.
        """
        answer = await self.generate(
            query,
            chunks,
            settings,
            budget=budget,
            purpose=purpose,
            retrieved_chunk_ids=retrieved_chunk_ids,
            user_id=user_id,
            ticket_id=ticket_id,
            attachments=attachments,
        )

        # **The review and refine passes get NO attachments**, deliberately.
        # They judge an answer against the SOURCES — that is the yardstick — and
        # re-sending an image on every retry would multiply the cost of the one
        # surface that retries at all, to re-examine material the drafting call
        # already read. What a review catches is an answer unsupported by the
        # sources, which is a text question.

        # An empty retrieval never gets reviewed. There is nothing to review
        # against — the sources are the yardstick — and paying a model to
        # confirm that a canned refusal is spend with no
        # possible finding.
        if answer.status == AnswerStatus.DOC_MISSING or not chunks:
            return answer

        verdict = ReviewVerdict.COMPLETE

        for attempt in range(max(0, max_retries)):
            review = await self._review(
                query, answer, chunks, settings, budget, user_id, ticket_id
            )
            verdict = review.verdict

            if verdict is ReviewVerdict.COMPLETE:
                break

            logger.debug(
                "Review pass %d returned %s; refining", attempt + 1, verdict.value
            )
            answer = await self._refine(
                query,
                answer,
                review.critique,
                chunks,
                settings,
                budget,
                purpose,
                retrieved_chunk_ids,
                user_id,
                ticket_id,
            )

        return self._finalize(
            answer, verdict, chunks, can_escalate=purpose in HANDOFF_CAPABLE_PURPOSES
        )

    def _finalize(
        self,
        answer: GeneratedAnswer,
        verdict: ReviewVerdict,
        chunks: list[HydratedChunk],
        *,
        can_escalate: bool = True,
    ) -> GeneratedAnswer:
        return _apply_review_result(answer, verdict, chunks, can_escalate=can_escalate)

    async def _review(
        self,
        query: str,
        answer: GeneratedAnswer,
        chunks: list[HydratedChunk],
        settings: AiSettings,
        budget: BudgetState,
        user_id: str | None,
        ticket_id: str | None,
    ) -> Review:
        """One review pass, on the CHEAP model and ledgered as REVIEW.

        The cheap tier because judging "is this grounded in these passages" is
        a comparison rather than a composition, and scaling it with the tier
        would multiply a premium tenant's bill on the pass least likely to
        benefit — the tier reasoning, applied to a third volume call.
        """
        text = await self._one_pass(
            build_review_prompt(query, answer.content, chunks),
            settings.cheap_model,
            REVIEW_MAX_TOKENS,
            budget=budget,
            purpose=AiGenerationPurpose.REVIEW,
            user_id=user_id,
            ticket_id=ticket_id,
        )

        # A failed review is not a failed draft. Defaulting to COMPLETE stops
        # one flaky model from doubling the bill on every request, and the
        # draft still reaches a human before it reaches a customer.
        return parse_review(text or "")

    async def _refine(
        self,
        query: str,
        answer: GeneratedAnswer,
        critique: str,
        chunks: list[HydratedChunk],
        settings: AiSettings,
        budget: BudgetState,
        purpose: str,
        retrieved_chunk_ids: list[str],
        user_id: str | None,
        ticket_id: str | None,
    ) -> GeneratedAnswer:
        """One refine pass, on the GENERATION model and ledgered as the surface.

        Recorded under the caller's own purpose (DRAFT, CHAT_ANSWER) rather
        than a `REFINE` purpose, because it IS a draft — the acceptance loop
        needs the last one to carry the content an agent will send, and a
        distinct purpose would leave the draft the agent actually sees
        unattributed to the surface that produced it.
        """
        text = await self._one_pass(
            build_refine_prompt(query, answer.content, critique, chunks),
            settings.generation_model,
            REFINE_MAX_TOKENS,
            budget=budget,
            purpose=purpose,
            user_id=user_id,
            ticket_id=ticket_id,
            content_is_draft=True,
            retrieved_chunk_ids=retrieved_chunk_ids,
            chunks=chunks,
        )

        if not text:
            # The refine failed. The PREVIOUS draft is still a real answer, so
            # returning it beats failing a request that has already produced
            # something usable and already been charged for.
            return answer

        return GeneratedAnswer(
            content=scrub_boundary(text),
            status=answer.status,
            # No citations here: `_finalize` re-derives them from the final
            # content, and nothing reads a draft's between passes.
            # The LATEST generation's id, so the acceptance loop compares
            # against the text the agent was actually shown.
            generation_id=self._last_generation_id or answer.generation_id,
            prompt_tokens=answer.prompt_tokens,
            completion_tokens=answer.completion_tokens,
        )

    async def _one_pass(
        self,
        prompt: Prompt,
        model: str,
        max_output_tokens: int,
        *,
        budget: BudgetState,
        purpose: str,
        user_id: str | None,
        ticket_id: str | None,
        content_is_draft: bool = False,
        retrieved_chunk_ids: list[str] | None = None,
        chunks: list[HydratedChunk] | None = None,
    ) -> str | None:
        """Generate, CHARGE, RECORD — the same order as every other spend."""
        from rag_service.pricing import estimate_cost_micros

        started_at = time.monotonic()
        parts: list[str] = []
        usage: tuple[int, int] | None = None

        try:
            async for delta in self._generator.stream(prompt, model, max_output_tokens):
                if delta.text:
                    parts.append(delta.text)
                if delta.done:
                    usage = (delta.prompt_tokens, delta.completion_tokens)
        except Exception as error:
            logger.warning("%s pass failed: %s", purpose, error)
            return None
        prompt_tokens, completion_tokens = usage_or_estimate(
            usage, prompt, parts, model=model, purpose=purpose
        )

        content = scrub_boundary("".join(parts))

        await self._quota.charge(
            budget.organization_id,
            budget.cycle_start,
            estimate_cost_micros(model, prompt_tokens, completion_tokens),
        )

        entry = GenerationEntry(
            organization_id=budget.organization_id,
            user_id=user_id,
            ticket_id=ticket_id,
            purpose=purpose,
            model_name=model,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            latency_ms=int((time.monotonic() - started_at) * 1000),
            # Stored only for a DRAFT. A review verdict is two lines nobody
            # reads twice, and storing every intermediate pass would make the
            # ledger mostly prose.
            content=content if content_is_draft else None,
            retrieved_chunk_ids=retrieved_chunk_ids or [],
            cited_chunk_ids=(
                [c.chunk_id for c in extract_citations(content, chunks or [])]
                if content_is_draft
                else []
            ),
            # **Counted off the PROMPT, not off a parameter.** The prompt is
            # literally what the model was given, so this cannot drift from
            # reality the way a threaded count can -- and the review and refine
            # passes deliberately get no attachments, which means they record 0
            # here without anyone remembering to say so.
            attachment_count=len(attachments_of(prompt)),
        )
        await self._ledger.record(entry, budget.cycle_start)

        if content_is_draft:
            self._last_generation_id = entry.generation_id

        return content

    def _schedule_canceled_record(self, *args, **kwargs) -> None:
        """Fires the cancellation write without awaiting anything.

        Held in `_canceled_writes` for the same reason `LedgerClient` holds its
        tasks: a task nothing references can be garbage-collected mid-flight,
        and the write would disappear with no error anywhere — the same hole
        cancellation opens, arriving by a different route.
        """
        task = asyncio.get_running_loop().create_task(
            self._record(*args, status=AiGenerationStatus.CANCELLED, **kwargs)
        )

        self._canceled_writes.add(task)
        task.add_done_callback(self._canceled_writes.discard)

    async def drain(self, limit_s: float) -> None:
        """Waits until every answer has ended and the canceled ones' spend is
        charged and handed to the ledger, for up to `limit_s` each.
        """
        # The answers first: a stream nobody reads any more is closed a few loop
        # turns after its request ended, and only then schedules its write.
        for waiting in (self._answering, self._canceled_writes):
            if waiting:
                await asyncio.wait(set(waiting), timeout=limit_s)

    async def _record(
        self,
        answer: GeneratedAnswer,
        settings: AiSettings,
        budget: BudgetState,
        *,
        purpose: str,
        retrieved_chunk_ids: list[str],
        user_id: str | None,
        ticket_id: str | None,
        latency_ms: int | None = None,
        status: str = AiGenerationStatus.SUCCESS,
        charge: bool = True,
        attachment_count: int = 0,
    ) -> str:
        """CHARGE, then RECORD. Awaited, then fire-and-forget.

        `attachment_count` is the axis `empty_retrieval_rate` was missing. A row
        with empty `retrieved_chunk_ids` means the corpus returned nothing; only
        this says whether the corpus was ever the intended source. The
        DOC_MISSING row below is exactly that case -- a customer asking about
        their own invoice -- and it is the one that lands in the numerator of a
        metric named for knowledge gaps.
        """
        from rag_service.pricing import estimate_cost_micros

        if charge:
            await self._quota.charge(
                budget.organization_id,
                budget.cycle_start,
                estimate_cost_micros(
                    settings.generation_model,
                    answer.prompt_tokens,
                    answer.completion_tokens,
                ),
            )

        entry = GenerationEntry(
            organization_id=budget.organization_id,
            user_id=user_id,
            ticket_id=ticket_id,
            purpose=purpose,
            model_name=settings.generation_model,
            prompt_tokens=answer.prompt_tokens,
            completion_tokens=answer.completion_tokens,
            latency_ms=latency_ms,
            status=status,
            content=answer.content,
            retrieved_chunk_ids=retrieved_chunk_ids,
            # ALWAYS a subset of what was retrieved. The difference is what
            # the model was given and chose not to use.
            cited_chunk_ids=[citation.chunk_id for citation in answer.citations],
            attachment_count=attachment_count,
        )
        await self._ledger.record(entry, budget.cycle_start)

        # The id is needed in the RESPONSE: it becomes `generatedFromId` when an
        # agent posts a draft-derived reply. Minted here, so nothing waits on
        # the ledger for it.
        return entry.generation_id


def usage_or_estimate(
    usage: tuple[int, int] | None,
    prompt: Prompt,
    parts: list[str],
    *,
    model: str,
    purpose: str,
) -> tuple[int, int]:
    """The usage a stream reported, or, when it ended without its final frame,
    the cancel path's estimate: (prompt tokens, completion tokens).

    A missing frame means an adapter broke its contract (both raise rather
    than end without one), so it is logged at error. The answer still goes
    out: the generation happened and is charged, at the estimate rather than
    free.
    """
    if usage is not None:
        return usage
    logger.error(
        "%s stream from %s ended without its usage; charging an estimate",
        purpose,
        model,
    )
    return _estimate_prompt(prompt), _estimate(parts)


def _estimate_prompt(prompt: Prompt) -> int:
    """Prompt tokens for a stream that never reported usage: its text, at the
    same four characters a token as `_estimate`. Attachments' bytes are not
    counted; their text parts are, as `prompt_text` reads them.
    """
    return max(1, len(prompt_text(prompt)) // 4)


def _estimate(parts: list[str]) -> int:
    """Completion tokens for a stream that never reported usage.

    Reached on cancellation, where the provider never sent its final frame,
    and when a stream ended without one (`usage_or_estimate`). An estimate errs
    high rather than reporting zero: a zero-token cancellation meters as free,
    and cancellations are common enough that the hole would be real.
    """
    return max(1, sum(len(part) for part in parts) // 4)


def _apply_review_result(
    answer: GeneratedAnswer,
    verdict: ReviewVerdict,
    chunks: list[HydratedChunk],
    *,
    can_escalate: bool = True,
) -> GeneratedAnswer:
    """Re-derives citations and DOWNGRADES a draft that stayed UNGROUNDED.

    Citations are re-extracted because a refined draft cites different sources
    from the one it replaced — carrying the old list forward would report the
    model as having used passages it no longer mentions, and `cited ⊆ retrieved`
    would still hold while being wrong.

    An UNGROUNDED draft that survived the retry budget is reported as
    `DOC_MISSING` rather than shipped as an answer. The sources did not support
    it, and saying so is what the grounding rule asks for — the alternative is handing an
    agent a confident invention with a green tick on it.

    A refined draft that is the `NO_ANSWER` marker is `DOC_MISSING` too, with
    the surface's reply in place of the marker.
    """
    if is_decline(answer.content):
        return GeneratedAnswer(
            content=doc_missing_answer(can_escalate=can_escalate),
            status=AnswerStatus.DOC_MISSING,
            citations=[],
            generation_id=answer.generation_id,
            prompt_tokens=answer.prompt_tokens,
            completion_tokens=answer.completion_tokens,
        )
    content = without_trailing_marker(answer.content)
    return GeneratedAnswer(
        content=content,
        status=AnswerStatus.DOC_MISSING
        if verdict is ReviewVerdict.UNGROUNDED
        else answer.status,
        citations=extract_citations(content, chunks),
        generation_id=answer.generation_id,
        prompt_tokens=answer.prompt_tokens,
        completion_tokens=answer.completion_tokens,
    )
