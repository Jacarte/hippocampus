"""Shared pytest fixtures for the server test suite."""
from __future__ import annotations

import os
import sys
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

#: Production rework table names. Tests never create or drop these.
PRODUCTION_REWORK_TABLES: tuple[str, str] = ("mem0_rework_runs", "mem0_rework_proposals")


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


@pytest.fixture(autouse=True)
def _admin_token_configured(monkeypatch: pytest.MonkeyPatch) -> None:
    """Set ``MEM0_ADMIN_TOKEN`` so the token-gated legacy routes (``/configure``,
    ``/reset``, ``DELETE /memories``) answer; tests that need it unset delete it.
    """
    monkeypatch.setenv("MEM0_ADMIN_TOKEN", "test-admin-token")


@pytest.fixture
def rework_table_names(monkeypatch: pytest.MonkeyPatch) -> Iterator[tuple[str, str]]:
    """Unique rework runs and proposals tables for one test, dropped afterwards.

    The module constants are pointed at the new names, so the production tables
    (``mem0_rework_runs``, ``mem0_rework_proposals``) are never read, written or dropped
    by a test, even when ``MEM0_TEST_PG_DSN`` points at a database that holds real data.
    """
    dsn = os.environ.get("MEM0_TEST_PG_DSN")
    if not dsn:
        pytest.skip("set MEM0_TEST_PG_DSN to a throwaway pgvector database")
    from services import pg_conn, rework_service

    suffix = uuid.uuid4().hex[:10]
    runs = f"rework_test_runs_{suffix}"
    proposals = f"rework_test_proposals_{suffix}"
    if {runs, proposals} & set(PRODUCTION_REWORK_TABLES):
        raise RuntimeError("refusing to test against the production rework tables")
    monkeypatch.setattr(rework_service, "RUNS_TABLE", runs)
    monkeypatch.setattr(rework_service, "PROPOSALS_TABLE", proposals)
    try:
        yield runs, proposals
    finally:
        with pg_conn.transaction() as conn, conn.cursor() as cur:
            cur.execute(f"DROP TABLE IF EXISTS {proposals}")
            cur.execute(f"DROP TABLE IF EXISTS {runs}")
