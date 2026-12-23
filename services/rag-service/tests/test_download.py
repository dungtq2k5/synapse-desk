"""A pinned file's download: tried again only after what can pass on another try."""

from __future__ import annotations

import io
from email.message import Message
from http.client import IncompleteRead
from types import SimpleNamespace
from urllib.error import HTTPError, URLError

import pytest

from rag_service.download import download

URL = "https://files.example.test/model.zip"


def status(code: int) -> HTTPError:
    return HTTPError(URL, code, "said so", Message(), None)


@pytest.fixture
def host(monkeypatch):
    """Answers each try with the next of `answers`; records tries and pauses."""

    host = SimpleNamespace(answers=[], tries=[], pauses=[])

    def urlopen(url, timeout):
        host.tries.append((url, timeout))
        answer = host.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return io.BytesIO(answer)

    monkeypatch.setattr("urllib.request.urlopen", urlopen)
    monkeypatch.setattr("time.sleep", host.pauses.append)
    return host


@pytest.mark.parametrize(
    "error",
    [
        status(500),
        status(504),
        status(429),
        URLError("no route"),
        TimeoutError("read"),
        ConnectionResetError(),
        IncompleteRead(b"", 9),
    ],
    ids=repr,
)
def test_what_can_pass_later_is_tried_again(host, caplog, error):
    host.answers = [error, b"model"]

    assert download(URL) == b"model"
    assert host.tries == [(URL, 120)] * 2
    assert host.pauses == [5]
    assert caplog.messages == [f"Try 1 of 4 for {URL} failed: {error!r}"]


def test_the_fourth_failure_is_raised_as_it_came_each_one_logged(host, caplog):
    errors = [status(504), status(503), TimeoutError(), status(502)]
    host.answers = [*errors]

    with pytest.raises(HTTPError) as raised:
        download(URL)

    assert raised.value is errors[-1]
    assert host.pauses == [5, 15, 45]
    assert caplog.messages == [
        f"Try {number} of 4 for {URL} failed: {error!r}"
        for number, error in enumerate(errors, 1)
    ]


@pytest.mark.parametrize(
    "error", [status(404), status(403), status(499), ValueError("url")], ids=repr
)
def test_what_cannot_pass_later_fails_at_once(host, caplog, error):
    host.answers = [error]

    with pytest.raises(type(error)) as raised:
        download(URL)

    assert raised.value is error
    assert host.pauses == []
    assert caplog.records == []
