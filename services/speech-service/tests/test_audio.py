"""Decoding: the formats the clients send, and the 61 s limit at its edge."""

from __future__ import annotations

import gc
import io
from pathlib import Path

import av
import numpy as np
import pytest

from speech_service import audio
from speech_service.audio import MAX_SECONDS, SAMPLE_RATE, AudioRejected, decode
from tests.conftest import clip, silence


@pytest.mark.parametrize(
    ("name", "seconds"), [("en15.webm", 15.02), ("vi15.m4a", 15.18)]
)
def test_the_clients_formats_decode_to_16_khz_mono(name: str, seconds: float) -> None:
    samples = decode(clip(name))

    assert samples.dtype == np.float32
    assert samples.ndim == 1
    # AAC pads its last frame, so the m4a runs about 50 ms long.
    assert samples.size / SAMPLE_RATE == pytest.approx(seconds, abs=0.1)
    assert 0 < np.abs(samples).max() <= 1


def test_exactly_the_limit_decodes() -> None:
    assert decode(silence(MAX_SECONDS)).size == MAX_SECONDS * SAMPLE_RATE


def test_one_sample_past_the_limit_is_refused() -> None:
    with pytest.raises(AudioRejected, match=r"^The audio is longer than 61 seconds\.$"):
        decode(silence(MAX_SECONDS + 1 / SAMPLE_RATE))


def test_a_file_with_no_samples_is_refused() -> None:
    with pytest.raises(AudioRejected, match=r"^The file holds no audio samples\.$"):
        decode(silence(0))


def test_an_empty_request_is_refused() -> None:
    with pytest.raises(AudioRejected, match=r"^The request holds no audio\.$"):
        decode(b"")


def test_a_long_recording_stops_at_the_limit_and_is_never_joined(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    joined: list[object] = []
    monkeypatch.setattr(audio.np, "concatenate", joined.append)

    with pytest.raises(AudioRejected, match="longer than 1 seconds"):
        decode(silence(5), max_seconds=1)
    assert joined == []


def add_picture(container: av.container.OutputContainer) -> None:
    video = container.add_stream("mjpeg", rate=1)
    video.width = video.height = 16
    video.pix_fmt = "yuvj420p"
    frame = av.VideoFrame.from_ndarray(np.zeros((16, 16, 3), np.uint8), "rgb24")
    container.mux(video.encode(frame))
    container.mux(video.encode(None))


def test_a_file_with_only_pictures_is_refused() -> None:
    data = io.BytesIO()
    with av.open(data, mode="w", format="matroska") as container:
        add_picture(container)

    with pytest.raises(AudioRejected, match=r"^The file holds no audio stream\.$"):
        decode(data.getvalue())


def recorded(*starts: int, layout: str = "mono", picture: bool = False) -> bytes:
    """Half-second blocks at half of full level and 48 kHz, each stamped with the
    sample it starts at; with a picture stream beside them if asked."""
    data = io.BytesIO()
    channels = 2 if layout == "stereo" else 1
    with av.open(data, mode="w", format="matroska") as container:
        stream = container.add_stream("pcm_s16le", rate=48_000, layout=layout)
        if picture:
            add_picture(container)
        for start in starts:
            block = np.full((1, 24_000 * channels), 16_384, np.int16)
            frame = av.AudioFrame.from_ndarray(block, format="s16", layout=layout)
            frame.sample_rate = 48_000
            frame.pts = start
            container.mux(stream.encode(frame))
        container.mux(stream.encode(None))
    return data.getvalue()


def test_the_resampler_s_last_samples_count_toward_the_limit() -> None:
    # One second at 48 kHz: the resampler holds its last few samples back until
    # the end, and only they pass this limit.
    data = recorded(0, 24_000)
    assert decode(data).size == SAMPLE_RATE

    with pytest.raises(AudioRejected, match=r"^The audio is longer than 0\.9999 "):
        decode(data, max_seconds=0.9999)


def test_a_recording_with_a_picture_is_read_by_its_audio_alone() -> None:
    assert decode(recorded(0, 24_000, picture=True)).size == SAMPLE_RATE


def test_a_jump_in_the_timestamps_adds_and_loses_nothing() -> None:
    # A recorder that stalled: the second block is stamped 30 s after the first.
    assert decode(recorded(0, 48_000 * 30)).size == SAMPLE_RATE


def test_stereo_is_mixed_to_one_channel_at_its_own_level() -> None:
    samples = decode(recorded(0, layout="stereo"))

    assert samples.size == SAMPLE_RATE // 2
    # The middle: the resampler ramps at both ends.
    assert np.median(samples) == pytest.approx(0.5, abs=0.01)


def test_decoding_leaves_no_threads_behind() -> None:
    def threads() -> int:
        return len(list(Path("/proc/self/task").iterdir()))

    data = clip("en15.webm")
    decode(data)
    gc.collect()
    before = threads()
    gc.disable()
    try:
        for _ in range(3):
            decode(data)
        assert threads() == before
    finally:
        gc.enable()
