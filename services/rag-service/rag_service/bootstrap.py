"""The service's wiring: providers, guards, dependencies and the server it boots.

Run as `python -m rag_service.bootstrap`. Everything a request reaches lives in
`rag_service.server`; this module only assembles it.
"""

from __future__ import annotations

import asyncio
import logging
import os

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
from grpc_health.v1 import health_pb2, health_pb2_grpc
from qdrant_client import AsyncQdrantClient

from rag_service.common.metadata import (
    GRPC_SERVER_OPTIONS,
)
from rag_service.config import Config, load_config
from rag_service.embeddings import EmbeddingClient, GeminiEmbeddingClient
from rag_service.generated.synapsedesk.ops import ops_pb2_grpc
from rag_service.generated.synapsedesk.rag import rag_pb2_grpc
from rag_service.generation.gemini import GeminiGenerator
from rag_service.ledger.client import LedgerClient
from rag_service.ledger.metered import MeteredGenerator
from rag_service.ledger.quota import QuotaCounter
from rag_service.offline import OfflineEmbeddingClient, OfflineGenerator
from rag_service.ollama import OllamaEmbeddingClient, OllamaGenerator, check_ollama
from rag_service.preprocess.decision import (
    DecisionClient,
    DecisionInjectionClassifier,
    FallbackClassifier,
)
from rag_service.preprocess.injection import InjectionGuard, LlmInjectionClassifier
from rag_service.pricing import assert_pricing_table_covers
from rag_service.qdrant.collection import KnowledgeBase, KnowledgeBaseRebuilding
from rag_service.retrieval.rerank import FlashRankReranker
from rag_service.server import (
    READINESS_SERVICE,
    Dependencies,
    KnowledgeBaseInterceptor,
    OpsServicer,
    ProviderClient,
    RagServicer,
    _refresh_readiness,
    logger,
)
from rag_service.settings import (
    ALL_CONFIGURED_MODELS,
    OLLAMA_MODEL_DIGESTS,
    AiProviders,
    AiSettingsResolver,
    resolve_ai_settings,
)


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


# Real clients only; the tests build their own collaborators.
async def build_dependencies(config: Config) -> Dependencies:  # pragma: no cover
    """Constructs the real collaborators. Tests build their own.

    Which is why the provider checks (`select_providers`) run HERE and not in
    `load_config`: the suite never reaches this function, so a developer
    running the tests needs no Gemini key — the embedding client is substituted
    outright — while anyone starting a real server needs one before the first
    question, not after it.
    """
    embeddings, generator = select_providers(config)
    providers = configured_providers(config)

    if not config.offline_model and (models := ollama_models(providers)):
        await check_ollama(config.ollama_base_url, models, OLLAMA_MODEL_DIGESTS)

    pool = await asyncpg.create_pool(
        config.ingestion_database_url, min_size=2, max_size=10
    )

    async def nothing_embedded() -> bool:
        # A fresh system: no chunk has a vector yet, so creating the
        # collection empty loses nothing. Otherwise the vectors exist for some
        # model, and only `ai:reembed` may build this one's collection.
        return not await pool.fetchval(
            "SELECT EXISTS (SELECT 1 FROM document_chunks "
            "WHERE vector_point_id IS NOT NULL)"
        )

    qdrant = AsyncQdrantClient(url=config.qdrant_url)
    knowledge = KnowledgeBase(
        qdrant,
        resolve_ai_settings("FAST", providers).embedding_model,
        nothing_embedded,
    )
    try:
        await knowledge.require()
    except KnowledgeBaseRebuilding as error:
        # Serving anyway: generation that doesn't retrieve still works, and
        # retrieval answers this until `ai:reembed` creates the alias.
        logger.warning("%s Retrieval answers UNAVAILABLE until then.", error)

    client = redis.from_url(config.redis_url, db=config.redis_db, decode_responses=True)

    channel = grpc.aio.insecure_channel(config.ingestion_service_url)

    # One provider client, shared. Layer B's classification is the same cheap
    # tier the preprocessing steps already use, so giving it its own client
    # would mean a second connection pool for the same model.
    ledger = LedgerClient(channel)
    decision = build_decision_classifier(config, ledger, QuotaCounter(client))

    return Dependencies(
        qdrant=qdrant,
        pool=pool,
        redis=client,
        embeddings=embeddings,
        reranker=FlashRankReranker(),
        injection=build_injection_guard(
            config, MeteredGenerator(generator, ledger, QuotaCounter(client)), decision
        ),
        generator=generator,
        ledger=ledger,
        settings=AiSettingsResolver(providers=providers),
        knowledge=knowledge,
    )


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


# The process's boot: runs only when the service starts.
async def serve() -> None:  # pragma: no cover
    logging.basicConfig(level=log_level(os.environ.get("LOG_LEVEL", "INFO")))

    config = load_config()

    # At BOOT, before serving. A model discovered unpriced at first use has
    # already been metered as free at least once.
    assert_pricing_table_covers(ALL_CONFIGURED_MODELS)

    deps = await build_dependencies(config)

    # **Options, not the default**. Without these the server sits
    # at gRPC's 4 MB while every TypeScript client and server is at 10 MB, and
    # the mismatch only shows up as RESOURCE_EXHAUSTED on a request the caller
    # had no reason to think was too large.
    server = grpc.aio.server(
        options=GRPC_SERVER_OPTIONS, interceptors=[KnowledgeBaseInterceptor()]
    )
    rag_pb2_grpc.add_RagServiceServicer_to_server(RagServicer(deps), server)

    # The ops surface, on the SAME port No HTTP listener and no
    # second port: the kubelet probes `grpc.health.v1.Health` natively.
    #
    #   livenessProbe:  { grpc: { port: 50054, service: "" } }
    #   readinessProbe: { grpc: { port: 50054, service: "readiness" } }
    # The ASYNC servicer, not `grpc_health.v1.health.HealthServicer`. That one
    # is the threaded implementation: its `set()` is synchronous and its `Check`
    # blocks a thread this server does not have, because everything here runs on
    # `grpc.aio`. The mistake is silent in Python and produces a health service
    # that misbehaves under the async server — which reads as a probe timeout,
    # i.e. as the process being unhealthy.
    #
    # Imported from `_async` rather than through `health.aio`: the alias exists
    # (`health.py` does `from. import _async as aio`) but it is an
    # `unused-import` re-export that type checkers do not see through.
    health_servicer = health_aio.HealthServicer()
    # `""` is the standard's "the server as a whole" — liveness. Set SERVING
    # once and never reconsidered: if this process can answer at all it is
    # alive, and anything else it might check is a reason to route traffic
    # away, not a reason for the kubelet to kill it.
    await health_servicer.set("", health_pb2.HealthCheckResponse.SERVING)
    await health_servicer.set(
        READINESS_SERVICE, health_pb2.HealthCheckResponse.NOT_SERVING
    )
    health_pb2_grpc.add_HealthServicer_to_server(health_servicer, server)
    ops_pb2_grpc.add_OpsServiceServicer_to_server(OpsServicer(), server)

    server.add_insecure_port(f"{config.grpc_host}:{config.grpc_port}")

    await server.start()
    readiness_task = asyncio.create_task(_refresh_readiness(deps, health_servicer))
    logger.info(
        "🧠 [RAG Service] gRPC server listening on %s:%s",
        config.grpc_host,
        config.grpc_port,
    )

    try:
        await server.wait_for_termination()
    finally:
        readiness_task.cancel()
        # Readiness goes red BEFORE the port closes, so the load balancer stops
        # sending work this process will not finish. Without it every rolling
        # deploy is a small burst of failed requests.
        await health_servicer.set(
            READINESS_SERVICE, health_pb2.HealthCheckResponse.NOT_SERVING
        )
        # Drains in-flight ledger writes before the process goes. Without it a
        # graceful shutdown drops exactly the rows recording the last requests
        # before it — the ones most likely to be under investigation.
        await deps.ledger.drain()
        await server.stop(grace=5)


# Last, after every definition: run as `python -m rag_service.bootstrap`, this
# module is `__main__`, and `serve()` never returns, so a function defined
# below it would never exist in the running service.
if __name__ == "__main__":  # pragma: no cover
    asyncio.run(serve())
