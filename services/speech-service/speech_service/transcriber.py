"""Whisper on the CPU: one recording in, its text and language out."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from faster_whisper import WhisperModel

from speech_service.audio import SAMPLE_RATE, decode
from speech_service.models import MODEL_DIR, require


@dataclass(frozen=True)
class Transcript:
    text: str
    #: ISO 639-1, as Whisper detected it ("en", "vi").
    language: str
    language_probability: float
    duration_ms: int


class NoSpeech(Exception):
    """The audio decoded, and no speech was found in it."""


class Transcriber:
    """Decodes and transcribes, blocking; the server runs it off the event loop."""

    def __init__(self, model: WhisperModel) -> None:
        self._model = model

    def transcribe(self, data: bytes) -> Transcript:
        """The recording's text, or `AudioRejected` / `NoSpeech`.

        The voice-activity filter is on: without it Whisper fills silence with
        text it invents ("Thank you."). With it, silence yields no segment and
        raises `NoSpeech`; an empty transcript is never returned.

        @example transcribe(webm).text == "Where is my invoice?"
        """
        samples = decode(data)
        segments, info = self._model.transcribe(samples, vad_filter=True)
        text = " ".join(segment.text.strip() for segment in segments).strip()
        if not text:
            raise NoSpeech("No speech was heard in the audio.")

        return Transcript(
            text=text,
            language=info.language,
            language_probability=info.language_probability,
            duration_ms=round(samples.size * 1000 / SAMPLE_RATE),
        )


def load_model(
    name: str, cpu_threads: int, model_dir: Path = MODEL_DIR
) -> WhisperModel:
    """The pinned model `name`, int8 on the CPU; `ModelMissing` if it isn't fetched.

    One worker: the server runs one transcription at a time, and each worker
    would hold its own copy of the decoder state.
    """
    return WhisperModel(
        str(require(name, model_dir)),
        device="cpu",
        compute_type="int8",
        cpu_threads=cpu_threads,
        num_workers=1,
    )
