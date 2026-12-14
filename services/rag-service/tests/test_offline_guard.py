"""The offline run's guard: an outside host is refused, loopback is not."""

import os
import socket

import pytest

from tests import offline_guard

pytestmark = pytest.mark.skipif(
    offline_guard.live_tests_enabled(),
    reason="a live run (RAG_LIVE_TESTS=1) does not install the guard",
)


def test_an_outside_lookup_is_refused_naming_the_host():
    with pytest.raises(offline_guard.OfflineViolation) as raised:
        socket.getaddrinfo("generativelanguage.googleapis.com", 443)

    assert raised.value.host == "generativelanguage.googleapis.com"


def test_an_outside_connect_is_refused_before_any_packet():
    with socket.socket() as client, pytest.raises(offline_guard.OfflineViolation):
        client.connect(("8.8.8.8", 53))


def test_loopback_still_connects():
    with socket.socket() as server:
        server.bind(("127.0.0.1", 0))
        server.listen()
        with socket.create_connection(server.getsockname(), timeout=2):
            pass


def test_the_live_model_key_is_empty():
    assert os.environ.get("GEMINI_API_KEY") == ""


def _own_env() -> dict[str, str]:
    """This process's environment without a mutation run's harness.

    Inside mutmut's copy, MUTANT_UNDER_TEST and MUTMUT_* make a child process
    load mutmut's config, which refuses to run from the copy.
    """
    return {
        k: v
        for k, v in os.environ.items()
        if k != "MUTANT_UNDER_TEST" and not k.startswith("MUTMUT_")
    }


def test_a_live_test_skips_without_the_flag_even_with_a_key(tmp_path):
    # A run of its own, as a developer's would be: a key present, no opt-in.
    import subprocess
    import sys

    env = {k: v for k, v in _own_env().items() if k != offline_guard.LIVE_FLAG}
    env["GEMINI_API_KEY"] = "a-real-looking-key"
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            "-q",
            "-rs",
            "-p",
            "no:cacheprovider",
            "tests/test_multimodal_e2e.py",
        ],
        env=env,
        capture_output=True,
        text=True,
        timeout=300,
    )

    assert result.returncode == 0, result.stdout + result.stderr
    assert "passed" not in result.stdout
    assert "needs RAG_LIVE_TESTS=1" in result.stdout


def test_importing_the_eval_harness_loads_no_env_file():
    # Only their command-line runs may read `.env`: a test imports them.
    import subprocess
    import sys

    probe = (
        "import dotenv\n"
        "calls = []\n"
        "dotenv.load_dotenv = lambda *a, **k: calls.append(a)\n"
        "import eval.followup_eval, eval.injection_eval, eval.run\n"
        "print(len(calls))\n"
    )
    result = subprocess.run(
        [sys.executable, "-c", probe],
        env=_own_env(),
        capture_output=True,
        text=True,
        timeout=120,
    )

    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "0"
