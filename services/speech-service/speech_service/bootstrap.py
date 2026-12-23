"""The service's boot: load the model, then serve.

Run as `python -m speech_service.bootstrap`. A missing or unpinned model stops
the boot here, naming the path and the fix, before the port opens.
"""

from __future__ import annotations

import asyncio
import logging
import os
import signal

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
    Gate,
    OpsServicer,
    SpeechServicer,
    logger,
)
from speech_service.transcriber import Transcriber, load_model

#: How long the running recording and the two waiting may take to finish at
#: shutdown: three of 10 s. Whatever stops the container must wait longer.
SHUTDOWN_GRACE_SECONDS = 30


def log_level(name: str) -> int:
    """`LOG_LEVEL` as a logging level, in either case; an unknown name raises.

    @example log_level("info") == logging.INFO
    """
    levels = logging.getLevelNamesMapping()
    if name.upper() not in levels:
        raise ValueError(f"LOG_LEVEL {name!r} is not a logging level")

    return levels[name.upper()]


# From here on only a running process reaches the code: `tests/test_boot.py`
# starts one. mutmut can't start its mutated copy that way, hence the pragma;
# each line was flipped by hand against those rows.
# pragma: no mutate start
async def until_stopped() -> None:  # pragma: no cover
    """Returns at the first SIGTERM or SIGINT; a second one ends the process.

    Python leaves SIGTERM to the system, which kills the process outright, or in
    a container, where this is the first process, ignores the signal.
    """
    loop = asyncio.get_running_loop()
    asked = asyncio.Event()

    def stop(number: int) -> None:
        if asked.is_set():
            logger.warning("Stopped by a second signal, before the work was done")
            os._exit(128 + number)
        asked.set()

    for number in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(number, stop, number)
    await asked.wait()


async def drain(  # pragma: no cover
    server: grpc.aio.Server,
    health_servicer: health_aio.HealthServicer,
    gate: Gate,
    grace: float,
) -> int:
    """Refuses new calls and lets the admitted ones finish, for up to `grace`.

    Readiness goes red first, so nothing new is routed here. A call that comes
    once the port has closed is refused with UNAVAILABLE; one in the few ms
    before may get RESOURCE_EXHAUSTED or CANCELLED. Returns how many recordings
    were still here when `grace` ran out.
    """
    await health_servicer.set(
        READINESS_SERVICE, health_pb2.HealthCheckResponse.NOT_SERVING
    )
    # Its own grace is longer, so past ours the work can still be counted.
    stopping = asyncio.ensure_future(server.stop(2 * grace))
    finished, _ = await asyncio.wait([stopping], timeout=grace)
    return 0 if finished else gate.admitted


async def serve() -> None:  # pragma: no cover
    logging.basicConfig(level=log_level(os.environ.get("LOG_LEVEL", "INFO")))
    config = load_config()

    model = load_model(config.model, config.cpu_threads)

    server = grpc.aio.server(options=GRPC_SERVER_OPTIONS)
    gate = Gate()
    speech_pb2_grpc.add_SpeechServiceServicer_to_server(
        SpeechServicer(Transcriber(model), gate), server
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

    await until_stopped()
    logger.info("Stopping: finishing the recordings already here")
    if left := await drain(server, health_servicer, gate, SHUTDOWN_GRACE_SECONDS):
        # The thread transcribing can't be interrupted, and Python would wait
        # for it before exiting.
        logger.error("Cut off %d recordings after %g s", left, SHUTDOWN_GRACE_SECONDS)
        os._exit(1)


# pragma: no mutate end
if __name__ == "__main__":  # pragma: no cover
    asyncio.run(serve())
