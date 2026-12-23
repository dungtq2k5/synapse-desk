"""The pinned models: refused when missing, from another pin, or not the pinned bytes."""

from __future__ import annotations

import hashlib
import io
import urllib.request
from email.message import Message
from pathlib import Path
from urllib.error import HTTPError, URLError

import pytest

from speech_service import models
from speech_service.models import (
    MODELS,
    ModelMismatch,
    ModelMissing,
    ModelPin,
    marker,
    require,
)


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
    (tmp_path / "small").mkdir()
    (tmp_path / "small" / "config.json").write_bytes(b"")
    pin = MODELS["small"]
    missing = ", ".join(file for file in pin.files if file != "config.json")

    with pytest.raises(ModelMissing) as raised:
        require("small", tmp_path)
    assert str(raised.value) == (
        f"No Whisper model 'small' at {tmp_path / 'small'} (missing {missing}). "
        f"Run `npm run setup:py`, which fetches {pin.repo} at {pin.revision}; "
        "the image ships it."
    )


@pytest.mark.parametrize(
    ("pin_text", "found"),
    [
        (None, "no recorded pin"),
        ("Systran/faster-whisper-tiny 0000\n", "Systran/faster-whisper-tiny 0000"),
    ],
)
def test_a_model_from_another_pin_is_refused(
    tmp_path: Path, pin_text: str | None, found: str
) -> None:
    path = placed(tmp_path, "tiny", pin_text)

    with pytest.raises(ModelMissing) as raised:
        require("tiny", tmp_path)
    assert str(raised.value) == (
        f"The Whisper model at {path} is from {found}, "
        f"not {marker(MODELS['tiny']).strip()}. "
        "Run `npm run setup:py` to fetch the pinned one."
    )


def test_an_unpinned_name_is_refused() -> None:
    with pytest.raises(ModelMissing, match="pinned: tiny, small"):
        require("large-v3", Path("/nonexistent"))


def test_bytes_that_are_not_the_pinned_ones_are_refused(tmp_path: Path) -> None:
    source = tmp_path / "model.bin"
    source.write_bytes(b"not the model")

    with pytest.raises(ModelMismatch) as raised:
        models._download(source.as_uri(), tmp_path / "copy", "00" * 32)
    actual = hashlib.sha256(b"not the model").hexdigest()
    assert str(raised.value) == (
        f"{source.as_uri()} has SHA-256 {actual}, not {'00' * 32}."
    )


def test_fetch_places_the_pinned_files_and_then_reuses_them(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fetched: list[str] = []
    hashes: list[str] = []

    def download(url: str, target: Path, sha256: str) -> None:
        fetched.append(url)
        hashes.append(sha256)
        # Staged beside the model, so the rename never crosses a file system.
        assert target.is_relative_to(tmp_path)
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
    assert hashes == list(MODELS["tiny"].files.values())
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


def test_a_download_that_stalls_gives_up_after_a_minute(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    waits: list[float | None] = []

    def urlopen(url: str, timeout: float | None = None) -> None:
        waits.append(timeout)
        raise TimeoutError

    monkeypatch.setattr(urllib.request, "urlopen", urlopen)

    with pytest.raises(TimeoutError):
        models._download("https://example.test/f", tmp_path / "f", "")
    assert waits == [60]


def test_fetch_replaces_a_model_from_another_pin(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        models, "_download", lambda url, target, sha256: target.write_bytes(b"new")
    )
    # A directory that doesn't exist yet, nor does its parent.
    directory = tmp_path / "a" / "models"
    models.fetch("tiny", directory)
    old = directory / "tiny"
    (old / ".pin").write_text("another 0000\n")
    (old / "stale.bin").write_bytes(b"")

    models.fetch("tiny", directory)

    assert sorted(file.name for file in old.iterdir()) == sorted(
        [*MODELS["tiny"].files, ".pin"]
    )
    assert [entry.name for entry in directory.iterdir()] == ["tiny"]


def status(code: int) -> HTTPError:
    return HTTPError("https://example.test", code, "said so", Message(), None)


class Cut(io.BytesIO):
    """A body whose connection was lost with 9 bytes to come."""

    length = 9


class Host:
    """Answers each try with the next of `answers`; records tries and pauses."""

    def __init__(self) -> None:
        self.answers: list[Exception | io.BytesIO] = []
        self.tries: list[str] = []
        self.pauses: list[float] = []

    def urlopen(self, url: str, timeout: float) -> io.BytesIO:
        self.tries.append(url)
        answer = self.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer


@pytest.fixture
def host(monkeypatch: pytest.MonkeyPatch) -> Host:
    """The host of a `tiny` that is one file holding `{}`."""
    host = Host()
    monkeypatch.setattr(urllib.request, "urlopen", host.urlopen)
    monkeypatch.setattr("time.sleep", host.pauses.append)
    sha256 = hashlib.sha256(b"{}").hexdigest()
    monkeypatch.setitem(MODELS, "tiny", ModelPin("r", "v", {"config.json": sha256}))
    return host


URL = "https://huggingface.co/r/resolve/v/config.json"


@pytest.mark.parametrize(
    ("answer", "error"),
    [
        (status(500), "<HTTPError 500: 'said so'>"),
        (status(504), "<HTTPError 504: 'said so'>"),
        (status(429), "<HTTPError 429: 'said so'>"),
        (URLError("no route"), "URLError('no route')"),
        (TimeoutError("read"), "TimeoutError('read')"),
        (ConnectionResetError(), "ConnectionResetError()"),
        # Its bytes must not count toward the second try's checksum.
        (Cut(b"{"), "IncompleteRead(0 bytes read, 9 more expected)"),
    ],
)
def test_what_can_pass_later_is_tried_again(
    host: Host,
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
    answer: Exception | io.BytesIO,
    error: str,
) -> None:
    host.answers = [answer, io.BytesIO(b"{}")]

    path = models.fetch("tiny", tmp_path)

    assert (path / "config.json").read_bytes() == b"{}"
    assert host.tries == [URL, URL]
    assert host.pauses == [5]
    assert caplog.messages == [f"Try 1 of 4 for {URL} failed: {error}"]


def test_the_fourth_failure_is_raised_as_it_came_each_one_logged(
    host: Host, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    errors = [status(504), status(503), TimeoutError(), status(502)]
    host.answers = [*errors]

    with pytest.raises(HTTPError) as raised:
        models.fetch("tiny", tmp_path)

    assert raised.value is errors[-1]
    assert host.pauses == [5, 15, 45]
    assert caplog.messages == [
        f"Try {number} of 4 for {URL} failed: {error!r}"
        for number, error in enumerate(errors, 1)
    ]
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize(
    ("answer", "raises"),
    [
        (status(404), HTTPError),
        (status(499), HTTPError),
        (io.BytesIO(b"other"), ModelMismatch),
    ],
)
def test_a_404_or_other_bytes_fail_at_once(
    host: Host,
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
    answer: Exception | io.BytesIO,
    raises: type[Exception],
) -> None:
    host.answers = [answer]

    with pytest.raises(raises):
        models.fetch("tiny", tmp_path)

    assert len(host.tries) == 1
    assert host.pauses == []
    assert caplog.records == []


def _umask() -> int:
    import os

    current = os.umask(0)
    os.umask(current)
    return current
