"""Fetches a pinned file over HTTP, trying again when the host has a bad minute.

Standard library only: the image's build runs its callers before any dependency
is installed.
"""

from __future__ import annotations

import logging
import time
import urllib.request
from http.client import IncompleteRead
from urllib.error import HTTPError, URLError

logger = logging.getLogger(__name__)

#: Seconds before the second, third and fourth try.
PAUSES = (5, 15, 45)


def can_pass_later(error: Exception) -> bool:
    """Whether the same request may succeed on another try.

    @example can_pass_later(HTTPError(url, 504, ...)) # True; a 404 is False
    """
    if isinstance(error, HTTPError):
        return error.code == 429 or error.code >= 500
    return isinstance(error, URLError | TimeoutError | ConnectionError | IncompleteRead)


def download(url: str) -> bytes:
    """The body at `url`, in up to four tries.

    Tries again after a 5xx, a 429, a timeout or a lost connection, logging each;
    any other error, and the last try's, is raised as it came.
    """
    number = 0
    while True:
        number += 1
        try:
            return _read(url)
        except Exception as error:
            if not can_pass_later(error):
                raise
            logger.warning(
                "Try %d of %d for %s failed: %r", number, len(PAUSES) + 1, url, error
            )
            if number > len(PAUSES):
                raise
        time.sleep(PAUSES[number - 1])


def _read(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=120) as response:
        return response.read()
