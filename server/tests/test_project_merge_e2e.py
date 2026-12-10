"""End-to-end ``/admin`` merge, move, copy and undo over HTTP against real Postgres.

A FastAPI ``TestClient`` drives the routes; the rows live in a throwaway pgvector
table from the ``tables`` fixture in ``test_project_merge_pg``.  Project names come
from the real corpus scan (the admin fallback reads the same table through the
``POSTGRES_*`` variables, which this module points at ``MEM0_TEST_PG_DSN``).
Skipped without ``MEM0_TEST_PG_DSN``.  Never point this at the live stack.
"""

from __future__ import annotations

import importlib
import sys
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import psycopg
import pytest
from fastapi.testclient import TestClient
from pytest import MonkeyPatch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from services.admin_service import AdminService  # noqa: E402
from services.project_merge_service import PostgresMergeRepository  # noqa: E402
from services.project_names import InMemoryProjectAliasStore  # noqa: E402
from test_project_merge_pg import (  # noqa: E402
    DSN,
    SRC,
    SRC_USER,
    TGT,
    TGT_USER,
    PgTables,
    _payload,
    _seed,
    tables,  # pytest fixture, re-exported for this module
)

pytestmark = pytest.mark.skipif(not DSN, reason="MEM0_TEST_PG_DSN not set")

TOKEN = "merge-e2e-token"
AUTH = {"X-Admin-Token": TOKEN}


class _EmptyMemory:
    """The admin fallback reads Postgres when mem0 returns nothing, which is the case here."""

    def get_all(self) -> list[Any]:
        return []


@pytest.fixture
def client(monkeypatch: MonkeyPatch, tables: PgTables) -> Iterator[TestClient]:
    """A test client whose merge repository and project scan both use the throwaway tables."""
    dsn = urlparse(DSN or "")
    monkeypatch.setenv("MEM0_ADMIN_TOKEN", TOKEN)
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.setenv("POSTGRES_HOST", dsn.hostname or "localhost")
    monkeypatch.setenv("POSTGRES_PORT", str(dsn.port or 5432))
    monkeypatch.setenv("POSTGRES_USER", dsn.username or "postgres")
    monkeypatch.setenv("POSTGRES_PASSWORD", dsn.password or "")
    monkeypatch.setenv("POSTGRES_DB", (dsn.path or "/postgres").lstrip("/"))

    routes_merge = importlib.import_module("routes_merge")
    monkeypatch.setattr(
        routes_merge,
        "_repository",
        lambda: PostgresMergeRepository(table=tables.rows, manifest_table=tables.manifests),
    )
    server = importlib.reload(importlib.import_module("server"))
    app = server.create_app(memory_factory=lambda config: None, startup_enabled=False)
    app.state.memory = _EmptyMemory()
    app.state.admin_service = AdminService(project_alias_store=InMemoryProjectAliasStore())
    with TestClient(app) as test_client:
        yield test_client


def test_preview_merge_list_and_undo_over_http(client: TestClient, tables: PgTables) -> None:
    ids = _seed(tables)
    preview = client.post("/admin/projects/merge/preview", json={"source_hash": SRC, "target_hash": TGT})
    assert preview.status_code == 200
    assert preview.json()["to_move"] == 2
    assert preview.json()["exact_duplicates"] == 1
    target_name = preview.json()["target"]["name"]

    body = {"source_hash": SRC, "target_hash": TGT, "confirm_name": target_name}
    assert client.post("/admin/projects/merge", json=body).status_code == 401
    merged = client.post("/admin/projects/merge", json=body, headers=AUTH)
    assert merged.status_code == 200
    manifest_id = merged.json()["manifest_id"]
    assert merged.json() == {
        "manifest_id": manifest_id, "moved": 2, "deleted_duplicates": 1, "kept_pins": 0,
    }
    assert _payload(tables, ids["s-plain"])["user_id"] == TGT_USER

    listed = client.get("/admin/merges").json()
    assert listed[0]["id"] == manifest_id
    assert listed[0]["kind"] == "merge"
    assert listed[0]["state"] == "active"
    assert listed[0]["moved"] == 2
    assert listed[0]["deleted"] == 1

    assert client.post(f"/admin/merges/{manifest_id}/undo").status_code == 401
    undone = client.post(f"/admin/merges/{manifest_id}/undo", headers=AUTH)
    assert undone.status_code == 200
    assert undone.json() == {"restored": 2, "reinserted": 1, "conflicts": []}
    assert _payload(tables, ids["s-plain"])["user_id"] == SRC_USER

    assert client.get("/admin/merges").json()[0]["state"] == "undone"
    again = client.post(f"/admin/merges/{manifest_id}/undo", headers=AUTH)
    assert again.status_code == 409


def test_undo_after_a_later_change_is_refused_with_conflicts_and_changes_nothing(
    client: TestClient, tables: PgTables
) -> None:
    ids = _seed(tables)
    body = {"source_hash": SRC, "target_hash": TGT, "confirm_name": client.post(
        "/admin/projects/merge/preview", json={"source_hash": SRC, "target_hash": TGT}
    ).json()["target"]["name"]}
    manifest_id = client.post("/admin/projects/merge", json=body, headers=AUTH).json()["manifest_id"]
    other_user = f"someone:project:{'9' * 24}"
    with psycopg.connect(DSN, autocommit=True) as connection:
        connection.execute(
            f"UPDATE {tables.rows} SET payload = jsonb_set(payload, '{{user_id}}', %s::jsonb) WHERE id = %s::uuid",
            (f'"{other_user}"', ids["s-plain"]),
        )

    refused = client.post(f"/admin/merges/{manifest_id}/undo", headers=AUTH)

    assert refused.status_code == 409
    detail = refused.json()["detail"]
    assert detail["code"] == "undo_conflict"
    assert detail["conflicts"] == [{"id": ids["s-plain"], "reason": "changed_since_operation"}]
    assert client.get("/admin/merges").json()[0]["state"] == "active"


def test_move_and_copy_to_project_over_http_then_undo_each(client: TestClient, tables: PgTables) -> None:
    ids = _seed(tables)
    body = {"memory_ids": [ids["s-plain"], ids["t-other"], str(uuid.uuid4())], "target_hash": TGT}

    assert client.post("/admin/memories/move", json=body).status_code == 401
    moved = client.post("/admin/memories/move", json=body, headers=AUTH)

    assert moved.status_code == 200
    move = moved.json()
    assert move["moved"] == 1
    assert {(item["id"], item["reason"]) for item in move["skipped"]} == {
        (ids["t-other"], "same_project"),
        (body["memory_ids"][2], "not_found"),
    }
    assert _payload(tables, ids["s-plain"])["user_id"] == TGT_USER

    copied = client.post(
        "/admin/memories/copy-to-project",
        json={"memory_ids": [ids["s-pin"]], "target_hash": TGT},
        headers=AUTH,
    )
    assert copied.status_code == 200
    assert copied.json()["copied"] == 1
    assert copied.json()["skipped"] == []
    assert _payload(tables, ids["s-pin"])["user_id"] == SRC_USER

    listed = client.get("/admin/merges").json()
    assert [entry["kind"] for entry in listed[:2]] == ["copy", "move"]
    assert all(entry["state"] == "active" for entry in listed[:2])

    undo_copy = client.post(f"/admin/merges/{copied.json()['manifest_id']}/undo", headers=AUTH)
    assert undo_copy.status_code == 200
    assert undo_copy.json()["conflicts"] == []
    undo_move = client.post(f"/admin/merges/{move['manifest_id']}/undo", headers=AUTH)
    assert undo_move.status_code == 200
    assert _payload(tables, ids["s-plain"])["user_id"] == SRC_USER
