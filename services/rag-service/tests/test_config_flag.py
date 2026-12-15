"""`_flag` and `_provider`: environment variables read as a boolean and as a
provider name."""

from __future__ import annotations

import pytest

_FLAG_READINGS = {
    "one": ("1", True),
    "true": ("true", True),
    "yes": ("yes", True),
    "on": ("on", True),
    "padded-upper-on": (" ON ", True),
    "zero": ("0", False),
    "false": ("false", False),
    "off": ("off", False),
    "empty": ("", False),
}


@pytest.mark.parametrize(
    ("raw", "expected"), list(_FLAG_READINGS.values()), ids=list(_FLAG_READINGS)
)
def test_a_flag_reads_what_people_write(monkeypatch, raw, expected) -> None:
    from rag_service.config import _flag

    monkeypatch.setenv("SOME_FLAG", raw)
    assert _flag("SOME_FLAG", default=not expected) is expected


def test_a_provider_is_gemini_or_ollama_and_nothing_else() -> None:
    from rag_service.config import _provider

    assert _provider("AI_EMBEDDING_PROVIDER", " Ollama ") == "ollama"
    assert _provider("AI_EMBEDDING_PROVIDER", "") == "gemini"
    with pytest.raises(
        RuntimeError,
        match=r"^AI_EMBEDDING_PROVIDER is 'openai'; it must be gemini or ollama\.$",
    ):
        _provider("AI_EMBEDDING_PROVIDER", "openai")
