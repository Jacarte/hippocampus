"""Route tests for ``POST /admin/projects/{hash}/delete`` and its preview.

The repository is the in-memory fake with the delete corpus; project names are
injected, so no mem0 or live Postgres is touched.
"""

from __future__ import annotations

import importlib
import sys
from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from pytest import MonkeyPatch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from services.admin_service import AdminService  # noqa: E402
from services.project_names import InMemoryProjectAliasStore  # noqa: E402
from test_project_delete_service import delete_corpus  # noqa: E402
from test_project_merge_service import NAMES, SRC, TGT, _FakeRepository  # noqa: E402

TOKEN = "delete-test-token"
AUTH = {"X-Admin-Token": TOKEN}
DELETE_PATH = f"/admin/projects/{SRC}/delete"
PREVIEW_PATH = f"/admin/projects/{SRC}/delete/preview"


@pytest.fixture
def delete_app(monkeypatch: MonkeyPatch) -> Iterator[tuple[TestClient, _FakeRepository]]:
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.setenv("MEM0_ADMIN_TOKEN", TOKEN)
    repo = delete_corpus()
    routes_merge = importlib.import_module("routes_merge")
    monkeypatch.setattr(routes_merge, "_repository", lambda: repo)
    monkeypatch.setattr(routes_merge, "_project_names", lambda request: dict(NAMES))

    server = importlib.reload(importlib.import_module("server"))
    app = server.create_app(memory_factory=lambda config: None, startup_enabled=False)
    app.state.admin_service = AdminService(
        project_alias_store=InMemoryProjectAliasStore({SRC: "old-source-alias"}),
    )
    yield TestClient(app), repo


def test_preview_is_open_and_returns_the_contract_shape(
    delete_app: tuple[TestClient, _FakeRepository],
) -> None:
    client, repo = delete_app
    before = dict(repo.rows)

    response = client.post(PREVIEW_PATH)

    assert response.status_code == 200
    body = response.json()
    assert set(body) == {"project", "memories", "pinned", "pending_pins", "sample"}
    assert body["project"] == {"hash": SRC, "name": "source-repo", "count": 4}
    assert (body["memories"], body["pinned"], body["pending_pins"]) == (4, 1, 1)
    assert set(body["sample"][0]) == {"id", "text_preview"}
    assert repo.rows == before


def test_preview_rejects_a_malformed_hash_with_422_and_an_unknown_one_with_404(
    delete_app: tuple[TestClient, _FakeRepository],
) -> None:
    client, _ = delete_app

    assert client.post("/admin/projects/not-a-hash/delete/preview").status_code == 422
    assert client.post(f"/admin/projects/{TGT[:10]}/delete/preview").status_code == 422
    assert client.post(f"/admin/projects/{'9' * 24}/delete/preview").status_code == 404


def test_delete_without_token_is_401_and_with_unset_secret_is_503(
    delete_app: tuple[TestClient, _FakeRepository], monkeypatch: MonkeyPatch
) -> None:
    client, repo = delete_app
    before = dict(repo.rows)

    assert client.post(DELETE_PATH, json={"confirm_name": "source-repo"}).status_code == 401
    wrong = client.post(DELETE_PATH, json={"confirm_name": "source-repo"},
                        headers={"X-Admin-Token": "wrong"})
    assert wrong.status_code == 401
    monkeypatch.delenv("MEM0_ADMIN_TOKEN")
    unset = client.post(DELETE_PATH, json={"confirm_name": "source-repo"}, headers=AUTH)

    assert unset.status_code == 503
    assert repo.rows == before


def test_delete_with_wrong_confirm_name_is_400_and_changes_nothing(
    delete_app: tuple[TestClient, _FakeRepository],
) -> None:
    client, repo = delete_app
    before = dict(repo.rows)

    response = client.post(DELETE_PATH, json={"confirm_name": "Source-Repo"}, headers=AUTH)

    assert response.status_code == 400
    assert response.json()["detail"] == "confirm_name must equal the project name exactly"
    assert repo.rows == before


def test_delete_unknown_project_is_404(delete_app: tuple[TestClient, _FakeRepository]) -> None:
    client, _ = delete_app

    response = client.post(
        f"/admin/projects/{'9' * 24}/delete", json={"confirm_name": "ghost"}, headers=AUTH
    )

    assert response.status_code == 404


def test_delete_then_list_then_undo_then_undo_again(
    delete_app: tuple[TestClient, _FakeRepository],
) -> None:
    client, repo = delete_app
    original = dict(repo.rows)

    deleted = client.post(DELETE_PATH, json={"confirm_name": "source-repo"}, headers=AUTH)
    assert deleted.status_code == 200
    manifest_id = deleted.json()["manifest_id"]
    assert deleted.json() == {"manifest_id": manifest_id, "deleted": 4}
    assert not any(key.startswith("s-") for key in repo.rows)

    listing = client.get("/admin/merges").json()
    entry = listing[0]
    assert entry["id"] == manifest_id
    assert entry["kind"] == "delete"
    assert entry["deleted"] == 4
    assert entry["moved"] == 0
    assert entry["target"] is None
    assert entry["source"] == {"hash": SRC, "name": "source-repo"}

    undone = client.post(f"/admin/merges/{manifest_id}/undo", headers=AUTH)
    assert undone.status_code == 200
    assert undone.json() == {"restored": 0, "reinserted": 4, "conflicts": []}
    assert repo.rows == original
    assert client.post(f"/admin/merges/{manifest_id}/undo", headers=AUTH).status_code == 409


def test_delete_of_a_project_with_a_row_outside_its_scope_is_409(
    delete_app: tuple[TestClient, _FakeRepository],
) -> None:
    client, repo = delete_app
    repo.rows["s-odd"] = {
        "payload": {"data": "odd", "user_id": f"default-user:project:{SRC}:project:{SRC}"},
        "vector": "[0.1]",
    }
    before = dict(repo.rows)

    response = client.post(DELETE_PATH, json={"confirm_name": "source-repo"}, headers=AUTH)

    assert response.status_code == 409
    assert repo.rows == before


def test_delete_requires_a_confirm_name_body(
    delete_app: tuple[TestClient, _FakeRepository],
) -> None:
    client, _ = delete_app

    response = client.post(DELETE_PATH, json={}, headers=AUTH)

    assert response.status_code == 422

