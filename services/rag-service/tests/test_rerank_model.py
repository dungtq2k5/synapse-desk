"""The reranker's pinned model: the archive must be the pinned one, only the
model's own directory is extracted, and a model already present isn't fetched."""

from __future__ import annotations

import hashlib
import io
import zipfile

import pytest

from rag_service.retrieval import rerank_model
from rag_service.retrieval.rerank_model import (
    MODEL_FILE,
    MODEL_NAME,
    RerankModelMismatch,
    fetch,
    require,
    unpack,
)


def _archive() -> bytes:
    """A zip shaped like the real one: the model's directory, and macOS junk."""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as zipped:
        zipped.writestr(f"{MODEL_NAME}/{MODEL_FILE}", b"onnx")
        zipped.writestr(f"{MODEL_NAME}/config.json", b"{}")
        zipped.writestr(f"__MACOSX/{MODEL_NAME}/._config.json", b"junk")
    return buffer.getvalue()


def test_an_archive_that_is_not_the_pinned_one_is_refused_naming_both_sums(tmp_path):
    archive = _archive()

    with pytest.raises(RerankModelMismatch) as raised:
        unpack(archive, tmp_path)

    assert hashlib.sha256(archive).hexdigest() in str(raised.value)
    assert rerank_model.MODEL_SHA256 in str(raised.value)
    assert list(tmp_path.iterdir()) == []


def test_the_pinned_archive_extracts_only_the_model_s_directory(tmp_path, monkeypatch):
    archive = _archive()
    monkeypatch.setattr(
        rerank_model, "MODEL_SHA256", hashlib.sha256(archive).hexdigest()
    )

    path = unpack(archive, tmp_path)

    assert path == tmp_path / MODEL_NAME
    assert sorted(p.name for p in tmp_path.iterdir()) == [MODEL_NAME]
    assert (path / MODEL_FILE).read_bytes() == b"onnx"


def test_a_model_already_present_is_not_fetched(tmp_path, monkeypatch):
    (tmp_path / MODEL_NAME).mkdir()
    (tmp_path / MODEL_NAME / MODEL_FILE).write_bytes(b"onnx")

    def no_network(*args, **kwargs):
        raise AssertionError("fetched a model that was already there")

    monkeypatch.setattr(rerank_model.urllib.request, "urlopen", no_network)

    assert fetch(tmp_path) == require(tmp_path)


def test_the_pin_is_an_exact_revision_and_checksum():
    assert len(rerank_model.MODEL_REVISION) == 40
    assert f"/resolve/{rerank_model.MODEL_REVISION}/" in rerank_model.MODEL_URL
    assert len(rerank_model.MODEL_SHA256) == 64
