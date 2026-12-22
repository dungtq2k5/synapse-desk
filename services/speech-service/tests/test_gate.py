"""One transcription at a time, two waiting, and the rest refused at once."""

from __future__ import annotations

import asyncio
import threading

import grpc
import pytest

from speech_service.generated.synapsedesk.speech import speech_pb2
from speech_service.server import Gate
from speech_service.transcriber import Transcript
from tests.conftest import serve


class Blocking:
    """Transcribes only once `release` is set; counts how many run at once."""

    def __init__(self) -> None:
        self.release = threading.Event()
        self.started = threading.Semaphore(0)
        self.running = 0
        self.most_at_once = 0
        self._count = threading.Lock()

    def transcribe(self, data: bytes) -> Transcript:
        with self._count:
            self.running += 1
            self.most_at_once = max(self.most_at_once, self.running)
        self.started.release()
        self.release.wait(10)
        with self._count:
            self.running -= 1
        return Transcript(
            text="hello", language="en", language_probability=1.0, duration_ms=1
        )


async def started(fake: Blocking) -> None:
    assert await asyncio.to_thread(fake.started.acquire, True, 10)


async def test_past_two_waiting_a_call_is_refused_and_the_rest_finish() -> None:
    fake = Blocking()
    server, channel, stub = await serve(fake)
    request = speech_pb2.TranscribeRequest(audio=b"x")
    try:
        running = asyncio.ensure_future(stub.Transcribe(request))
        await started(fake)
        waiting = [asyncio.ensure_future(stub.Transcribe(request)) for _ in range(2)]
        await asyncio.sleep(0.3)

        with pytest.raises(grpc.aio.AioRpcError) as raised:
            await stub.Transcribe(request)
        assert raised.value.code() == grpc.StatusCode.RESOURCE_EXHAUSTED
        assert (
            raised.value.details() == "One transcription is running and 2 are waiting."
        )

        fake.release.set()
        replies = await asyncio.gather(running, *waiting)
        assert [reply.text for reply in replies] == ["hello"] * 3
        assert fake.most_at_once == 1
    finally:
        fake.release.set()
        await channel.close()
        await server.stop(None)


async def test_a_canceled_call_holds_the_gate_until_its_work_ends() -> None:
    fake = Blocking()
    server, channel, stub = await serve(fake, Gate())
    request = speech_pb2.TranscribeRequest(audio=b"x")
    try:
        first = stub.Transcribe(request)
        await started(fake)
        first.cancel()
        second = asyncio.ensure_future(stub.Transcribe(request))
        await asyncio.sleep(0.3)

        assert fake.running == 1
        fake.release.set()
        assert (await second).text == "hello"
        assert fake.most_at_once == 1
    finally:
        fake.release.set()
        await channel.close()
        await server.stop(None)
