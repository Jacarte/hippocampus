"""HTTP contract for ``/admin/rework``: admin-token gating, body validation and a run end to end.

Gating and validation tests never reach Postgres. The end-to-end test needs
``MEM0_TEST_PG_DSN`` (a throwaway pgvector database) and skips without it.
"""

from __future__ import annotations

import importlib
import json
import math
import os
import time
import uuid
from collections.abc import Iterator
from typing import Any

import pytest
from fastapi.testclient import TestClient
from pytest import MonkeyPatch

from services import pg_conn

_ADMIN_TOKEN = "rework-test-token"
_PROJECT_HASH = "abcdef012345"
_PROJECT_USER = f"default-user:project:{_PROJECT_HASH}"

requires_pg = pytest.mark.skipif(
    not os.environ.get("MEM0_TEST_PG_DSN"),
    reason="set MEM0_TEST_PG_DSN to a throwaway pgvector database",
)


class _StubLLM:
    def generate_response(self, messages: list[dict[str, str]]) -> str:
        return "[]"


class _StubMemory:
    def __init__(self) -> None:
        self.llm = _StubLLM()


def _app(monkeypatch: MonkeyPatch, token: str | None) -> TestClient:
    if token is None:
        monkeypatch.delenv("MEM0_ADMIN_TOKEN", raising=False)
    else:
        monkeypatch.setenv("MEM0_ADMIN_TOKEN", token)
    server = importlib.import_module("server")
    app = server.create_app(memory_factory=lambda _config: _StubMemory(), startup_enabled=False)
    app.state.memory = _StubMemory()
    return TestClient(app)


_MUTATING: list[tuple[str, str, Any]] = [
    ("post", "/admin/rework/runs", {"project_hash": _PROJECT_HASH}),
    ("post", f"/admin/rework/runs/{uuid.uuid4()}/cancel", None),
    ("post", f"/admin/rework/proposals/{uuid.uuid4()}/apply", None),
    ("post", f"/admin/rework/proposals/{uuid.uuid4()}/reject", None),
    ("post", f"/admin/rework/proposals/{uuid.uuid4()}/undo", None),
    ("post", f"/admin/rework/proposals/{uuid.uuid4()}/delete", None),
    ("post", f"/admin/rework/proposals/{uuid.uuid4()}/reopen", None),
    ("post", f"/admin/rework/runs/{uuid.uuid4()}/bulk", {"action": "apply"}),
    ("post", f"/admin/rework/runs/{uuid.uuid4()}/bulk/cancel", None),
]


@pytest.mark.parametrize(("method", "path", "body"), _MUTATING)
def test_mutating_rework_routes_refuse_a_wrong_or_missing_token(
    monkeypatch: MonkeyPatch, method: str, path: str, body: Any
) -> None:
    client = _app(monkeypatch, _ADMIN_TOKEN)

    missing = client.request(method, path, json=body)
    wrong = client.request(method, path, json=body, headers={"X-Admin-Token": "nope"})

    assert missing.status_code == 401
    assert wrong.status_code == 401


@pytest.mark.parametrize(("method", "path", "body"), _MUTATING)
def test_mutating_rework_routes_fail_closed_without_configured_token(
    monkeypatch: MonkeyPatch, method: str, path: str, body: Any
) -> None:
    client = _app(monkeypatch, None)

    response = client.request(method, path, json=body, headers={"X-Admin-Token": "anything"})

    assert response.status_code == 503
    assert response.json()["detail"] == "pin approval disabled: set MEM0_ADMIN_TOKEN"


@pytest.mark.parametrize(
    "body",
    [
        {},
        {"project_hash": _PROJECT_HASH, "memory_ids": [str(uuid.uuid4())]},
        {"project_hash": "NOT-HEX"},
        {"memory_ids": []},
        {"memory_ids": ["not-a-uuid"]},
        {"memory_ids": [str(uuid.uuid4()) for _ in range(201)]},
    ],
)
def test_create_run_validates_scope(monkeypatch: MonkeyPatch, body: dict[str, Any]) -> None:
    client = _app(monkeypatch, _ADMIN_TOKEN)

    response = client.post(
        "/admin/rework/runs", json=body, headers={"X-Admin-Token": _ADMIN_TOKEN}
    )

    assert response.status_code == 422


def test_list_proposals_rejects_unknown_status(monkeypatch: MonkeyPatch) -> None:
    client = _app(monkeypatch, _ADMIN_TOKEN)

    response = client.get("/admin/rework/proposals", params={"status": "maybe"})

    assert response.status_code == 422


@pytest.mark.parametrize("pin_demoted", [True, False])
def test_apply_response_reports_whether_an_approved_pin_was_demoted(
    monkeypatch: MonkeyPatch, pin_demoted: bool
) -> None:
    from services import rework_service

    client = _app(monkeypatch, _ADMIN_TOKEN)
    monkeypatch.setattr(
        rework_service.ReworkService, "apply_proposal",
        lambda self, memory, proposal_id, new_text=None: rework_service.ApplyOutcome("applied", pin_demoted),
    )

    response = client.post(
        f"/admin/rework/proposals/{uuid.uuid4()}/apply",
        headers={"X-Admin-Token": _ADMIN_TOKEN},
    )

    assert response.status_code == 200
    assert response.json() == {"status": "applied", "pin_demoted": pin_demoted}


def test_apply_rejects_blank_edited_text(monkeypatch: MonkeyPatch) -> None:
    client = _app(monkeypatch, _ADMIN_TOKEN)

    response = client.post(
        f"/admin/rework/proposals/{uuid.uuid4()}/apply",
        json={"new_text": ""},
        headers={"X-Admin-Token": _ADMIN_TOKEN},
    )

    assert response.status_code == 422


@pytest.fixture
def pg_routes_table(monkeypatch: MonkeyPatch, rework_table_names: tuple[str, str]) -> Iterator[str]:
    """Memory table for one test; the rework tables come from the conftest fixture (unique names)."""
    name = f"rework_routes_{uuid.uuid4().hex[:10]}"
    monkeypatch.setenv("POSTGRES_COLLECTION", name)
    with pg_conn.transaction() as conn, conn.cursor() as cur:
        cur.execute("CREATE EXTENSION IF NOT EXISTS vector")
        cur.execute(f"CREATE TABLE {name} (id uuid primary key, vector vector(1024), payload jsonb)")
    try:
        yield name
    finally:
        with pg_conn.transaction() as conn, conn.cursor() as cur:
            cur.execute(f"DROP TABLE IF EXISTS {name}")


def test_proposal_items_pass_the_pin_state_through_and_default_to_null(monkeypatch: MonkeyPatch) -> None:
    from services import rework_service

    memory = {"memory_id": str(uuid.uuid4()), "text": "t", "project": None}
    proposal = {"id": str(uuid.uuid4()), "run_id": str(uuid.uuid4()), "action": "UPDATE", "reason": "r",
                "confidence": None, "items": [dict(memory, pinned=True), dict(memory, pinned="pending"),
                                              dict(memory)],
                "new_text": None, "status": "pending"}
    monkeypatch.setattr(
        rework_service.ReworkService,
        "list_proposals",
        lambda self, **kwargs: {"items": [proposal], "page": 1, "page_size": 20, "total_items": 1,
                                "counts": {"pending": 1, "applied": 0, "rejected": 0, "error": 0, "undone": 0,
                                           "deleted": 0}},
    )
    client = _app(monkeypatch, _ADMIN_TOKEN)

    items = client.get("/admin/rework/proposals").json()["items"][0]["items"]

    assert [item["pinned"] for item in items] == [True, "pending", None]


def test_proposal_listing_reuses_one_corpus_scan_across_requests(monkeypatch: MonkeyPatch) -> None:
    from services import rework_service
    from services.admin_service import AdminService

    scans: list[int] = []

    def counted_scan(self: AdminService, memory_instance: Any) -> list[dict[str, Any]]:
        scans.append(1)
        return []

    monkeypatch.setattr(AdminService, "_load_unscoped_records", counted_scan)
    monkeypatch.setattr(
        rework_service.ReworkService,
        "list_proposals",
        lambda self, **kwargs: {"items": [], "page": 1, "page_size": 50, "total_items": 0,
                                "counts": {"pending": 0, "applied": 0, "rejected": 0,
                                           "error": 0, "undone": 0}},
    )
    client = _app(monkeypatch, _ADMIN_TOKEN)

    for _ in range(3):
        assert client.get("/admin/rework/proposals").status_code == 200

    assert len(scans) == 1


@requires_pg
def test_run_end_to_end_over_http(monkeypatch: MonkeyPatch, pg_routes_table: str) -> None:
    for offset, text in ((0.0, "alpha fact"), (0.1, "alpha fact again")):
        vector = [0.0] * 1024
        vector[0], vector[1] = math.cos(offset), math.sin(offset)
        literal = "[" + ",".join(repr(x) for x in vector) + "]"
        with pg_conn.transaction() as conn, conn.cursor() as cur:
            cur.execute(
                f"INSERT INTO {pg_routes_table} (id, vector, payload) VALUES (%s::uuid, %s::vector, %s::jsonb)",
                (str(uuid.uuid4()), literal, json.dumps({"data": text, "user_id": _PROJECT_USER,
                                                         "created_at": f"2026-01-0{int(offset * 10) + 1}T00:00:00+00:00"})),
            )
    client = _app(monkeypatch, _ADMIN_TOKEN)
    headers = {"X-Admin-Token": _ADMIN_TOKEN}

    created = client.post("/admin/rework/runs", json={"project_hash": _PROJECT_HASH}, headers=headers)
    assert created.status_code == 200
    run_id = created.json()["run_id"]

    state: dict[str, Any] = {}
    for _ in range(100):
        state = client.get(f"/admin/rework/runs/{run_id}").json()
        if state["state"] not in ("queued", "running"):
            break
        time.sleep(0.05)
    assert state["state"] == "done"
    assert state["groups_total"] == 1
    assert state["calls"] == 1
    assert state["proposals"]["pending"] == 0

    cancelled = client.post(f"/admin/rework/runs/{run_id}/cancel", headers=headers)
    assert cancelled.json() == {"state": "done"}

    listing = client.get("/admin/rework/proposals", params={"run_id": run_id})
    assert listing.status_code == 200
    assert listing.json()["total_items"] == 0

    missing = client.post(f"/admin/rework/proposals/{uuid.uuid4()}/reject", headers=headers)
    assert missing.status_code == 404
    unknown_run = client.get(f"/admin/rework/runs/{uuid.uuid4()}")
    assert unknown_run.status_code == 404


_BULK_IDLE = {"action": "reject", "state": "done", "total": 2, "done": 2, "failed": 0, "failed_reasons": {}, "pins_demoted": 0}


def test_bulk_rejects_an_unknown_action(monkeypatch: MonkeyPatch) -> None:
    client = _app(monkeypatch, _ADMIN_TOKEN)

    response = client.post(
        f"/admin/rework/runs/{uuid.uuid4()}/bulk",
        json={"action": "undo"},
        headers={"X-Admin-Token": _ADMIN_TOKEN},
    )

    assert response.status_code == 422


def test_bulk_start_returns_202_with_the_bulk_state(monkeypatch: MonkeyPatch) -> None:
    from services import rework_service

    started: list[tuple[str, str]] = []
    monkeypatch.setattr(
        rework_service.ReworkService, "start_bulk",
        lambda self, run_id, action: {**_BULK_IDLE, "action": action, "state": "running", "done": 0},
    )
    monkeypatch.setattr(
        rework_service.ReworkService, "start_bulk_thread",
        lambda self, memory, run_id, action: started.append((run_id, action)),
    )
    client = _app(monkeypatch, _ADMIN_TOKEN)
    run_id = str(uuid.uuid4())

    response = client.post(
        f"/admin/rework/runs/{run_id}/bulk", json={"action": "apply"},
        headers={"X-Admin-Token": _ADMIN_TOKEN},
    )

    assert response.status_code == 202
    assert response.json() == {"bulk": {"action": "apply", "state": "running", "total": 2, "done": 0,
                                        "failed": 0, "failed_reasons": {}, "pins_demoted": 0}}
    assert started == [(run_id, "apply")]


def test_bulk_start_conflict_is_409_and_cancel_without_a_bulk_is_409(monkeypatch: MonkeyPatch) -> None:
    from services import rework_service

    def refuse(self: Any, *args: Any) -> Any:
        raise rework_service.ReworkConflictError("a bulk action is already running for this run")

    monkeypatch.setattr(rework_service.ReworkService, "start_bulk", refuse)
    monkeypatch.setattr(rework_service.ReworkService, "cancel_bulk", refuse)
    client = _app(monkeypatch, _ADMIN_TOKEN)
    headers = {"X-Admin-Token": _ADMIN_TOKEN}

    started = client.post(f"/admin/rework/runs/{uuid.uuid4()}/bulk", json={"action": "reject"}, headers=headers)
    cancelled = client.post(f"/admin/rework/runs/{uuid.uuid4()}/bulk/cancel", headers=headers)

    assert started.status_code == 409
    assert started.json()["detail"]["code"] == "rework_conflict"
    assert cancelled.status_code == 409


def test_runs_listing_and_detail_return_the_run_item_shape(monkeypatch: MonkeyPatch) -> None:
    from services import rework_service
    from services.admin_service import AdminService

    run = {
        "id": str(uuid.uuid4()), "state": "done",
        "scope": {"kind": "project", "project": {"hash": _PROJECT_HASH, "name": "gluepay-core"},
                  "memory_count": 4},
        "created_at": "2026-12-10T09:00:00Z", "finished_at": "2026-12-10T09:01:00Z",
        "groups_total": 2, "groups_done": 2, "calls": 2, "call_cap": 300,
        "proposals": {"pending": 1, "applied": 0, "rejected": 1, "error": 0, "undone": 0, "deleted": 0},
        "bulk": None,
        "failure_reason": None,
    }
    monkeypatch.setattr(
        rework_service.ReworkService, "list_runs",
        lambda self, **kwargs: {"items": [run], "total_items": 1, "page": 1, "page_size": 20},
    )
    monkeypatch.setattr(rework_service.ReworkService, "get_run", lambda self, run_id, names=None: run)
    monkeypatch.setattr(
        AdminService, "cached_project_names", lambda self, memory: {_PROJECT_HASH: "gluepay-core"}
    )
    client = _app(monkeypatch, _ADMIN_TOKEN)

    listing = client.get("/admin/rework/runs", params={"page": 1, "page_size": 20})
    detail = client.get(f"/admin/rework/runs/{run['id']}")

    assert listing.status_code == 200
    assert listing.json() == {"items": [run], "total_items": 1, "page": 1, "page_size": 20}
    assert detail.status_code == 200
    assert detail.json() == run
    assert client.get("/admin/rework/runs", params={"page_size": 101}).status_code == 422


def test_proposals_listing_validates_sort(monkeypatch: MonkeyPatch) -> None:
    client = _app(monkeypatch, _ADMIN_TOKEN)

    assert client.get("/admin/rework/proposals", params={"sort": "name"}).status_code == 422


@requires_pg
def test_proposals_listing_accepts_confidence_as_an_alias_of_confidence_desc(
    monkeypatch: MonkeyPatch, pg_routes_table: str
) -> None:
    client = _app(monkeypatch, _ADMIN_TOKEN)

    for sort in ("confidence", "confidence_desc", "confidence_asc", "action", "created"):
        assert client.get("/admin/rework/proposals", params={"sort": sort}).status_code == 200, sort


@requires_pg
def test_bulk_apply_over_http_reports_progress_until_done(
    monkeypatch: MonkeyPatch, pg_routes_table: str
) -> None:
    ids = []
    for index, (offset, text) in enumerate(((0.0, "beta fact"), (0.1, "beta fact twin"),
                                            (1.5, "gamma fact"), (1.6, "gamma fact twin"))):
        vector = [0.0] * 1024
        vector[index // 2 * 2], vector[index // 2 * 2 + 1] = math.cos(offset), math.sin(offset)
        literal = "[" + ",".join(repr(x) for x in vector) + "]"
        memory_id = str(uuid.uuid4())
        ids.append(memory_id)
        with pg_conn.transaction() as conn, conn.cursor() as cur:
            cur.execute(
                f"INSERT INTO {pg_routes_table} (id, vector, payload) VALUES (%s::uuid, %s::vector, %s::jsonb)",
                (memory_id, literal, json.dumps({"data": text, "user_id": _PROJECT_USER,
                                                 "created_at": f"2026-01-0{index + 1}T00:00:00+00:00"})),
            )
    replies = [
        json.dumps([{"action": "DROP", "target_ids": [ids[1]], "reason": "dup", "confidence": 0.9}]),
        json.dumps([{"action": "DROP", "target_ids": [ids[3]], "reason": "dup", "confidence": 0.8}]),
    ]
    class _ScriptedLLM:
        def generate_response(self, messages: list[dict[str, str]]) -> str:
            return replies.pop(0) if replies else "[]"

    class _ScriptedMemory:
        def __init__(self) -> None:
            self.llm = _ScriptedLLM()

    client = _app(monkeypatch, _ADMIN_TOKEN)
    client.app.state.memory = _ScriptedMemory()
    headers = {"X-Admin-Token": _ADMIN_TOKEN}

    created = client.post("/admin/rework/runs", json={"project_hash": _PROJECT_HASH}, headers=headers)
    run_id = created.json()["run_id"]
    for _ in range(200):
        state = client.get(f"/admin/rework/runs/{run_id}").json()
        if state["state"] not in ("queued", "running"):
            break
        time.sleep(0.05)
    assert state["scope"]["memory_count"] == 4
    assert state["proposals"]["pending"] == 2

    started = client.post(f"/admin/rework/runs/{run_id}/bulk", json={"action": "apply"}, headers=headers)
    assert started.status_code == 202
    bulk: dict[str, Any] = {}
    for _ in range(200):
        bulk = client.get(f"/admin/rework/runs/{run_id}").json()["bulk"]
        if bulk["state"] != "running":
            break
        time.sleep(0.05)
    assert bulk == {"action": "apply", "state": "done", "total": 2, "done": 2, "failed": 0,
                    "failed_reasons": {}, "pins_demoted": 0}
    listing = client.get("/admin/rework/proposals", params={"run_id": run_id, "status": "pending"})
    assert listing.json()["counts"] == {"pending": 0, "applied": 2, "rejected": 0, "error": 0, "undone": 0, "deleted": 0}
    assert listing.json()["total_items"] == 0


def test_delete_body_must_name_at_least_one_memory(monkeypatch: MonkeyPatch) -> None:
    client = _app(monkeypatch, _ADMIN_TOKEN)
    headers = {"X-Admin-Token": _ADMIN_TOKEN}
    proposal = f"/admin/rework/proposals/{uuid.uuid4()}/delete"

    assert client.post(proposal, json={"memory_ids": []}, headers=headers).status_code == 422
    assert client.post(proposal, json={"memory_ids": ["not-a-uuid"]}, headers=headers).status_code == 422


@requires_pg
def test_delete_undo_and_reopen_over_http(monkeypatch: MonkeyPatch, pg_routes_table: str) -> None:
    keep_id, drop_id = str(uuid.uuid4()), str(uuid.uuid4())
    for memory_id, offset, text, created in ((keep_id, 0.0, "gamma fact", "2026-01-01"),
                                             (drop_id, 0.1, "gamma fact twin", "2026-01-02")):
        vector = [0.0] * 1024
        vector[0], vector[1] = math.cos(offset), math.sin(offset)
        literal = "[" + ",".join(repr(x) for x in vector) + "]"
        with pg_conn.transaction() as conn, conn.cursor() as cur:
            cur.execute(
                f"INSERT INTO {pg_routes_table} (id, vector, payload) VALUES (%s::uuid, %s::vector, %s::jsonb)",
                (memory_id, literal, json.dumps({"data": text, "user_id": _PROJECT_USER,
                                                 "created_at": f"{created}T00:00:00+00:00"})),
            )
    reply = json.dumps([{"action": "DROP", "target_ids": [drop_id], "reason": "dup", "confidence": 0.9}])

    class _ScriptedLLM:
        def generate_response(self, messages: list[dict[str, str]]) -> str:
            return reply

    class _ScriptedMemory:
        def __init__(self) -> None:
            self.llm = _ScriptedLLM()

    client = _app(monkeypatch, _ADMIN_TOKEN)
    client.app.state.memory = _ScriptedMemory()
    headers = {"X-Admin-Token": _ADMIN_TOKEN}
    run_id = client.post("/admin/rework/runs", json={"project_hash": _PROJECT_HASH}, headers=headers).json()["run_id"]
    for _ in range(200):
        if client.get(f"/admin/rework/runs/{run_id}").json()["state"] not in ("queued", "running"):
            break
        time.sleep(0.05)
    proposal_id = client.get("/admin/rework/proposals", params={"run_id": run_id, "status": "pending"}).json()["items"][0]["id"]

    deleted = client.post(f"/admin/rework/proposals/{proposal_id}/delete", headers=headers)
    assert deleted.status_code == 200
    assert deleted.json() == {"status": "deleted", "deleted": 1}
    listing = client.get("/admin/rework/proposals", params={"status": "deleted"}).json()
    assert listing["total_items"] == 1
    assert listing["counts"]["deleted"] == 1
    assert client.post(f"/admin/rework/proposals/{proposal_id}/delete", headers=headers).status_code == 409
    assert client.post(f"/admin/rework/proposals/{proposal_id}/reopen", headers=headers).status_code == 409

    assert client.post(f"/admin/rework/proposals/{proposal_id}/undo", headers=headers).json() == {"status": "pending"}
    assert client.post(f"/admin/rework/proposals/{proposal_id}/reject", headers=headers).json() == {"status": "rejected"}
    assert client.post(f"/admin/rework/proposals/{proposal_id}/reopen", headers=headers).json() == {"status": "pending"}
    assert client.post(f"/admin/rework/proposals/{proposal_id}/reopen", headers=headers).status_code == 409

    bulk = client.post(f"/admin/rework/runs/{run_id}/bulk", json={"action": "reject"}, headers=headers)
    assert bulk.status_code == 202
    for _ in range(200):
        state = client.get(f"/admin/rework/runs/{run_id}").json()["bulk"]
        if state["state"] != "running":
            break
        time.sleep(0.05)
    assert state["state"] == "done"
    reopened = client.post(f"/admin/rework/runs/{run_id}/bulk", json={"action": "reopen"}, headers=headers)
    assert reopened.status_code == 202
    for _ in range(200):
        bulk_state = client.get(f"/admin/rework/runs/{run_id}").json()["bulk"]
        if bulk_state["state"] != "running":
            break
        time.sleep(0.05)
    assert bulk_state == {"action": "reopen", "state": "done", "total": 1, "done": 1, "failed": 0,
                          "failed_reasons": {}, "pins_demoted": 0}
    assert client.get(f"/admin/rework/runs/{run_id}").json()["proposals"]["pending"] == 1
