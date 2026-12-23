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
    PIN,
    PIN_FILE,
    RerankModelMismatch,
    RerankModelMissing,
    fetch,
    require,
    unpack,
)

OLD_PIN = f"{'0' * 40} {'1' * 64}\n"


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
    assert (path / PIN_FILE).read_text() == PIN


def _present(model_dir, pin: str | None) -> None:
    """A model in `model_dir`, with `pin` as its marker (none when `None`)."""
    (model_dir / MODEL_NAME).mkdir()
    (model_dir / MODEL_NAME / MODEL_FILE).write_bytes(b"onnx")
    if pin is not None:
        (model_dir / MODEL_NAME / PIN_FILE).write_text(pin)


def test_a_model_already_present_is_not_fetched(tmp_path, monkeypatch):
    _present(tmp_path, PIN)

    def no_network(*args, **kwargs):
        raise AssertionError("fetched a model that was already there")

    monkeypatch.setattr("urllib.request.urlopen", no_network)

    assert fetch(tmp_path) == require(tmp_path)


def test_the_pin_is_an_exact_revision_and_checksum():
    assert len(rerank_model.MODEL_REVISION) == 40
    assert f"/resolve/{rerank_model.MODEL_REVISION}/" in rerank_model.MODEL_URL
    assert len(rerank_model.MODEL_SHA256) == 64


@pytest.mark.parametrize(
    ("pin", "says"), [(OLD_PIN, f"pin {OLD_PIN.strip()}"), (None, "no recorded pin")]
)
def test_a_model_from_another_pin_or_none_is_refused_naming_both(tmp_path, pin, says):
    _present(tmp_path, pin)

    with pytest.raises(RerankModelMissing) as raised:
        require(tmp_path)

    message = str(raised.value)
    assert says in message
    assert PIN.strip() in message
    assert "npm run setup:py" in message


@pytest.mark.parametrize("pin", [OLD_PIN, None])
def test_a_model_from_another_pin_or_none_is_fetched_again(tmp_path, monkeypatch, pin):
    _present(tmp_path, pin)
    archive = _archive()
    monkeypatch.setattr(
        rerank_model, "MODEL_SHA256", hashlib.sha256(archive).hexdigest()
    )
    fetched: list[str] = []

    def urlopen(url, timeout):
        fetched.append(url)
        return io.BytesIO(archive)

    monkeypatch.setattr("urllib.request.urlopen", urlopen)

    path = fetch(tmp_path)

    assert fetched == [rerank_model.MODEL_URL]
    assert (path / PIN_FILE).read_text() == PIN


def test_an_archive_with_other_bytes_is_not_downloaded_again(tmp_path, monkeypatch):
    fetched: list[str] = []

    def urlopen(url, timeout):
        fetched.append(url)
        return io.BytesIO(b"other")

    monkeypatch.setattr("urllib.request.urlopen", urlopen)

    with pytest.raises(RerankModelMismatch):
        fetch(tmp_path)
    assert len(fetched) == 1
