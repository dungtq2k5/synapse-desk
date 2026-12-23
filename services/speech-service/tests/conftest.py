"""Shared fixtures: the real pinned model from `.env.test`, clips, a live server."""

from __future__ import annotations

import io
import os
import wave
from collections.abc import AsyncIterator
from pathlib import Path
from typing import TYPE_CHECKING

import grpc
import numpy as np
import pytest
from dotenv import load_dotenv

from speech_service.audio import SAMPLE_RATE, decode
from speech_service.generated.synapsedesk.speech import speech_pb2_grpc
from speech_service.server import (
    GRPC_SERVER_OPTIONS,
    Gate,
    SpeechServicer,
    TranscribesAudio,
)
from speech_service.transcriber import Transcriber, load_model

if TYPE_CHECKING:
    # The async stub's type exists only in the generated `.pyi`.
    from speech_service.generated.synapsedesk.speech.speech_pb2_grpc import (
        SpeechServiceAsyncStub,
    )

SERVICE_ROOT = Path(__file__).resolve().parents[1]
FIXTURES = Path(__file__).resolve().parent / "fixtures"

# A variable the caller set wins, as with `dotenv run --no-override`.
load_dotenv(SERVICE_ROOT / ".env.test", override=False)


def clip(name: str) -> bytes:
    return (FIXTURES / name).read_bytes()


def wav(samples: np.ndarray) -> bytes:
    """Float samples in [-1, 1) at `SAMPLE_RATE` as a 16-bit mono WAV file."""
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(SAMPLE_RATE)
        out.writeframes((samples * 32767).astype("<i2").tobytes())
    return buffer.getvalue()


def silence(seconds: float) -> bytes:
    return wav(np.zeros(int(seconds * SAMPLE_RATE), dtype=np.float32))


def padded(name: str, seconds: float) -> bytes:
    """The clip `name`, followed by silence up to `seconds` in all."""
    samples = decode(clip(name))
    return wav(np.pad(samples, (0, int(seconds * SAMPLE_RATE) - samples.size)))


@pytest.fixture(scope="session")
def transcriber() -> Transcriber:
    return Transcriber(
        load_model(os.environ["SPEECH_MODEL"], int(os.environ["SPEECH_CPU_THREADS"]))
    )


async def serve(transcriber: TranscribesAudio, gate: Gate | None = None):
    """A real gRPC server on a free port, and a stub talking to it."""
    server = grpc.aio.server(options=GRPC_SERVER_OPTIONS)
    speech_pb2_grpc.add_SpeechServiceServicer_to_server(
        SpeechServicer(transcriber, gate), server
    )
    port = server.add_insecure_port("127.0.0.1:0")
    await server.start()
    channel = grpc.aio.insecure_channel(f"127.0.0.1:{port}")
    return server, channel, speech_pb2_grpc.SpeechServiceStub(channel)


@pytest.fixture
async def stub(
    transcriber: Transcriber,
) -> AsyncIterator[SpeechServiceAsyncStub]:
    server, channel, client = await serve(transcriber)
    yield client
    await channel.close()
    await server.stop(None)
