"""What the transcriber asks of Whisper, and what it makes of the answer.

The model is a stand-in here; the real one is `test_transcribe_e2e.py`'s.
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import cast

import pytest
from faster_whisper import WhisperModel

from speech_service import transcriber
from speech_service.models import MODELS, PIN_FILE, marker
from speech_service.transcriber import Transcriber, Transcript, load_model
from tests.conftest import silence


class Whisper:
    def __init__(self, *texts: str) -> None:
        self.texts = texts
        self.options: list[dict[str, object]] = []

    def transcribe(self, samples: object, **options: object) -> tuple[object, object]:
        self.options.append(options)
        return (
            iter([SimpleNamespace(text=text) for text in self.texts]),
            SimpleNamespace(language="en", language_probability=0.75),
        )


def test_several_segments_become_one_text_and_the_whole_length_counts() -> None:
    model = Whisper(" Where is", " my invoice? ")

    heard = Transcriber(cast(WhisperModel, model)).transcribe(silence(10))

    assert heard == Transcript(
        text="Where is my invoice?",
        language="en",
        language_probability=0.75,
        duration_ms=10_000,
    )
    assert model.options == [{"vad_filter": True}]


def test_the_model_is_loaded_for_one_transcription_on_the_cpu(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "tiny"
    path.mkdir()
    for file in [*MODELS["tiny"].files, PIN_FILE]:
        (path / file).write_text(marker(MODELS["tiny"]))
    loaded: list[tuple[str, dict[str, object]]] = []
    monkeypatch.setattr(
        transcriber,
        "WhisperModel",
        lambda where, **options: loaded.append((where, options)),
    )

    load_model("tiny", 3, tmp_path)

    assert loaded == [
        (
            str(path),
            {
                "device": "cpu",
                "compute_type": "int8",
                "cpu_threads": 3,
                "num_workers": 1,
            },
        )
    ]
