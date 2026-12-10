"""Shared pytest fixtures for the server test suite."""
from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


def _refuse_postgres(sql: str, params: tuple[Any, ...]) -> list[tuple[Any, ...]]:
    raise ConnectionError("tests must not reach PostgreSQL; inject an in-memory alias store")


@pytest.fixture(autouse=True)
def _no_real_project_alias_postgres(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep default ``AdminService`` instances off the real project-alias table.

    A PostgreSQL server may be listening on localhost in developer machines;
    tests that need aliases inject :class:`InMemoryProjectAliasStore`.
    """
    from services import project_names

    monkeypatch.setattr(project_names, "_execute_postgres", _refuse_postgres)
