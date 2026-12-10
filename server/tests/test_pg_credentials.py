"""No literal PostgreSQL password may appear in ``server/services``.

The password comes from ``POSTGRES_PASSWORD`` only (compose sets it for ``mem0-server``).
A literal default once leaked into source and was flagged by GitGuardian, so this test
fails on the patterns that carried one: an env default, a keyword argument, or a DSN.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

SERVICES_DIR = Path(__file__).resolve().parents[1] / "services"

_LITERAL_PASSWORD_PATTERNS: dict[str, re.Pattern[str]] = {
    "env default": re.compile(r"POSTGRES_PASSWORD[\"']\s*,\s*[\"']"),
    "keyword argument": re.compile(r"password\s*[=:]\s*[\"'][^\"']+[\"']", re.IGNORECASE),
    "DSN with credentials": re.compile(r"postgres(?:ql)?://[^/\s:@\"']+:[^/\s@\"']+@"),
}


@pytest.mark.parametrize("source", sorted(SERVICES_DIR.glob("*.py")), ids=lambda path: path.name)
def test_services_hold_no_literal_postgres_password(source: Path) -> None:
    text = source.read_text(encoding="utf-8")
    hits = [
        f"{source.name}:{text.count(chr(10), 0, match.start()) + 1} ({label})"
        for label, pattern in _LITERAL_PASSWORD_PATTERNS.items()
        for match in pattern.finditer(text)
    ]
    assert hits == []


def test_patterns_catch_the_removed_literal_defaults() -> None:
    # Built from parts so this test file does not itself contain a literal credential.
    word = "post" + "gres"
    samples = [
        f'os.environ.get("POSTGRES_PASSWORD", "{word}")',
        f'password="{word}"',
        f"postgresql://{word}:{word}@db:5432/{word}",
    ]
    for sample in samples:
        assert any(pattern.search(sample) for pattern in _LITERAL_PASSWORD_PATTERNS.values()), sample
