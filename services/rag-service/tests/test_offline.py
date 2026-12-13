"""The model-free provider and the switch that selects it."""

from __future__ import annotations

import dataclasses
import math

import pytest

from rag_service.assembly import select_providers
from rag_service.config import load_config
from rag_service.generation.corag import build_prompt
from rag_service.offline import (
    OFFLINE_ANSWER,
    OfflineEmbeddingClient,
    OfflineGenerator,
    offline_vector,
)
from rag_service.qdrant.collection import EMBEDDING_DIMENSION
from rag_service.retrieval.service import HydratedChunk


def _cosine(a: list[float], b: list[float]) -> float:
    return sum(x * y for x, y in zip(a, b, strict=True))


def _chunk(index: int, title: str, text: str) -> HydratedChunk:
    return HydratedChunk(
        chunk_id=f"c{index}",
        document_id=f"d{index}",
        document_title=title,
        page_number=index,
        chunk_index=index,
        content_text=text,
        score=1.0,
        vector_point_id=f"v{index}",
    )


class TestOfflineEmbeddings:
    async def test_the_same_text_gets_the_same_vector_of_the_collection_s_size(self):
        client = OfflineEmbeddingClient()
        first = await client.embed_query("annual leave carryover", "any")
        second = await client.embed_query("annual leave carryover", "any")

        assert first.vector == second.vector
        assert len(first.vector) == EMBEDDING_DIMENSION
        assert math.isclose(math.sqrt(sum(v * v for v in first.vector)), 1.0)
        assert first.prompt_tokens > 0

    def test_shared_words_rank_closer_than_none(self):
        query = offline_vector("When does the annual leave reset?")
        near = offline_vector("Annual leave resets on 1 January.")
        far = offline_vector("The printer on floor three is jammed.")

        assert _cosine(query, near) > _cosine(query, far)

    def test_a_text_without_words_is_still_a_usable_vector(self):
        vector = offline_vector("…")

        assert any(value != 0 for value in vector)


class TestOfflineGeneration:
    async def test_answers_with_fixed_text_citing_every_source(self):
        prompt = build_prompt(
            "When does the allowance reset?",
            [
                _chunk(1, "Remote Work Policy", "Resets on 1 January."),
                _chunk(2, "Expenses FAQ", "Claims within 30 days."),
            ],
        )

        parts = [
            delta.text
            async for delta in OfflineGenerator().stream(prompt, "any", 1024)
            if delta.text
        ]

        assert "".join(parts) == f"{OFFLINE_ANSWER} [1] [2]."

    async def test_a_prompt_without_sources_gets_an_empty_object(self):
        parts = [
            delta.text
            async for delta in OfflineGenerator().stream("Summarize.", "any", 512)
            if delta.text
        ]

        assert parts == ["{}"]

    async def test_one_shot_calls_answer_empty_for_the_caller_s_default(self):
        output = await OfflineGenerator().generate("Classify: hello", "any", 8)

        assert output.text == ""


class TestSelectProviders:
    @pytest.fixture
    def config(self, monkeypatch):
        for name, value in {
            "QDRANT_URL": "http://localhost:6333",
            "INGESTION_DATABASE_URL": "postgresql://x",
            "REDIS_URL": "redis://localhost:6379",
            "INGESTION_SERVICE_URL": "localhost:5004",
        }.items():
            monkeypatch.setenv(name, value)
        monkeypatch.delenv("GEMINI_API_KEY", raising=False)
        monkeypatch.delenv("RAG_OFFLINE_MODEL", raising=False)
        monkeypatch.delenv("APP_ENV", raising=False)
        return load_config()

    def test_offline_needs_no_key(self, config):
        embeddings, generator = select_providers(
            dataclasses.replace(config, offline_model=True)
        )

        assert isinstance(embeddings, OfflineEmbeddingClient)
        assert isinstance(generator, OfflineGenerator)

    def test_offline_is_refused_under_production(self, config):
        with pytest.raises(RuntimeError, match="APP_ENV=production"):
            select_providers(
                dataclasses.replace(config, offline_model=True, app_env="production")
            )

    def test_the_real_provider_still_needs_its_key(self, config):
        gemini = dataclasses.replace(
            config,
            gemini_api_key="",
            generation_provider="gemini",
            embedding_provider="gemini",
        )
        with pytest.raises(RuntimeError, match="GEMINI_API_KEY is empty"):
            select_providers(gemini)

    def test_a_local_provider_needs_no_gemini_key_but_its_url(self, config):
        local = dataclasses.replace(
            config,
            gemini_api_key="",
            generation_provider="ollama",
            embedding_provider="ollama",
            ollama_base_url="http://localhost:11434",
        )
        embeddings, generator = select_providers(local)

        assert type(embeddings).__name__ == "OllamaEmbeddingClient"
        assert type(generator).__name__ == "OllamaGenerator"
        with pytest.raises(RuntimeError, match="OLLAMA_BASE_URL is empty"):
            select_providers(dataclasses.replace(local, ollama_base_url=""))

    def test_the_two_roles_switch_separately(self, config):
        mixed = dataclasses.replace(
            config,
            gemini_api_key="key",
            generation_provider="gemini",
            embedding_provider="ollama",
            ollama_base_url="http://localhost:11434",
        )
        embeddings, generator = select_providers(mixed)

        assert type(embeddings).__name__ == "OllamaEmbeddingClient"
        assert type(generator).__name__ == "GeminiGenerator"

    def test_the_switch_reads_the_environment(self, monkeypatch, config):
        monkeypatch.setenv("RAG_OFFLINE_MODEL", "true")
        monkeypatch.setenv("APP_ENV", "production")
        loaded = load_config()

        assert loaded.offline_model is True
        assert loaded.app_env == "production"


class TestOfflineEdges:
    def test_each_word_adds_one_to_its_hashed_dimension_beside_a_small_floor(self):
        vector = offline_vector("Leave LEAVE")

        nonzero = {i: v for i, v in enumerate(vector) if v}
        # "leave" hashes (lower-cased, first four digest bytes, big-endian) to 144.
        assert set(nonzero) == {0, 144}
        assert math.isclose(nonzero[144] / nonzero[0], 2.0 / 1e-3)

    def test_the_floor_adds_to_a_word_hashed_into_dimension_zero(self):
        vector = offline_vector("akk leave")  # "akk" hashes to dimension 0

        assert math.isclose(vector[0] / vector[144], 1.001)

    async def test_the_embedding_bills_a_quarter_token_per_character_at_least_one(
        self,
    ):
        client = OfflineEmbeddingClient()

        assert (await client.embed_query("x" * 42, "any")).prompt_tokens == 10
        assert (await client.embed_query("x", "any")).prompt_tokens == 1

    async def test_the_stream_ends_with_a_done_frame_billing_both_sides(self):
        prompt = '[1] (from "A")\nx\n\n[2] (from "B")\nyy'  # 34 chars

        deltas = [d async for d in OfflineGenerator().stream(prompt, "any", 64)]

        assert [(d.done, d.prompt_tokens, d.completion_tokens) for d in deltas[1:]] == [
            (True, 8, 14)  # the 57-char answer: 57 // 4
        ]

    async def test_a_short_stream_bills_one_token_each_side(self):
        deltas = [d async for d in OfflineGenerator().stream("x", "any", 64)]

        assert (deltas[-1].prompt_tokens, deltas[-1].completion_tokens) == (1, 1)

    async def test_a_multimodal_prompt_is_read_from_its_first_part(self):
        from rag_service.generation.parts import Attachment

        prompt = [
            '[3] (from "A")\nx' + "y" * 26,
            Attachment("image/png", b"x", "a.png"),
        ]

        deltas = [d async for d in OfflineGenerator().stream(prompt, "any", 64)]

        assert deltas[0].text == f"{OFFLINE_ANSWER} [3]."
        assert deltas[-1].prompt_tokens == 10  # 42 chars of the first part

    @pytest.mark.parametrize(("prompt", "billed"), [("x" * 42, 10), ("x", 1)])
    async def test_one_shot_calls_bill_the_prompt_and_no_completion(
        self, prompt, billed
    ):
        output = await OfflineGenerator().generate(prompt, "any", 8)

        assert (output.prompt_tokens, output.completion_tokens) == (billed, 0)
