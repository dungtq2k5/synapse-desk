"""The AI-spend outbox's dead entries, for an operator.

An entry lands there when the ledger refuses it outright (an unknown status,
another tenant's id): no retry can record it, so it waits for someone to fix
the cause and send it again. With the service's environment loaded:

    python -m rag_service.ledger.replay list
    python -m rag_service.ledger.replay replay <generation-id>

`list` prints one entry per line, as stored (the entry, its cycle and its
attempts); `replay` puts one back in the outbox, due now, for the drainer to
send. Only Redis is touched, so `REDIS_URL` (and `REDIS_DB`, when it isn't 0)
is all it needs, and the service itself need not be running.
"""

from __future__ import annotations

import asyncio
import os
import sys

import redis.asyncio as redis

from rag_service.ledger.client import dead_entries, replay_dead

USAGE = (
    "usage: python -m rag_service.ledger.replay list\n"
    "       python -m rag_service.ledger.replay replay <generation-id>"
)


async def run(argv: list[str], redis_client) -> tuple[int, str]:
    """The command's exit code and what it prints."""
    if argv == ["list"]:
        dead = await dead_entries(redis_client)
        if not dead:
            return 0, "No dead entries."
        return 0, "\n".join(f"{key} {value}" for key, value in sorted(dead.items()))
    if len(argv) == 2 and argv[0] == "replay":
        if await replay_dead(redis_client, argv[1]):
            return 0, f"Replayed {argv[1]}: back in the outbox, due now."
        return 1, f"No dead entry {argv[1]}."
    return 2, USAGE


async def _main() -> int:
    url = os.environ.get("REDIS_URL")
    if not url:
        raise SystemExit("REDIS_URL is not set; load the service's environment first.")
    connection = redis.from_url(
        url, db=int(os.environ.get("REDIS_DB", "0")), decode_responses=True
    )
    try:
        code, output = await run(sys.argv[1:], connection)
    finally:
        await connection.aclose()
    print(output, file=sys.stderr if code else sys.stdout)
    return code


if __name__ == "__main__":  # pragma: no cover
    sys.exit(asyncio.run(_main()))
