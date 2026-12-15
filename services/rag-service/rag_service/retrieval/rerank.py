"""The cross-encoder pass — `reranking.md`, adapted.

Fusion ranks by position; a cross-encoder actually READS the query and the
passage together and scores the pair. That is strictly better and strictly more
expensive, which is why it runs last, over a small candidate pool, rather than
over the corpus.

**Local and CPU-bound, deliberately.** An API reranker is spend on the hot path
of every question — metered, rate-limited and one more service that can be down
— to improve an ordering that fusion already got roughly right. FlashRank runs
in-process on the CPU.
"""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path
from typing import TYPE_CHECKING, Protocol

from rag_service.retrieval.rerank_model import MODEL_DIR, MODEL_NAME, require

if TYPE_CHECKING:
    # Type-checking only, and it has to be: `service` imports THIS module for
    # `apply_rerank`, so a runtime import here is a cycle. `from __future__
    # import annotations` above makes every annotation lazy, and nothing below
    # touches the class at runtime — `dataclasses.replace` works off the
    # instance.
    from rag_service.retrieval.service import HydratedChunk


class Reranker(Protocol):
    """The capability, as a protocol so tests can substitute it.

    A substitute must honor the contract completely: return the SAME chunks,
    reordered, never a subset. A reranker that dropped candidates would silently
    change what "nothing above threshold" means, and that phrase is the
    difference between an answer and an escalation.

    Takes HYDRATED chunks, because a cross-encoder scores the query against the
    passage TEXT — which is the whole difference between it and fusion. It
    previously took `FusedChunk`, whose `.chunk` is an `arms.RetrievedChunk`
    carrying ids and a score and no text at all, so the one real implementation
    raised `AttributeError` on every call. Nothing caught it: every test
    substitutes a fake, and the only `FlashRankReranker()` in the tree is the
    production wiring in `server.py`.
    """

    def rerank(
        self, query: str, candidates: list[HydratedChunk]
    ) -> list[HydratedChunk]: ...


class FlashRankReranker:
    """FlashRank over the pinned model in `model_dir` (see `rerank_model.py`).

    `load()` runs at boot: a missing model stops the service there, naming the
    path, rather than leaving every answer unranked. Not at import, because the
    model is megabytes read from disk, and a process that merely IMPORTS this
    module (the test collector, a shell) shouldn't pay for it.

    There is no fallback: a scoring error propagates like any other. Results go
    out unranked only by one of two deliberate skips, never on a failure:
    `apply_rerank` skips when the pool is no bigger than `final_context_k`, and
    a search asked with `skip_rerank` skips it.
    """

    def __init__(self, model_dir: Path = MODEL_DIR) -> None:
        self._model_dir = model_dir
        self._ranker = None

    def load(self):
        """The ranker, loaded once.

        Raises:
            RerankModelMissing: the model isn't in `model_dir`; the message
                names the path and how to fetch it.
        """
        if self._ranker is None:
            require(self._model_dir)
            from flashrank import Ranker

            self._ranker = Ranker(model_name=MODEL_NAME, cache_dir=str(self._model_dir))

        return self._ranker

    def rerank(
        self, query: str, candidates: list[HydratedChunk]
    ) -> list[HydratedChunk]:
        if not candidates:
            return []

        from flashrank import RerankRequest

        passages = [
            {"id": index, "text": entry.content_text}
            for index, entry in enumerate(candidates)
        ]
        ranked = self.load().rerank(RerankRequest(query=query, passages=passages))

        # Rebuilt from the ORIGINAL list by index, so the reranker cannot
        # introduce a chunk that was not a candidate, and the returned objects
        # keep every field it never saw.
        return [
            replace(candidates[int(result["id"])], score=float(result["score"]))
            for result in ranked
        ]


def apply_rerank(
    reranker: Reranker,
    query: str,
    candidates: list[HydratedChunk],
    final_context_k: int,
) -> list[HydratedChunk]:
    """Reranks, or SKIPS when the pool is already smaller than what is wanted.

    Per `reranking.md`: reordering five candidates when five are being kept
    changes nothing about which chunks reach the prompt, so the cross-encoder
    pass is pure cost. The skip is not an optimization detail — for a
    narrow-department user, whose pool is legitimately small, it is the common
    case rather than the edge one.
    """
    if len(candidates) <= final_context_k:
        return candidates

    return reranker.rerank(query, candidates)[:final_context_k]
