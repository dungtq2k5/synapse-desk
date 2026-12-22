"""The service's boot: load the model, then serve.

Run as `python -m speech_service.bootstrap`. A missing or unpinned model stops
the boot here, naming the path and the fix, before the port opens.
"""

from __future__ import annotations

import asyncio
import logging
import os

import grpc

# The async health servicer; `_async` has no stubs, hence the one ignore.
from grpc_health.v1 import (
    _async as health_aio,  # pyright: ignore[reportAttributeAccessIssue]
)
from grpc_health.v1 import health_pb2, health_pb2_grpc

from speech_service.config import load_config
from speech_service.generated.synapsedesk.ops import ops_pb2_grpc
from speech_service.generated.synapsedesk.speech import speech_pb2_grpc
from speech_service.server import (
    GRPC_SERVER_OPTIONS,
    READINESS_SERVICE,
    OpsServicer,
    SpeechServicer,
    logger,
)
from speech_service.transcriber import Transcriber, load_model


def log_level(name: str) -> int:
    """`LOG_LEVEL` as a logging level, in either case; an unknown name raises.

    @example log_level("info") == logging.INFO
    """
    levels = logging.getLevelNamesMapping()
    if name.upper() not in levels:
        raise ValueError(f"LOG_LEVEL {name!r} is not a logging level")

    return levels[name.upper()]


# Only a running server reaches it: `npm run test:system` holds it, where the
# stack must come up ready and transcribe a recording through the gateway.
async def serve() -> None:  # pragma: no cover, no mutate block
    logging.basicConfig(level=log_level(os.environ.get("LOG_LEVEL", "INFO")))
    config = load_config()

    model = load_model(config.model, config.cpu_threads)

    server = grpc.aio.server(options=GRPC_SERVER_OPTIONS)
    speech_pb2_grpc.add_SpeechServiceServicer_to_server(
        SpeechServicer(Transcriber(model)), server
    )
    ops_pb2_grpc.add_OpsServiceServicer_to_server(OpsServicer(), server)

    # Liveness (`""`) and readiness on the same port; both SERVING once the
    # model is loaded, which is everything this service depends on.
    health_servicer = health_aio.HealthServicer()
    await health_servicer.set("", health_pb2.HealthCheckResponse.SERVING)
    await health_servicer.set(READINESS_SERVICE, health_pb2.HealthCheckResponse.SERVING)
    health_pb2_grpc.add_HealthServicer_to_server(health_servicer, server)

    server.add_insecure_port(f"{config.grpc_host}:{config.grpc_port}")
    await server.start()
    logger.info(
        "🎙️ [Speech Service] gRPC server listening on %s:%s (Whisper %s, %d threads)",
        config.grpc_host,
        config.grpc_port,
        config.model,
        config.cpu_threads,
    )

    try:
        await server.wait_for_termination()
    finally:
        # Readiness goes red before the port closes, so no new call is routed
        # here while the running one finishes.
        await health_servicer.set(
            READINESS_SERVICE, health_pb2.HealthCheckResponse.NOT_SERVING
        )
        await server.stop(grace=30)


if __name__ == "__main__":  # pragma: no cover
    asyncio.run(serve())
