"""Route-level tests for the additive ``/admin/*`` endpoints.

These tests prove that each admin route:
* Accepts the expected request shapes
* Returns the expected status codes and response envelopes
* Delegates to :class:`AdminService` through thin handlers
* Validates inputs at the FastAPI/Pydantic boundary (pagination, scope)
"""
from __future__ import annotations

import importlib
import sys
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock

import pytest
from fastapi.testclient import TestClient
from pytest import MonkeyPatch


sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


_MINIMAL_CONFIG: dict[str, Any] = {
    "version": "v1.1",
    "vector_store": {"provider": "pgvector", "config": {}},
    "llm": {
        "provider": "openai",
        "config": {"model": "gpt-5", "api_key": "test-key"},
    },
    "embedder": {"provider": "openai", "config": {"api_key": "test-key"}},
    "history_db_path": "/tmp/history.db",
}


class _FakeMemory:
    """Minimal in-memory mem0 stand-in for admin route tests.

    Mirrors the subset of mem0 methods that :class:`AdminService` calls:
    ``add``, ``get``, ``get_all``, ``update``, ``delete``.
    """

    def __init__(self, config: dict[str, Any]) -> None:
        self.config = config
        self.records: dict[str, dict[str, Any]] = {}

    def add(
        self, *, messages: list[dict[str, Any]], metadata: dict[str, Any] | None = None,
        user_id: str | None = None, agent_id: str | None = None,
        run_id: str | None = None,
    ) -> dict[str, Any]:
        record_metadata = dict(metadata or {})
        if user_id is not None:
            record_metadata.setdefault("user_id", user_id)
        if agent_id is not None:
            record_metadata.setdefault("agent_id", agent_id)
        if run_id is not None:
            record_metadata.setdefault("run_id", run_id)
        memory_id = f"mem-{len(self.records) + 1}"
        record: dict[str, Any] = {
            "id": memory_id,
            "memory": messages[0]["content"] if messages else "",
            "messages": list(messages),
            "metadata": record_metadata,
        }
        if user_id is not None:
            record["user_id"] = user_id
        if agent_id is not None:
            record["agent_id"] = agent_id
        if run_id is not None:
            record["run_id"] = run_id
        self.records[memory_id] = record
        return record

    def get(self, memory_id: str) -> dict[str, Any] | None:
        return self.records.get(memory_id)

    def get_all(
        self, *, user_id: str | None = None, agent_id: str | None = None,
        run_id: str | None = None,
    ) -> list[dict[str, Any]]:
        results: list[dict[str, Any]] = []
        for record in self.records.values():
            if user_id is not None and record.get("user_id") == user_id:
                results.append(record)
            elif agent_id is not None and record.get("agent_id") == agent_id:
                results.append(record)
            elif run_id is not None and record.get("run_id") == run_id:
                results.append(record)
        return results

    def update(
        self, memory_id: str, data: str, metadata: dict[str, Any] | None = None
    ) -> dict[str, Any] | None:
        record = self.records.get(memory_id)
        if record is None:
            return None
        record["memory"] = data
        if metadata is not None:
            record["metadata"] = dict(metadata)
        return record

    def delete(self, *, memory_id: str) -> None:
        self.records.pop(memory_id, None)


# -----------------------------------------------------------------------
# /admin/health
# -----------------------------------------------------------------------


def test_admin_health_returns_expected_payload(monkeypatch: MonkeyPatch) -> None:
    """Health endpoint must return status=ok, service=admin-cms, and the visit db path."""
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    server = importlib.import_module("server")
    server = importlib.reload(server)

    app = server.create_app(memory_factory=_FakeMemory, startup_enabled=False)

    with TestClient(app) as client:
        response = client.get("/admin/health")

    assert response.status_code == 200
    payload = response.json()
    assert payload["status"] == "ok"
    assert payload["service"] == "admin-cms"
    assert payload["visit_db_path"] == ":memory:"


# -----------------------------------------------------------------------
# Admin memory CRUD flow
# -----------------------------------------------------------------------


def test_admin_create_memory_stamps_impersonated_by(monkeypatch: MonkeyPatch) -> None:
    """POST /admin/memories must return impersonated_by=admin."""
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    server = importlib.import_module("server")
    server = importlib.reload(server)

    app = server.create_app(memory_factory=_FakeMemory, startup_enabled=False)

    with TestClient(app) as client:
        client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)

        response = client.post(
            "/admin/memories",
            json={
                "scope": "user",
                "scope_id": "test-user",
                "messages": [{"role": "user", "content": "remember alpha"}],
            },
        )

    assert response.status_code == 200
    payload = response.json()
    assert payload["impersonated_by"] == "admin"
    assert payload["scope"] == "user"
    assert payload["scope_id"] == "test-user"
    assert payload["memory_id"] is not None
    assert len(payload["messages"]) == 1


def test_admin_list_memories_returns_paginated_results(
    monkeypatch: MonkeyPatch,
) -> None:
    """GET /admin/memories returns paginated items with popularity/freshness fields."""
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    server = importlib.import_module("server")
    server = importlib.reload(server)

    app = server.create_app(memory_factory=_FakeMemory, startup_enabled=False)

    with TestClient(app) as client:
        client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)
        client.post(
            "/admin/memories",
            json={
                "scope": "user",
                "scope_id": "test-user",
                "messages": [{"role": "user", "content": "alpha"}],
            },
        )

        response = client.get(
            "/admin/memories",
            params={
                "scope": "user",
                "scope_id": "test-user",
                "page": 1,
                "page_size": 20,
            },
        )

    assert response.status_code == 200
    payload = response.json()
    assert payload["page"] == 1
    assert payload["page_size"] == 20
    assert payload["total_items"] >= 1
    assert payload["total_pages"] >= 1
    assert len(payload["items"]) >= 1
    item = payload["items"][0]
    assert item["scope"] == "user"
    assert item["scope_id"] == "test-user"
    assert "popularity" in item
    assert "freshness" in item


def test_admin_get_memory_returns_detail_with_audit(
    monkeypatch: MonkeyPatch,
) -> None:
    """GET /admin/memories/{id} returns detail + popularity/freshness/audit."""
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    server = importlib.import_module("server")
    server = importlib.reload(server)

    app = server.create_app(memory_factory=_FakeMemory, startup_enabled=False)

    with TestClient(app) as client:
        client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)
        create_resp = client.post(
            "/admin/memories",
            json={
                "scope": "user",
                "scope_id": "test-user",
                "messages": [{"role": "user", "content": "detail check"}],
            },
        )
        memory_id = create_resp.json()["memory_id"]

        response = client.get(f"/admin/memories/{memory_id}")

    assert response.status_code == 200
    detail = response.json()
    assert detail["memory_id"] == memory_id
    assert detail["scope"] == "user"
    assert detail["scope_id"] == "test-user"
    assert detail["content"] == "detail check"
    assert "popularity" in detail
    assert "freshness" in detail
    assert "audit" in detail
    assert detail["audit"]["impersonated_by"] == "admin"


def test_admin_update_memory_returns_updated_detail(
    monkeypatch: MonkeyPatch,
) -> None:
    """PUT /admin/memories/{id} returns updated fields with re-stamped audit."""
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    server = importlib.import_module("server")
    server = importlib.reload(server)

    app = server.create_app(memory_factory=_FakeMemory, startup_enabled=False)

    with TestClient(app) as client:
        client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)
        create_resp = client.post(
            "/admin/memories",
            json={
                "scope": "user",
                "scope_id": "test-user",
                "messages": [{"role": "user", "content": "original"}],
            },
        )
        memory_id = create_resp.json()["memory_id"]

        response = client.put(
            f"/admin/memories/{memory_id}",
            json={
                "messages": [{"role": "user", "content": "updated content"}],
                "metadata": {"source": "admin-test"},
            },
        )

    assert response.status_code == 200
    detail = response.json()
    assert detail["content"] == "updated content"
    assert detail["metadata"]["source"] == "admin-test"
    assert detail["audit"]["impersonated_by"] == "admin"


def test_admin_delete_memory_returns_confirmation(
    monkeypatch: MonkeyPatch,
) -> None:
    """DELETE /admin/memories/{id} deletes the memory and subsequent GET returns 400."""
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    server = importlib.import_module("server")
    server = importlib.reload(server)

    app = server.create_app(memory_factory=_FakeMemory, startup_enabled=False)

    with TestClient(app) as client:
        client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)
        create_resp = client.post(
            "/admin/memories",
            json={
                "scope": "user",
                "scope_id": "test-user",
                "messages": [{"role": "user", "content": "delete me"}],
            },
        )
        memory_id = create_resp.json()["memory_id"]

        delete_resp = client.delete(f"/admin/memories/{memory_id}")

        assert delete_resp.status_code == 200
        assert delete_resp.json()["deleted"] is True

        # Verify the memory is gone.
        get_resp = client.get(f"/admin/memories/{memory_id}")
        assert get_resp.status_code == 400


def test_admin_delete_empty_memories_returns_deleted_count(
    monkeypatch: MonkeyPatch,
) -> None:
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    server = importlib.import_module("server")
    server = importlib.reload(server)

    class _UnscopedFakeMemory(_FakeMemory):
        def get_all(
            self, *, user_id: str | None = None, agent_id: str | None = None,
            run_id: str | None = None,
        ) -> list[dict[str, Any]]:
            if user_id is None and agent_id is None and run_id is None:
                return list(self.records.values())
            return super().get_all(
                user_id=user_id, agent_id=agent_id, run_id=run_id
            )

    app = server.create_app(
        memory_factory=_UnscopedFakeMemory, startup_enabled=False
    )

    with TestClient(app) as client:
        client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)
        client.post(
            "/admin/memories",
            json={
                "scope": "user",
                "scope_id": "test-user",
                "messages": [{"role": "user", "content": "keep me"}],
            },
        )
        client.post(
            "/admin/memories",
            json={
                "scope": "user",
                "scope_id": "test-user",
                "messages": [{"role": "user", "content": "   "}],
            },
        )

        response = client.delete("/admin/memories/empty")
        list_response = client.get(
            "/admin/memories",
            params={"page": 1, "page_size": 20},
        )

    assert response.status_code == 200
    assert response.json() == {
        "deleted_count": 1,
        "message": "Deleted 1 empty memories",
    }
    assert list_response.status_code == 200
    assert list_response.json()["total_items"] == 1
    assert list_response.json()["items"][0]["content"] == "keep me"


def test_admin_copy_memory_returns_provenance(monkeypatch: MonkeyPatch) -> None:
    """POST /admin/memories/{id}/copy returns provenance and does not delete source."""
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    server = importlib.import_module("server")
    server = importlib.reload(server)

    app = server.create_app(memory_factory=_FakeMemory, startup_enabled=False)

    with TestClient(app) as client:
        client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)
        create_resp = client.post(
            "/admin/memories",
            json={
                "scope": "user",
                "scope_id": "source-user",
                "messages": [{"role": "user", "content": "copy source"}],
            },
        )
        source_id = create_resp.json()["memory_id"]

        response = client.post(
            f"/admin/memories/{source_id}/copy",
            json={"target_scope": "user", "target_scope_id": "target-user"},
        )

    assert response.status_code == 200
    payload = response.json()
    assert payload["source_memory_id"] == source_id
    assert payload["target_memory_id"] is not None
    assert payload["target_scope"] == "user"
    assert payload["target_scope_id"] == "target-user"
    assert payload["impersonated_by"] == "admin"
    assert payload["copied_from"]["source_memory_id"] == source_id
    assert payload["copied_from"]["source_scope"] == "user"
    assert payload["copied_from"]["source_scope_id"] == "source-user"


def test_admin_copy_memory_preserves_source(monkeypatch: MonkeyPatch) -> None:
    """Copy must NOT delete or mutate the source memory.

    Locks the plan MUST-NOT: ``Do NOT delete the source memory during copy``.
    Asserts by reading the source back through ``GET /admin/memories/{id}``
    and confirming its content, metadata audit stamps, and visit counters
    are intact after a successful copy.
    """
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    server = importlib.import_module("server")
    server = importlib.reload(server)

    app = server.create_app(memory_factory=_FakeMemory, startup_enabled=False)

    with TestClient(app) as client:
        client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)
        create_resp = client.post(
            "/admin/memories",
            json={
                "scope": "user",
                "scope_id": "source-user",
                "messages": [{"role": "user", "content": "do not lose me"}],
            },
        )
        source_id = create_resp.json()["memory_id"]

        # Record a visit on the source so we can prove the counter survives.
        visit_resp = client.post(
            f"/admin/memories/{source_id}/visits",
            json={"reason": "detail_open"},
        )
        assert visit_resp.status_code == 200

        copy_resp = client.post(
            f"/admin/memories/{source_id}/copy",
            json={"target_scope": "user", "target_scope_id": "target-user"},
        )
        assert copy_resp.status_code == 200

        # Re-fetch the source after the copy.
        source_detail = client.get(f"/admin/memories/{source_id}").json()

    # Source identity and content are unchanged.
    assert source_detail["memory_id"] == source_id
    assert source_detail["content"] == "do not lose me"
    assert source_detail["audit"]["impersonated_by"] == "admin"
    assert source_detail["audit"]["copied_from"] is None

    # Source visit counter is intact.
    assert source_detail["popularity"]["total_visits"] == 1
    assert source_detail["popularity"]["visit_ratio"] == 1.0

    # Target scope now contains a new memory carrying provenance.
    target_list = client.get(
        "/admin/memories",
        params={
            "scope": "user",
            "scope_id": "target-user",
            "page": 1,
            "page_size": 20,
        },
    )
    target_items = target_list.json()["items"]
    assert len(target_items) == 1
    target = target_items[0]
    assert target["scope_id"] == "target-user"
    assert target["content"] == "do not lose me"
    target_detail = client.get(f"/admin/memories/{target['memory_id']}").json()
    assert target_detail["audit"]["impersonated_by"] == "admin"
    assert target_detail["audit"]["copied_from"] is not None
    assert target_detail["audit"]["copied_from"]["source_memory_id"] == source_id
    assert target_detail["audit"]["copied_from"]["source_scope"] == "user"
    assert target_detail["audit"]["copied_from"]["source_scope_id"] == "source-user"


def test_admin_copy_memory_rejects_unknown_source(monkeypatch: MonkeyPatch) -> None:
    """Copy with a non-existent source memory id must return 4xx without partial writes."""
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    server = importlib.import_module("server")
    server = importlib.reload(server)

    app = server.create_app(memory_factory=_FakeMemory, startup_enabled=False)

    with TestClient(app) as client:
        client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)
        response = client.post(
            "/admin/memories/does-not-exist/copy",
            json={"target_scope": "user", "target_scope_id": "target-user"},
        )

    assert response.status_code == 400


def test_admin_copy_memory_rejects_missing_target_scope_id(
    monkeypatch: MonkeyPatch,
) -> None:
    """Copy without target_scope_id must be rejected at the Pydantic layer (422)."""
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    server = importlib.import_module("server")
    server = importlib.reload(server)

    app = server.create_app(memory_factory=_FakeMemory, startup_enabled=False)

    with TestClient(app) as client:
        client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)
        create_resp = client.post(
            "/admin/memories",
            json={
                "scope": "user",
                "scope_id": "source-user",
                "messages": [{"role": "user", "content": "to be copied"}],
            },
        )
        source_id = create_resp.json()["memory_id"]

        response = client.post(
            f"/admin/memories/{source_id}/copy",
            json={"target_scope": "user"},
        )

    assert response.status_code == 422


def test_admin_copy_memory_rejects_invalid_target_scope(
    monkeypatch: MonkeyPatch,
) -> None:
    """Copy with an invalid target_scope literal must be rejected at the Pydantic layer."""
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    server = importlib.import_module("server")
    server = importlib.reload(server)

    app = server.create_app(memory_factory=_FakeMemory, startup_enabled=False)

    with TestClient(app) as client:
        client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)
        create_resp = client.post(
            "/admin/memories",
            json={
                "scope": "user",
                "scope_id": "source-user",
                "messages": [{"role": "user", "content": "to be copied"}],
            },
        )
        source_id = create_resp.json()["memory_id"]

        response = client.post(
            f"/admin/memories/{source_id}/copy",
            json={"target_scope": "invalid_scope", "target_scope_id": "target-user"},
        )

    assert response.status_code == 422


def test_admin_record_visit_returns_counts(monkeypatch: MonkeyPatch) -> None:
    """POST /admin/memories/{id}/visits increments counters and returns updated state."""
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    server = importlib.import_module("server")
    server = importlib.reload(server)

    app = server.create_app(memory_factory=_FakeMemory, startup_enabled=False)

    with TestClient(app) as client:
        client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)
        create_resp = client.post(
            "/admin/memories",
            json={
                "scope": "user",
                "scope_id": "test-user",
                "messages": [{"role": "user", "content": "track visits"}],
            },
        )
        memory_id = create_resp.json()["memory_id"]

        response = client.post(
            f"/admin/memories/{memory_id}/visits",
            json={"reason": "detail_open"},
        )

    assert response.status_code == 200
    payload = response.json()
    assert payload["memory_id"] == memory_id
    assert payload["total_visits"] == 1
    assert payload["reason"] == "detail_open"
    assert payload["last_visited_at"] is not None


def test_admin_repeated_visits_increment_counter_predictably(
    monkeypatch: MonkeyPatch,
) -> None:
    """Two POSTs to /admin/memories/{id}/visits must monotonically raise
    ``total_visits`` and refresh ``last_visited_at`` on every call.
    Locks the Task 6 QA scenario "Call the visit-recording endpoint twice
    for the same memory, then fetch admin detail" at the HTTP layer so a
    future route refactor cannot break the aggregation rule.
    """
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    server = importlib.import_module("server")
    server = importlib.reload(server)

    app = server.create_app(memory_factory=_FakeMemory, startup_enabled=False)

    with TestClient(app) as client:
        client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)
        create_resp = client.post(
            "/admin/memories",
            json={
                "scope": "user",
                "scope_id": "test-user",
                "messages": [{"role": "user", "content": "two visits"}],
            },
        )
        memory_id = create_resp.json()["memory_id"]

        first = client.post(
            f"/admin/memories/{memory_id}/visits",
            json={"reason": "detail_open"},
        ).json()
        second = client.post(
            f"/admin/memories/{memory_id}/visits",
            json={"reason": "edit_save"},
        ).json()

        # Re-fetch detail to confirm the aggregate survives the
        # visit-recording round-trip on the wire.
        detail = client.get(f"/admin/memories/{memory_id}").json()

    # Each response reflects the post-call counter, not a stale snapshot.
    assert first["total_visits"] == 1
    assert second["total_visits"] == 2
    assert first["last_visited_at"] is not None
    assert second["last_visited_at"] is not None

    # The detail payload's popularity block mirrors the visit endpoint.
    assert detail["popularity"]["total_visits"] == 2
    # A single memory is the peak counter across the visit store, so the
    # ratio saturates at1.0.
    assert detail["popularity"]["visit_ratio"] == 1.0
    assert detail["freshness"]["never_visited"] is False
    assert detail["freshness"]["last_visited_at"] is not None


def test_admin_get_memory_never_visited_fresh_payload(
    monkeypatch: MonkeyPatch,
) -> None:
    """A memory fetched before any visit-recording action must surface
    ``freshness.never_visited=True`` and ``freshness.last_visited_at=None``
    without a fabricated timestamp or ratio.  Locks the Task 6 QA
    scenario "Create a new memory and fetch admin detail before any
    visit-recording action" at the HTTP layer.
    """
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    server = importlib.import_module("server")
    server = importlib.reload(server)

    app = server.create_app(memory_factory=_FakeMemory, startup_enabled=False)

    with TestClient(app) as client:
        client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)
        create_resp = client.post(
            "/admin/memories",
            json={
                "scope": "user",
                "scope_id": "test-user",
                "messages": [{"role": "user", "content": "untouched"}],
            },
        )
        memory_id = create_resp.json()["memory_id"]

        response = client.get(f"/admin/memories/{memory_id}")

    assert response.status_code == 200
    detail = response.json()
    # Popularity is fully zeroed: no visits have been recorded yet.
    assert detail["popularity"]["total_visits"] == 0
    assert detail["popularity"]["visit_ratio"] == 0.0
    # Freshness explicitly flags the cold state and never fabricates a
    # timestamp.  This is the canonical never-visited wire shape the
    # CMS relies on — no client-side inference required.
    assert detail["freshness"]["never_visited"] is True
    assert detail["freshness"]["last_visited_at"] is None
    # Decay-input fields are surfaced as ``None`` when metadata omits them
    # so the CMS can apply ``deriveHalfLifeDays(type)`` fallback rules.
    assert detail["freshness"]["created_at"] is None
    assert detail["freshness"]["decay_half_life_days"] is None
    assert detail["freshness"]["ttl_expires_at"] is None


def test_admin_list_item_never_visited_zeroed_blocks(
    monkeypatch: MonkeyPatch,
) -> None:
    """A listing must surface a zeroed ``popularity`` block and a
    ``freshness.never_visited=True`` block for memories that have never
    been visited.  Locks the separation guarantee at the list
    endpoint so the CMS renders the cold color/intensity correctly on
    the memory table.
    """
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    server = importlib.import_module("server")
    server = importlib.reload(server)

    app = server.create_app(memory_factory=_FakeMemory, startup_enabled=False)

    with TestClient(app) as client:
        client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)
        client.post(
            "/admin/memories",
            json={
                "scope": "user",
                "scope_id": "test-user",
                "messages": [{"role": "user", "content": "alpha"}],
            },
        )
        client.post(
            "/admin/memories",
            json={
                "scope": "user",
                "scope_id": "test-user",
                "messages": [{"role": "user", "content": "beta"}],
            },
        )

        # Touch "alpha" so the listing contains both visited and unvisited
        # items — the never-visited test then confirms each row reports
        # its own state, not the global max.
        list_resp = client.get(
            "/admin/memories",
            params={
                "scope": "user",
                "scope_id": "test-user",
                "page": 1,
                "page_size": 20,
            },
        )
        items = list_resp.json()["items"]
        alpha_id = next(
            item["memory_id"] for item in items if item["content"] == "alpha"
        )
        client.post(
            f"/admin/memories/{alpha_id}/visits",
            json={"reason": "detail_open"},
        )

        response = client.get(
            "/admin/memories",
            params={
                "scope": "user",
                "scope_id": "test-user",
                "page": 1,
                "page_size": 20,
            },
        )

    assert response.status_code == 200
    items = response.json()["items"]
    by_content = {item["content"]: item for item in items}
    # The visited memory: never_visited=False and total_visits=1.
    assert by_content["alpha"]["popularity"]["total_visits"] == 1
    assert by_content["alpha"]["popularity"]["visit_ratio"] == 1.0
    assert by_content["alpha"]["freshness"]["never_visited"] is False
    assert by_content["alpha"]["freshness"]["last_visited_at"] is not None
    # The unvisited memory: never_visited=True and zero popularity.
    assert by_content["beta"]["popularity"]["total_visits"] == 0
    assert by_content["beta"]["popularity"]["visit_ratio"] == 0.0
    assert by_content["beta"]["freshness"]["never_visited"] is True
    assert by_content["beta"]["freshness"]["last_visited_at"] is None


# -----------------------------------------------------------------------
# Validation errors
# -----------------------------------------------------------------------


def test_admin_list_memories_rejects_invalid_pagination(
    monkeypatch: MonkeyPatch,
) -> None:
    """Pagination params must be within bounds: page>=1, page_size 1-100."""
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    server = importlib.import_module("server")
    server = importlib.reload(server)

    app = server.create_app(memory_factory=_FakeMemory, startup_enabled=False)

    with TestClient(app) as client:
        resp = client.get(
            "/admin/memories",
            params={"scope": "user", "scope_id": "test", "page": 0, "page_size": 20},
        )
    assert resp.status_code == 422

    with TestClient(app) as client:
        resp = client.get(
            "/admin/memories",
            params={"scope": "user", "scope_id": "test", "page": 1, "page_size": 0},
        )
    assert resp.status_code == 422

    with TestClient(app) as client:
        resp = client.get(
            "/admin/memories",
            params={
                "scope": "user",
                "scope_id": "test",
                "page": 1,
                "page_size": 101,
            },
        )
    assert resp.status_code == 422


def test_admin_list_memories_allows_missing_scope(
    monkeypatch: MonkeyPatch,
) -> None:
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    server = importlib.import_module("server")
    server = importlib.reload(server)

    app = server.create_app(memory_factory=_FakeMemory, startup_enabled=False)

    with TestClient(app) as client:
        client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)
        resp = client.get(
            "/admin/memories", params={"page": 1, "page_size": 20}
        )
    assert resp.status_code == 200
    payload = resp.json()
    assert payload["page"] == 1
    assert payload["page_size"] == 20
    assert payload["items"] == []


def test_admin_list_memories_rejects_invalid_scope_value(
    monkeypatch: MonkeyPatch,
) -> None:
    """scope must be one of user, agent, or run."""
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    server = importlib.import_module("server")
    server = importlib.reload(server)

    app = server.create_app(memory_factory=_FakeMemory, startup_enabled=False)

    with TestClient(app) as client:
        resp = client.get(
            "/admin/memories",
            params={
                "scope": "invalid_scope",
                "scope_id": "test",
                "page": 1,
                "page_size": 20,
            },
        )
    assert resp.status_code == 422


def test_admin_create_memory_rejects_invalid_scope(
    monkeypatch: MonkeyPatch,
) -> None:
    """POST /admin/memories rejects an invalid scope literal."""
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    server = importlib.import_module("server")
    server = importlib.reload(server)

    app = server.create_app(memory_factory=_FakeMemory, startup_enabled=False)

    with TestClient(app) as client:
        client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)
        response = client.post(
            "/admin/memories",
            json={
                "scope": "invalid_scope",
                "scope_id": "test-user",
                "messages": [{"role": "user", "content": "test"}],
            },
        )
    assert response.status_code == 422


def test_admin_create_memory_rejects_invalid_message_role(
    monkeypatch: MonkeyPatch,
) -> None:
    """Admin message roles must be 'user' or 'assistant' — not arbitrary strings."""
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    server = importlib.import_module("server")
    server = importlib.reload(server)

    app = server.create_app(memory_factory=_FakeMemory, startup_enabled=False)

    with TestClient(app) as client:
        client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)
        response = client.post(
            "/admin/memories",
            json={
                "scope": "user",
                "scope_id": "test-user",
                "messages": [{"role": "system", "content": "bad role"}],
            },
        )
    assert response.status_code == 422


def test_admin_get_unknown_memory_returns_400(monkeypatch: MonkeyPatch) -> None:
    """Accessing a nonexistent memory returns 400 (ValueError → HTTP 400)."""
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    server = importlib.import_module("server")
    server = importlib.reload(server)

    app = server.create_app(memory_factory=_FakeMemory, startup_enabled=False)

    with TestClient(app) as client:
        client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)
        response = client.get("/admin/memories/non-existent")
    assert response.status_code == 400


# -----------------------------------------------------------------------
# Unscoped list with empty get_all() -> PostgreSQL fallback normalization
# -----------------------------------------------------------------------


def test_admin_memories_list_fallback_returns_card_ready_items(
    monkeypatch: MonkeyPatch,
) -> None:
    """Regression: GET /admin/memories must surface card-ready items for
    PostgreSQL fallback rows when the in-memory ``get_all()`` is empty.

    The unscoped list path (``scope`` / ``scope_id`` omitted) first asks
    mem0 for every memory.  When that call returns ``[]`` the route must
    fall back to the PostgreSQL ``_postgres_fallback_query`` and feed the
    rows through :meth:`AdminService._load_postgres_fallback_records`,
    which normalises ``payload.data`` -> ``payload.memory``, synthesises
    ``metadata`` from the top-level payload fields, and re-injects the
    stashed anchor after :class:`AnchorService` normalisation.

    This test proves the **route** (not just the service) keeps the HTTP
    envelope aligned with the normalization contract: ``total_items`` is
    non-zero, the first item carries a non-empty ``content`` and a
    non-empty ``memory_id``.  Locks the contract at the wire layer so a
    future refactor that bypasses the fallback path cannot silently
    regress the unscoped list.

    Args:
        monkeypatch: Pytest fixture used to isolate environment variables
            (``MEM0_VISIT_DB_PATH`` / ``OPENAI_API_KEY``) per test.
    """
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    class _GetAllEmptyMemory(_FakeMemory):
        """Memory double whose ``get_all()`` always returns an empty list.

        Forces the unscoped list path into the PostgreSQL fallback branch
        regardless of any records the test might add to ``self.records``.
        """

        def get_all(
            self, *, user_id: str | None = None, agent_id: str | None = None,
            run_id: str | None = None,
        ) -> list[dict[str, Any]]:
            return []

    server = importlib.import_module("server")
    server = importlib.reload(server)

    app = server.create_app(
        memory_factory=_GetAllEmptyMemory, startup_enabled=False
    )

    fallback_row: tuple[str, dict[str, Any]] = (
        "pg-rt-1",
        {
            "data": "route test content",
            "type": "note",
            "user_id": "user-1",
            "anchor": {"created_at": "2026-01-01T00:00:00Z"},
            "created_at": "2026-01-01T00:00:00Z",
        },
    )
    app.state.admin_service._postgres_fallback_query = MagicMock(
        return_value=[fallback_row]
    )

    with TestClient(app) as client:
        client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)

        response = client.get(
            "/admin/memories",
            params={"page": 1, "page_size": 20},
        )

    payload = response.json()

    assert response.status_code == 200
    assert payload["total_items"] > 0
    assert len(payload["items"]) == payload["total_items"]

    first_item = payload["items"][0]
    assert first_item["content"] != ""
    assert first_item["content"] == "route test content"
    assert first_item["memory_id"] != ""
    assert first_item["memory_id"] == "pg-rt-1"
    assert first_item["scope"] == "user"
    assert first_item["scope_id"] == "user-1"
    assert isinstance(first_item["metadata"], dict)


def test_admin_memories_list_fallback_pinned_filter_and_badge(
    monkeypatch: MonkeyPatch,
) -> None:
    """Fallback rows keep top-level ``pinned``; the unscoped list must
    expose it as item pin state and honour ``?pinned=pending``."""
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    class _GetAllEmptyMemory(_FakeMemory):
        def get_all(
            self, *, user_id: str | None = None, agent_id: str | None = None,
            run_id: str | None = None,
        ) -> list[dict[str, Any]]:
            return []

    server = importlib.import_module("server")
    server = importlib.reload(server)

    app = server.create_app(
        memory_factory=_GetAllEmptyMemory, startup_enabled=False
    )
    fallback_rows: list[tuple[str, dict[str, Any]]] = [
        (
            "pg-pin-1",
            {
                "data": "pending pin content",
                "user_id": "user-1",
                "pinned": "pending",
                "anchor": {"created_at": "2026-01-01T00:00:00Z"},
                "created_at": "2026-01-01T00:00:00Z",
            },
        ),
        (
            "pg-plain-1",
            {
                "data": "plain content",
                "user_id": "user-1",
                "anchor": {"created_at": "2026-01-01T00:00:00Z"},
                "created_at": "2026-01-01T00:00:00Z",
            },
        ),
    ]
    app.state.admin_service._postgres_fallback_query = MagicMock(
        return_value=fallback_rows
    )

    with TestClient(app) as client:
        client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)
        pending = client.get(
            "/admin/memories",
            params={"page": 1, "page_size": 20, "pinned": "pending"},
        )
        everything = client.get(
            "/admin/memories", params={"page": 1, "page_size": 20}
        )

    assert pending.status_code == 200
    pending_items = pending.json()["items"]
    assert [item["memory_id"] for item in pending_items] == ["pg-pin-1"]
    assert pending_items[0]["pinned"] == "pending"

    pin_by_id = {item["memory_id"]: item["pinned"] for item in everything.json()["items"]}
    assert pin_by_id == {"pg-pin-1": "pending", "pg-plain-1": None}


# -----------------------------------------------------------------------
# Pinned memories: POST /admin/memories/{id}/pin and GET ?pinned=
# -----------------------------------------------------------------------


_ADMIN_TOKEN = "test-admin-token"
_ADMIN_HEADERS = {"X-Admin-Token": _ADMIN_TOKEN}


def _pin_client(monkeypatch: MonkeyPatch) -> Any:
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.setenv("MEM0_ADMIN_TOKEN", _ADMIN_TOKEN)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    server = importlib.reload(importlib.import_module("server"))
    app = server.create_app(memory_factory=_FakeMemory, startup_enabled=False)
    client = TestClient(app)
    client.__enter__()
    client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)
    return client


def test_admin_pin_approve_reject_unpin_round_trip(monkeypatch: MonkeyPatch) -> None:
    client = _pin_client(monkeypatch)
    try:
        created = client.post(
            "/admin/memories",
            json={"scope": "user", "scope_id": "alice",
                  "messages": [{"role": "user", "content": "commit like X"}],
                  "metadata": {"type": "procedure"}},
        ).json()
        memory_id = created["memory_id"]

        approved = client.post(f"/admin/memories/{memory_id}/pin", headers=_ADMIN_HEADERS, json={"decision": "approve"})
        assert approved.status_code == 200
        assert approved.json()["pinned"] is True
        assert approved.json()["audit"]["impersonated_by"] == "admin"

        rejected = client.post(f"/admin/memories/{memory_id}/pin", headers=_ADMIN_HEADERS, json={"decision": "reject"})
        assert rejected.status_code == 200
        assert rejected.json()["pinned"] is None

        unpinned = client.post(f"/admin/memories/{memory_id}/pin", headers=_ADMIN_HEADERS, json={"decision": "unpin"})
        assert unpinned.status_code == 200
        assert unpinned.json()["pinned"] is None
    finally:
        client.__exit__(None, None, None)


@pytest.mark.parametrize("decision", ["approve", "reject", "unpin"])
def test_admin_pin_missing_token_returns_401_and_keeps_state(
    monkeypatch: MonkeyPatch, decision: str
) -> None:
    client = _pin_client(monkeypatch)
    try:
        memory_id = client.post(
            "/admin/memories",
            json={"scope": "user", "scope_id": "alice",
                  "messages": [{"role": "user", "content": "guarded rule"}]},
        ).json()["memory_id"]

        response = client.post(f"/admin/memories/{memory_id}/pin", json={"decision": decision})

        assert response.status_code == 401
        assert client.get(f"/admin/memories/{memory_id}").json()["pinned"] is None
    finally:
        client.__exit__(None, None, None)


@pytest.mark.parametrize("decision", ["approve", "reject", "unpin"])
def test_admin_pin_wrong_token_returns_401(monkeypatch: MonkeyPatch, decision: str) -> None:
    client = _pin_client(monkeypatch)
    try:
        response = client.post(
            "/admin/memories/nope/pin",
            headers={"X-Admin-Token": "not-the-token"},
            json={"decision": decision},
        )
        assert response.status_code == 401
    finally:
        client.__exit__(None, None, None)


def test_admin_pin_auth_runs_before_not_found(monkeypatch: MonkeyPatch) -> None:
    client = _pin_client(monkeypatch)
    try:
        response = client.post("/admin/memories/nope/pin", json={"decision": "approve"})
        assert response.status_code == 401
    finally:
        client.__exit__(None, None, None)


@pytest.mark.parametrize("token_env", [None, ""])
def test_admin_pin_unset_or_empty_token_fails_closed_with_503(
    monkeypatch: MonkeyPatch, token_env: str | None
) -> None:
    client = _pin_client(monkeypatch)
    try:
        if token_env is None:
            monkeypatch.delenv("MEM0_ADMIN_TOKEN", raising=False)
        else:
            monkeypatch.setenv("MEM0_ADMIN_TOKEN", token_env)

        response = client.post(
            "/admin/memories/nope/pin",
            headers={"X-Admin-Token": ""},
            json={"decision": "approve"},
        )

        assert response.status_code == 503
        assert response.json()["detail"] == "pin approval disabled: set MEM0_ADMIN_TOKEN"
    finally:
        client.__exit__(None, None, None)


def test_admin_other_routes_stay_unauthenticated(monkeypatch: MonkeyPatch) -> None:
    client = _pin_client(monkeypatch)
    try:
        monkeypatch.delenv("MEM0_ADMIN_TOKEN", raising=False)
        created = client.post(
            "/admin/memories",
            json={"scope": "user", "scope_id": "alice",
                  "messages": [{"role": "user", "content": "open route"}]},
        )
        assert created.status_code == 200
        assert client.get(f"/admin/memories/{created.json()['memory_id']}").status_code == 200
    finally:
        client.__exit__(None, None, None)


def test_admin_pin_unknown_memory_returns_404(monkeypatch: MonkeyPatch) -> None:
    client = _pin_client(monkeypatch)
    try:
        response = client.post("/admin/memories/nope/pin", headers=_ADMIN_HEADERS, json={"decision": "approve"})
        assert response.status_code == 404
    finally:
        client.__exit__(None, None, None)


def test_admin_pin_rejects_unknown_decision(monkeypatch: MonkeyPatch) -> None:
    client = _pin_client(monkeypatch)
    try:
        response = client.post("/admin/memories/nope/pin", headers=_ADMIN_HEADERS, json={"decision": "pending"})
        assert response.status_code == 422
    finally:
        client.__exit__(None, None, None)


def test_admin_get_unknown_memory_still_returns_400(monkeypatch: MonkeyPatch) -> None:
    client = _pin_client(monkeypatch)
    try:
        assert client.get("/admin/memories/nope").status_code == 400
    finally:
        client.__exit__(None, None, None)


def test_admin_list_pinned_filter_and_item_pin_state(monkeypatch: MonkeyPatch) -> None:
    client = _pin_client(monkeypatch)
    try:
        approved = client.post(
            "/admin/memories",
            json={"scope": "user", "scope_id": "alice",
                  "messages": [{"role": "user", "content": "approved rule"}]},
        ).json()["memory_id"]
        client.post(f"/admin/memories/{approved}/pin", headers=_ADMIN_HEADERS, json={"decision": "approve"})
        # Admin create drops ``pinned`` from the payload, so this stays unpinned.
        unpinned_with_payload_pin = client.post(
            "/admin/memories",
            json={"scope": "user", "scope_id": "alice",
                  "messages": [{"role": "user", "content": "requested rule"}],
                  "metadata": {"pinned": "pending"}},
        ).json()["memory_id"]
        base = {"scope": "user", "scope_id": "alice", "page": 1, "page_size": 20}

        everything = client.get("/admin/memories", params=base).json()["items"]
        approved_only = client.get("/admin/memories", params={**base, "pinned": "true"}).json()
        requested_only = client.get("/admin/memories", params={**base, "pinned": "pending"}).json()
        invalid = client.get("/admin/memories", params={**base, "pinned": "yes"})

        pin_by_id = {item["memory_id"]: item["pinned"] for item in everything}
        assert pin_by_id[approved] is True
        assert pin_by_id[unpinned_with_payload_pin] is None
        assert [item["memory_id"] for item in approved_only["items"]] == [approved]
        assert requested_only["items"] == []
        assert invalid.status_code == 422
    finally:
        client.__exit__(None, None, None)


# -----------------------------------------------------------------------
# Worklist: GET /admin/memories filters + sort, GET /admin/worklist/summary,
# POST /admin/memories/{id}/keep
# -----------------------------------------------------------------------


def _iso_days_ago(days: float) -> str:
    from datetime import datetime, timedelta, timezone

    return (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()


class _CorpusFakeMemory(_FakeMemory):
    """Unscoped ``get_all()`` returns the whole corpus; ``update`` merges metadata."""

    def get_all(
        self, *, user_id: str | None = None, agent_id: str | None = None,
        run_id: str | None = None,
    ) -> list[dict[str, Any]]:
        if user_id is None and agent_id is None and run_id is None:
            return list(self.records.values())
        return super().get_all(user_id=user_id, agent_id=agent_id, run_id=run_id)

    def update(
        self, memory_id: str, data: str, metadata: dict[str, Any] | None = None
    ) -> dict[str, Any] | None:
        record = self.records.get(memory_id)
        if record is None:
            return None
        record["memory"] = data
        if metadata is not None:
            record["metadata"] = {**record.get("metadata", {}), **metadata}
        return record


def _corpus_seed() -> dict[str, dict[str, Any]]:
    """Same eight-row corpus as the service tests (see ``_corpus_records``)."""
    return {
        "a": {"id": "a", "memory": "Ship it", "metadata": {
            "type": "decision", "created_at": _iso_days_ago(0.125)}},
        "b": {"id": "b", "memory": "ship   IT", "metadata": {
            "created_at": _iso_days_ago(3)}},
        "c": {"id": "c", "memory": "old procedure", "metadata": {
            "type": "procedure", "created_at": _iso_days_ago(100)}},
        "d": {"id": "d", "memory": "old untyped", "metadata": {
            "created_at": _iso_days_ago(200)}},
        "e": {"id": "e", "memory": "explicit keep", "metadata": {
            "type": "procedure", "decay_half_life_days": 3650,
            "created_at": _iso_days_ago(150), "pinned": "pending"}},
        "f": {"id": "f", "memory": "blank type", "metadata": {"type": "  "}},
        "g": {"id": "g", "memory": "", "metadata": {}},
        "h": {"id": "h", "memory": "", "metadata": {}},
    }


def _corpus_client(
    monkeypatch: MonkeyPatch, seed: dict[str, dict[str, Any]] | None = None
) -> Any:
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.setenv("MEM0_ADMIN_TOKEN", _ADMIN_TOKEN)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    server = importlib.reload(importlib.import_module("server"))

    def _factory(config: dict[str, Any]) -> _CorpusFakeMemory:
        memory = _CorpusFakeMemory(config)
        memory.records = seed if seed is not None else _corpus_seed()
        return memory

    app = server.create_app(memory_factory=_factory, startup_enabled=False)
    client = TestClient(app)
    client.__enter__()
    client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)
    return client


def _list_ids(client: Any, **params: Any) -> list[str]:
    response = client.get("/admin/memories", params={"page_size": 100, **params})
    assert response.status_code == 200, response.text
    return [item["memory_id"] for item in response.json()["items"]]


@pytest.mark.parametrize(
    "params",
    [
        {"sort": "bogus"},
        {"type_missing": "maybe"},
        {"stale": "maybe"},
        {"duplicate": "maybe"},
        {"recent": "1h"},
        {"recent": "24H"},
    ],
)
def test_admin_list_worklist_params_reject_invalid_values(
    monkeypatch: MonkeyPatch, params: dict[str, str]
) -> None:
    client = _corpus_client(monkeypatch)
    try:
        assert client.get("/admin/memories", params=params).status_code == 422
    finally:
        client.__exit__(None, None, None)


def test_admin_list_recent_filter_matches_summary_windows(monkeypatch: MonkeyPatch) -> None:
    client = _corpus_client(monkeypatch)
    try:
        summary = client.get("/admin/worklist/summary").json()
        assert _list_ids(client, recent="24h") == ["a"]
        assert len(_list_ids(client, recent="24h")) == summary["recent_24h"]
        assert set(_list_ids(client, recent="7d")) == {"a", "b"}
        assert len(_list_ids(client, recent="7d")) == summary["recent_7d"]
        assert _list_ids(client, recent="7d", sort="created_asc") == ["b", "a"]
        assert _list_ids(client, recent="7d", type="decision") == ["a"]
    finally:
        client.__exit__(None, None, None)


def test_admin_list_type_missing_filter(monkeypatch: MonkeyPatch) -> None:
    client = _corpus_client(monkeypatch)
    try:
        response = client.get(
            "/admin/memories", params={"type_missing": "true", "page_size": 2}
        )
        payload = response.json()
        assert payload["total_items"] == 5
        assert payload["total_pages"] == 3
        assert len(payload["items"]) == 2
        assert set(_list_ids(client, type_missing="true")) == {"b", "d", "f", "g", "h"}
    finally:
        client.__exit__(None, None, None)


def test_admin_list_stale_and_duplicate_filters(monkeypatch: MonkeyPatch) -> None:
    client = _corpus_client(monkeypatch)
    try:
        assert sorted(_list_ids(client, stale="true")) == ["c", "d"]
        assert sorted(_list_ids(client, duplicate="true")) == ["a", "b"]
        assert _list_ids(client, stale="false") == _list_ids(client)
    finally:
        client.__exit__(None, None, None)


def test_admin_list_worklist_filters_combine(monkeypatch: MonkeyPatch) -> None:
    client = _corpus_client(monkeypatch)
    try:
        assert _list_ids(client, type_missing="true", stale="true") == ["d"]
        assert _list_ids(client, type_missing="true", duplicate="true") == ["b"]
        assert _list_ids(client, stale="true", pinned="pending") == []
        combined = client.get(
            "/admin/memories",
            params={"type_missing": "true", "stale": "true", "page_size": 1},
        ).json()
        assert combined["total_items"] == 1
    finally:
        client.__exit__(None, None, None)


def test_admin_list_sort_orders(monkeypatch: MonkeyPatch) -> None:
    client = _corpus_client(monkeypatch)
    try:
        assert _list_ids(client, sort="created_desc") == [
            "a", "b", "c", "e", "d", "f", "g", "h",
        ]
        assert _list_ids(client, sort="created_asc") == [
            "d", "e", "c", "b", "a", "f", "g", "h",
        ]
        assert _list_ids(client, sort="recency_asc")[:2] == ["c", "d"]
    finally:
        client.__exit__(None, None, None)


def test_admin_list_items_carry_recency_and_half_life(monkeypatch: MonkeyPatch) -> None:
    client = _corpus_client(monkeypatch)
    try:
        items = {
            item["memory_id"]: item["freshness"]
            for item in client.get("/admin/memories", params={"page_size": 100}).json()["items"]
        }
        assert items["e"]["effective_half_life_days"] == 3650.0
        assert items["e"]["half_life_source"] == "explicit"
        assert items["e"]["decay_half_life_days"] == 3650.0
        assert items["c"]["effective_half_life_days"] == 7.0
        assert items["c"]["half_life_source"] == "type"
        assert items["c"]["decay_half_life_days"] is None
        assert items["d"]["half_life_source"] == "fallback"
        assert items["f"]["recency_score"] == 0.5
        for freshness in items.values():
            assert 0 <= freshness["recency_score"] <= 1
    finally:
        client.__exit__(None, None, None)


def test_admin_worklist_summary_counts(monkeypatch: MonkeyPatch) -> None:
    client = _corpus_client(monkeypatch)
    try:
        response = client.get("/admin/worklist/summary")
        assert response.status_code == 200
        assert response.json() == {
            "total": 8,
            "pending": 1,
            "untyped": 5,
            "stale": 2,
            "duplicates": 2,
            "recent_24h": 1,
            "recent_7d": 2,
        }
    finally:
        client.__exit__(None, None, None)


def test_admin_keep_marks_memory_without_token_and_stops_it_going_stale(
    monkeypatch: MonkeyPatch,
) -> None:
    client = _corpus_client(monkeypatch)
    try:
        response = client.post("/admin/memories/c/keep")
        assert response.status_code == 200
        detail = response.json()
        assert detail["memory_id"] == "c"
        assert detail["content"] == "old procedure"
        assert detail["metadata"]["decay_half_life_days"] == 3650
        assert detail["metadata"]["type"] == "procedure"
        assert detail["metadata"]["impersonated_by"] == "admin"
        assert detail["freshness"]["half_life_source"] == "explicit"

        assert _list_ids(client, stale="true") == ["d"]
    finally:
        client.__exit__(None, None, None)


def test_admin_keep_preserves_pending_pin(monkeypatch: MonkeyPatch) -> None:
    client = _corpus_client(monkeypatch)
    try:
        detail = client.post("/admin/memories/e/keep").json()
        assert detail["pinned"] == "pending"
        assert client.get("/admin/memories/e").json()["pinned"] == "pending"
    finally:
        client.__exit__(None, None, None)


def test_admin_keep_unknown_memory_returns_404(monkeypatch: MonkeyPatch) -> None:
    client = _corpus_client(monkeypatch)
    try:
        assert client.post("/admin/memories/nope/keep").status_code == 404
    finally:
        client.__exit__(None, None, None)


def test_admin_refresh_marks_memory_without_token_and_keeps_other_fields(
    monkeypatch: MonkeyPatch,
) -> None:
    client = _corpus_client(monkeypatch)
    try:
        before = client.get("/admin/memories/c").json()
        response = client.post("/admin/memories/c/refresh")
        assert response.status_code == 200, response.text
        detail = response.json()
        assert detail["content"] == "old procedure"
        assert detail["metadata"]["type"] == "procedure"
        assert detail["metadata"]["created_at"] == before["metadata"]["created_at"]
        assert "decay_half_life_days" not in detail["metadata"]
        assert detail["freshness"]["created_at"] == before["freshness"]["created_at"]
        assert detail["freshness"]["refresh_count"] == 1
        assert detail["freshness"]["refreshed_at"] == detail["metadata"]["refreshed_at"]
        assert detail["freshness"]["recency_score"] > before["freshness"]["recency_score"]
    finally:
        client.__exit__(None, None, None)


def test_admin_refresh_increments_count(monkeypatch: MonkeyPatch) -> None:
    client = _corpus_client(monkeypatch)
    try:
        client.post("/admin/memories/c/refresh")
        detail = client.post("/admin/memories/c/refresh").json()
        assert detail["freshness"]["refresh_count"] == 2
        listed = client.get("/admin/memories", params={"page_size": 100}).json()
        item = next(entry for entry in listed["items"] if entry["memory_id"] == "c")
        assert item["freshness"]["refresh_count"] == 2
    finally:
        client.__exit__(None, None, None)


def test_admin_refresh_drops_memory_from_stale_filter(monkeypatch: MonkeyPatch) -> None:
    client = _corpus_client(monkeypatch)
    try:
        assert "c" in _list_ids(client, stale="true")
        client.post("/admin/memories/c/refresh")
        assert "c" not in _list_ids(client, stale="true")
    finally:
        client.__exit__(None, None, None)


def test_admin_refresh_unknown_memory_returns_404(monkeypatch: MonkeyPatch) -> None:
    client = _corpus_client(monkeypatch)
    try:
        assert client.post("/admin/memories/nope/refresh").status_code == 404
    finally:
        client.__exit__(None, None, None)


# -----------------------------------------------------------------------
# Created-date window: created_from / created_to on the list, the summary,
# and GET /admin/memories/created-range
# -----------------------------------------------------------------------


def _dated_seed() -> dict[str, dict[str, Any]]:
    """Fixed-date corpus: x5 has no created_at; x1 and x4 are duplicates."""
    return {
        "x1": {"id": "x1", "memory": "Ship it", "metadata": {
            "type": "decision", "created_at": "2026-11-30T23:30:00+00:00"}},
        "x2": {"id": "x2", "memory": "alpha", "metadata": {
            "type": "procedure", "created_at": "2026-12-01T00:00:00+00:00"}},
        "x3": {"id": "x3", "memory": "beta", "metadata": {
            "created_at": "2026-12-01T23:59:59+00:00"}},
        "x4": {"id": "x4", "memory": "Ship it", "metadata": {
            "type": "decision", "created_at": "2026-12-02T00:00:00+00:00"}},
        "x5": {"id": "x5", "memory": "gamma", "metadata": {"type": "decision"}},
        "x6": {"id": "x6", "memory": "delta", "metadata": {
            "type": "stable-fact", "created_at": "2026-12-01T00:30:00+01:00"}},
    }


@pytest.mark.parametrize(
    "params",
    [
        {"created_from": "2026-12-01T00:00:00"},
        {"created_to": "2026-12-01T00:00:00"},
        {"created_from": "2026-12-01T00:00:00+00:00", "created_to": "2026-11-30T22:00:00+00:00"},
        {"created_from": "2026-12-02", "created_to": "2026-12-01"},
        {"created_from": "yesterday"},
        {"created_from": "2026-02-30"},
        {"created_to": ""},
    ],
)
def test_admin_created_window_rejects_naive_malformed_and_reversed(
    monkeypatch: MonkeyPatch, params: dict[str, str]
) -> None:
    client = _corpus_client(monkeypatch, _dated_seed())
    try:
        assert client.get("/admin/memories", params=params).status_code == 422
        assert client.get("/admin/worklist/summary", params=params).status_code == 422
    finally:
        client.__exit__(None, None, None)


def test_admin_created_date_bounds_are_inclusive_utc_days(monkeypatch: MonkeyPatch) -> None:
    client = _corpus_client(monkeypatch, _dated_seed())
    try:
        assert sorted(_list_ids(client, created_from="2026-12-01")) == ["x2", "x3", "x4"]
        assert sorted(
            _list_ids(client, created_from="2026-12-01", created_to="2026-12-01")
        ) == ["x2", "x3"]
        assert sorted(
            _list_ids(client, created_from="2026-12-01", created_to="2026-12-02")
        ) == ["x2", "x3", "x4"]
    finally:
        client.__exit__(None, None, None)


def test_admin_created_datetime_upper_bound_is_exact(monkeypatch: MonkeyPatch) -> None:
    client = _corpus_client(monkeypatch, _dated_seed())
    try:
        assert sorted(
            _list_ids(client, created_to="2026-12-01T00:00:00+00:00")
        ) == ["x1", "x2", "x6"]
        assert sorted(
            _list_ids(client, created_to="2026-12-01T00:00:00Z")
        ) == ["x1", "x2", "x6"]
    finally:
        client.__exit__(None, None, None)


def test_admin_created_offset_datetime_crosses_utc_midnight(monkeypatch: MonkeyPatch) -> None:
    client = _corpus_client(monkeypatch, _dated_seed())
    try:
        # 2026-12-01T00:00+01:00 is 2026-11-30T23:00Z, so x1 and x6 (23:30Z) are in.
        assert sorted(
            _list_ids(client, created_from="2026-12-01T00:00:00+01:00")
        ) == ["x1", "x2", "x3", "x4", "x6"]
        assert sorted(_list_ids(client, created_from="2026-12-01")) == ["x2", "x3", "x4"]
    finally:
        client.__exit__(None, None, None)


def test_admin_created_window_excludes_undated_rows(monkeypatch: MonkeyPatch) -> None:
    client = _corpus_client(monkeypatch, _dated_seed())
    try:
        assert "x5" in _list_ids(client)
        assert "x5" not in _list_ids(client, created_from="2000-01-01")
        assert "x5" not in _list_ids(client, created_to="2100-01-01")
    finally:
        client.__exit__(None, None, None)


def test_admin_created_window_combines_with_filters(monkeypatch: MonkeyPatch) -> None:
    client = _corpus_client(monkeypatch, _dated_seed())
    try:
        window = {"created_from": "2026-12-01", "created_to": "2026-12-02"}
        assert _list_ids(client, type="decision", **window) == ["x4"]
        assert _list_ids(client, recent="7d", **window) == []
        assert _list_ids(client, sort="created_asc", **window) == ["x2", "x3", "x4"]
        paged = client.get(
            "/admin/memories",
            params={"page_size": 2, "page": 2, "sort": "created_asc", **window},
        ).json()
        assert paged["total_items"] == 3
        assert [item["memory_id"] for item in paged["items"]] == ["x4"]
    finally:
        client.__exit__(None, None, None)


def test_admin_worklist_summary_counts_match_list_totals_inside_window(
    monkeypatch: MonkeyPatch,
) -> None:
    client = _corpus_client(monkeypatch, _dated_seed())
    try:
        window = {"created_from": "2026-11-30", "created_to": "2026-12-01"}
        summary = client.get("/admin/worklist/summary", params=window).json()
        # Fixed-date rows only: x1, x2, x3, x6. Stale and recent depend on the clock,
        # so they are checked against the list totals below.
        assert summary["total"] == 4
        assert summary["untyped"] == 1
        assert summary["duplicates"] == 0
        for key, params in {
            "total": {},
            "untyped": {"type_missing": "true"},
            "stale": {"stale": "true"},
            "duplicates": {"duplicate": "true"},
            "pending": {"pinned": "pending"},
        }.items():
            listed = client.get(
                "/admin/memories", params={"page_size": 1, **window, **params}
            ).json()
            assert listed["total_items"] == summary[key], key
    finally:
        client.__exit__(None, None, None)


def test_admin_memories_created_range_reports_utc_bounds(monkeypatch: MonkeyPatch) -> None:
    client = _corpus_client(monkeypatch, _dated_seed())
    try:
        response = client.get("/admin/memories/created-range")
        assert response.status_code == 200
        assert response.json() == {
            "earliest": "2026-11-30T23:30:00+00:00",
            "latest": "2026-12-02T00:00:00+00:00",
        }
    finally:
        client.__exit__(None, None, None)


def test_admin_memories_created_range_is_null_for_empty_corpus(monkeypatch: MonkeyPatch) -> None:
    client = _corpus_client(monkeypatch, {})
    try:
        response = client.get("/admin/memories/created-range")
        assert response.status_code == 200
        assert response.json() == {"earliest": None, "latest": None}
    finally:
        client.__exit__(None, None, None)


# -----------------------------------------------------------------------
# GET /admin/memories?pinned_first=  and  pinned_total
# -----------------------------------------------------------------------


def _pinned_route_seed() -> dict[str, dict[str, Any]]:
    """Approved pins p1-p3, pending q1, plain r1-r3 (same shape as the service seed)."""
    return {
        "p1": {"id": "p1", "memory": "pin one", "metadata": {
            "type": "decision", "pinned": True, "created_at": _iso_days_ago(10)}},
        "p2": {"id": "p2", "memory": "pin two", "metadata": {
            "type": "procedure", "pinned": True, "created_at": _iso_days_ago(1)}},
        "p3": {"id": "p3", "memory": "pin three", "metadata": {
            "type": "decision", "pinned": True, "project": "alpha",
            "created_at": _iso_days_ago(5)}},
        "q1": {"id": "q1", "memory": "pending pin", "metadata": {
            "pinned": "pending", "project": "alpha", "created_at": _iso_days_ago(2)}},
        "r1": {"id": "r1", "memory": "plain one", "metadata": {
            "created_at": _iso_days_ago(0.5)}},
        "r2": {"id": "r2", "memory": "plain two", "metadata": {
            "type": "decision", "created_at": _iso_days_ago(20)}},
        "r3": {"id": "r3", "memory": "plain three", "metadata": {"project": "alpha"}},
    }


def test_admin_list_pinned_first_orders_before_paging(monkeypatch: MonkeyPatch) -> None:
    client = _corpus_client(monkeypatch, _pinned_route_seed())
    try:
        assert _list_ids(client, pinned_first="true") == [
            "p2", "p3", "p1", "q1", "r1", "r2", "r3",
        ]
        pages = [
            client.get(
                "/admin/memories",
                params={"pinned_first": "true", "page": number, "page_size": 2},
            ).json()["items"]
            for number in (1, 2)
        ]
        assert [item["memory_id"] for item in pages[0]] == ["p2", "p3"]
        assert [item["memory_id"] for item in pages[1]] == ["p1", "q1"]
        assert [item["pinned"] for item in pages[1]] == [True, "pending"]
    finally:
        client.__exit__(None, None, None)


def test_admin_list_pinned_first_false_or_omitted_is_unchanged(
    monkeypatch: MonkeyPatch,
) -> None:
    client = _corpus_client(monkeypatch, _pinned_route_seed())
    try:
        omitted = _list_ids(client)
        assert _list_ids(client, pinned_first="false") == omitted
        assert omitted == ["p1", "p2", "p3", "q1", "r1", "r2", "r3"]
    finally:
        client.__exit__(None, None, None)


def test_admin_list_pinned_first_applies_sort_and_filters(monkeypatch: MonkeyPatch) -> None:
    client = _corpus_client(monkeypatch, _pinned_route_seed())
    try:
        assert _list_ids(client, pinned_first="true", sort="created_asc") == [
            "p1", "p3", "p2", "q1", "r2", "r1", "r3",
        ]
        assert _list_ids(client, pinned_first="true", type="decision") == [
            "p3", "p1", "r2",
        ]
        assert _list_ids(client, pinned_first="true", project="alpha") == [
            "p3", "q1", "r3",
        ]
        assert _list_ids(
            client, pinned_first="true", created_from=_iso_days_ago(6)
        ) == ["p2", "p3", "q1", "r1"]
    finally:
        client.__exit__(None, None, None)


def test_admin_list_pinned_total_reports_approved_pins_across_pages(
    monkeypatch: MonkeyPatch,
) -> None:
    client = _corpus_client(monkeypatch, _pinned_route_seed())
    try:
        body = client.get(
            "/admin/memories",
            params={"pinned_first": "true", "page": 1, "page_size": 1},
        ).json()
        assert body["total_items"] == 7
        assert body["pinned_total"] == 3
        assert client.get(
            "/admin/memories", params={"project": "alpha", "page_size": 1}
        ).json()["pinned_total"] == 1
        assert client.get(
            "/admin/memories", params={"pinned": "pending"}
        ).json()["pinned_total"] == 0
    finally:
        client.__exit__(None, None, None)


def test_admin_list_pinned_total_is_zero_without_pins(monkeypatch: MonkeyPatch) -> None:
    client = _corpus_client(monkeypatch)
    try:
        body = client.get("/admin/memories").json()
        assert body["pinned_total"] == 0
        assert set(body) == {
            "items", "page", "page_size", "total_items", "total_pages", "pinned_total",
        }
    finally:
        client.__exit__(None, None, None)


@pytest.mark.parametrize("value", ["maybe", "2"])
def test_admin_list_pinned_first_rejects_invalid_boolean(
    monkeypatch: MonkeyPatch, value: str
) -> None:
    client = _corpus_client(monkeypatch)
    try:
        response = client.get("/admin/memories", params={"pinned_first": value})
        assert response.status_code == 422
    finally:
        client.__exit__(None, None, None)


def test_admin_list_pinned_first_orders_postgres_fallback_rows(
    monkeypatch: MonkeyPatch,
) -> None:
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    class _GetAllEmptyMemory(_FakeMemory):
        def get_all(
            self, *, user_id: str | None = None, agent_id: str | None = None,
            run_id: str | None = None,
        ) -> list[dict[str, Any]]:
            return []

    server = importlib.reload(importlib.import_module("server"))
    app = server.create_app(memory_factory=_GetAllEmptyMemory, startup_enabled=False)
    fallback_rows: list[tuple[str, dict[str, Any]]] = [
        ("pg-plain", {"data": "plain", "user_id": "user-1",
                      "created_at": "2026-01-01T00:00:00Z"}),
        ("pg-pending", {"data": "pending", "user_id": "user-1", "pinned": "pending",
                        "created_at": "2026-03-01T00:00:00Z"}),
        ("pg-approved", {"data": "approved", "user_id": "user-1", "pinned": True,
                         "created_at": "2026-02-01T00:00:00Z"}),
    ]
    app.state.admin_service._postgres_fallback_query = MagicMock(
        return_value=fallback_rows
    )
    with TestClient(app) as client:
        client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)
        body = client.get(
            "/admin/memories",
            params={"pinned_first": "true", "page": 1, "page_size": 20},
        ).json()
    assert [item["memory_id"] for item in body["items"]] == [
        "pg-approved", "pg-pending", "pg-plain",
    ]
    assert body["pinned_total"] == 1


# -----------------------------------------------------------------------
# GET /admin/memories?visited=  (visit filter before paging)
# -----------------------------------------------------------------------


def _record_corpus_visits(client: Any, *memory_ids: str) -> None:
    store = client.app.state.admin_service._visit_store
    for memory_id in memory_ids:
        store.record_visit(memory_id, reason="detail_open")


def test_admin_list_visited_filter_keeps_visited_and_never_rows(
    monkeypatch: MonkeyPatch,
) -> None:
    client = _corpus_client(monkeypatch, _pinned_route_seed())
    try:
        _record_corpus_visits(client, "p2", "r1")
        assert _list_ids(client, visited="visited") == ["p2", "r1"]
        assert _list_ids(client, visited="never") == ["p1", "p3", "q1", "r2", "r3"]
        assert _list_ids(client) == ["p1", "p2", "p3", "q1", "r1", "r2", "r3"]
    finally:
        client.__exit__(None, None, None)


def test_admin_list_visited_combines_with_project_and_pinned_first(
    monkeypatch: MonkeyPatch,
) -> None:
    client = _corpus_client(monkeypatch, _pinned_route_seed())
    try:
        _record_corpus_visits(client, "p3", "q1", "p2")
        body = client.get(
            "/admin/memories",
            params={
                "project": "alpha", "pinned_first": "true",
                "visited": "visited", "page_size": 20,
            },
        ).json()
        assert [item["memory_id"] for item in body["items"]] == ["p3", "q1"]
        assert body["total_items"] == 2
        assert body["pinned_total"] == 1
        windowed = client.get(
            "/admin/memories",
            params={
                "created_from": _iso_days_ago(6), "pinned_first": "true",
                "visited": "visited", "page_size": 20,
            },
        ).json()
        assert [item["memory_id"] for item in windowed["items"]] == ["p2", "p3", "q1"]
        assert windowed["pinned_total"] == 2
    finally:
        client.__exit__(None, None, None)


def test_admin_list_visited_total_and_pages_reflect_filter(
    monkeypatch: MonkeyPatch,
) -> None:
    client = _corpus_client(monkeypatch, _pinned_route_seed())
    try:
        _record_corpus_visits(client, "p2", "r1")
        body = client.get(
            "/admin/memories",
            params={"visited": "never", "page": 2, "page_size": 2},
        ).json()
        assert body["total_items"] == 5
        assert body["total_pages"] == 3
        assert [item["memory_id"] for item in body["items"]] == ["q1", "r2"]
        assert [item["freshness"]["last_visited_at"] for item in body["items"]] == [
            None, None,
        ]
    finally:
        client.__exit__(None, None, None)


@pytest.mark.parametrize("value", ["maybe", "", "Visited", "1"])
def test_admin_list_visited_rejects_unknown_value(
    monkeypatch: MonkeyPatch, value: str
) -> None:
    client = _corpus_client(monkeypatch)
    try:
        response = client.get("/admin/memories", params={"visited": value})
        assert response.status_code == 422
    finally:
        client.__exit__(None, None, None)


def test_admin_list_visited_absent_is_unchanged(monkeypatch: MonkeyPatch) -> None:
    client = _corpus_client(monkeypatch, _pinned_route_seed())
    try:
        _record_corpus_visits(client, "p2")
        body = client.get("/admin/memories", params={"page_size": 2}).json()
        assert body["total_items"] == 7
        assert set(body) == {
            "items", "page", "page_size", "total_items", "total_pages", "pinned_total",
        }
    finally:
        client.__exit__(None, None, None)
