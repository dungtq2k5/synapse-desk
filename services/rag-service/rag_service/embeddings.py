"""Query embeddings — the query side of an ASYMMETRIC model.

Gemini's embedding models take a `task_type`, and documents and queries go into
the same space through different ones. The ingestion worker passes
`RETRIEVAL_DOCUMENT`; this passes `RETRIEVAL_QUERY`. Using one type for both
does not error and does not obviously break anything — it measurably degrades
retrieval, which is the kind of bug that gets attributed to "the model" for
months.

**Names no model.** The model arrives as an argument, resolved by the caller
from `settings_for(organization_id)`
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol

from rag_service.qdrant.collection import EMBEDDING_DIMENSION
from rag_service.token_encoding import count_tokens


@dataclass(frozen=True)
class EmbeddingResult:
    vector: list[float]
    #: Tokens, as the model is priced: from Vertex's character count, or an
    #: estimate when there is none. This number is money (RDM §1.14).
    prompt_tokens: int


class EmbeddingClient(Protocol):
    """The capability, as a protocol so tests can substitute it.

    A substitute must honor the contract completely: the right
    dimensionality, a real token count, and an EXCEPTION on failure. A fake that
    returned a zero vector would be rejected by cosine distance in production
    and accepted in the test, which is the worst of both.
    """

    async def embed_query(self, text: str, model: str) -> EmbeddingResult: ...


class GeminiEmbeddingClient:
    """The real provider.

    `timeout_s` is each request's deadline: without one, a request Gemini
    accepts and never answers holds the question open indefinitely.
    """

    def __init__(self, api_key: str, timeout_s: float = 30.0) -> None:
        import google.genai as genai
        from google.genai import types

        self._client = genai.Client(
            api_key=api_key,
            http_options=types.HttpOptions(timeout=int(timeout_s * 1000)),
        )

    async def embed_query(self, text: str, model: str) -> EmbeddingResult:
        from google.genai import types

        response = await self._client.aio.models.embed_content(
            model=model,
            contents=text,
            config=types.EmbedContentConfig(
                # The QUERY side. See the module docstring — this one word is
                # the difference between retrieval that works and retrieval
                # that is quietly mediocre.
                task_type="RETRIEVAL_QUERY",
                output_dimensionality=EMBEDDING_DIMENSION,
            ),
        )

        embeddings = response.embeddings or []
        if not embeddings or not embeddings[0].values:
            raise RuntimeError("Embedding provider returned no vector")

        vector = list(embeddings[0].values)
        if len(vector) != EMBEDDING_DIMENSION:
            raise RuntimeError(
                f"Embedding provider returned a {len(vector)}-dim vector; "
                f"the collection is {EMBEDDING_DIMENSION}-dim"
            )

        return EmbeddingResult(
            vector=vector,
            # The Gemini API reports no usage for an embedding: the question is
            # charged its `cl100k_base` tokens, as a document's chunks are.
            prompt_tokens=count_tokens(text),
        )
