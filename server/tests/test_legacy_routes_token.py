"""X-Admin-Token gate on the legacy wipe-capable routes.

``POST /configure``, ``DELETE /memories`` and ``POST /reset`` share the
``require_pin_admin_token`` dependency with pin approval: missing or wrong
token -> 401, ``MEM0_ADMIN_TOKEN`` unset or empty -> 503 (fail closed).
Offline: the memory backend is an in-memory fake that records wipes.
"""

from __future__ import annotations

import importlib
import sys
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient
from pytest import MonkeyPatch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


_ADMIN_TOKEN = "test-admin-token"
_ADMIN_HEADERS = {"X-Admin-Token": _ADMIN_TOKEN}
_WRONG_HEADERS = {"X-Admin-Token": "not-the-token"}

_CONFIG: dict[str, Any] = {
    "version": "v1.1",
    "vector_store": {"provider": "pgvector", "config": {}},
    "llm": {
        "provider": "openai",
        "config": {"model": "gpt-5", "api_key": "test-key"},
    },
    "embedder": {"provider": "openai", "config": {"api_key": "test-key"}},
    "history_db_path": "/tmp/history.db",
}


class _WipeFakeMemory:
    """In-memory stand-in recording how many times each wipe ran."""

    instances: list["_WipeFakeMemory"] = []

    def __init__(self, config: dict[str, Any]) -> None:
        self.config = config
        self.reset_calls = 0
        self.delete_all_calls: list[dict[str, Any]] = []
        _WipeFakeMemory.instances.append(self)

    def reset(self) -> None:
        self.reset_calls += 1

    def delete_all(self, **params: Any) -> None:
        self.delete_all_calls.append(params)


def _client(monkeypatch: MonkeyPatch, token: str | None = _ADMIN_TOKEN) -> TestClient:
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    if token is None:
        monkeypatch.delenv("MEM0_ADMIN_TOKEN", raising=False)
    else:
        monkeypatch.setenv("MEM0_ADMIN_TOKEN", token)
    _WipeFakeMemory.instances = []
    server = importlib.reload(importlib.import_module("server"))
    app = server.create_app(memory_factory=_WipeFakeMemory, startup_enabled=False)
    client = TestClient(app)
    client.__enter__()
    return client


def _wiped(client: TestClient) -> tuple[int, int]:
    """Return the (reset, delete_all) call counts on the live fake backend."""
    assert _WipeFakeMemory.instances, "no memory backend was created"
    backend = _WipeFakeMemory.instances[-1]
    return backend.reset_calls, len(backend.delete_all_calls)


def _requests(client: TestClient, headers: dict[str, str] | None) -> list[Any]:
    """Send each gated legacy request with the given headers."""
    return [
        client.post("/configure", json=_CONFIG, headers=headers),
        client.delete("/memories", params={"user_id": "alice"}, headers=headers),
        client.post("/reset", headers=headers),
    ]


def test_legacy_routes_missing_token_returns_401_and_do_not_run(monkeypatch: MonkeyPatch) -> None:
    client = _client(monkeypatch)
    try:
        client.post("/configure", json=_CONFIG, headers=_ADMIN_HEADERS)
        before = _wiped(client)

        configure, delete_all, reset = _requests(client, headers=None)

        assert configure.status_code == 401
        assert delete_all.status_code == 401
        assert reset.status_code == 401
        assert _wiped(client) == before
    finally:
        client.__exit__(None, None, None)


def test_legacy_routes_wrong_token_returns_401_and_do_not_run(monkeypatch: MonkeyPatch) -> None:
    client = _client(monkeypatch)
    try:
        client.post("/configure", json=_CONFIG, headers=_ADMIN_HEADERS)
        before = _wiped(client)

        configure, delete_all, reset = _requests(client, headers=_WRONG_HEADERS)

        assert configure.status_code == 401
        assert delete_all.status_code == 401
        assert reset.status_code == 401
        assert _wiped(client) == before
    finally:
        client.__exit__(None, None, None)


def test_legacy_routes_unset_or_empty_token_fail_closed_with_503(monkeypatch: MonkeyPatch) -> None:
    client = _client(monkeypatch, token=None)
    try:
        for token_env in (None, ""):
            if token_env is None:
                monkeypatch.delenv("MEM0_ADMIN_TOKEN", raising=False)
            else:
                monkeypatch.setenv("MEM0_ADMIN_TOKEN", token_env)

            configure, delete_all, reset = _requests(client, headers={"X-Admin-Token": ""})

            for response in (configure, delete_all, reset):
                assert response.status_code == 503
                assert response.json()["detail"] == "pin approval disabled: set MEM0_ADMIN_TOKEN"
        assert _WipeFakeMemory.instances == [], "503 must stop before the backend is built"
    finally:
        client.__exit__(None, None, None)


def test_configure_with_token_succeeds(monkeypatch: MonkeyPatch) -> None:
    client = _client(monkeypatch)
    try:
        response = client.post("/configure", json=_CONFIG, headers=_ADMIN_HEADERS)
        assert response.status_code == 200
        assert response.json() == {"message": "Configuration set successfully"}
    finally:
        client.__exit__(None, None, None)


def test_delete_memories_with_token_runs_the_wipe(monkeypatch: MonkeyPatch) -> None:
    client = _client(monkeypatch)
    try:
        client.post("/configure", json=_CONFIG, headers=_ADMIN_HEADERS)

        response = client.delete("/memories", params={"user_id": "alice"}, headers=_ADMIN_HEADERS)

        assert response.status_code == 200
        assert _WipeFakeMemory.instances[-1].delete_all_calls == [{"user_id": "alice"}]
    finally:
        client.__exit__(None, None, None)


def test_reset_with_token_runs_the_reset(monkeypatch: MonkeyPatch) -> None:
    client = _client(monkeypatch)
    try:
        client.post("/configure", json=_CONFIG, headers=_ADMIN_HEADERS)

        response = client.post("/reset", headers=_ADMIN_HEADERS)

        assert response.status_code == 200
        assert response.json() == {"message": "All memories reset"}
        assert _WipeFakeMemory.instances[-1].reset_calls == 1
    finally:
        client.__exit__(None, None, None)


def test_search_and_query_stay_unauthenticated(monkeypatch: MonkeyPatch) -> None:
    client = _client(monkeypatch)
    try:
        client.post("/configure", json=_CONFIG, headers=_ADMIN_HEADERS)
        monkeypatch.delenv("MEM0_ADMIN_TOKEN", raising=False)

        search = client.post("/search", json={"query": "x", "user_id": "alice"})
        query = client.post("/query", json={"query": "x", "corpora": ["all"]})

        assert search.status_code not in (401, 503)
        assert query.status_code not in (401, 503)
    finally:
        client.__exit__(None, None, None)
