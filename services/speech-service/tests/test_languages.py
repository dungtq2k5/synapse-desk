"""`WHISPER_LANGUAGES` is exactly the languages each pinned model can detect."""

from __future__ import annotations

import re

from speech_service.languages import WHISPER_LANGUAGES
from speech_service.models import MODEL_DIR, MODELS
from speech_service.transcriber import load_model

#: A language token in Whisper's vocabulary: `<|en|>`, `<|haw|>`.
LANGUAGE_TOKEN = re.compile(r"<\|([a-z]{2,3})\|>")


def model_languages(name: str) -> list[str]:
    vocabulary = load_model(name, 2).hf_tokenizer.get_vocab()
    return sorted(
        match.group(1)
        for token in vocabulary
        if (match := LANGUAGE_TOKEN.fullmatch(token))
    )


def test_the_tuple_is_99_codes_in_order_without_repeats() -> None:
    assert len(WHISPER_LANGUAGES) == 99
    assert list(WHISPER_LANGUAGES) == sorted(set(WHISPER_LANGUAGES))


def test_every_fetched_pinned_model_detects_exactly_these() -> None:
    # `tiny` is always fetched (CI caches it); `small` wherever setup:py ran in full.
    fetched = [name for name in MODELS if (MODEL_DIR / name / "model.bin").is_file()]
    assert "tiny" in fetched

    for name in fetched:
        assert model_languages(name) == list(WHISPER_LANGUAGES), name
