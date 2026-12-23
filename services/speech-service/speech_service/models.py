"""The Whisper models, pinned: which ones exist, where they live, how they arrive.

Each model is fetched once, ahead of time, from an exact Hugging Face revision,
and every file must match its SHA-256. They land in `.models/<name>` beside the
`speech_service` package (`services/speech-service/.models` in the repo,
`/app/.models` in the image). The service refuses to start without its model,
and never downloads one at run time.

Standard library only: the image's build runs this file as a script before any
dependency is installed.

Example: ``.venv/bin/python speech_service/models.py .models tiny small``
"""

from __future__ import annotations

import hashlib
import logging
import shutil
import sys
import tempfile
import time
import urllib.request
from dataclasses import dataclass
from http.client import IncompleteRead
from pathlib import Path
from urllib.error import HTTPError, URLError

logger = logging.getLogger(__name__)

#: Seconds before a download's second, third and fourth try.
PAUSES = (5, 15, 45)


@dataclass(frozen=True)
class ModelPin:
    #: The Hugging Face repository the CTranslate2 conversion lives in.
    repo: str
    #: The commit the files are read at, never `main`.
    revision: str
    #: Every file the model needs, with its SHA-256.
    files: dict[str, str]


#: `tiny` for the tests and CI, `small` for everything else (measured
#: 2026-12-22: Vietnamese WER .059 for `small`, .324 for `tiny`). Both are
#: Systran's int8-ready conversions, MIT licensed.
MODELS: dict[str, ModelPin] = {
    "tiny": ModelPin(
        repo="Systran/faster-whisper-tiny",
        revision="d90ca5fe260221311c53c58e660288d3deb8d356",
        files={
            "config.json": "a73a28cdfe1c43ccc7202fa333d1f89c202477271407ae9a7f19afa52039cac8",
            "model.bin": "dcb76c6586fc06cbdac6dd21f14cfd129cc4cdd9dce19bf4ffa62e59cbe6e6d1",
            "tokenizer.json": "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab",
            "vocabulary.txt": "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913",
        },
    ),
    "small": ModelPin(
        repo="Systran/faster-whisper-small",
        revision="536b0662742c02347bc0e980a01041f333bce120",
        files={
            "config.json": "b55496ac7940a7ae47d2c01eab40edfd8701feec1229d9cce3b40014383fb828",
            "model.bin": "3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671",
            "tokenizer.json": "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab",
            "vocabulary.txt": "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913",
        },
    ),
}

#: Written beside the files: the pin they came from, so a model fetched under
#: an older pin is told apart from the pinned one.
PIN_FILE = ".pin"

#: `.models/` beside the `speech_service` package.
MODEL_DIR = Path(__file__).resolve().parents[1] / ".models"


class ModelMissing(RuntimeError):
    """The model isn't where the service reads it from, or is from another pin."""


class ModelMismatch(RuntimeError):
    """A downloaded file isn't the pinned one."""


def pin_of(name: str) -> ModelPin:
    """The pin for `name`, or `ModelMissing` listing the pinned names."""
    if name not in MODELS:
        raise ModelMissing(
            f"No pinned Whisper model named {name!r}; pinned: {', '.join(MODELS)}."
        )
    return MODELS[name]


def marker(pin: ModelPin) -> str:
    """What the `.pin` file holds for `pin`."""
    return f"{pin.repo} {pin.revision}\n"


def require(name: str, model_dir: Path = MODEL_DIR) -> Path:
    """The model's directory, or `ModelMissing` naming it and the fix.

    Refuses a directory with a file missing, or whose `.pin` names another pin.
    """
    pin = pin_of(name)
    path = model_dir / name
    missing = [file for file in pin.files if not (path / file).is_file()]
    if missing:
        raise ModelMissing(
            f"No Whisper model {name!r} at {path} (missing {', '.join(missing)}). "
            f"Run `npm run setup:py`, which fetches {pin.repo} at {pin.revision}; "
            "the image ships it."
        )
    found = (path / PIN_FILE).read_text() if (path / PIN_FILE).is_file() else None
    if found != marker(pin):
        raise ModelMissing(
            f"The Whisper model at {path} is from "
            f"{found.strip() if found else 'no recorded pin'}, not {marker(pin).strip()}. "
            "Run `npm run setup:py` to fetch the pinned one."
        )
    return path


def _download(url: str, target: Path, sha256: str) -> None:
    """Streams `url` into `target`, refusing bytes that don't hash to `sha256`."""
    digest = hashlib.sha256()
    with urllib.request.urlopen(url, timeout=60) as response, target.open("wb") as out:
        while chunk := response.read(1 << 20):
            digest.update(chunk)
            out.write(chunk)
        # A read in chunks just ends when the connection is lost.
        if left := getattr(response, "length", None):
            raise IncompleteRead(b"", left)
    if digest.hexdigest() != sha256:
        raise ModelMismatch(f"{url} has SHA-256 {digest.hexdigest()}, not {sha256}.")


def can_pass_later(error: Exception) -> bool:
    """Whether the same request may succeed on another try.

    @example can_pass_later(HTTPError(url, 504, ...)) # True; a 404 is False
    """
    if isinstance(error, HTTPError):
        return error.code == 429 or error.code >= 500
    return isinstance(error, URLError | TimeoutError | ConnectionError | IncompleteRead)


def _download_patiently(url: str, target: Path, sha256: str) -> None:
    """`_download` in up to four tries.

    Tries again after a 5xx, a 429, a timeout or a lost connection, logging each;
    any other error, and the last try's, is raised as it came.
    """
    number = 0
    while True:
        number += 1
        try:
            return _download(url, target, sha256)
        except Exception as error:
            if not can_pass_later(error):
                raise
            logger.warning(
                "Try %d of %d for %s failed: %r", number, len(PAUSES) + 1, url, error
            )
            if number > len(PAUSES):
                raise
        time.sleep(PAUSES[number - 1])


def fetch(name: str, model_dir: Path = MODEL_DIR) -> Path:
    """The pinned model in `model_dir`, downloaded unless it's there under this pin.

    Downloads into a staging directory and renames it into place, so a failed
    run leaves nothing half-written.
    """
    try:
        return require(name, model_dir)
    except ModelMissing:
        pass

    pin = pin_of(name)
    model_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=model_dir) as staging:
        # A plain subdirectory: the temporary one is 0700, which the image's
        # non-root user could not read once copied out of the build stage.
        stage = Path(staging) / name
        stage.mkdir(mode=0o755)
        for file, sha256 in pin.files.items():
            url = f"https://huggingface.co/{pin.repo}/resolve/{pin.revision}/{file}"
            _download_patiently(url, stage / file, sha256)
        (stage / PIN_FILE).write_text(marker(pin))
        target = model_dir / name
        shutil.rmtree(target, ignore_errors=True)
        stage.rename(target)

    return require(name, model_dir)


if __name__ == "__main__":  # pragma: no cover
    # `models.py [dir] [name...]`: every pinned model when no name is given.
    directory = Path(sys.argv[1]) if len(sys.argv) > 1 else MODEL_DIR
    for model in sys.argv[2:] or list(MODELS):
        print(f"Whisper model {model}: {fetch(model, directory)}")
