"""The reranker's model, pinned: where it lives and how it gets there.

FlashRank downloads its model on first use from Hugging Face's `main` branch,
into `/tmp`. Here it is fetched once, ahead of time, at an exact revision whose
archive must match a known checksum, into `.models/` beside the `rag_service`
package (`services/rag-service/.models` in the repo, `/app/.models` in the
image). The service then refuses to start without it rather than download on
the hot path.

Standard library only: the image's build runs this file as a script before any
dependency is installed.

Example: ``.venv/bin/python rag_service/retrieval/rerank_model.py .models``
"""

from __future__ import annotations

import hashlib
import shutil
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path

MODEL_NAME = "ms-marco-TinyBERT-L-2-v2"

#: The commit of `prithivida/flashrank` the archive is read at, never `main`.
MODEL_REVISION = "858a1ac046a05663a35367eac852d7f76feeefdd"

#: The archive's SHA-256 at that revision; any other bytes are refused.
MODEL_SHA256 = "752eddf1c5ece3c5e6115e9ab52eb3b16436bbf9b3a091cbb62b5b8eadc47105"

MODEL_URL = (
    "https://huggingface.co/prithivida/flashrank/resolve/"
    f"{MODEL_REVISION}/{MODEL_NAME}.zip"
)

#: The file FlashRank loads; its presence is what "the model is here" means.
MODEL_FILE = "flashrank-TinyBERT-L-2-v2.onnx"

#: Written by `unpack()` into the model's directory: the pin it came from, so a
#: model fetched under an older pin is told apart from the pinned one.
PIN_FILE = ".pin"

#: What the marker holds for the current pin.
PIN = f"{MODEL_REVISION} {MODEL_SHA256}\n"

#: `.models/` beside the `rag_service` package.
MODEL_DIR = Path(__file__).resolve().parents[2] / ".models"


class RerankModelMissing(RuntimeError):
    """The reranker's model isn't where the service reads it from."""


class RerankModelMismatch(RuntimeError):
    """The downloaded archive isn't the pinned one."""


def require(model_dir: Path = MODEL_DIR) -> Path:
    """The model's directory, or `RerankModelMissing` naming it and the fix.

    Refuses a model whose `.pin` marker is missing or names another pin: one
    fetched before the pin changed, or restored from an older cache.
    """
    path = model_dir / MODEL_NAME
    if not (path / MODEL_FILE).is_file():
        raise RerankModelMissing(
            f"No reranker model at {path}. Run `npm run setup:py`, which fetches "
            f"{MODEL_NAME} at revision {MODEL_REVISION}; the image ships it."
        )
    marker = path / PIN_FILE
    found = marker.read_text().strip() if marker.is_file() else None
    if found != PIN.strip():
        raise RerankModelMissing(
            f"The reranker model at {path} is from "
            f"{f'pin {found}' if found else 'no recorded pin'}, not the pinned "
            f"{PIN.strip()}. Run `npm run setup:py` to fetch the pinned one."
        )
    return path


def unpack(archive: bytes, model_dir: Path) -> Path:
    """Checks `archive` against the pin and extracts the model into `model_dir`.

    Only the model's own directory is extracted (the archive also carries macOS
    metadata), through a temporary directory, so a failed run leaves nothing
    half-written behind.
    """
    digest = hashlib.sha256(archive).hexdigest()
    if digest != MODEL_SHA256:
        raise RerankModelMismatch(
            f"{MODEL_URL} has SHA-256 {digest}, not the pinned {MODEL_SHA256}."
        )

    model_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=model_dir) as staging:
        zip_path = Path(staging) / "model.zip"
        zip_path.write_bytes(archive)
        with zipfile.ZipFile(zip_path) as zipped:
            members = [
                name for name in zipped.namelist() if name.startswith(f"{MODEL_NAME}/")
            ]
            zipped.extractall(staging, members)
        (Path(staging) / MODEL_NAME / PIN_FILE).write_text(PIN)
        target = model_dir / MODEL_NAME
        shutil.rmtree(target, ignore_errors=True)
        (Path(staging) / MODEL_NAME).rename(target)

    return require(model_dir)


def fetch(model_dir: Path = MODEL_DIR) -> Path:
    """The pinned model in `model_dir`, downloaded unless it's there under this pin."""
    try:
        return require(model_dir)
    except RerankModelMissing:
        pass

    with urllib.request.urlopen(MODEL_URL, timeout=120) as response:
        return unpack(response.read(), model_dir)


if __name__ == "__main__":
    print(fetch(Path(sys.argv[1]) if len(sys.argv) > 1 else MODEL_DIR))
