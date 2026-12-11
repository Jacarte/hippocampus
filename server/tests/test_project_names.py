"""Tests for readable project names (``services/project_names.py``).

Covers the resolution order (alias > derived > legacy > unknown), names
derived from ``project_id`` values in the corpus, agreement between the
shipped legacy file and the decay dashboard, and the alias table store.
"""
from __future__ import annotations

import hashlib
import json
import re
import sys
from collections.abc import Iterator
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import pytest

from services.project_names import (
    InMemoryProjectAliasStore,
    PROJECT_ALIAS_TABLE,
    PostgresProjectAliasStore,
    build_project_directory,
    display_name_for_project_id,
    load_legacy_project_names,
    project_hash_from_scope_id,
    project_id_hash,
)

_ADMIN_HEADERS = {"X-Admin-Token": "test-admin-token"}


_REPO_ROOT = Path(__file__).resolve().parents[2]
_DECAY_DASHBOARD = (
    _REPO_ROOT / "monitoring" / "grafana" / "provisioning" / "dashboards" / "mem0-decay.json"
)

HIPPOCAMPUS_PROJECT_ID = "git:github.com/jacarte/hippocampus"
HIPPOCAMPUS_HASH = project_id_hash(HIPPOCAMPUS_PROJECT_ID)
OTHER_PROJECT_ID = "git:github.com/acme/other"
OTHER_HASH = project_id_hash(OTHER_PROJECT_ID)
LEGACY_HASH = "fc700ecb4882"


def _record(user_id: str, **extra: Any) -> dict[str, Any]:
    return {"id": f"id-{user_id}-{len(extra)}", "user_id": user_id, **extra}


def _corpus() -> list[dict[str, Any]]:
    return [
        _record(
            f"alice:project:{HIPPOCAMPUS_HASH}",
            metadata={"project_id": HIPPOCAMPUS_PROJECT_ID},
        ),
        _record(f"bob:project:{HIPPOCAMPUS_HASH}"),
        _record(f"bob:project:{OTHER_HASH}", project_id=OTHER_PROJECT_ID),
        _record(f"alice:project:{LEGACY_HASH}"),
        _record("carol:project:0123456789ab"),
        _record("dave"),
    ]


# ---------------------------------------------------------------------------
# Hash and name helpers
# ---------------------------------------------------------------------------


def test_project_hash_from_scope_id_takes_segment_after_project_marker() -> None:
    assert project_hash_from_scope_id(f"alice:project:{LEGACY_HASH}") == LEGACY_HASH
    assert project_hash_from_scope_id("alice") is None
    assert project_hash_from_scope_id("alice:project:") is None
    assert project_hash_from_scope_id(None) is None


def test_project_id_hash_is_sha256_prefix_of_24_chars() -> None:
    assert len(HIPPOCAMPUS_HASH) == 24
    assert HIPPOCAMPUS_HASH == hashlib.sha256(
        HIPPOCAMPUS_PROJECT_ID.encode()
    ).hexdigest()[:24]


def test_display_name_strips_github_prefix_only() -> None:
    assert display_name_for_project_id(HIPPOCAMPUS_PROJECT_ID) == "jacarte/hippocampus"
    assert display_name_for_project_id("herdr:sr-diff") == "herdr:sr-diff"


# ---------------------------------------------------------------------------
# Resolution order and derived names
# ---------------------------------------------------------------------------


def test_derived_name_comes_from_project_id_seen_anywhere_in_corpus() -> None:
    directory = build_project_directory(_corpus(), aliases={})

    # Bob's record has no project_id, but Alice's record does for the same hash.
    resolved = directory.resolve(HIPPOCAMPUS_HASH)
    assert (resolved.name, resolved.source) == ("jacarte/hippocampus", "derived")
    # Top-level project_id is read as well as metadata.project_id.
    assert directory.resolve(OTHER_HASH) == ("acme/other", "derived")


def test_resolution_order_alias_then_derived_then_legacy_then_unknown() -> None:
    directory = build_project_directory(
        _corpus(),
        aliases={HIPPOCAMPUS_HASH: "Hippo", LEGACY_HASH: "Pi"},
        legacy={HIPPOCAMPUS_HASH: "legacy-hippo", LEGACY_HASH: "pi-agent (cwd)"},
    )

    assert directory.resolve(HIPPOCAMPUS_HASH) == ("Hippo", "alias")
    assert directory.resolve(OTHER_HASH) == ("acme/other", "derived")
    assert directory.resolve("00000000aaaa") == ("unknown 00000000", "unknown")

    without_alias = build_project_directory(
        _corpus(), aliases={}, legacy={HIPPOCAMPUS_HASH: "legacy-hippo"}
    )
    assert without_alias.resolve(HIPPOCAMPUS_HASH) == ("jacarte/hippocampus", "derived")

    legacy_only = build_project_directory(
        [_record(f"alice:project:{LEGACY_HASH}")],
        aliases={},
        legacy={LEGACY_HASH: "pi-agent (cwd)"},
    )
    assert legacy_only.resolve(LEGACY_HASH) == ("pi-agent (cwd)", "legacy")


def test_listing_counts_memories_per_hash_sorted_by_count_desc() -> None:
    listing = build_project_directory(_corpus(), aliases={}).listing()

    single_memory = sorted([OTHER_HASH, LEGACY_HASH, "0123456789ab"])
    assert [(entry["hash"], entry["count"]) for entry in listing] == [
        (HIPPOCAMPUS_HASH, 2),
        *((project_hash, 1) for project_hash in single_memory),
    ]
    assert listing[0] == {
        "hash": HIPPOCAMPUS_HASH,
        "name": "jacarte/hippocampus",
        "source": "derived",
        "count": 2,
        "project_id": HIPPOCAMPUS_PROJECT_ID,
    }
    legacy_entry = next(entry for entry in listing if entry["hash"] == LEGACY_HASH)
    assert legacy_entry["project_id"] is None


def test_project_id_is_the_git_id_for_hashes_with_one_and_null_otherwise() -> None:
    directory = build_project_directory(
        _corpus(), aliases={HIPPOCAMPUS_HASH: "Hippo"}, legacy={}
    )

    assert directory.project_id(HIPPOCAMPUS_HASH) == HIPPOCAMPUS_PROJECT_ID
    assert directory.project_id(OTHER_HASH) == OTHER_PROJECT_ID
    assert directory.project_id(LEGACY_HASH) is None
    assert directory.entry(HIPPOCAMPUS_HASH)["project_id"] == HIPPOCAMPUS_PROJECT_ID
    assert directory.entry(LEGACY_HASH)["project_id"] is None


def test_project_ref_is_none_for_non_project_scope() -> None:
    directory = build_project_directory([], aliases={})

    assert directory.project_ref("dave") is None
    assert directory.project_ref("carol:project:0123456789ab") == {
        "hash": "0123456789ab",
        "name": "unknown 01234567",
        "source": "unknown",
    }
    assert directory.project_ref(f"alice:project:{LEGACY_HASH}") == {
        "hash": LEGACY_HASH,
        "name": "pi-agent (cwd)",
        "source": "legacy",
    }


# ---------------------------------------------------------------------------
# Legacy list agrees with the decay dashboard
# ---------------------------------------------------------------------------


def test_legacy_names_file_matches_decay_dashboard_values_list() -> None:
    dashboard = json.loads(_DECAY_DASHBOARD.read_text(encoding="utf-8"))
    sql_blocks = []

    def collect(node: Any) -> None:
        if isinstance(node, dict):
            for value in node.values():
                collect(value)
        elif isinstance(node, list):
            for value in node:
                collect(value)
        elif isinstance(node, str) and "AS legacy(h, n)" in node:
            sql_blocks.append(node)

    collect(dashboard)
    assert sql_blocks, "mem0-decay.json no longer contains the legacy VALUES list"

    dashboard_names: set[tuple[str, str]] = set()
    for block in sql_blocks:
        dashboard_names.update(re.findall(r"\('([0-9a-f]+)', '([^']*)'\)", block))

    assert dict(dashboard_names) == load_legacy_project_names()
    assert len(dashboard_names) == len(load_legacy_project_names())


# ---------------------------------------------------------------------------
# Alias store
# ---------------------------------------------------------------------------


class _RecordingExecutor:
    """Fake PostgreSQL executor: records SQL and returns scripted rows."""

    def __init__(self, rows: list[tuple[Any, ...]] | None = None) -> None:
        self.calls: list[tuple[str, tuple[Any, ...]]] = []
        self.rows = rows or []

    def __call__(self, sql: str, params: tuple[Any, ...]) -> list[tuple[Any, ...]]:
        self.calls.append((sql, params))
        return self.rows


def test_postgres_alias_store_creates_table_once_before_first_statement() -> None:
    executor = _RecordingExecutor(rows=[("abc", "Name")])
    store = PostgresProjectAliasStore(execute=executor)

    assert store.load() == {"abc": "Name"}
    assert store.load() == {"abc": "Name"}

    creates = [sql for sql, _ in executor.calls if "CREATE TABLE IF NOT EXISTS" in sql]
    assert len(creates) == 1
    assert f"CREATE TABLE IF NOT EXISTS {PROJECT_ALIAS_TABLE}" in creates[0]
    assert "hash text PRIMARY KEY" in creates[0]
    assert "name text NOT NULL" in creates[0]
    assert "updated_at timestamptz" in creates[0]
    assert executor.calls[0][0] == creates[0]


def test_postgres_alias_store_set_upserts_and_delete_reports_removal() -> None:
    executor = _RecordingExecutor(rows=[("abc",)])
    store = PostgresProjectAliasStore(execute=executor)

    store.set("abc", "Readable")
    assert store.delete("abc") is True

    upsert_sql, upsert_params = executor.calls[1]
    assert "ON CONFLICT (hash) DO UPDATE" in upsert_sql
    assert upsert_params == ("abc", "Readable")

    delete_sql, delete_params = executor.calls[2]
    assert delete_sql.startswith(f"DELETE FROM {PROJECT_ALIAS_TABLE}")
    assert delete_params == ("abc",)


def test_postgres_alias_store_delete_without_row_returns_false() -> None:
    store = PostgresProjectAliasStore(execute=_RecordingExecutor(rows=[]))

    assert store.delete("missing") is False


def test_in_memory_alias_store_round_trip() -> None:
    store = InMemoryProjectAliasStore({"abc": "One"})

    store.set("def", "Two")
    assert store.load() == {"abc": "One", "def": "Two"}
    assert store.delete("abc") is True
    assert store.delete("abc") is False
    assert store.load() == {"def": "Two"}


@pytest.mark.parametrize("bad", [{"hash": 1}, ["not", "a", "dict"]])
def test_legacy_loader_rejects_malformed_file(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, bad: Any
) -> None:
    import services.project_names as project_names

    path = tmp_path / "legacy.json"
    path.write_text(json.dumps(bad), encoding="utf-8")
    monkeypatch.setattr(project_names, "_LEGACY_NAMES_PATH", path)

    with pytest.raises(ValueError):
        load_legacy_project_names()


# ---------------------------------------------------------------------------
# AdminService: list / filter / alias flows over a corpus
# ---------------------------------------------------------------------------


class _CorpusMemory:
    """mem0 stand-in whose ``get_all`` returns every record (or one scope's)."""

    def __init__(self, records: list[dict[str, Any]]) -> None:
        self.records: dict[str, dict[str, Any]] = {record["id"]: record for record in records}

    def get_all(self, filters: dict[str, Any] | None = None, **_: Any) -> list[dict[str, Any]]:
        if not filters:
            return list(self.records.values())
        ((key, value),) = filters.items()
        return [record for record in self.records.values() if record.get(key) == value]

    def get(self, memory_id: str) -> dict[str, Any] | None:
        return self.records.get(memory_id)


def _named_record(record_id: str, user_id: str, **extra: Any) -> dict[str, Any]:
    return {"id": record_id, "memory": f"memory {record_id}", "user_id": user_id, **extra}


def _service(aliases: dict[str, str] | None = None) -> Any:
    from services.admin_service import AdminService
    from services.visit_store import VisitStore

    return AdminService(
        visit_store=VisitStore(path=":memory:"),
        project_alias_store=InMemoryProjectAliasStore(aliases),
    )


def _project_corpus() -> list[dict[str, Any]]:
    return [
        _named_record(
            "m-hip-alice",
            f"alice:project:{HIPPOCAMPUS_HASH}",
            metadata={"project_id": HIPPOCAMPUS_PROJECT_ID},
        ),
        _named_record("m-hip-bob", f"bob:project:{HIPPOCAMPUS_HASH}"),
        _named_record("m-other", f"bob:project:{OTHER_HASH}", project_id=OTHER_PROJECT_ID),
        _named_record("m-legacy", f"alice:project:{LEGACY_HASH}"),
        _named_record("m-plain", "dave"),
    ]


def test_list_items_carry_project_ref_and_none_for_non_project_scope() -> None:
    service = _service()
    memory = _CorpusMemory(_project_corpus())

    response = service.list_memories(memory, page=1, page_size=50)
    by_id = {item["memory_id"]: item for item in response["items"]}

    assert by_id["m-hip-alice"]["project"] == {
        "hash": HIPPOCAMPUS_HASH,
        "name": "jacarte/hippocampus",
        "source": "derived",
    }
    assert by_id["m-legacy"]["project"] == {
        "hash": LEGACY_HASH,
        "name": "pi-agent (cwd)",
        "source": "legacy",
    }
    assert by_id["m-plain"]["project"] is None


def test_scoped_list_derives_name_from_corpus_outside_the_scope() -> None:
    service = _service()
    memory = _CorpusMemory(_project_corpus())

    response = service.list_memories(
        memory,
        scope="user",
        scope_id=f"bob:project:{HIPPOCAMPUS_HASH}",
        page=1,
        page_size=50,
    )

    # Bob's own record has no project_id; the name comes from Alice's record.
    assert [item["project"]["name"] for item in response["items"]] == ["jacarte/hippocampus"]
    assert response["items"][0]["project"]["source"] == "derived"


def test_project_filter_matches_hash_resolved_name_and_metadata_value() -> None:
    service = _service({HIPPOCAMPUS_HASH: "Hippo"})
    memory = _CorpusMemory(_project_corpus())

    def ids(project: str) -> set[str]:
        response = service.list_memories(memory, page=1, page_size=50, project=project)
        return {item["memory_id"] for item in response["items"]}

    assert ids(HIPPOCAMPUS_HASH) == {"m-hip-alice", "m-hip-bob"}
    assert ids("hippo") == {"m-hip-alice", "m-hip-bob"}
    assert ids("HIPPO") == {"m-hip-alice", "m-hip-bob"}
    # The derived name is shadowed by the alias, so it no longer matches.
    assert ids("jacarte/hippocampus") == set()
    # Metadata matching keeps working alongside the new matches.
    assert ids("git:github.com/jacarte/hippocampus") == {"m-hip-alice"}
    assert ids(LEGACY_HASH) == {"m-legacy"}
    assert ids("pi-agent (cwd)") == {"m-legacy"}


def test_list_projects_sorted_by_count_with_sources() -> None:
    service = _service({OTHER_HASH: "Other repo"})

    projects = service.list_projects(_CorpusMemory(_project_corpus()))

    assert [(entry["hash"], entry["count"]) for entry in projects][0] == (HIPPOCAMPUS_HASH, 2)
    other = next(entry for entry in projects if entry["hash"] == OTHER_HASH)
    assert other == {
        "hash": OTHER_HASH,
        "name": "Other repo",
        "source": "alias",
        "count": 1,
        "project_id": OTHER_PROJECT_ID,
    }
    assert all(
        projects[index]["count"] >= projects[index + 1]["count"]
        for index in range(len(projects) - 1)
    )


def test_set_and_delete_project_alias_round_trip() -> None:
    from services.admin_service import AdminProjectAliasNotFoundError

    service = _service()
    memory = _CorpusMemory(_project_corpus())

    entry = service.set_project_alias(memory, HIPPOCAMPUS_HASH, "Hippocampus CMS")
    assert entry == {
        "hash": HIPPOCAMPUS_HASH,
        "name": "Hippocampus CMS",
        "source": "alias",
        "count": 2,
        "project_id": HIPPOCAMPUS_PROJECT_ID,
    }
    detail = service.get_memory(memory, "m-hip-alice")
    assert detail["project"] == {
        "hash": HIPPOCAMPUS_HASH,
        "name": "Hippocampus CMS",
        "source": "alias",
    }

    reset = service.delete_project_alias(memory, HIPPOCAMPUS_HASH)
    assert reset["name"] == "jacarte/hippocampus"
    assert reset["source"] == "derived"

    with pytest.raises(AdminProjectAliasNotFoundError):
        service.delete_project_alias(memory, HIPPOCAMPUS_HASH)


def test_alias_read_failure_falls_back_to_derived_names() -> None:
    class _BrokenAliasStore(InMemoryProjectAliasStore):
        def load(self) -> dict[str, str]:
            raise ConnectionError("database down")

    from services.admin_service import AdminService
    from services.visit_store import VisitStore

    service = AdminService(
        visit_store=VisitStore(path=":memory:"),
        project_alias_store=_BrokenAliasStore(),
    )
    response = service.list_memories(
        _CorpusMemory(_project_corpus()), page=1, page_size=50
    )

    hippo = next(item for item in response["items"] if item["memory_id"] == "m-hip-alice")
    assert hippo["project"]["name"] == "jacarte/hippocampus"


# ---------------------------------------------------------------------------
# HTTP routes: /admin/projects and the project filter
# ---------------------------------------------------------------------------

_MINIMAL_CONFIG: dict[str, Any] = {
    "version": "v1.1",
    "vector_store": {"provider": "pgvector", "config": {}},
    "llm": {"provider": "openai", "config": {"model": "gpt-5", "api_key": "test-key"}},
    "embedder": {"provider": "openai", "config": {"api_key": "test-key"}},
    "history_db_path": "/tmp/history.db",
}


@pytest.fixture
def project_client(monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    import importlib

    monkeypatch.setenv("MEM0_VISIT_DB_PATH", ":memory:")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    server = importlib.reload(importlib.import_module("server"))
    app = server.create_app(
        memory_factory=lambda config: _CorpusMemory(_project_corpus()),
        startup_enabled=False,
    )
    app.state.admin_service = _service()
    with TestClient(app) as client:
        client.post("/configure", json=_MINIMAL_CONFIG, headers=_ADMIN_HEADERS)
        yield client


def test_admin_projects_route_lists_names_and_counts(project_client: TestClient) -> None:
    response = project_client.get("/admin/projects")

    assert response.status_code == 200
    body = response.json()
    assert body[0] == {
        "hash": HIPPOCAMPUS_HASH,
        "name": "jacarte/hippocampus",
        "source": "derived",
        "count": 2,
        "project_id": HIPPOCAMPUS_PROJECT_ID,
    }


def test_admin_put_project_sets_alias_and_validates_name(project_client: TestClient) -> None:
    renamed = project_client.put(
        f"/admin/projects/{HIPPOCAMPUS_HASH}", json={"name": "  Hippo  "}
    )
    too_long = project_client.put(f"/admin/projects/{HIPPOCAMPUS_HASH}", json={"name": "x" * 81})
    blank = project_client.put(f"/admin/projects/{HIPPOCAMPUS_HASH}", json={"name": "   "})
    bad_hash = project_client.put("/admin/projects/not-a-hash", json={"name": "Hippo"})
    listed = project_client.get("/admin/memories", params={"project": "hippo"})

    assert renamed.status_code == 200
    assert renamed.json() == {
        "hash": HIPPOCAMPUS_HASH,
        "name": "Hippo",
        "source": "alias",
        "count": 2,
        "project_id": HIPPOCAMPUS_PROJECT_ID,
    }
    assert too_long.status_code == 422
    assert blank.status_code == 422
    assert bad_hash.status_code == 422
    assert listed.json()["total_items"] == 2


def test_admin_delete_project_alias_returns_entry_then_404(project_client: TestClient) -> None:
    project_client.put(f"/admin/projects/{HIPPOCAMPUS_HASH}", json={"name": "Hippo"})
    removed = project_client.delete(f"/admin/projects/{HIPPOCAMPUS_HASH}")
    missing = project_client.delete(f"/admin/projects/{HIPPOCAMPUS_HASH}")

    assert removed.status_code == 200
    assert removed.json()["name"] == "jacarte/hippocampus"
    assert removed.json()["source"] == "derived"
    assert missing.status_code == 404


def test_admin_memories_project_filter_accepts_hash(project_client: TestClient) -> None:
    by_hash = project_client.get("/admin/memories", params={"project": HIPPOCAMPUS_HASH})
    by_name = project_client.get("/admin/memories", params={"project": "JACARTE/hippocampus"})

    assert by_hash.json()["total_items"] == 2
    assert by_name.json()["total_items"] == 2
    assert by_hash.json()["items"][0]["project"]["hash"] == HIPPOCAMPUS_HASH
