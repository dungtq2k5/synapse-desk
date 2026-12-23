"""Decoding an upload into the 16 kHz mono samples Whisper reads.

A trust boundary: the bytes come from a person's browser or phone, so this
checks them itself, whatever the gateway checked. It decodes with PyAV's
bundled libav (no ffmpeg on the machine) and stops as soon as the audio runs
past the limit, so a long recording costs at most the limit's worth of memory.
"""

from __future__ import annotations

import io
import logging

import av
import numpy as np

logger = logging.getLogger("speech_service")

#: The rate Whisper's feature extractor expects.
SAMPLE_RATE = 16000

#: Recordings are capped at 60 s on the client; one second of slack covers a
#: container's padding and the auto-stop firing a little late.
MAX_SECONDS = 61


class AudioRejected(ValueError):
    """The upload is empty, does not decode, or runs past `MAX_SECONDS`."""


def decode(data: bytes, max_seconds: float = MAX_SECONDS) -> np.ndarray:
    """`data` as float32 samples in [-1, 1), mono, at `SAMPLE_RATE`.

    The format is read from the bytes (webm/opus, ogg, mp4/m4a/aac, mpeg, wav).

    @example len(decode(webm_of_15_seconds)) == 240_000
    """
    if not data:
        raise AudioRejected("The request holds no audio.")

    limit = int(max_seconds * SAMPLE_RATE)
    chunks: list[np.ndarray] = []
    total = 0
    try:
        with av.open(io.BytesIO(data), mode="r") as container:
            if not container.streams.audio:
                raise AudioRejected("The file holds no audio stream.")

            # One thread: by default it starts one per CPU, and they outlive the
            # call until Python's garbage collector next runs.
            resampler = av.AudioResampler(
                format="s16", layout="mono", rate=SAMPLE_RATE, threads=1
            )
            for frame in container.decode(container.streams.audio[0]):
                # A recorder's timestamps can jump; the samples are what count.
                frame.pts = None
                for out in resampler.resample(frame):
                    chunk = out.to_ndarray().reshape(-1)
                    total += chunk.size
                    if total > limit:
                        raise AudioRejected(
                            f"The audio is longer than {max_seconds:g} seconds."
                        )
                    chunks.append(chunk)
            chunks.extend(
                out.to_ndarray().reshape(-1) for out in resampler.resample(None)
            )
    except av.error.FFmpegError as error:
        # libav's own words are internal detail: logged here, never answered.
        logger.info("Undecodable audio (%d bytes): %s", len(data), error)
        raise AudioRejected("The recording could not be read.") from error

    samples = np.concatenate(chunks) if chunks else np.zeros(0, dtype=np.int16)
    if samples.size == 0:
        raise AudioRejected("The file holds no audio samples.")
    if samples.size > limit:
        raise AudioRejected(f"The audio is longer than {max_seconds:g} seconds.")

    return samples.astype(np.float32) / 32768.0
