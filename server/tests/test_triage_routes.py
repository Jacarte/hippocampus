"""HTTP contract for ``POST /admin/memories/{id}/triage``.

Body validation needs no database. The other tests need ``MEM0_TEST_PG_DSN`` (a throwaway
pgvector database) and skip without it. The route takes no admin token and must not write.
"""

from __future__ import annotations

import importlib
import json
import os
import uuid
from collections.abc import Iterator
from typing import Any

import pytest
from fastapi.testclient import TestClient
from pytest import MonkeyPatch

from services import pg_conn
from services.triage_service import CALLS_PER_MINUTE

DIMS = 1024
PROJECT_HASH = "abcdef012345"

requires_pg = pytest.mark.skipif(
    not os.environ.get("MEM0_TEST_PG_DSN"),
    reason="set MEM0_TEST_PG_DSN to a throwaway pgvector database",
)


class _FakeLLM:
    def __init__(self, reply: Any = '{"action":"delete","confidence":0.7,"reason":"duplicate"}',
                 *, error: Exception | None = None) -> None:
        self.reply = reply
        self.error = error
        self.calls = 0

    def generate_response(self, messages: list[dict[str, str]]) -> Any:
        self.calls += 1
        if self.error is not None:
            raise self.error
        return self.reply


class _FakeMemory:
    def __init__(self, llm: _FakeLLM) -> None:
        self.llm = llm


@pytest.fixture
def pg_routes_table(monkeypatch: MonkeyPatch) -> Iterator[str]:
    dsn = os.environ.get("MEM0_TEST_PG_DSN")
    if not dsn:
        pytest.skip("set MEM0_TEST_PG_DSN to a throwaway pgvector database")
    name = f"triage_routes_{uuid.uuid4().hex[:10]}"
    monkeypatch.setenv("POSTGRES_COLLECTION", name)
    with pg_conn.transaction() as conn, conn.cursor() as cur:
        cur.execute("CREATE EXTENSION IF NOT EXISTS vector")
        cur.execute(f"CREATE TABLE {name} (id uuid primary key, vector vector({DIMS}), payload jsonb)")
    try:
        yield name
    finally:
        with pg_conn.transaction() as conn, conn.cursor() as cur:
            cur.execute(f"DROP TABLE IF EXISTS {name}")


def _app(monkeypatch: MonkeyPatch, llm: _FakeLLM) -> TestClient:
    monkeypatch.delenv("MEM0_ADMIN_TOKEN", raising=False)
    server = importlib.import_module("server")
    app = server.create_app(memory_factory=lambda _config: _FakeMemory(llm), startup_enabled=False)
    app.state.memory = _FakeMemory(llm)
    return TestClient(app)


def _insert(table: str, payload: dict[str, Any], *, vector_value: float = 0.5) -> str:
    memory_id = str(uuid.uuid4())
    base = {"user_id": f"default-user:project:{PROJECT_HASH}", "created_at": "2026-01-01T00:00:00+00:00",
            "data": "Use uv for Python envs."}
    base.update(payload)
    literal = "[" + ",".join(repr(vector_value) for _ in range(DIMS)) + "]"
    with pg_conn.transaction() as conn, conn.cursor() as cur:
        cur.execute(
            f"INSERT INTO {table} (id, vector, payload) VALUES (%s::uuid, %s::vector, %s::jsonb)",
            (memory_id, literal, json.dumps(base)),
        )
    return memory_id


def _payload(table: str, memory_id: str) -> dict[str, Any]:
    with pg_conn.transaction() as conn, conn.cursor() as cur:
        cur.execute(f"SELECT payload FROM {table} WHERE id::text = %s", (memory_id,))
        return dict(cur.fetchone()[0])


@pytest.mark.parametrize("body", [{"action": "pin"}, {"confidence": 1}])
def test_triage_refuses_unknown_body_fields(monkeypatch: MonkeyPatch, body: dict[str, Any]) -> None:
    client = _app(monkeypatch, _FakeLLM())

    response = client.post(f"/admin/memories/{uuid.uuid4()}/triage", json=body)

    assert response.status_code == 422


@requires_pg
def test_unknown_memory_is_404(monkeypatch: MonkeyPatch, pg_routes_table: str) -> None:
    llm = _FakeLLM()
    client = _app(monkeypatch, llm)

    response = client.post(f"/admin/memories/{uuid.uuid4()}/triage")

    assert response.status_code == 404
    assert llm.calls == 0


@requires_pg
def test_triage_returns_the_contract_shape_and_writes_nothing(
    monkeypatch: MonkeyPatch, pg_routes_table: str
) -> None:
    memory_id = _insert(pg_routes_table, {})
    _insert(pg_routes_table, {"data": "Use uv for Python envs, always."})
    before = _payload(pg_routes_table, memory_id)
    client = _app(monkeypatch, _FakeLLM('{"action":"delete","confidence":0.7,"reason":"duplicate of the other"}'))

    response = client.post(f"/admin/memories/{memory_id}/triage", json={})

    assert response.status_code == 200
    body = response.json()
    assert set(body) == {"memory_id", "action", "confidence", "reason", "similar", "pinned", "project"}
    assert body["memory_id"] == memory_id
    assert body["action"] == "delete"
    assert body["confidence"] == 0.7
    assert body["reason"] == "duplicate of the other"
    assert body["pinned"] is None
    assert body["project"] == {"hash": PROJECT_HASH, "name": f"unknown {PROJECT_HASH[:8]}"}
    assert len(body["similar"]) == 1
    assert set(body["similar"][0]) == {"memory_id", "text_preview", "project", "similarity"}
    assert _payload(pg_routes_table, memory_id) == before


@requires_pg
def test_already_pinned_returns_keep_without_an_llm_call(monkeypatch: MonkeyPatch, pg_routes_table: str) -> None:
    memory_id = _insert(pg_routes_table, {"pinned": True})
    llm = _FakeLLM()
    client = _app(monkeypatch, llm)

    response = client.post(f"/admin/memories/{memory_id}/triage")

    assert response.status_code == 200
    assert response.json()["action"] == "keep"
    assert response.json()["reason"] == "already pinned"
    assert response.json()["pinned"] is True
    assert llm.calls == 0


@requires_pg
def test_malformed_model_output_is_502(monkeypatch: MonkeyPatch, pg_routes_table: str) -> None:
    memory_id = _insert(pg_routes_table, {})
    client = _app(monkeypatch, _FakeLLM("I think you should pin it"))

    response = client.post(f"/admin/memories/{memory_id}/triage")

    assert response.status_code == 502
    assert response.json()["detail"].startswith("triage model output is malformed")


@requires_pg
def test_unavailable_model_is_503_with_detail(monkeypatch: MonkeyPatch, pg_routes_table: str) -> None:
    memory_id = _insert(pg_routes_table, {})
    client = _app(monkeypatch, _FakeLLM(error=ConnectionError("provider down")))

    response = client.post(f"/admin/memories/{memory_id}/triage")

    assert response.status_code == 503
    assert response.json()["detail"] == "triage model call failed"


@requires_pg
def test_twenty_calls_a_minute_then_429_with_retry_after(monkeypatch: MonkeyPatch, pg_routes_table: str) -> None:
    memory_id = _insert(pg_routes_table, {})
    llm = _FakeLLM('{"action":"keep","confidence":0.5,"reason":"fine"}')
    client = _app(monkeypatch, llm)

    statuses = [client.post(f"/admin/memories/{memory_id}/triage").status_code for _ in range(CALLS_PER_MINUTE)]
    limited = client.post(f"/admin/memories/{memory_id}/triage")

    assert statuses == [200] * CALLS_PER_MINUTE
    assert limited.status_code == 429
    assert 1 <= int(limited.headers["Retry-After"]) <= 60
    assert llm.calls == CALLS_PER_MINUTE


@requires_pg
def test_triage_needs_no_admin_token(monkeypatch: MonkeyPatch, pg_routes_table: str) -> None:
    memory_id = _insert(pg_routes_table, {})
    monkeypatch.setenv("MEM0_ADMIN_TOKEN", "configured-but-not-sent")
    server = importlib.import_module("server")
    app = server.create_app(memory_factory=lambda _config: _FakeMemory(_FakeLLM()), startup_enabled=False)
    app.state.memory = _FakeMemory(_FakeLLM())

    response = TestClient(app).post(f"/admin/memories/{memory_id}/triage")

    assert response.status_code == 200
