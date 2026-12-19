"""The `cl100k_base` token encoding, pinned: how a question's tokens are counted.

A question's embedding is charged in the same `cl100k_base` tokens as a
document's chunks (ingestion-service counts those with `js-tiktoken` and stores
them as `document_chunks.token_count`). The Gemini API reports no usage for an
embedding, so this count is the charge.

`tiktoken` would download the encoding's ranks on first use. Here they are
fetched once, ahead of time, from a fixed URL whose bytes must match a known
checksum (the one `tiktoken` itself pins), into `.models/` beside the
`rag_service` package, as the reranker's model is (`rerank_model.py`). The
service then refuses to start without them rather than download on the hot path.

Standard library only at import: the image's build runs this file as a script
before any dependency is installed. `count_tokens` imports `tiktoken` on first use.

Example: ``.venv/bin/python rag_service/token_encoding.py .models``
"""

from __future__ import annotations

import base64
import functools
import hashlib
import sys
import tempfile
import urllib.request
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    import tiktoken

ENCODING_NAME = "cl100k_base"

ENCODING_URL = (
    "https://openaipublic.blob.core.windows.net/encodings/cl100k_base.tiktoken"
)

#: The file's SHA-256, as `tiktoken_ext.openai_public` pins it; any other bytes are refused.
ENCODING_SHA256 = "223921b76ee99bde995b7ff738513eef100fb51d18c93597a113bcffe865b2a7"

#: `cl100k_base`'s split pattern, as `tiktoken_ext.openai_public` defines it.
PATTERN = (
    r"""'(?i:[sdmt]|ll|ve|re)|[^\r\n\p{L}\p{N}]?+\p{L}++|\p{N}{1,3}+|"""
    r""" ?[^\s\p{L}\p{N}]++[\r\n]*+|\s++$|\s*[\r\n]|\s+(?!\S)|\s"""
)

ENCODING_FILE = f"{ENCODING_NAME}.tiktoken"

#: `.models/` beside the `rag_service` package (`/app/.models` in the image).
MODEL_DIR = Path(__file__).resolve().parents[1] / ".models"


class TokenEncodingMissing(RuntimeError):
    """The encoding's file isn't where the service reads it, or isn't the pinned one."""


def require(model_dir: Path = MODEL_DIR) -> Path:
    """The pinned encoding file, or `TokenEncodingMissing` naming it and the fix."""
    path = model_dir / ENCODING_FILE
    if not path.is_file():
        raise TokenEncodingMissing(
            f"No {ENCODING_NAME} encoding at {path}. Run `npm run setup:py`, "
            "which fetches it; the image ships it."
        )
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    if digest != ENCODING_SHA256:
        raise TokenEncodingMissing(
            f"The {ENCODING_NAME} encoding at {path} has SHA-256 {digest}, not the "
            f"pinned {ENCODING_SHA256}. Run `npm run setup:py` to fetch the pinned one."
        )
    return path


def store(data: bytes, model_dir: Path) -> Path:
    """Checks `data` against the pin and writes it into `model_dir`, whole or not at all."""
    digest = hashlib.sha256(data).hexdigest()
    if digest != ENCODING_SHA256:
        raise TokenEncodingMissing(
            f"{ENCODING_URL} has SHA-256 {digest}, not the pinned {ENCODING_SHA256}."
        )
    model_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=model_dir, delete=False) as staged:
        staged.write(data)
    # Readable by the image's unprivileged user: a temporary file is 0600.
    Path(staged.name).chmod(0o644)
    Path(staged.name).replace(model_dir / ENCODING_FILE)
    return require(model_dir)


def fetch(model_dir: Path = MODEL_DIR) -> Path:
    """The pinned encoding in `model_dir`, downloaded unless it's already there."""
    try:
        return require(model_dir)
    except TokenEncodingMissing:
        pass
    with urllib.request.urlopen(ENCODING_URL, timeout=120) as response:
        return store(response.read(), model_dir)


def load(model_dir: Path = MODEL_DIR) -> tiktoken.Encoding:
    """The encoding, built from the pinned file only; never from the network.

    Ordinary text only: no special tokens, so `<|endoftext|>` in a question is
    counted as the characters it is.
    """
    import tiktoken

    ranks = {
        base64.b64decode(token): int(rank)
        for token, rank in (
            line.split()
            for line in require(model_dir).read_bytes().splitlines()
            if line
        )
    }
    return tiktoken.Encoding(
        name=ENCODING_NAME, pat_str=PATTERN, mergeable_ranks=ranks, special_tokens={}
    )


@functools.cache
def _encoding() -> tiktoken.Encoding:
    return load()


def count_tokens(text: str) -> int:
    """`text`'s `cl100k_base` tokens, at least 1: a zero-token call would meter as free.

    Example: ``count_tokens("How do I reset my password?")`` is 7.
    """
    return max(1, len(_encoding().encode_ordinary(text)))


if __name__ == "__main__":
    print(fetch(Path(sys.argv[1]) if len(sys.argv) > 1 else MODEL_DIR))
