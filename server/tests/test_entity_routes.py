"""Offline contract for ``GET /admin/memories/{id}/entities`` and ``GET /admin/entities/coverage``.

The PostgreSQL transaction is replaced by a scripted cursor, so no database is needed and
nothing is written. A missing entity table reads as no entities.
"""

from __future__ import annotations

import sys
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pytest import MonkeyPatch

from routes_entities import build_entities_router
from services import entity_service


class _Cursor:
    def __init__(self, script: dict[str, Any]) -> None:
        self.script = script
        self.executed: list[str] = []
        self._result: Any = None

    def execute(self, sql: str, params: tuple[Any, ...] = ()) -> None:
        self.executed.append(sql)
        for key, value in self.script.items():
            if key in sql:
                self._result = value
                return
        raise AssertionError(f"unscripted SQL: {sql}")

    def fetchone(self) -> Any:
        return self._result[0] if isinstance(self._result, list) else self._result

    def fetchall(self) -> Any:
        return self._result

    def __enter__(self) -> "_Cursor":
        return self

    def __exit__(self, *exc: object) -> None:
        return None


def _patch_pg(monkeypatch: MonkeyPatch, script: dict[str, Any]) -> _Cursor:
    cursor = _Cursor(script)

    class _Conn:
        def cursor(self) -> _Cursor:
            return cursor

    @contextmanager
    def fake_transaction() -> Iterator[_Conn]:
        yield _Conn()

    monkeypatch.setattr(entity_service, "transaction", fake_transaction)
    monkeypatch.setenv("POSTGRES_COLLECTION", "mem0_memories")
    return cursor


def _client() -> TestClient:
    app = FastAPI()
    app.include_router(build_entities_router())
    return TestClient(app)


def test_memory_entities_merge_rows_and_cap_shared_ids(monkeypatch: MonkeyPatch) -> None:
    shared = [f"other-{n:02d}" for n in range(12)]
    _patch_pg(monkeypatch, {
        "to_regclass": [(True,)],
        "payload->'linked_memory_ids' @>": [
            ("TrustlyDev", "COMPOUND", ["m1", "other-00"]),
            ("TrustlyDev", "COMPOUND", ["m1", *shared[1:]]),
            ("promote stg", None, ["m1"]),
            ("  ", "COMPOUND", ["m1"]),
        ],
    })
    response = _client().get("/admin/memories/m1/entities")
    assert response.status_code == 200
    body = response.json()
    assert body["memory_id"] == "m1"
    by_name = {entity["name"]: entity for entity in body["entities"]}
    assert set(by_name) == {"TrustlyDev", "promote stg"}
    trustly = by_name["TrustlyDev"]
    assert trustly["type"] == "COMPOUND"
    assert trustly["shared_memory_total"] == 12
    assert trustly["shared_memory_ids"] == shared[:10]
    assert "m1" not in trustly["shared_memory_ids"]
    assert by_name["promote stg"]["type"] is None


def test_memory_entities_empty_when_table_is_missing(monkeypatch: MonkeyPatch) -> None:
    _patch_pg(monkeypatch, {"to_regclass": [(False,)]})
    response = _client().get("/admin/memories/m1/entities")
    assert response.status_code == 200
    assert response.json() == {"memory_id": "m1", "entities": []}


def test_memory_entities_needs_no_admin_token(monkeypatch: MonkeyPatch) -> None:
    monkeypatch.delenv("MEM0_ADMIN_TOKEN", raising=False)
    _patch_pg(monkeypatch, {"to_regclass": [(False,)]})
    assert _client().get("/admin/memories/m1/entities").status_code == 200


def test_memory_entities_database_error_is_500_without_memory_text(monkeypatch: MonkeyPatch) -> None:
    def broken() -> Iterator[None]:
        raise RuntimeError("connection refused")
        yield  # pragma: no cover

    monkeypatch.setattr(entity_service, "transaction", contextmanager(broken))
    response = _client().get("/admin/memories/m1/entities")
    assert response.status_code == 500


def test_coverage_counts_memories_with_entity_rows(monkeypatch: MonkeyPatch) -> None:
    _patch_pg(monkeypatch, {
        "WHERE EXISTS": [(40,)],
        "to_regclass": [(True,)],
        "SELECT count(*) FROM mem0_memories": [(4200,)],
    })
    response = _client().get("/admin/entities/coverage")
    assert response.status_code == 200
    assert response.json() == {"memories_total": 4200, "memories_with_entities": 40}


def test_coverage_reports_zero_when_entity_table_is_missing(monkeypatch: MonkeyPatch) -> None:
    _patch_pg(monkeypatch, {
        "to_regclass": [(False,)],
        "SELECT count(*) FROM mem0_memories": [(7,)],
    })
    response = _client().get("/admin/entities/coverage")
    assert response.json() == {"memories_total": 7, "memories_with_entities": 0}


def test_entity_table_follows_collection_name(monkeypatch: MonkeyPatch) -> None:
    monkeypatch.setenv("POSTGRES_COLLECTION", "custom_mem")
    assert entity_service.entity_table() == "custom_mem_entities"
