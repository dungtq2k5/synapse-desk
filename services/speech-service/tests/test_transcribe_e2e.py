"""Transcribe through a real gRPC server and the real pinned model (`tiny` here).

The model is small, so these assert the language and key words, not exact text.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import grpc
import pytest

from speech_service.generated.synapsedesk.speech import speech_pb2
from tests.conftest import clip, padded, silence

if TYPE_CHECKING:
    # The async stub's type exists only in the generated `.pyi`.
    from speech_service.generated.synapsedesk.speech.speech_pb2_grpc import (
        SpeechServiceAsyncStub as Stub,
    )


async def test_english_from_a_browser_recording(stub: Stub) -> None:
    reply = await stub.Transcribe(
        speech_pb2.TranscribeRequest(audio=clip("en15.webm"), content_type="audio/webm")
    )

    assert reply.language == "en"
    assert reply.language_probability > 0.9
    assert 14_900 < reply.duration_ms < 15_200
    for word in ("mountain", "energy", "victory"):
        assert word in reply.text.lower()


async def test_vietnamese_from_a_phone_recording(stub: Stub) -> None:
    reply = await stub.Transcribe(
        speech_pb2.TranscribeRequest(audio=clip("vi15.m4a"), content_type="audio/mp4")
    )

    assert reply.language == "vi"
    # int8 rounds differently per CPU, and `tiny` then hears "tổ chức" as "đổi chức"
    # on some. These hold on each; the second is the clip's last words.
    for words in ("sáng tạo", "tập thể"):
        assert words in reply.text.lower()


async def test_silence_is_no_speech_never_invented_text(stub: Stub) -> None:
    with pytest.raises(grpc.aio.AioRpcError) as raised:
        await stub.Transcribe(speech_pb2.TranscribeRequest(audio=silence(5)))

    assert raised.value.code() == grpc.StatusCode.FAILED_PRECONDITION
    assert raised.value.details() == "No speech was heard in the audio."


async def test_a_62_second_recording_is_refused(stub: Stub) -> None:
    with pytest.raises(grpc.aio.AioRpcError) as raised:
        await stub.Transcribe(
            speech_pb2.TranscribeRequest(audio=padded("en15.webm", 62))
        )

    assert raised.value.code() == grpc.StatusCode.INVALID_ARGUMENT
    assert raised.value.details() == "The audio is longer than 61 seconds."


@pytest.mark.parametrize(
    ("audio", "details"),
    [
        (b"", "The request holds no audio."),
        (b"this is not audio " * 64, "The recording could not be read."),
    ],
)
async def test_what_does_not_decode_is_refused(
    stub: Stub, audio: bytes, details: str
) -> None:
    with pytest.raises(grpc.aio.AioRpcError) as raised:
        await stub.Transcribe(speech_pb2.TranscribeRequest(audio=audio))

    assert raised.value.code() == grpc.StatusCode.INVALID_ARGUMENT
    assert str(raised.value.details()).startswith(details)


async def test_libav_s_own_error_never_reaches_the_caller(stub: Stub) -> None:
    with pytest.raises(grpc.aio.AioRpcError) as raised:
        await stub.Transcribe(
            speech_pb2.TranscribeRequest(audio=b"this is not audio " * 64)
        )

    # libav says "Invalid data found when processing input"; that stays in the log.
    assert raised.value.details() == "The recording could not be read."
