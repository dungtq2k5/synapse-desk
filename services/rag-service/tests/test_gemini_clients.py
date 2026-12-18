"""The Gemini clients against a faked SDK: the request each sends, the usage
it reports, and how it fails. No network: only the real model can say what it
answers, and `test_multimodal_e2e.py` asks it when RAG_LIVE_TESTS=1.
"""

from __future__ import annotations

import asyncio
import logging
from types import SimpleNamespace

import pytest

from rag_service import embeddings
from rag_service.embeddings import GeminiEmbeddingClient
from rag_service.generation.gemini import (
    THINKING_ALLOWANCE,
    GeminiGenerator,
    _finish_reason,
)
from rag_service.generation.parts import Attachment
from rag_service.qdrant.collection import EMBEDDING_DIMENSION
from rag_service.settings import THINKING_MODELS

THINKING = next(iter(THINKING_MODELS))
PLAIN = "a-plain-model"


# ----------------------------------------------------------------- embeddings


def _embedding_client(response):
    calls: list[dict] = []

    async def embed_content(**kwargs):
        calls.append(kwargs)
        return response

    # Built without __init__: no real SDK client to leave open.
    client = GeminiEmbeddingClient.__new__(GeminiEmbeddingClient)
    client._client = SimpleNamespace(  # type: ignore[bad-assignment]
        aio=SimpleNamespace(models=SimpleNamespace(embed_content=embed_content))
    )
    return client, calls


def _embedded(vector, billable=None):
    metadata = SimpleNamespace(billable_character_count=billable)
    return SimpleNamespace(
        embeddings=[SimpleNamespace(values=vector)], metadata=metadata
    )


async def test_an_embedding_asks_for_a_query_vector_of_the_collection_size():
    client, calls = _embedding_client(_embedded([0.5] * EMBEDDING_DIMENSION, 42))

    result = await client.embed_query("annual leave", "an-embedding-model")

    [call] = calls
    assert call["model"] == "an-embedding-model"
    assert call["contents"] == "annual leave"
    assert call["config"].task_type == "RETRIEVAL_QUERY"
    assert call["config"].output_dimensionality == EMBEDDING_DIMENSION
    assert result.vector == [0.5] * EMBEDDING_DIMENSION
    # Vertex's 42 characters, as the tokens the model is priced in.
    assert result.prompt_tokens == 11


def test_each_embedding_request_carries_the_deadline_in_milliseconds(monkeypatch):
    import google.genai as genai

    built: dict = {}
    monkeypatch.setattr(genai, "Client", lambda **kwargs: built.update(kwargs))

    GeminiEmbeddingClient("test-key", timeout_s=7.5)

    assert built["api_key"] == "test-key"
    assert built["http_options"].timeout == 7500


@pytest.mark.parametrize(
    "response",
    [
        pytest.param(SimpleNamespace(embeddings=None, metadata=None), id="none"),
        pytest.param(SimpleNamespace(embeddings=[], metadata=None), id="empty"),
        pytest.param(
            SimpleNamespace(embeddings=[SimpleNamespace(values=[])], metadata=None),
            id="no-values",
        ),
    ],
)
async def test_no_vector_is_an_error_not_an_empty_result(response):
    client, _ = _embedding_client(response)

    with pytest.raises(RuntimeError, match="Embedding provider returned no vector"):
        await client.embed_query("x", "m")


async def test_a_vector_of_another_size_is_refused_naming_both_sizes():
    client, _ = _embedding_client(_embedded([0.1] * (EMBEDDING_DIMENSION - 1), 3))

    with pytest.raises(RuntimeError) as raised:
        await client.embed_query("x", "m")

    assert str(raised.value) == (
        f"Embedding provider returned a {EMBEDDING_DIMENSION - 1}-dim vector; "
        f"the collection is {EMBEDDING_DIMENSION}-dim"
    )


@pytest.mark.parametrize("billable", [None, 0, -5, "12"])
async def test_without_a_usable_count_the_charge_is_an_estimate_never_zero_said_once(
    billable, caplog, monkeypatch
):
    monkeypatch.setattr(embeddings, "_estimate_noted", False)
    client, _ = _embedding_client(_embedded([0.5] * EMBEDDING_DIMENSION, billable))

    with caplog.at_level(logging.WARNING):
        long = await client.embed_query("x" * 41, "m")
        short = await client.embed_query("ab", "m")

    assert long.prompt_tokens == 11
    assert short.prompt_tokens == 1
    warnings = [r for r in caplog.records if "carry no usage count" in r.getMessage()]
    assert len(warnings) == 1
    assert warnings[0].getMessage() == (
        "Embedding responses carry no usage count (the Gemini API reports none); "
        "charging an estimate of one token per 4 characters"
    )


@pytest.mark.parametrize(("characters", "tokens"), [(1, 1), (4, 1), (5, 2), (42, 11)])
async def test_vertex_billable_characters_are_charged_as_tokens_unwarned(
    characters, tokens, caplog, monkeypatch
):
    monkeypatch.setattr(embeddings, "_estimate_noted", False)
    client, _ = _embedding_client(_embedded([0.5] * EMBEDDING_DIMENSION, characters))

    with caplog.at_level(logging.WARNING):
        result = await client.embed_query("a", "m")

    assert result.prompt_tokens == tokens
    assert "carry no usage count" not in caplog.text


# ----------------------------------------------------------------- generation


def _frame(text=None, usage=None, finish=None):
    candidates = [SimpleNamespace(finish_reason=finish)] if finish else []
    return SimpleNamespace(text=text, usage_metadata=usage, candidates=candidates)


def _usage(prompt, answer, thoughts=None):
    return SimpleNamespace(
        prompt_token_count=prompt,
        candidates_token_count=answer,
        thoughts_token_count=thoughts,
    )


def _generator(frames=(), *, hang=False, idle=60.0, thinking_idle=120.0):
    calls: list[dict] = []

    async def stream():
        for frame in frames:
            yield frame
        if hang:
            await asyncio.sleep(3600)

    async def generate_content_stream(**kwargs):
        calls.append(kwargs)
        return stream()

    # Built without __init__: no real SDK client to leave open.
    generator = GeminiGenerator.__new__(GeminiGenerator)
    generator._idle = idle
    generator._thinking_idle = thinking_idle
    generator._client = SimpleNamespace(  # type: ignore[bad-assignment]
        aio=SimpleNamespace(
            models=SimpleNamespace(generate_content_stream=generate_content_stream)
        )
    )
    return generator, calls


async def _collect(generator, prompt="q", model=PLAIN, max_tokens=100):
    return [delta async for delta in generator.stream(prompt, model, max_tokens)]


async def test_a_stream_yields_its_text_then_the_last_usage_with_thinking_billed():
    generator, _ = _generator(
        [
            _frame("Hello ", _usage(10, 1)),
            _frame(None, None),
            _frame("world", _usage(12, 5, 3)),
        ]
    )

    deltas = await _collect(generator)

    assert [d.text for d in deltas if d.text] == ["Hello ", "world"]
    assert deltas[-1].done is True
    assert deltas[-1].prompt_tokens == 12
    assert deltas[-1].completion_tokens == 8


async def test_a_later_frame_without_counts_keeps_the_earlier_ones():
    generator, _ = _generator([_frame("a", _usage(9, 4, 2)), _frame("b", _usage(0, 0))])

    done = (await _collect(generator))[-1]

    assert (done.prompt_tokens, done.completion_tokens) == (9, 6)


async def test_a_plain_model_gets_its_ceiling_and_minimal_thinking():
    generator, calls = _generator([_frame("x")])

    await _collect(generator, model=PLAIN, max_tokens=300)

    config = calls[0]["config"]
    assert calls[0]["model"] == PLAIN
    assert config.max_output_tokens == 300
    assert config.thinking_config.thinking_level.name == "MINIMAL"


async def test_a_thinking_model_gets_the_allowance_on_top_and_its_own_thinking():
    generator, calls = _generator([_frame("x")])

    await _collect(generator, model=THINKING, max_tokens=300)

    config = calls[0]["config"]
    assert config.max_output_tokens == 300 + THINKING_ALLOWANCE
    assert config.thinking_config is None


async def test_text_is_sent_as_is_and_an_attachment_as_inline_bytes():
    generator, calls = _generator([_frame("x"), _frame("y")])
    attachment = Attachment(mime_type="image/png", data=b"\x89PNG", file_name="a.png")

    await _collect(generator, prompt="just text")
    await _collect(generator, prompt=["look:", attachment])

    assert calls[0]["contents"] == "just text"
    text, part = calls[1]["contents"]
    assert text == "look:"
    assert part.inline_data.data == b"\x89PNG"
    assert part.inline_data.mime_type == "image/png"


async def test_a_truncated_answer_is_warned_naming_the_model_and_ceiling(caplog):
    generator, _ = _generator([_frame("x", finish=SimpleNamespace(name="MAX_TOKENS"))])

    with caplog.at_level(logging.WARNING):
        await _collect(generator, model=PLAIN, max_tokens=50)

    assert f"Generation with {PLAIN} hit max_output_tokens=50 and was truncated" in (
        caplog.text
    )


async def test_a_stream_that_goes_quiet_fails_naming_its_deadline_and_model():
    generator, _ = _generator([_frame("x")], hang=True, idle=0.05)

    with pytest.raises(
        TimeoutError, match=f"Gemini sent nothing for 0.05 s on {PLAIN}"
    ):
        await _collect(generator, model=PLAIN)


async def test_a_thinking_model_waits_on_its_own_longer_deadline():
    generator, _ = _generator([], hang=True, idle=0.01, thinking_idle=0.05)

    with pytest.raises(TimeoutError, match=f"for 0.05 s on {THINKING}"):
        await _collect(generator, model=THINKING)


async def test_generate_joins_the_stream_and_reports_its_usage():
    generator, _ = _generator([_frame("a", None), _frame("b", _usage(7, 2, 1))])

    output = await generator.generate("q", PLAIN, 100)

    assert (output.text, output.prompt_tokens, output.completion_tokens) == ("ab", 7, 3)


@pytest.mark.parametrize(
    ("response", "expected"),
    [
        (SimpleNamespace(candidates=None), None),
        (SimpleNamespace(candidates=[]), None),
        (SimpleNamespace(candidates=[SimpleNamespace(finish_reason=None)]), None),
        (
            SimpleNamespace(
                candidates=[SimpleNamespace(finish_reason=SimpleNamespace(name="STOP"))]
            ),
            "STOP",
        ),
        (
            SimpleNamespace(candidates=[SimpleNamespace(finish_reason="SAFETY")]),
            "SAFETY",
        ),
        (SimpleNamespace(candidates=object()), None),
    ],
)
def test_the_finish_reason_is_read_defensively(response, expected):
    assert _finish_reason(response) == expected
