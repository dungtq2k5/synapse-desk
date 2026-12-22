"""What the service logs about a recording: its shape, never its words."""

from __future__ import annotations

import logging
import re

import grpc
import pytest

from speech_service.audio import AudioRejected, decode
from speech_service.generated.synapsedesk.speech import speech_pb2
from speech_service.server import TranscribesAudio
from speech_service.transcriber import Transcript
from tests.conftest import serve


class Says:
    def transcribe(self, data: bytes) -> Transcript:
        return Transcript(
            text="my card number is private",
            language="en",
            language_probability=0.987,
            duration_ms=1234,
        )


class Rejects:
    def transcribe(self, data: bytes) -> Transcript:
        raise AudioRejected("The file holds no audio samples.")


async def transcribed(fake: TranscribesAudio) -> speech_pb2.TranscribeResponse:
    server, channel, stub = await serve(fake)
    try:
        return await stub.Transcribe(
            speech_pb2.TranscribeRequest(audio=b"abc", content_type="audio/webm")
        )
    finally:
        await channel.close()
        await server.stop(None)


def lines(caplog: pytest.LogCaptureFixture) -> list[str]:
    return [r.getMessage() for r in caplog.records if r.name == "speech_service"]


async def test_a_transcription_logs_its_shape_and_never_its_words(
    caplog: pytest.LogCaptureFixture,
) -> None:
    with caplog.at_level(logging.INFO, logger="speech_service"):
        reply = await transcribed(Says())

    assert (reply.text, reply.language, reply.duration_ms) == (
        "my card number is private",
        "en",
        1234,
    )
    [line] = lines(caplog)
    logged = re.fullmatch(
        r"Transcribed 1234 ms of audio/webm \(en, p=0\.99\) in (\d+\.\d\d) s", line
    )
    assert logged is not None, line
    # The call's own time, not the clock's reading.
    assert float(logged[1]) < 10
    assert "private" not in caplog.text


async def test_a_refused_recording_logs_its_size_its_type_and_why(
    caplog: pytest.LogCaptureFixture,
) -> None:
    with (
        caplog.at_level(logging.INFO, logger="speech_service"),
        pytest.raises(grpc.aio.AioRpcError),
    ):
        await transcribed(Rejects())

    assert lines(caplog) == [
        "Refused 3 bytes of audio/webm: The file holds no audio samples."
    ]


def test_libav_s_reason_goes_to_the_log(caplog: pytest.LogCaptureFixture) -> None:
    with (
        caplog.at_level(logging.INFO, logger="speech_service"),
        pytest.raises(AudioRejected, match=r"^The recording could not be read\.$"),
    ):
        decode(b"this is not audio")

    [line] = lines(caplog)
    assert re.fullmatch(r"Undecodable audio \(17 bytes\): .*Invalid data.*", line)
