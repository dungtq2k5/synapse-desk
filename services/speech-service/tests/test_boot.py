"""The real process: what it serves once it is up, and how it stops."""

from __future__ import annotations

import os
import signal
import socket
import subprocess
import sys
import threading
import time
from collections.abc import Iterator
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import contextmanager
from typing import Any

import grpc
import numpy as np
import pytest
from grpc_health.v1 import health_pb2, health_pb2_grpc

from speech_service.audio import SAMPLE_RATE, decode
from speech_service.generated.synapsedesk.ops import ops_pb2, ops_pb2_grpc
from speech_service.generated.synapsedesk.speech import speech_pb2, speech_pb2_grpc
from tests.conftest import SERVICE_ROOT, clip, wav

SERVING = health_pb2.HealthCheckResponse.SERVING
NOT_SERVING = health_pb2.HealthCheckResponse.NOT_SERVING


#: A minute of speech, so a fast machine is still busy when the signal comes.
MINUTE = wav(np.tile(decode(clip("en15.webm")), 4)[: 60 * SAMPLE_RATE])


class Service:
    def __init__(self, process: subprocess.Popen[str], port: int) -> None:
        self.process = process
        self.port = port
        self.log: list[str] = []
        self._reader = threading.Thread(target=self._read, daemon=True)
        self._reader.start()
        self.channel = grpc.insecure_channel(f"127.0.0.1:{port}")
        # The health stubs' client class declares no methods.
        self.probe: Any = health_pb2_grpc.HealthStub(self.channel)
        self._calls = ThreadPoolExecutor(8)

    def _read(self) -> None:
        assert self.process.stderr is not None
        self.log.extend(iter(self.process.stderr.readline, ""))

    def health(self, service: str) -> int:
        return self.probe.Check(health_pb2.HealthCheckRequest(service=service)).status

    def transcribe(self) -> Future[speech_pb2.TranscribeResponse]:
        stub = speech_pb2_grpc.SpeechServiceStub(self.channel)
        request = speech_pb2.TranscribeRequest(audio=MINUTE, content_type="audio/wav")
        return self._calls.submit(stub.Transcribe, request, timeout=60)

    def waits_for(self, text: str) -> None:
        deadline = time.monotonic() + 20
        while not any(text in line for line in self.log):
            assert time.monotonic() < deadline, "".join(self.log)
            time.sleep(0.02)


@contextmanager
def started(*command: str) -> Iterator[Service]:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    process = subprocess.Popen(
        [sys.executable, *command],
        cwd=SERVICE_ROOT,
        env={**os.environ, "GRPC_HOST": "127.0.0.1", "GRPC_PORT": str(port)},
        stderr=subprocess.PIPE,
        text=True,
    )
    running = Service(process, port)
    try:
        grpc.channel_ready_future(running.channel).result(30)
        yield running
    finally:
        running.channel.close()
        process.kill()
        process.wait()


@pytest.fixture
def service() -> Iterator[Service]:
    with started("-m", "speech_service.bootstrap") as running:
        yield running


def test_once_up_it_is_ready_transcribes_and_names_its_version(
    service: Service,
) -> None:
    assert service.health("") == SERVING
    assert service.health("readiness") == SERVING
    assert "victory" in service.transcribe().result().text.lower()
    version = ops_pb2_grpc.OpsServiceStub(service.channel).GetVersion(
        ops_pb2.VersionRequest()
    )
    assert version.version == os.environ.get("APP_VERSION", "")
    service.waits_for(f"listening on 127.0.0.1:{service.port} (Whisper tiny, ")


def test_it_listens_where_it_is_told_and_caps_a_message_at_2_mb(
    service: Service,
) -> None:
    # The whole of 127/8 is this machine: bound to every address, it would answer.
    with pytest.raises(ConnectionRefusedError):
        socket.create_connection(("127.0.0.2", service.port), timeout=2)

    with pytest.raises(grpc.RpcError) as refused:
        speech_pb2_grpc.SpeechServiceStub(service.channel).Transcribe(
            speech_pb2.TranscribeRequest(audio=bytes(2 * 1024 * 1024)), timeout=5
        )
    assert refused.value.code() == grpc.StatusCode.RESOURCE_EXHAUSTED


@pytest.mark.parametrize("sent", [signal.SIGTERM, signal.SIGINT])
def test_a_stop_finishes_what_was_admitted_refuses_the_rest_and_exits_0(
    service: Service, sent: signal.Signals
) -> None:
    watch = service.probe.Watch(health_pb2.HealthCheckRequest(service="readiness"))
    assert next(watch).status == SERVING
    admitted = [service.transcribe() for _ in range(3)]
    time.sleep(0.5)
    assert not any(call.done() for call in admitted)

    service.process.send_signal(sent)

    assert next(watch).status == NOT_SERVING
    watch.cancel()
    service.waits_for("Stopping")
    late = grpc.insecure_channel(f"127.0.0.1:{service.port}")
    # It says it is stopping a few ms before the port closes. A call in between
    # is told the queue is full, or canceled by gRPC as the server goes.
    closing = {grpc.StatusCode.RESOURCE_EXHAUSTED, grpc.StatusCode.CANCELLED}
    refusal = None
    while refusal is None or refusal in closing:
        with pytest.raises(grpc.RpcError) as refused:
            speech_pb2_grpc.SpeechServiceStub(late).Transcribe(
                speech_pb2.TranscribeRequest(audio=b"x"), timeout=5
            )
        refusal = refused.value.code()
    assert refusal == grpc.StatusCode.UNAVAILABLE
    # Refused by the stop, not because the process had already gone.
    assert not admitted[-1].done()
    for call in admitted:
        assert "victory" in call.result().text.lower()
    assert service.process.wait(10) == 0


def test_a_second_signal_ends_it_at_once(service: Service) -> None:
    calls = [service.transcribe() for _ in range(3)]
    time.sleep(0.5)

    service.process.send_signal(signal.SIGTERM)
    service.waits_for("Stopping")
    service.process.send_signal(signal.SIGTERM)

    assert service.process.wait(2) == 128 + signal.SIGTERM
    assert any(call.exception() for call in calls)


def test_past_the_grace_it_ends_with_1_though_a_recording_still_runs() -> None:
    with started(
        "-c",
        "import asyncio; from speech_service import bootstrap;"
        "bootstrap.SHUTDOWN_GRACE_SECONDS = 0.2; asyncio.run(bootstrap.serve())",
    ) as service:
        calls = [service.transcribe() for _ in range(2)]
        time.sleep(0.5)

        service.process.send_signal(signal.SIGTERM)

        assert service.process.wait(5) == 1
        assert all(call.exception() is not None for call in calls)
        service.waits_for("Cut off 2 recordings after 0.2 s")
