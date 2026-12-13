"""Builds the service's pieces from its configuration: the provider clients,
the injection guard, the decision classifier, the log level, and the providers
and Ollama models a configuration names.

Pure functions of `Config`, unit-tested on their own; `rag_service.bootstrap`
calls them when it boots the server.
"""

from __future__ import annotations

import logging

from rag_service.config import Config
from rag_service.embeddings import EmbeddingClient, GeminiEmbeddingClient
from rag_service.generation.gemini import GeminiGenerator
from rag_service.offline import OfflineEmbeddingClient, OfflineGenerator
from rag_service.ollama import OllamaEmbeddingClient, OllamaGenerator
from rag_service.preprocess.decision import (
    DecisionClient,
    DecisionInjectionClassifier,
    FallbackClassifier,
)
from rag_service.preprocess.injection import InjectionGuard, LlmInjectionClassifier
from rag_service.server import (
    ProviderClient,
    logger,
)
from rag_service.settings import AiProviders, resolve_ai_settings


def build_decision_classifier(
    config: Config, ledger, quota
) -> DecisionInjectionClassifier | None:
    """Layer B's decision classifier on the generation provider, or `None`.

    `None` with the offline model, which must reach no real provider, and
    with Layer B switched off. A provider with no decision model still gets
    one: `settings.decision` is `None` for it, so the classifier is never
    asked and the LLM classifier answers.
    """
    if config.offline_model or not config.injection_llm_enabled:
        return None
    client = (
        DecisionClient("gemini", api_key=config.gemini_api_key)
        if config.generation_provider == "gemini"
        else DecisionClient("ollama", base_url=config.ollama_base_url)
    )
    return DecisionInjectionClassifier(client, ledger, quota)


def build_injection_guard(
    config: Config, metered, decision: DecisionInjectionClassifier | None = None
) -> InjectionGuard:
    """Layer A from patterns, Layer B from the cheap tier

    **No model to load and nothing to fail at boot**, which is the difference
    from the design this replaced: the classifier is a call to a provider whose
    credential the embedding client already validates at startup, so there is no
    boot-closed check left to make. What can still fail is the call itself, and
    The answer is run-open with a distinct log event.

    Both switches are explicit rather than implied by whether a collaborator was
    passed, because "no patterns" and "patterns that match nothing" are
    different states and only one of them is a decision.
    """
    if not config.injection_regex_enabled:
        logger.warning(
            "Injection pattern matching is DISABLED by configuration — "
            "Layer A is not running"
        )

    if not config.injection_llm_enabled:
        logger.warning(
            "Injection classification is DISABLED by configuration — "
            "Layer B is not running"
        )

    llm = LlmInjectionClassifier(metered)
    return InjectionGuard(
        classifier=(
            (FallbackClassifier(decision, llm) if decision else llm)
            if config.injection_llm_enabled
            else None
        ),
        patterns_enabled=config.injection_regex_enabled,
        classifier_enabled=config.injection_llm_enabled,
    )


def select_providers(config: Config) -> tuple[EmbeddingClient, ProviderClient]:
    """The embedding client and the generator, each from its own switch.

    `AI_EMBEDDING_PROVIDER` and `AI_GENERATION_PROVIDER` pick `gemini` or
    `ollama` per role. With `RAG_OFFLINE_MODEL` the model-free provider
    (`rag_service.offline`) wins over both, for the end-to-end stack.

    The offline model is refused under `APP_ENV=production`, at boot: real
    questions answered by fixed text would look like a working assistant. A
    local model is allowed there: the demo is a real use. `GEMINI_API_KEY` is
    required only when a switch says `gemini`, checked here so the first
    failure names the variable, not a frame inside `google.genai`.
    """
    if config.offline_model:
        if config.app_env == "production":
            raise RuntimeError(
                "RAG_OFFLINE_MODEL is set under APP_ENV=production. The offline "
                "model answers with fixed text and is for the end-to-end stack "
                "only; unset it."
            )
        logger.warning(
            "RAG_OFFLINE_MODEL is set: answering with the model-free provider"
        )
        return OfflineEmbeddingClient(), OfflineGenerator()

    providers = {config.generation_provider, config.embedding_provider}
    if "gemini" in providers and not config.gemini_api_key:
        # Checked before constructing anything. Without it the first failure is
        # `ValueError: Missing key inputs argument!` raised inside
        # `google.genai`, eight frames deep, naming neither this service nor the
        # variable that is actually missing.
        raise RuntimeError(
            "GEMINI_API_KEY is empty. The server needs it while "
            "AI_GENERATION_PROVIDER or AI_EMBEDDING_PROVIDER is gemini; set it in "
            "services/rag-service/.env. (The test suite does not — it "
            "substitutes the embedding client.)"
        )
    if "ollama" in providers and not config.ollama_base_url:
        raise RuntimeError(
            "OLLAMA_BASE_URL is empty, and a provider is set to ollama. Set it "
            "in services/rag-service/.env."
        )

    embeddings: EmbeddingClient = (
        OllamaEmbeddingClient(
            config.ollama_base_url, config.ollama_num_ctx, config.ollama_embed_timeout_s
        )
        if config.embedding_provider == "ollama"
        else GeminiEmbeddingClient(config.gemini_api_key, config.gemini_embed_timeout_s)
    )
    generator: ProviderClient = (
        OllamaGenerator(
            config.ollama_base_url, config.ollama_num_ctx, config.ollama_idle_timeout_s
        )
        if config.generation_provider == "ollama"
        else GeminiGenerator(
            config.gemini_api_key,
            config.gemini_idle_timeout_s,
            config.gemini_thinking_idle_timeout_s,
        )
    )
    return embeddings, generator


def log_level(name: str) -> int:
    """`LOG_LEVEL` as a logging level, in either case.

    Python's logging takes only upper-case names, and the Node services write
    `info`. An unknown name fails startup, naming it.

    @example log_level("info") == logging.INFO
    """
    levels = logging.getLevelNamesMapping()
    if name.upper() not in levels:
        raise ValueError(f"LOG_LEVEL {name!r} is not a logging level")

    return levels[name.upper()]


def configured_providers(config: Config) -> AiProviders:
    """The two switches, as the settings layer reads them."""
    return AiProviders(
        generation=config.generation_provider,  # type: ignore[arg-type]
        embedding=config.embedding_provider,  # type: ignore[arg-type]
    )


def ollama_models(providers: AiProviders) -> list[str]:
    """The models this service will ask Ollama for, for the boot check."""
    resolved = [resolve_ai_settings(tier, providers) for tier in ("FAST", "QUALITY")]
    models: set[str] = set()
    if providers.generation == "ollama":
        models |= {s.generation_model for s in resolved} | {resolved[0].cheap_model}
    if providers.embedding == "ollama":
        models.add(resolved[0].embedding_model)
    return sorted(models)
