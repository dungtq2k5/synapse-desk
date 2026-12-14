"""The test run's network guard: no test leaves the machine unless asked to.

On in every run unless `RAG_LIVE_TESTS=1` opts in to the live-model tests.
Every name lookup and connection outside loopback raises `OfflineViolation`
naming the host, so a test that reaches a provider fails rather than calling
it. The local stack (Postgres, Qdrant, Redis, the fake peers) is all loopback,
so the suite itself is unaffected.

Example: ``RAG_LIVE_TESTS=1 .venv/bin/pytest -q tests/test_multimodal_e2e.py``
"""

from __future__ import annotations

import ipaddress
import socket

LIVE_FLAG = "RAG_LIVE_TESTS"


def live_tests_enabled() -> bool:
    """Whether this run opted in to tests that call a real model."""
    import os

    return os.environ.get(LIVE_FLAG) == "1"


_LOCAL_NAMES = {"localhost", "", None}


class OfflineViolation(RuntimeError):
    """A test tried to reach a host outside this machine."""

    def __init__(self, host: object) -> None:
        super().__init__(f"Offline test run: refused a connection to {host!r}")
        self.host = host


def is_local(host: object) -> bool:
    """Loopback, the unspecified address, or the local name; nothing else."""
    if isinstance(host, bytes):
        host = host.decode()
    if host in _LOCAL_NAMES:
        return True
    try:
        address = ipaddress.ip_address(str(host))
    except ValueError:
        return False
    return address.is_loopback or address.is_unspecified


def install() -> None:
    """Wraps lookups and connects so that only local hosts get through."""
    real_getaddrinfo = socket.getaddrinfo
    real_connect = socket.socket.connect
    real_connect_ex = socket.socket.connect_ex

    def getaddrinfo(host, *args, **kwargs):
        if not is_local(host):
            raise OfflineViolation(host)
        return real_getaddrinfo(host, *args, **kwargs)

    def _checked(address):
        # A Unix socket's address is a path; an IP socket's is (host, port, ...).
        if isinstance(address, tuple) and not is_local(address[0]):
            raise OfflineViolation(address[0])

    def connect(self, address):
        _checked(address)
        return real_connect(self, address)

    def connect_ex(self, address):
        _checked(address)
        return real_connect_ex(self, address)

    socket.getaddrinfo = getaddrinfo
    socket.socket.connect = connect
    socket.socket.connect_ex = connect_ex
