"""Route tests for ``/admin`` merge, move, copy and undo: token gate, status codes and shapes.

The repository is the in-memory fake from ``test_project_merge_service``; the
project names are injected so no mem0 or live Postgres is touched.
"""

from __future__ import annotations

import importlib
import sys
import uuid
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from pytest import MonkeyPatch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from services.admin_service import AdminService  # noqa: E402
from services.project_names import InMemoryProjectAliasStore  # noqa: E402
from test_project_merge_service import (  # noqa: E402
    NAMES,
    SRC,
    TGT,
    _corpus,
    _FakeRepository,
)

TOKEN = "merge-test-token"
AUTH = {"X-Admin-Token": TOKEN}

#: Route inputs must be UUIDs; the fake corpus names are mapped to stable UUIDs.
U: dict[str, str] = {
    name: str(uuid.uuid5(uuid.NAMESPACE_URL, name))
    for name in ("s-old", "s-plain", "s-dup-new", "t-dup-old", "t-other", "t-legacy")
}


@pytest.fixture
def merge_app(monkeypatch: MonkeyPatch) -> tuple[TestClient, _FakeRepository]:
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.setenv("MEM0_ADMIN_TOKEN", TOKEN)
    corpus = _corpus()
    repo = _FakeRepository([])
    repo.rows = {U[key]: value for key, value in corpus.rows.items()}
    routes_merge = importlib.import_module("routes_merge")
    monkeypatch.setattr(routes_merge, "_repository", lambda: repo)
    monkeypatch.setattr(routes_merge, "_project_names", lambda request: dict(NAMES))

    server = importlib.reload(importlib.import_module("server"))
    app = server.create_app(memory_factory=lambda config: None, startup_enabled=False)
    app.state.admin_service = AdminService(
        project_alias_store=InMemoryProjectAliasStore({SRC: "old-source-alias"}),
    )
    return TestClient(app), repo


def _merge_body(**overrides: Any) -> dict[str, Any]:
    body = {"source_hash": SRC, "target_hash": TGT, "confirm_name": "target-repo"}
    body.update(overrides)
    return body


def test_preview_is_open_and_returns_contract_shape(merge_app: tuple[TestClient, _FakeRepository]) -> None:
    client, _ = merge_app

    response = client.post(
        "/admin/projects/merge/preview", json={"source_hash": SRC, "target_hash": TGT}
    )

    assert response.status_code == 200
    body = response.json()
    assert body["to_move"] == 2
    assert body["exact_duplicates"] == 1
    assert body["pinned_in_source"] == 1
    assert body["will_set_project_id"] == "git:github.com/acme/target"
    assert body["duplicates"][0]["keep_id"] == U["t-dup-old"]
    assert body["target"]["name"] == "target-repo"
    assert body["source"]["count"] == 3


@pytest.mark.parametrize("payload", [
    {"source_hash": SRC, "target_hash": SRC},
    {"source_hash": "not-a-hash", "target_hash": TGT},
])
def test_preview_rejects_equal_or_invalid_hashes_with_422(
    merge_app: tuple[TestClient, _FakeRepository], payload: dict[str, str]
) -> None:
    client, _ = merge_app

    assert client.post("/admin/projects/merge/preview", json=payload).status_code == 422


def test_preview_unknown_project_is_404(merge_app: tuple[TestClient, _FakeRepository]) -> None:
    client, _ = merge_app

    response = client.post(
        "/admin/projects/merge/preview", json={"source_hash": SRC, "target_hash": "9" * 24}
    )

    assert response.status_code == 404


def test_merge_without_token_is_401_and_with_unset_secret_is_503(
    merge_app: tuple[TestClient, _FakeRepository], monkeypatch: MonkeyPatch
) -> None:
    client, repo = merge_app
    before = dict(repo.rows)

    assert client.post("/admin/projects/merge", json=_merge_body()).status_code == 401
    assert client.post(
        "/admin/projects/merge", json=_merge_body(), headers={"X-Admin-Token": "wrong"}
    ).status_code == 401
    monkeypatch.delenv("MEM0_ADMIN_TOKEN")
    response = client.post("/admin/projects/merge", json=_merge_body(), headers=AUTH)

    assert response.status_code == 503
    assert repo.rows == before


@pytest.mark.parametrize("path", ["/admin/memories/move", "/admin/memories/copy-to-project"])
def test_transfer_routes_require_token(
    merge_app: tuple[TestClient, _FakeRepository], path: str
) -> None:
    client, _ = merge_app

    response = client.post(path, json={"memory_ids": ["00000000-0000-0000-0000-000000000001"],
                                       "target_hash": TGT})

    assert response.status_code == 401


def test_merge_with_wrong_confirm_name_is_400(merge_app: tuple[TestClient, _FakeRepository]) -> None:
    client, repo = merge_app
    before = dict(repo.rows)

    response = client.post(
        "/admin/projects/merge", json=_merge_body(confirm_name="target"), headers=AUTH
    )

    assert response.status_code == 400
    assert repo.rows == before


def test_merge_then_list_then_undo_then_undo_again(
    merge_app: tuple[TestClient, _FakeRepository],
) -> None:
    client, repo = merge_app

    merged = client.post("/admin/projects/merge", json=_merge_body(), headers=AUTH)
    assert merged.status_code == 200
    merged_body = merged.json()
    assert merged_body["moved"] == 2
    assert merged_body["deleted_duplicates"] == 1
    assert merged_body["kept_pins"] == 0

    listing = client.get("/admin/merges")
    assert listing.status_code == 200
    entry = listing.json()[0]
    assert entry["id"] == merged_body["manifest_id"]
    assert entry["kind"] == "merge"
    assert entry["source"] == {"hash": SRC, "name": "source-repo"}
    assert entry["target"] == {"hash": TGT, "name": "target-repo"}
    assert entry["state"] == "active"

    undone = client.post(f"/admin/merges/{merged_body['manifest_id']}/undo", headers=AUTH)
    assert undone.status_code == 200
    assert undone.json() == {"restored": 2, "reinserted": 1, "conflicts": []}
    assert client.post(f"/admin/merges/{merged_body['manifest_id']}/undo", headers=AUTH).status_code == 409
    assert client.post(f"/admin/merges/{uuid.uuid4()}/undo", headers=AUTH).status_code == 404
    assert client.post("/admin/merges/not-a-uuid/undo", headers=AUTH).status_code == 404
    assert repo.payload(U["s-old"])["user_id"] == f"default-user:project:{SRC}"


def test_undo_conflict_is_409_with_reported_rows(
    merge_app: tuple[TestClient, _FakeRepository],
) -> None:
    client, repo = merge_app
    merged = client.post("/admin/projects/merge", json=_merge_body(), headers=AUTH).json()
    repo.payload(U["s-plain"])["user_id"] = f"default-user:project:{'3' * 24}"

    response = client.post(f"/admin/merges/{merged['manifest_id']}/undo", headers=AUTH)

    assert response.status_code == 409
    detail = response.json()["detail"]
    assert detail["code"] == "undo_conflict"
    assert detail["conflicts"] == [{"id": U["s-plain"], "reason": "changed_since_operation"}]


def test_move_validates_ids_and_limit(merge_app: tuple[TestClient, _FakeRepository]) -> None:
    client, _ = merge_app
    too_many = [str(uuid.uuid4()) for _ in range(201)]

    assert client.post("/admin/memories/move", json={"memory_ids": too_many, "target_hash": TGT},
                       headers=AUTH).status_code == 422
    assert client.post("/admin/memories/move", json={"memory_ids": ["nope"], "target_hash": TGT},
                       headers=AUTH).status_code == 422
    assert client.post("/admin/memories/move", json={"memory_ids": [], "target_hash": TGT},
                       headers=AUTH).status_code == 422


def test_move_reports_skipped_same_project_and_not_found(
    merge_app: tuple[TestClient, _FakeRepository],
) -> None:
    client, repo = merge_app
    missing = str(uuid.uuid4())

    response = client.post(
        "/admin/memories/move",
        json={"memory_ids": [U["s-plain"], U["t-other"], missing], "target_hash": TGT},
        headers=AUTH,
    )

    assert response.status_code == 200
    body = response.json()
    assert body["moved"] == 1
    assert body["skipped"] == [
        {"id": U["t-other"], "reason": "same_project"},
        {"id": missing, "reason": "not_found"},
    ]
    assert repo.payload(U["s-plain"])["user_id"] == f"default-user:project:{TGT}"


def test_copy_to_project_reports_copied_and_skipped(
    merge_app: tuple[TestClient, _FakeRepository],
) -> None:
    client, repo = merge_app
    before_ids = set(repo.rows)

    response = client.post(
        "/admin/memories/copy-to-project",
        json={"memory_ids": [U["s-old"], U["t-other"]], "target_hash": TGT},
        headers=AUTH,
    )

    assert response.status_code == 200
    body = response.json()
    assert body["copied"] == 1
    assert body["skipped"] == [{"id": U["t-other"], "reason": "same_project"}]
    assert len(set(repo.rows) - before_ids) == 1


def test_unknown_target_project_is_404_for_transfers(
    merge_app: tuple[TestClient, _FakeRepository],
) -> None:
    client, _ = merge_app

    response = client.post(
        "/admin/memories/move",
        json={"memory_ids": [U["s-plain"]], "target_hash": "9" * 24},
        headers=AUTH,
    )

    assert response.status_code == 404


def test_undo_conflict_detail_offers_partial_undo_with_restorable_count(
    merge_app: tuple[TestClient, _FakeRepository],
) -> None:
    client, repo = merge_app
    merged = client.post("/admin/projects/merge", json=_merge_body(), headers=AUTH).json()
    repo.payload(U["s-plain"])["user_id"] = f"default-user:project:{'3' * 24}"

    response = client.post(f"/admin/merges/{merged['manifest_id']}/undo", headers=AUTH)

    detail = response.json()["detail"]
    assert detail["restorable"] == 2
    assert detail["can_skip_conflicts"] is True
    assert detail["conflicts"] == [{"id": U["s-plain"], "reason": "changed_since_operation"}]


def test_partial_undo_over_http_restores_the_rest_and_reports_skipped(
    merge_app: tuple[TestClient, _FakeRepository],
) -> None:
    client, repo = merge_app
    merged = client.post("/admin/projects/merge", json=_merge_body(), headers=AUTH).json()
    repo.payload(U["s-plain"])["user_id"] = f"default-user:project:{'3' * 24}"

    response = client.post(
        f"/admin/merges/{merged['manifest_id']}/undo",
        json={"skip_conflicts": True},
        headers=AUTH,
    )

    assert response.status_code == 200
    assert response.json() == {
        "restored": 1,
        "reinserted": 1,
        "conflicts": [{"id": U["s-plain"], "reason": "changed_since_operation"}],
        "skipped": 1,
    }
    assert repo.payload(U["s-old"])["user_id"] == f"default-user:project:{SRC}"
    again = client.post(
        f"/admin/merges/{merged['manifest_id']}/undo",
        json={"skip_conflicts": True},
        headers=AUTH,
    )
    assert again.status_code == 409


def test_undo_body_is_optional_and_defaults_to_all_or_nothing(
    merge_app: tuple[TestClient, _FakeRepository],
) -> None:
    client, repo = merge_app
    merged = client.post("/admin/projects/merge", json=_merge_body(), headers=AUTH).json()
    repo.payload(U["s-plain"])["user_id"] = f"default-user:project:{'3' * 24}"

    response = client.post(
        f"/admin/merges/{merged['manifest_id']}/undo",
        json={"skip_conflicts": False},
        headers=AUTH,
    )

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "undo_conflict"


@pytest.mark.parametrize("headers", [{}, {"X-Admin-Token": "wrong"}])
def test_partial_undo_is_token_gated(
    merge_app: tuple[TestClient, _FakeRepository], headers: dict[str, str]
) -> None:
    client, _ = merge_app
    merged = client.post("/admin/projects/merge", json=_merge_body(), headers=AUTH).json()

    response = client.post(
        f"/admin/merges/{merged['manifest_id']}/undo",
        json={"skip_conflicts": True},
        headers=headers,
    )

    assert response.status_code == 401
    assert client.get("/admin/merges").json()[0]["state"] == "active"
