"""The pinned models: refused when missing, from another pin, or not the pinned bytes."""

from __future__ import annotations

from pathlib import Path

import pytest

from speech_service import models
from speech_service.models import MODELS, ModelMismatch, ModelMissing, marker, require


def placed(tmp_path: Path, name: str, pin_text: str | None) -> Path:
    path = tmp_path / name
    path.mkdir()
    for file in MODELS[name].files:
        (path / file).write_bytes(b"")
    if pin_text is not None:
        (path / ".pin").write_text(pin_text)
    return path


def test_the_pinned_model_is_found(tmp_path: Path) -> None:
    path = placed(tmp_path, "tiny", marker(MODELS["tiny"]))

    assert require("tiny", tmp_path) == path


def test_a_missing_model_names_its_path_and_the_fix(tmp_path: Path) -> None:
    with pytest.raises(
        ModelMissing, match=r"No Whisper model 'small' at .*npm run setup:py"
    ):
        require("small", tmp_path)


@pytest.mark.parametrize("pin_text", [None, "Systran/faster-whisper-tiny 0000\n"])
def test_a_model_from_another_pin_is_refused(
    tmp_path: Path, pin_text: str | None
) -> None:
    placed(tmp_path, "tiny", pin_text)

    with pytest.raises(ModelMissing, match="not Systran/faster-whisper-tiny d90ca5fe"):
        require("tiny", tmp_path)


def test_an_unpinned_name_is_refused() -> None:
    with pytest.raises(ModelMissing, match="pinned: tiny, small"):
        require("large-v3", Path("/nonexistent"))


def test_bytes_that_are_not_the_pinned_ones_are_refused(tmp_path: Path) -> None:
    source = tmp_path / "model.bin"
    source.write_bytes(b"not the model")

    with pytest.raises(ModelMismatch, match="not 00"):
        models._download(source.as_uri(), tmp_path / "copy", "00" * 32)


def test_fetch_places_the_pinned_files_and_then_reuses_them(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fetched: list[str] = []

    def download(url: str, target: Path, sha256: str) -> None:
        fetched.append(url)
        target.write_bytes(b"")

    monkeypatch.setattr(models, "_download", download)

    path = models.fetch("tiny", tmp_path)

    assert path == tmp_path / "tiny"
    assert (path / ".pin").read_text() == marker(MODELS["tiny"])
    assert oct(path.stat().st_mode & 0o777) == oct(0o755 & ~_umask())
    assert fetched == [
        f"https://huggingface.co/Systran/faster-whisper-tiny/resolve/{MODELS['tiny'].revision}/{file}"
        for file in MODELS["tiny"].files
    ]
    models.fetch("tiny", tmp_path)
    assert len(fetched) == len(MODELS["tiny"].files)


def test_a_failed_fetch_leaves_nothing_behind(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def download(url: str, target: Path, sha256: str) -> None:
        raise ModelMismatch(url)

    monkeypatch.setattr(models, "_download", download)

    with pytest.raises(ModelMismatch):
        models.fetch("tiny", tmp_path)
    assert list(tmp_path.iterdir()) == []


def test_the_pinned_bytes_are_accepted(tmp_path: Path) -> None:
    source = tmp_path / "config.json"
    source.write_bytes(b"{}")

    models._download(
        source.as_uri(),
        tmp_path / "copy",
        "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
    )

    assert (tmp_path / "copy").read_bytes() == b"{}"


def _umask() -> int:
    import os

    current = os.umask(0)
    os.umask(current)
    return current
