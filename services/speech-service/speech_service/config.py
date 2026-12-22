"""Environment, read once at boot; anything invalid stops the boot, naming it."""

from __future__ import annotations

import os
from dataclasses import dataclass

from speech_service.models import pin_of


@dataclass(frozen=True)
class Config:
    grpc_host: str
    grpc_port: int
    #: A pinned model name (`speech_service.models.MODELS`): `small` by
    #: default, `tiny` in the tests.
    model: str
    #: CTranslate2's intra-op threads for the one transcription that runs.
    cpu_threads: int


def load_config() -> Config:
    """Reads the environment.

    Every variable has a correct default, so none is required; a value that
    is set but wrong (an unpinned model, a thread count below 1) raises.

    @example load_config().model == "small" when SPEECH_MODEL is unset
    """
    model = os.environ.get("SPEECH_MODEL", "small").strip()
    pin_of(model)

    return Config(
        grpc_host=os.environ.get("GRPC_HOST", "0.0.0.0"),
        grpc_port=int(os.environ.get("GRPC_PORT", "50256")),
        model=model,
        cpu_threads=_positive(
            "SPEECH_CPU_THREADS", os.environ.get("SPEECH_CPU_THREADS", "6")
        ),
    )


def _positive(name: str, raw: str) -> int:
    """`raw` as an integer of at least 1, or a `ValueError` naming `name`."""
    try:
        value = int(raw)
    except ValueError:
        value = 0
    if value < 1:
        raise ValueError(f"{name} is {raw!r}; it must be a whole number of at least 1.")
    return value
