"""Decoding: the formats the clients send, and the 61 s limit at its edge."""

from __future__ import annotations

import numpy as np
import pytest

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
    with pytest.raises(AudioRejected, match="longer than 61 seconds"):
        decode(silence(MAX_SECONDS + 1 / SAMPLE_RATE))


def test_a_file_with_no_samples_is_refused() -> None:
    with pytest.raises(AudioRejected, match="no audio samples"):
        decode(silence(0))
