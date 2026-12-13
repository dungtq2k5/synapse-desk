"""The ledger client against a faked stub: what each write asks ingestion for."""

from __future__ import annotations

from datetime import UTC, datetime
from types import SimpleNamespace

from rag_service.ledger.client import GenerationEntry, LedgerClient


class _Stub:
    def __init__(self) -> None:
        self.requests: list = []

    async def RecordGeneration(self, request, **_options):
        self.requests.append(request)
        return SimpleNamespace(generation_id=request.generation_id)


def _client() -> tuple[LedgerClient, _Stub]:
    client = LedgerClient.__new__(LedgerClient)
    client._stub = stub = _Stub()  # type: ignore[bad-assignment]
    client._pending = set()
    return client, stub


def test_each_entry_mints_its_own_id_and_time():
    first = GenerationEntry("org-1", "CHAT_ANSWER", "a-model")
    second = GenerationEntry("org-1", "CHAT_ANSWER", "a-model")

    assert first.generation_id != second.generation_id
    assert len(first.generation_id) == 36
    assert first.occurred_at.tzinfo is UTC


async def test_the_request_carries_the_entry_s_id_and_time():
    client, stub = _client()
    occurred = datetime(2026, 11, 30, 23, 59, 59, 250_000, tzinfo=UTC)
    entry = GenerationEntry("org-1", "DRAFT", "a-model", occurred_at=occurred)

    answered = await client.record(entry)

    [request] = stub.requests
    assert request.generation_id == entry.generation_id
    assert request.occurred_at.ToDatetime(tzinfo=UTC) == occurred
    assert answered == entry.generation_id
