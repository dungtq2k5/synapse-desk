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

from rag_service.assembly import (
    build_decision_classifier,
    build_injection_guard,
    log_level,
    select_providers,
)
from rag_service.common.metadata import (
    GRPC_SERVER_OPTIONS,
)
from rag_service.config import Config, load_config
from rag_service.generated.synapsedesk.ops import ops_pb2_grpc
from rag_service.generated.synapsedesk.rag import rag_pb2_grpc
from rag_service.ledger.client import LedgerClient
from rag_service.ledger.metered import MeteredGenerator
from rag_service.ledger.quota import QuotaCounter
from rag_service.ollama import check_ollama
from rag_service.pricing import assert_pricing_table_covers
from rag_service.qdrant.collection import KnowledgeBase, KnowledgeBaseRebuilding
from rag_service.retrieval.rerank import FlashRankReranker
from rag_service.server import (
    READINESS_SERVICE,
    Dependencies,
    KnowledgeBaseInterceptor,
    OpsServicer,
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
