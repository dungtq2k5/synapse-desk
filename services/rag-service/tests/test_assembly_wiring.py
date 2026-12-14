"""What `rag_service.assembly` builds from a configuration: the injection
guard's layers, the decision classifier, the provider clients and their
settings, and the boot's refusals, word for word."""

from __future__ import annotations

import re
from dataclasses import replace

import pytest

from rag_service.assembly import (
    build_decision_classifier,
    build_injection_guard,
    configured_providers,
    select_providers,
)
from rag_service.embeddings import GeminiEmbeddingClient
from rag_service.generation.gemini import GeminiGenerator
from rag_service.ollama import OllamaEmbeddingClient, OllamaGenerator
from rag_service.preprocess.decision import (
    DecisionInjectionClassifier,
    FallbackClassifier,
)
from rag_service.preprocess.injection import LlmInjectionClassifier
from rag_service.settings import AiProviders

METERED, LEDGER, QUOTA = object(), object(), object()


@pytest.fixture
def online(config):
    """The test configuration with real providers selected and every setting
    distinct, so a swapped or dropped argument shows."""
    return replace(
        config,
        offline_model=False,
        app_env="development",
        injection_regex_enabled=True,
        injection_llm_enabled=True,
        gemini_api_key="key-for-the-test",
        ollama_base_url="http://ollama.test:11434",
        ollama_num_ctx=12_288,
        gemini_embed_timeout_s=7.0,
        gemini_idle_timeout_s=8.0,
        gemini_thinking_idle_timeout_s=9.0,
        ollama_embed_timeout_s=11.0,
        ollama_idle_timeout_s=13.0,
    )


# ------------------------------------------------------------ the injection guard


@pytest.mark.parametrize("patterns", [True, False], ids=["layer-a-on", "layer-a-off"])
@pytest.mark.parametrize("classifier", [True, False], ids=["layer-b-on", "layer-b-off"])
def test_each_kill_switch_turns_exactly_its_layer_off(online, patterns, classifier):
    guard = build_injection_guard(
        replace(
            online,
            injection_regex_enabled=patterns,
            injection_llm_enabled=classifier,
        ),
        METERED,
    )

    assert guard._patterns_enabled is patterns
    assert guard._classifier_enabled is classifier
    if classifier:
        assert isinstance(guard._classifier, LlmInjectionClassifier)
        assert guard._classifier._metered is METERED
    else:
        assert guard._classifier is None


def test_with_a_decision_classifier_layer_b_tries_it_first_then_the_llm(online):
    decision = build_decision_classifier(online, LEDGER, QUOTA)

    guard = build_injection_guard(online, METERED, decision)

    assert isinstance(guard._classifier, FallbackClassifier)
    assert guard._classifier._decision is decision
    assert isinstance(guard._classifier._llm, LlmInjectionClassifier)
    assert guard._classifier._llm._metered is METERED


# ------------------------------------------------------ the decision classifier


def test_the_decision_classifier_charges_and_records_its_calls(online):
    decision = build_decision_classifier(online, LEDGER, QUOTA)

    assert isinstance(decision, DecisionInjectionClassifier)
    assert decision._ledger is LEDGER
    assert decision._quota is QUOTA


def test_on_gemini_the_decision_client_carries_the_key(online):
    decision = build_decision_classifier(online, LEDGER, QUOTA)

    assert decision is not None
    assert decision._client.provider == "gemini"
    assert decision._client._client.headers["x-goog-api-key"] == "key-for-the-test"


def test_on_ollama_the_decision_client_calls_the_configured_url(online):
    decision = build_decision_classifier(
        replace(online, generation_provider="ollama"), LEDGER, QUOTA
    )

    assert decision is not None
    assert decision._client.provider == "ollama"
    assert str(decision._client._client.base_url).startswith("http://ollama.test:11434")


# ------------------------------------------------------------- the providers


def test_on_gemini_each_client_gets_the_key_and_its_own_timeouts(online):
    embeddings, generator = select_providers(online)

    assert isinstance(embeddings, GeminiEmbeddingClient)
    options = embeddings._client._api_client._http_options
    assert options.headers is not None
    assert options.headers["x-goog-api-key"] == "key-for-the-test"
    assert options.timeout == 7_000
    assert isinstance(generator, GeminiGenerator)
    assert generator._client._api_client.api_key == "key-for-the-test"
    assert (generator._idle, generator._thinking_idle) == (8.0, 9.0)


def test_on_ollama_each_client_gets_the_url_context_and_its_own_timeout(online):
    embeddings, generator = select_providers(
        replace(online, generation_provider="ollama", embedding_provider="ollama")
    )

    assert isinstance(embeddings, OllamaEmbeddingClient)
    assert str(embeddings._client.base_url).startswith("http://ollama.test:11434")
    assert embeddings._num_ctx == 12_288
    assert embeddings._client.timeout.read == 11.0
    assert isinstance(generator, OllamaGenerator)
    assert str(generator._client.base_url).startswith("http://ollama.test:11434")
    assert generator._num_ctx == 12_288
    assert generator._client.timeout.read == 13.0


def test_the_embedding_switch_is_read_on_its_own(online):
    embeddings, generator = select_providers(
        replace(online, generation_provider="ollama", embedding_provider="gemini")
    )

    assert isinstance(embeddings, GeminiEmbeddingClient)
    assert isinstance(generator, OllamaGenerator)


def test_configured_providers_carries_the_embedding_switch(online):
    assert configured_providers(
        replace(online, generation_provider="gemini", embedding_provider="ollama")
    ) == AiProviders(generation="gemini", embedding="ollama")


# ------------------------------------------------------- the boot's refusals


def _refusal(text: str) -> str:
    return "^" + re.escape(text) + "$"


def test_the_offline_model_is_refused_in_production_in_these_words(online):
    with pytest.raises(
        RuntimeError,
        match=_refusal(
            "RAG_OFFLINE_MODEL is set under APP_ENV=production. The offline "
            "model answers with fixed text and is for the end-to-end stack "
            "only; unset it."
        ),
    ):
        select_providers(replace(online, offline_model=True, app_env="production"))


def test_a_missing_gemini_key_is_refused_in_these_words(online):
    with pytest.raises(
        RuntimeError,
        match=_refusal(
            "GEMINI_API_KEY is empty. The server needs it while "
            "AI_GENERATION_PROVIDER or AI_EMBEDDING_PROVIDER is gemini; set it in "
            "services/rag-service/.env. (The test suite does not — it "
            "substitutes the embedding client.)"
        ),
    ):
        select_providers(replace(online, gemini_api_key=""))


def test_a_missing_ollama_url_is_refused_in_these_words(online):
    with pytest.raises(
        RuntimeError,
        match=_refusal(
            "OLLAMA_BASE_URL is empty, and a provider is set to ollama. Set it "
            "in services/rag-service/.env."
        ),
    ):
        select_providers(
            replace(online, generation_provider="ollama", ollama_base_url="")
        )
