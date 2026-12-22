"""Every variable `speech_service/` reads is in `.env.example`, and nothing else is.

The scan runs from the code toward the registry, as the TypeScript services'
guard does.
"""

from __future__ import annotations

import re
from pathlib import Path

SERVICE_ROOT = Path(__file__).resolve().parents[1]
SOURCE_ROOT = SERVICE_ROOT / "speech_service"
ENV_EXAMPLE = SERVICE_ROOT / ".env.example"

READ_PATTERNS = (
    re.compile(r'os\.environ\[\s*"([A-Z][A-Z0-9_]*)"\s*\]'),
    re.compile(r'os\.environ\.get\(\s*"([A-Z][A-Z0-9_]*)"'),
    re.compile(r'os\.getenv\(\s*"([A-Z][A-Z0-9_]*)"'),
)

#: What the service reads today; fewer means a read pattern stopped matching.
FLOOR = 8


def declared_variables() -> set[str]:
    return {
        name
        for path in sorted(SOURCE_ROOT.rglob("*.py"))
        if "generated" not in path.parts
        for pattern in READ_PATTERNS
        for name in pattern.findall(path.read_text())
    }


def documented_variables() -> set[str]:
    """Active and commented-out `KEY =` lines."""
    return {
        match.group(1)
        for line in ENV_EXAMPLE.read_text().splitlines()
        if (match := re.match(r"#?\s*([A-Z][A-Z0-9_]*)\s*=", line.strip()))
    }


def test_the_floor_holds() -> None:
    assert len(declared_variables()) >= FLOOR


def test_every_declared_variable_is_documented() -> None:
    missing = sorted(declared_variables() - documented_variables())

    assert missing == [], (
        f"read by speech_service/, absent from .env.example: {missing}"
    )


def test_everything_documented_is_declared() -> None:
    phantom = sorted(documented_variables() - declared_variables())

    assert phantom == [], f"documented but read by nothing: {phantom}"
