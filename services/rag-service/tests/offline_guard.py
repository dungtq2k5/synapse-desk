"""The test run's network guard: no test leaves the machine unless asked to.

On in every run. Every name lookup and connection outside loopback raises
`OfflineViolation` naming the host, so a test that reaches a provider fails
rather than calling it. A run with `RAG_LIVE_TESTS=1` lets the live model's
host through (`LIVE_HOSTS`) and nothing else; a connect is allowed only to an
address a lookup of that host returned. The local stack (Postgres, Qdrant,
Redis, the fake peers) is all loopback, so the suite itself is unaffected.

Example: ``RAG_LIVE_TESTS=1 .venv/bin/pytest -q tests/test_multimodal_e2e.py``
"""

from __future__ import annotations

import ipaddress
import socket
from collections.abc import Callable, Iterable

LIVE_FLAG = "RAG_LIVE_TESTS"

#: The live model's hosts: the Gemini Developer API, which both live clients
#: (`generation/gemini.py`, `embeddings.py`) reach with an API key.
LIVE_HOSTS = frozenset({"generativelanguage.googleapis.com"})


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


def guards(
    allowed: Iterable[str],
    real_getaddrinfo: Callable,
    real_connect: Callable,
    real_connect_ex: Callable,
) -> tuple[Callable, Callable, Callable]:
    """The guarded `getaddrinfo`, `connect` and `connect_ex` over real ones.

    A lookup of an `allowed` host goes through and records the addresses it
    returned; a connect goes through only to loopback or a recorded address.
    """
    allowed_names = {name.lower() for name in allowed}
    resolved: set[str] = set()

    def getaddrinfo(host, *args, **kwargs):
        if is_local(host):
            return real_getaddrinfo(host, *args, **kwargs)
        name = host.decode() if isinstance(host, bytes) else host
        if not isinstance(name, str) or name.lower() not in allowed_names:
            raise OfflineViolation(host)
        answers = real_getaddrinfo(host, *args, **kwargs)
        resolved.update(str(answer[4][0]) for answer in answers)
        return answers

    def _checked(address):
        # A Unix socket's address is a path; an IP socket's is (host, port, ...).
        if (
            isinstance(address, tuple)
            and not is_local(address[0])
            and str(address[0]) not in resolved
        ):
            raise OfflineViolation(address[0])

    def connect(self, address):
        _checked(address)
        return real_connect(self, address)

    def connect_ex(self, address):
        _checked(address)
        return real_connect_ex(self, address)

    return getaddrinfo, connect, connect_ex


#: The hosts the installed guard lets through; None until `install` runs.
installed_allowance: frozenset[str] | None = None


def install(allowed: Iterable[str] = ()) -> None:
    """Wraps lookups and connects so that only local and `allowed` hosts get through."""
    global installed_allowance
    installed_allowance = frozenset(allowed)
    getaddrinfo, connect, connect_ex = guards(
        installed_allowance,
        socket.getaddrinfo,
        socket.socket.connect,
        socket.socket.connect_ex,
    )
    socket.getaddrinfo = getaddrinfo
    socket.socket.connect = connect
    socket.socket.connect_ex = connect_ex
