"""The environment: defaults, and the values that stop the boot."""

from __future__ import annotations

import logging

import pytest

from speech_service.bootstrap import log_level
from speech_service.config import load_config
from speech_service.models import ModelMissing


@pytest.fixture(autouse=True)
def clean(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("SPEECH_MODEL", "SPEECH_CPU_THREADS", "GRPC_HOST", "GRPC_PORT"):
        monkeypatch.delenv(name, raising=False)


def test_the_defaults() -> None:
    config = load_config()

    assert (config.model, config.cpu_threads, config.grpc_port) == ("small", 6, 50256)
    assert config.grpc_host == "0.0.0.0"


def test_an_unpinned_model_stops_the_boot(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SPEECH_MODEL", "large-v3")

    with pytest.raises(ModelMissing, match="'large-v3'"):
        load_config()


@pytest.mark.parametrize("raw", ["0", "-2", "six", ""])
def test_a_thread_count_below_one_stops_the_boot(
    monkeypatch: pytest.MonkeyPatch, raw: str
) -> None:
    monkeypatch.setenv("SPEECH_CPU_THREADS", raw)

    with pytest.raises(ValueError, match="SPEECH_CPU_THREADS"):
        load_config()


def test_log_level_reads_either_case_and_refuses_unknown_names() -> None:
    assert log_level("info") == logging.INFO
    with pytest.raises(ValueError, match="'loud'"):
        log_level("loud")
