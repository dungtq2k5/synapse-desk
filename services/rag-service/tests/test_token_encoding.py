"""The `cl100k_base` encoding, pinned: counted as ingestion-service counts, only
from the pinned file, and refused when it is missing or not the pinned bytes."""

from __future__ import annotations

import hashlib
import io
import json
from pathlib import Path

import pytest

from rag_service import token_encoding
from rag_service.token_encoding import (
    ENCODING_FILE,
    ENCODING_SHA256,
    TokenEncodingMissing,
    count_tokens,
    fetch,
    load,
    require,
    store,
)

#: The texts ingestion-service's chunker counts in
#: `token-count-agreement.spec.ts`, with its counts.
ROWS = json.loads(
    (Path(__file__).parents[3] / "test/fixtures/tokens/cl100k.json").read_text()
)


@pytest.mark.parametrize("row", ROWS, ids=[json.dumps(row["text"]) for row in ROWS])
def test_a_text_counts_as_the_chunker_counts_it(row):
    assert len(load().encode_ordinary(row["text"])) == row["tokens"]


def test_a_charge_is_never_zero():
    assert count_tokens("") == 1


def test_a_special_token_in_a_question_is_counted_as_text():
    assert count_tokens("<|endoftext|>") > 1


def test_a_missing_file_refuses_naming_its_path_and_the_fix(tmp_path):
    with pytest.raises(TokenEncodingMissing) as raised:
        require(tmp_path)

    assert str(tmp_path / ENCODING_FILE) in str(raised.value)
    assert "npm run setup:py" in str(raised.value)


def test_a_file_that_is_not_the_pinned_one_refuses_naming_both_sums(tmp_path):
    (tmp_path / ENCODING_FILE).write_bytes(b"other")

    with pytest.raises(TokenEncodingMissing) as raised:
        load(tmp_path)

    assert hashlib.sha256(b"other").hexdigest() in str(raised.value)
    assert ENCODING_SHA256 in str(raised.value)


def test_a_download_that_is_not_the_pinned_one_writes_nothing(tmp_path):
    with pytest.raises(TokenEncodingMissing):
        store(b"other", tmp_path)

    assert list(tmp_path.iterdir()) == []


def test_the_pinned_bytes_are_stored_readable_by_the_image_s_user(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(
        token_encoding, "ENCODING_SHA256", hashlib.sha256(b"ranks").hexdigest()
    )

    path = store(b"ranks", tmp_path)

    assert path == tmp_path / ENCODING_FILE
    assert path.read_bytes() == b"ranks"
    assert path.stat().st_mode & 0o777 == 0o644
    assert [p.name for p in tmp_path.iterdir()] == [ENCODING_FILE]


def test_a_file_already_there_is_not_fetched(tmp_path, monkeypatch):
    monkeypatch.setattr(
        token_encoding, "ENCODING_SHA256", hashlib.sha256(b"ranks").hexdigest()
    )
    (tmp_path / ENCODING_FILE).write_bytes(b"ranks")

    def refuse(*_args, **_kwargs):
        raise AssertionError("fetched a file that was already there")

    monkeypatch.setattr("urllib.request.urlopen", refuse)

    assert fetch(tmp_path) == tmp_path / ENCODING_FILE


def test_a_missing_file_is_downloaded_once_and_other_bytes_not_again(
    tmp_path, monkeypatch
):
    fetched: list[str] = []

    def urlopen(url, timeout):
        fetched.append(url)
        return io.BytesIO(b"ranks")

    monkeypatch.setattr("urllib.request.urlopen", urlopen)

    with pytest.raises(TokenEncodingMissing):
        fetch(tmp_path)
    assert fetched == [token_encoding.ENCODING_URL]

    monkeypatch.setattr(
        token_encoding, "ENCODING_SHA256", hashlib.sha256(b"ranks").hexdigest()
    )
    assert fetch(tmp_path).read_bytes() == b"ranks"
