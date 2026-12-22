"""`GetVersion` answers from the environment the image build sets."""

from __future__ import annotations

import grpc
import pytest

from speech_service.generated.synapsedesk.ops import ops_pb2, ops_pb2_grpc
from speech_service.server import OpsServicer


async def test_the_version_is_the_images(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("APP_VERSION", "2.0.0")
    monkeypatch.setenv("BUILD_SHA", "abc123")
    monkeypatch.setenv("BUILD_TIME", "2026-12-22T00:00:00Z")
    server = grpc.aio.server()
    ops_pb2_grpc.add_OpsServiceServicer_to_server(OpsServicer(), server)
    port = server.add_insecure_port("127.0.0.1:0")
    await server.start()
    try:
        async with grpc.aio.insecure_channel(f"127.0.0.1:{port}") as channel:
            reply = await ops_pb2_grpc.OpsServiceStub(channel).GetVersion(
                ops_pb2.VersionRequest()
            )
    finally:
        await server.stop(None)

    assert (reply.version, reply.sha, reply.built_at) == (
        "2.0.0",
        "abc123",
        "2026-12-22T00:00:00Z",
    )
