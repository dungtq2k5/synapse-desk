"""The gRPC surface: `SpeechService.Transcribe`, the version and the gate."""

from __future__ import annotations

import asyncio
import logging
import os
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Protocol

import grpc

from speech_service.audio import AudioRejected
from speech_service.generated.synapsedesk.ops import ops_pb2, ops_pb2_grpc
from speech_service.generated.synapsedesk.speech import speech_pb2, speech_pb2_grpc
from speech_service.transcriber import NoSpeech, Transcript

logger = logging.getLogger("speech_service")

#: The health service's second name: SERVING once the model is loaded.
READINESS_SERVICE = "readiness"

#: Calls that may wait while one transcription runs. Past them a call is
#: refused at once with RESOURCE_EXHAUSTED. A 60 s recording takes 6 to 7 s in
#: English and up to 10 s in Vietnamese, or when Whisper retries a passage, so
#: the last one waiting answers in about 30 s at worst, inside the gateway's 45 s
#: (repo-guards' `speech-queue.spec.ts` holds the two together).
QUEUE_LIMIT = 2

#: A gRPC message may carry at most this much. The gateway caps an upload at
#: 1 MB; the slack covers the message's own framing.
GRPC_MAX_MESSAGE_BYTES = 2 * 1024 * 1024

GRPC_SERVER_OPTIONS: list[tuple[str, int]] = [
    ("grpc.max_receive_message_length", GRPC_MAX_MESSAGE_BYTES),
    ("grpc.max_send_message_length", GRPC_MAX_MESSAGE_BYTES),
]


class Busy(Exception):
    """One transcription is running and `QUEUE_LIMIT` more are waiting."""


class TranscribesAudio(Protocol):
    def transcribe(self, data: bytes) -> Transcript: ...


class Gate:
    """One transcription at a time, up to `queue_limit` waiting behind it.

    @example
        async with gate.slot():  # raises Busy when the queue is full
            ...
    """

    def __init__(self, queue_limit: int = QUEUE_LIMIT) -> None:
        self._lock = asyncio.Lock()
        self._admitted = 0
        self._capacity = 1 + queue_limit

    @property
    def admitted(self) -> int:
        """The recordings here now: the one running and those waiting."""
        return self._admitted

    @asynccontextmanager
    async def slot(self) -> AsyncIterator[None]:
        if self._admitted >= self._capacity:
            raise Busy(
                f"One transcription is running and {self._capacity - 1} are waiting."
            )
        self._admitted += 1
        try:
            async with self._lock:
                yield
        finally:
            self._admitted -= 1


async def run_to_completion(work: asyncio.Future[Transcript]) -> Transcript:
    """Awaits `work`; if the caller goes away, still waits for it to finish.

    The transcription runs on a thread that can't be interrupted, so the gate
    must stay closed until the thread is done, or a canceled call would let a
    second transcription start beside it.
    """
    try:
        return await asyncio.shield(work)
    except asyncio.CancelledError:
        await asyncio.wait([work])
        raise


class SpeechServicer(speech_pb2_grpc.SpeechServiceServicer):
    def __init__(self, transcriber: TranscribesAudio, gate: Gate | None = None) -> None:
        self._transcriber = transcriber
        self._gate = gate or Gate()

    async def Transcribe(
        self,
        request: speech_pb2.TranscribeRequest,
        context: grpc.aio.ServicerContext,
    ) -> speech_pb2.TranscribeResponse:
        started = time.monotonic()
        try:
            async with self._gate.slot():
                transcript = await run_to_completion(
                    asyncio.ensure_future(
                        asyncio.to_thread(self._transcriber.transcribe, request.audio)
                    )
                )
        except Busy as error:
            await context.abort(grpc.StatusCode.RESOURCE_EXHAUSTED, str(error))
        except AudioRejected as error:
            logger.info(
                "Refused %d bytes of %s: %s",
                len(request.audio),
                request.content_type,
                error,
            )
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))
        except NoSpeech as error:
            await context.abort(grpc.StatusCode.FAILED_PRECONDITION, str(error))

        # The text is the person's words: logged never, only its shape.
        logger.info(
            "Transcribed %d ms of %s (%s, p=%.2f) in %.2f s",
            transcript.duration_ms,
            request.content_type,
            transcript.language,
            transcript.language_probability,
            time.monotonic() - started,
        )
        return speech_pb2.TranscribeResponse(
            text=transcript.text,
            language=transcript.language,
            language_probability=transcript.language_probability,
            duration_ms=transcript.duration_ms,
        )


class OpsServicer(ops_pb2_grpc.OpsServiceServicer):
    """`/version`, from the environment the image build sets."""

    async def GetVersion(
        self,
        request: ops_pb2.VersionRequest,
        context: grpc.aio.ServicerContext,
    ) -> ops_pb2.VersionResponse:
        return ops_pb2.VersionResponse(
            version=os.environ.get("APP_VERSION", ""),
            sha=os.environ.get("BUILD_SHA", ""),
            built_at=os.environ.get("BUILD_TIME", ""),
        )
