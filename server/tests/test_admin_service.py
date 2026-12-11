"""Tests for the admin service scaffold and dedicated visit telemetry store.

These tests prove two things the Task 2 plan requires:

* Persisted visit telemetry survives fresh service instances pointed at the
  same ``MEM0_VISIT_DB_PATH`` SQLite file (covers both
  :class:`services.visit_store.VisitStore` and
  :class:`services.admin_service.AdminService.record_visit`).
* :class:`AdminService` is the single place that attaches the
  ``impersonated_by=admin`` audit stamp and the
  ``copied_from={ source_memory_id, source_scope, source_scope_id }``
  provenance object to admin-initiated writes.

The retained list/detail/create/update/copy/visit methods are verified through
their service behavior and validation contracts below.
"""
from __future__ import annotations

import os
import sys
import tempfile
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import pytest

from api_models import (
    AdminAuditInfo,
    AdminFreshnessInfo,
    AdminMemoryCopyRequest,
    AdminMemoryCreateRequest,
    AdminMemoryUpdateRequest,
    AdminMessage,
    AdminPopularityInfo,
    VisitReason,
)

from services.admin_service import (
    ADMIN_IMPERSONATOR,
    _PROJECT_DIRECTORY_TTL_SECONDS,
    AdminService,
    parse_created_window,
    _has_usable_type,
    _ProjectDirectoryCache,
)
from services.project_names import InMemoryProjectAliasStore, build_project_directory
from services.visit_store import VisitAggregates, VisitEvent, VisitStore


# ---------------------------------------------------------------------------
# Test helpers
# ---------------------------------------------------------------------------


def _make_temp_db_path() -> str:
    """Return a writable path inside a fresh temporary directory."""
    tmp = tempfile.mkdtemp(prefix="mem0-admin-test-")
    return os.path.join(tmp, "visits.db")


class _FakeMemory:
    """Minimal in-memory mem0 stand-in for AdminService write paths.

    The admin service only requires the methods it actually calls; we
    record arguments so the test can assert audit-stamping behavior.
    """

    def __init__(self) -> None:
        self.records: dict[str, dict[str, Any]] = {}
        self.adds: list[dict[str, Any]] = []
        self.updates: list[dict[str, Any]] = []
        self.deletes: list[str] = []

    def add(self, *, messages, metadata=None, user_id=None, agent_id=None, run_id=None):
        # The admin service infers scope from metadata; mirror how mem0
        # records the scope identifier inside the metadata dict.
        record_metadata = dict(metadata or {})
        if user_id is not None:
            record_metadata.setdefault("user_id", user_id)
        if agent_id is not None:
            record_metadata.setdefault("agent_id", agent_id)
        if run_id is not None:
            record_metadata.setdefault("run_id", run_id)
        record = {
            "id": f"mem-{len(self.records) + 1}",
            "memory": messages[0].get("content", "") if messages else "",
            "messages": list(messages),
            "metadata": record_metadata,
            "user_id": user_id,
            "agent_id": agent_id,
            "run_id": run_id,
        }
        self.records[record["id"]] = record
        self.adds.append(record)
        return record

    def get(self, memory_id):
        return self.records.get(memory_id)

    def get_all(self, *, user_id=None, agent_id=None, run_id=None):
        results = []
        for record in self.records.values():
            if user_id is not None and record.get("user_id") == user_id:
                results.append(record)
                continue
            if agent_id is not None and record.get("agent_id") == agent_id:
                results.append(record)
                continue
            if run_id is not None and record.get("run_id") == run_id:
                results.append(record)
                continue
        return results

    def update(self, memory_id, data, metadata=None):
        record = self.records.get(memory_id)
        if record is None:
            return None
        record["memory"] = data if isinstance(data, str) else data.get("memory", "")
        if metadata is not None:
            record["metadata"] = dict(metadata)
        self.updates.append({"memory_id": memory_id, "data": data, "metadata": metadata})
        return record

    def delete(self, memory_id):
        if memory_id not in self.records:
            return
        self.deletes.append(memory_id)
        del self.records[memory_id]


# ---------------------------------------------------------------------------
# VisitStore: schema and persistence guarantees
# ---------------------------------------------------------------------------


def test_visit_store_records_event_and_returns_aggregates():
    """A single record_visit call must persist both the event and aggregate row."""
    store = VisitStore(path=":memory:")
    aggregate = store.record_visit("mem-1", reason="detail_open")
    assert isinstance(aggregate, VisitAggregates)
    assert aggregate.memory_id == "mem-1"
    assert aggregate.total_visits == 1
    assert aggregate.last_visited_at is not None
    assert aggregate.never_visited is False


def test_visit_store_total_visits_increment_across_calls():
    """Repeated visits on the same memory must increment the counter."""
    store = VisitStore(path=":memory:")
    for _ in range(3):
        store.record_visit("mem-1", reason="detail_open")
    aggregate = store.get_aggregates("mem-1")
    assert aggregate.total_visits == 3


def test_visit_store_unknown_memory_returns_zero_aggregate():
    store = VisitStore(path=":memory:")
    aggregate = store.get_aggregates("never-recorded")
    assert aggregate.total_visits == 0
    assert aggregate.last_visited_at is None
    assert aggregate.never_visited is True


def test_visit_store_list_events_orders_newest_first():
    store = VisitStore(path=":memory:")
    store.record_visit(
        "mem-1", reason="detail_open", visited_at="2026-01-01T00:00:00Z"
    )
    store.record_visit(
        "mem-1", reason="edit_save", visited_at="2026-01-02T00:00:00Z"
    )
    store.record_visit(
        "mem-1", reason="copy_source", visited_at="2026-01-03T00:00:00Z"
    )
    events = store.list_events("mem-1")
    assert [event.reason for event in events] == [
        "copy_source",
        "edit_save",
        "detail_open",
    ]
    for event in events:
        assert isinstance(event, VisitEvent)
        assert event.event_id is not None


def test_visit_store_rejects_empty_memory_id():
    store = VisitStore(path=":memory:")
    with pytest.raises(ValueError):
        store.record_visit("", reason="detail_open")


def test_visit_store_rejects_empty_reason():
    store = VisitStore(path=":memory:")
    with pytest.raises(ValueError):
        store.record_visit("mem-1", reason="")


def test_visit_store_defaults_to_mem0_visit_db_path(monkeypatch):
    """When no path is given, VisitStore must use MEM0_VISIT_DB_PATH."""
    monkeypatch.setenv("MEM0_VISIT_DB_PATH", "/var/lib/mem0/from-env.db")
    store = VisitStore()
    assert store.path == "/var/lib/mem0/from-env.db"


def test_visit_store_persists_across_fresh_instances():
    """Two VisitStore instances at the same path must see the same data."""
    db_path = _make_temp_db_path()
    try:
        first = VisitStore(path=db_path)
        first.record_visit("mem-shared", reason="detail_open")
        first.record_visit("mem-shared", reason="edit_save")

        # A brand-new instance with no shared state must still see the data.
        second = VisitStore(path=db_path)
        aggregate = second.get_aggregates("mem-shared")
        assert aggregate.total_visits == 2
        assert aggregate.last_visited_at is not None

        events = second.list_events("mem-shared")
        assert [event.reason for event in events] == ["edit_save", "detail_open"]
    finally:
        if os.path.exists(db_path):
            os.unlink(db_path)


def test_visit_store_creates_missing_parent_directory():
    """Regression: a file-backed path under a non-existent parent directory
    must open without ``sqlite3.OperationalError: unable to open database
    file``.

    This reproduces the manual-QA failure observed when the default
    ``MEM0_VISIT_DB_PATH=/var/lib/mem0/visits.db`` is used on a fresh
    host that has no ``/var/lib/mem0`` directory.  The store is expected
    to create the parent directory transparently and still persist
    visits, just like an in-memory store would.
    """
    tmp_root = tempfile.mkdtemp(prefix="mem0-visit-parent-")
    try:
        nested_path = os.path.join(tmp_root, "deeply", "nested", "dir", "visits.db")
        # Sanity: the parent must not exist before we open the store.
        assert not os.path.exists(os.path.dirname(nested_path))

        store = VisitStore(path=nested_path)
        aggregate = store.record_visit("mem-mkdir", reason="detail_open")
        assert aggregate.total_visits == 1
        assert aggregate.last_visited_at is not None

        # The parent directory and database file must now exist on disk.
        assert os.path.isdir(os.path.dirname(nested_path))
        assert os.path.isfile(nested_path)

        # A second call must also succeed and increment the counter.
        store.record_visit("mem-mkdir", reason="edit_save")
        assert store.get_aggregates("mem-mkdir").total_visits == 2

        # A fresh store pointing at the same path must see the persisted data
        # — proving the file is durable, not just an in-process side effect.
        reopened = VisitStore(path=nested_path)
        assert reopened.get_aggregates("mem-mkdir").total_visits == 2
    finally:
        import shutil

        shutil.rmtree(tmp_root, ignore_errors=True)


def test_visit_store_ensure_parent_dir_no_op_for_special_paths():
    """``_ensure_parent_dir`` must short-circuit for special SQLite paths."""
    import sqlite3 as _sqlite3

    from services.visit_store import VisitStore

    # ``:memory:`` already short-circuits at the top of ``_open`` and never
    # reaches the helper — but calling the helper directly is still safe.
    VisitStore._ensure_parent_dir(":memory:")  # no exception
    VisitStore._ensure_parent_dir("")  # no exception
    VisitStore._ensure_parent_dir("visits.db")  # no parent component, no-op
    VisitStore._ensure_parent_dir("file::memory:")  # URI scheme guard


def test_visit_store_get_aggregates_for_memories_returns_zero_for_missing_ids():
    store = VisitStore(path=":memory:")
    store.record_visit("mem-known", reason="detail_open")
    aggregates = store.get_aggregates_for_memories(["mem-known", "mem-missing"])
    assert aggregates["mem-known"].total_visits == 1
    assert aggregates["mem-missing"].total_visits == 0
    assert aggregates["mem-missing"].never_visited is True


def test_visit_store_max_total_visits_reflects_peak_counter():
    store = VisitStore(path=":memory:")
    store.record_visit("mem-1", reason="detail_open")
    store.record_visit("mem-1", reason="detail_open")
    store.record_visit("mem-2", reason="detail_open")
    assert store.max_total_visits() == 2


# ---------------------------------------------------------------------------
# AdminService: audit-stamping rules
# ---------------------------------------------------------------------------


def _make_admin_service(path: str | None = None) -> AdminService:
    return AdminService(visit_store=VisitStore(path=path or ":memory:"))


def test_admin_service_stamps_impersonated_by_on_create():
    """create_memory must attach impersonated_by=admin to the persisted metadata."""
    service = _make_admin_service()
    memory = _FakeMemory()
    payload = AdminMemoryCreateRequest(
        scope="user",
        scope_id="test-user",
        messages=[AdminMessage(role="user", content="remember alpha")],
    )
    result = service.create_memory(memory, payload)
    assert result["impersonated_by"] == ADMIN_IMPERSONATOR
    assert result["impersonated_by"] == "admin"
    assert memory.adds, "FakeMemory.add should have been called"
    stored_metadata = memory.adds[0]["metadata"]
    assert stored_metadata["impersonated_by"] == "admin"


def test_admin_service_stamps_impersonated_by_on_update():
    service = _make_admin_service()
    memory = _FakeMemory()
    payload = AdminMemoryCreateRequest(
        scope="user",
        scope_id="test-user",
        messages=[AdminMessage(role="user", content="original")],
    )
    created = service.create_memory(memory, payload)
    memory_id = created["memory_id"]

    update_payload = AdminMemoryUpdateRequest(
        messages=[AdminMessage(role="user", content="updated")],
        metadata={"source": "admin-edit"},
    )
    detail = service.update_memory(memory, memory_id, update_payload)
    assert detail["audit"].impersonated_by == "admin"
    assert memory.updates, "FakeMemory.update should have been called"
    stored_metadata = memory.updates[0]["metadata"]
    assert stored_metadata["impersonated_by"] == "admin"


def test_admin_service_stamps_copied_from_with_provenance_object():
    service = _make_admin_service()
    memory = _FakeMemory()
    create_payload = AdminMemoryCreateRequest(
        scope="user",
        scope_id="source-user",
        messages=[AdminMessage(role="user", content="remember alpha")],
    )
    created = service.create_memory(memory, create_payload)
    source_id = created["memory_id"]

    copy_request = AdminMemoryCopyRequest(
        target_scope="user", target_scope_id="target-user"
    )
    copied = service.copy_memory(memory, source_id, copy_request)
    assert copied["impersonated_by"] == "admin"
    assert copied["source_memory_id"] == source_id
    assert copied["target_scope"] == "user"
    assert copied["target_scope_id"] == "target-user"
    copied_from = copied["copied_from"]
    assert copied_from.source_memory_id == source_id
    assert copied_from.source_scope == "user"
    assert copied_from.source_scope_id == "source-user"

    # The new memory should be the latest .add() call, and its metadata
    # must carry both impersonated_by=admin and copied_from provenance.
    new_add = memory.adds[-1]
    assert new_add["metadata"]["impersonated_by"] == "admin"
    persisted_copied_from = new_add["metadata"]["copied_from"]
    assert persisted_copied_from["source_memory_id"] == source_id
    assert persisted_copied_from["source_scope"] == "user"
    assert persisted_copied_from["source_scope_id"] == "source-user"


def test_admin_service_copy_unknown_memory_raises():
    service = _make_admin_service()
    memory = _FakeMemory()
    copy_request = AdminMemoryCopyRequest(
        target_scope="user", target_scope_id="target-user"
    )
    with pytest.raises(ValueError):
        service.copy_memory(memory, "does-not-exist", copy_request)


def test_admin_service_record_visit_persists_and_survives_fresh_service():
    """Visits recorded through AdminService must survive a fresh service at the same path."""
    db_path = _make_temp_db_path()
    try:
        memory = _FakeMemory()
        payload = AdminMemoryCreateRequest(
            scope="user",
            scope_id="test-user",
            messages=[AdminMessage(role="user", content="alpha")],
        )
        created = _make_admin_service(path=db_path).create_memory(memory, payload)
        memory_id = created["memory_id"]

        # First service instance records visits.
        first = _make_admin_service(path=db_path)
        first.record_visit(memory, memory_id, reason="detail_open")
        first.record_visit(memory, memory_id, reason="edit_save")

        # A brand-new service instance with a brand-new visit store must still
        # see the same persisted counters.
        second = _make_admin_service(path=db_path)
        aggregate = second.visit_store.get_aggregates(memory_id)
        assert aggregate.total_visits == 2
        assert aggregate.last_visited_at is not None

        response = second.record_visit(memory, memory_id, reason="copy_source")
        assert response["memory_id"] == memory_id
        assert response["total_visits"] == 3
        assert response["reason"] == "copy_source"
    finally:
        if os.path.exists(db_path):
            os.unlink(db_path)


def test_admin_service_record_visit_unknown_memory_raises():
    """Recording a visit against an unknown memory must raise ValueError."""
    service = _make_admin_service()
    memory = _FakeMemory()
    with pytest.raises(ValueError):
        service.record_visit(memory, "nope", reason="detail_open")


def test_admin_service_repeated_visits_increment_aggregate_predictably():
    """Repeated record_visit calls must monotonically increase total_visits and
    refresh last_visited_at on every call. The QA scenario for Task6
    ("Call the visit-recording endpoint twice for the same memory, then
    fetch admin detail") is exercised here at the service layer to prove
    the aggregation rule before any HTTP plumbing enters the picture.
    """
    service = _make_admin_service()
    memory = _FakeMemory()
    created = service.create_memory(
    memory,
    AdminMemoryCreateRequest(
    scope="user",
    scope_id="test-user",
    messages=[AdminMessage(role="user", content="track visits")],
    ),
    )
    memory_id = created["memory_id"]

    first = service.record_visit(memory, memory_id, reason="detail_open")
    second = service.record_visit(memory, memory_id, reason="edit_save")
    third = service.record_visit(memory, memory_id, reason="copy_source")

    # Each response must reflect the post-call counter, not a stale snapshot.
    assert first["total_visits"] ==1
    assert second["total_visits"] ==2
    assert third["total_visits"] ==3
    # last_visited_at must be non-null after the first visit and present on
    # every subsequent response — the backend never fabricates a timestamp.
    assert first["last_visited_at"] is not None
    assert second["last_visited_at"] is not None
    assert third["last_visited_at"] is not None


def test_admin_service_detail_marks_freshly_created_memory_as_never_visited():
    """A memory with no recorded visits must surface ``never_visited=True``
    and ``last_visited_at=None`` on the detail payload without any client
    inference. The QA scenario for Task6 ("Create a new memory and fetch
    admin detail before any visit-recording action") is locked at the
    service layer here.
    """
    service = _make_admin_service()
    memory = _FakeMemory()
    created = service.create_memory(
    memory,
    AdminMemoryCreateRequest(
    scope="user",
    scope_id="test-user",
    messages=[AdminMessage(role="user", content="untouched")],
    ),
    )
    memory_id = created["memory_id"]

    detail = service.get_memory(memory, memory_id)

    freshness = detail["freshness"]
    popularity = detail["popularity"]
    assert freshness.never_visited is True
    assert freshness.last_visited_at is None
    assert popularity.total_visits ==0
    assert popularity.visit_ratio ==0.0
    # The freshness payload must surface every raw decay input the CMS needs
    # to compute display values; ``None`` is fine when metadata omits them.
    assert hasattr(freshness, "created_at")
    assert hasattr(freshness, "decay_half_life_days")
    assert hasattr(freshness, "ttl_expires_at")


def test_admin_service_record_visit_flips_detail_to_visited():
    """After a single record_visit call, the next detail fetch must report
    ``never_visited=False`` and the recorded timestamp. This is the
    end-to-end shape the CMS relies on for the
    detail-open → record-visit → re-render cycle.
    """
    service = _make_admin_service()
    memory = _FakeMemory()
    created = service.create_memory(
    memory,
    AdminMemoryCreateRequest(
    scope="user",
    scope_id="test-user",
    messages=[AdminMessage(role="user", content="visited once")],
    ),
    )
    memory_id = created["memory_id"]

    service.record_visit(memory, memory_id, reason="detail_open")

    detail = service.get_memory(memory, memory_id)
    freshness = detail["freshness"]
    popularity = detail["popularity"]
    assert freshness.never_visited is False
    assert freshness.last_visited_at is not None
    assert popularity.total_visits ==1
    # A single visit on a single memory must saturate the ratio at1.0.
    assert popularity.visit_ratio ==1.0


def test_admin_service_list_exposes_separate_popularity_and_freshness_blocks():
    """List items must carry popularity and freshness as independent
    Pydantic blocks — never collapsed into a single combined score. This
    locks the separation-of-concerns rule from the Task6 plan at the
    service layer.
    """
    service = _make_admin_service()
    memory = _FakeMemory()
    service.create_memory(
    memory,
    AdminMemoryCreateRequest(
    scope="user",
    scope_id="test-user",
    messages=[AdminMessage(role="user", content="alpha")],
    ),
    )
    page = service.list_memories(
    memory, scope="user", scope_id="test-user", page=1, page_size=20
    )
    item = page["items"][0]

    # Both blocks must be present and typed independently.
    assert isinstance(item["popularity"], AdminPopularityInfo)
    assert isinstance(item["freshness"], AdminFreshnessInfo)
    # The blocks must not leak into each other: popularity has visit counts,
    # freshness has decay inputs — neither field crosses the boundary.
    popularity_fields = set(AdminPopularityInfo.model_fields.keys())
    freshness_fields = set(AdminFreshnessInfo.model_fields.keys())
    assert popularity_fields.isdisjoint(freshness_fields)
    # No combined "score" field exists at the API surface — the backend
    # exposes raw fields only.
    assert "score" not in popularity_fields
    assert "score" not in freshness_fields
    assert "recency_score" not in popularity_fields
    # ``recency_score`` is a freshness input by contract (the server's
    # retrieval formula), not a popularity field.
    assert "recency_score" in freshness_fields


# ---------------------------------------------------------------------------
# AdminService: thin placeholders for the full CRUD surface
# ---------------------------------------------------------------------------


def test_admin_service_exposes_thin_placeholder_methods():
    """All required method seams must exist with the expected signatures.

    The plan calls for thin placeholders over existing services for
    list/detail/create/update/delete/copy/visit.  We assert each
    method exists and is callable on a constructed service.
    """
    service = _make_admin_service()
    memory = _FakeMemory()
    for method_name in (
        "list_memories",
        "get_memory",
        "create_memory",
        "update_memory",
        "delete_memory",
        "copy_memory",
        "record_visit",
    ):
        assert hasattr(service, method_name), f"missing method: {method_name}"
        assert callable(getattr(service, method_name)), (
            f"{method_name} must be callable"
        )


def test_admin_service_list_memories_returns_paginated_envelope():
    service = _make_admin_service()
    memory = _FakeMemory()
    service.create_memory(
        memory,
        AdminMemoryCreateRequest(
            scope="user",
            scope_id="test-user",
            messages=[AdminMessage(role="user", content="alpha")],
        ),
    )
    page = service.list_memories(
        memory, scope="user", scope_id="test-user", page=1, page_size=20
    )
    assert page["page"] == 1
    assert page["page_size"] == 20
    assert page["total_items"] >= 1
    assert page["total_pages"] >= 1
    item = page["items"][0]
    assert item["scope"] == "user"
    assert item["scope_id"] == "test-user"
    assert "popularity" in item
    assert "freshness" in item


def test_admin_service_list_memories_rejects_invalid_pagination():
    service = _make_admin_service()
    memory = _FakeMemory()
    with pytest.raises(ValueError):
        service.list_memories(
            memory, scope="user", scope_id="test-user", page=0, page_size=20
        )
    with pytest.raises(ValueError):
        service.list_memories(
            memory, scope="user", scope_id="test-user", page=1, page_size=0
        )


def test_admin_service_list_memories_filters_by_query_substring():
    """When a query is given, list_memories must filter by case-insensitive content substring."""
    service = _make_admin_service()
    memory = _FakeMemory()
    for content in ("remember alpha", "remember beta", "unrelated note"):
        service.create_memory(
            memory,
            AdminMemoryCreateRequest(
                scope="user",
                scope_id="test-user",
                messages=[AdminMessage(role="user", content=content)],
            ),
        )

    page = service.list_memories(
        memory,
        scope="user",
        scope_id="test-user",
        page=1,
        page_size=20,
        query="REMEMBER",
    )

    assert page["total_items"] == 2
    assert {item["content"] for item in page["items"]} == {
        "remember alpha",
        "remember beta",
    }


def test_admin_service_list_memories_empty_query_means_no_filter():
    """An empty/whitespace-only query must not filter the listing."""
    service = _make_admin_service()
    memory = _FakeMemory()
    service.create_memory(
        memory,
        AdminMemoryCreateRequest(
            scope="user",
            scope_id="test-user",
            messages=[AdminMessage(role="user", content="alpha")],
        ),
    )
    for query_value in ("", "   ", None):
        page = service.list_memories(
            memory,
            scope="user",
            scope_id="test-user",
            page=1,
            page_size=20,
            query=query_value,
        )
        assert page["total_items"] == 1


def test_admin_service_list_memories_filters_before_pagination():
    """The query filter must apply before paging so total_items reflects the filtered set."""
    service = _make_admin_service()
    memory = _FakeMemory()
    for index in range(5):
        service.create_memory(
            memory,
            AdminMemoryCreateRequest(
                scope="user",
                scope_id="test-user",
                messages=[AdminMessage(role="user", content=f"match-{index}")],
            ),
        )
    for index in range(5):
        service.create_memory(
            memory,
            AdminMemoryCreateRequest(
                scope="user",
                scope_id="test-user",
                messages=[AdminMessage(role="user", content=f"other-{index}")],
            ),
        )

    page = service.list_memories(
        memory,
        scope="user",
        scope_id="test-user",
        page=1,
        page_size=3,
        query="match",
    )

    assert page["total_items"] == 5
    assert page["total_pages"] == 2
    assert len(page["items"]) == 3


def test_admin_service_copy_does_not_mutate_source():
    """copy_memory must leave the source record's content and metadata untouched."""
    service = _make_admin_service()
    memory = _FakeMemory()
    created = service.create_memory(
        memory,
        AdminMemoryCreateRequest(
            scope="user",
            scope_id="source-user",
            messages=[AdminMessage(role="user", content="immutable source")],
        ),
    )
    source_id = created["memory_id"]
    source_snapshot = {
        "memory": memory.records[source_id]["memory"],
        "messages": [dict(m) for m in memory.records[source_id]["messages"]],
        "metadata": dict(memory.records[source_id]["metadata"]),
    }

    service.copy_memory(
        memory,
        source_id,
        AdminMemoryCopyRequest(target_scope="user", target_scope_id="target-user"),
    )

    current = memory.records[source_id]
    assert current["memory"] == source_snapshot["memory"]
    assert [dict(m) for m in current["messages"]] == source_snapshot["messages"]
    assert current["metadata"] == source_snapshot["metadata"]


def test_admin_service_list_item_returns_pydantic_aggregates():
    """popularity/freshness on list items must be Pydantic instances, not raw dicts."""
    service = _make_admin_service()
    memory = _FakeMemory()
    service.create_memory(
        memory,
        AdminMemoryCreateRequest(
            scope="user",
            scope_id="test-user",
            messages=[AdminMessage(role="user", content="typed check")],
        ),
    )
    page = service.list_memories(
        memory, scope="user", scope_id="test-user", page=1, page_size=20
    )
    item = page["items"][0]
    assert isinstance(item["popularity"], AdminPopularityInfo)
    assert isinstance(item["freshness"], AdminFreshnessInfo)


def test_admin_service_detail_item_returns_pydantic_aggregates():
    """popularity/freshness/audit on detail items must be Pydantic instances."""
    service = _make_admin_service()
    memory = _FakeMemory()
    created = service.create_memory(
        memory,
        AdminMemoryCreateRequest(
            scope="user",
            scope_id="test-user",
            messages=[AdminMessage(role="user", content="typed detail check")],
        ),
    )
    detail = service.get_memory(memory, created["memory_id"])
    assert isinstance(detail["popularity"], AdminPopularityInfo)
    assert isinstance(detail["freshness"], AdminFreshnessInfo)
    assert isinstance(detail["audit"], AdminAuditInfo)


def test_admin_service_get_memory_unknown_raises():
    service = _make_admin_service()
    memory = _FakeMemory()
    with pytest.raises(ValueError):
        service.get_memory(memory, "missing")


def test_admin_service_get_memory_returns_audit_block():
    service = _make_admin_service()
    memory = _FakeMemory()
    created = service.create_memory(
        memory,
        AdminMemoryCreateRequest(
            scope="user",
            scope_id="test-user",
            messages=[AdminMessage(role="user", content="alpha")],
        ),
    )
    detail = service.get_memory(memory, created["memory_id"])
    assert "audit" in detail
    assert detail["audit"].impersonated_by == "admin"


def test_admin_service_delete_memory_removes_record():
    service = _make_admin_service()
    memory = _FakeMemory()
    created = service.create_memory(
        memory,
        AdminMemoryCreateRequest(
            scope="user",
            scope_id="test-user",
            messages=[AdminMessage(role="user", content="alpha")],
        ),
    )
    memory_id = created["memory_id"]
    response = service.delete_memory(memory, memory_id)
    assert response["memory_id"] == memory_id
    assert response["deleted"] is True
    assert memory_id in memory.deletes


def test_admin_service_delete_unknown_memory_raises():
    service = _make_admin_service()
    memory = _FakeMemory()
    with pytest.raises(ValueError):
        service.delete_memory(memory, "missing")


def test_admin_service_delete_empty_memories_removes_only_empty_records():
    service = _make_admin_service()
    class _WrappedGetAllMemory(_FakeMemory):
        def get_all(self, *, user_id=None, agent_id=None, run_id=None) -> Any:
            assert user_id is None
            assert agent_id is None
            assert run_id is None
            return {"results": list(self.records.values())}

    memory = _WrappedGetAllMemory()
    memory.records = {
        "mem-1": {"id": "mem-1", "memory": "", "messages": []},
        "mem-2": {"id": "mem-2", "content": "   ", "messages": []},
        "mem-3": {
            "id": "mem-3",
            "messages": [
                {"role": "user", "content": ""},
                {"role": "assistant", "content": "   "},
            ],
        },
        "mem-4": {"id": "mem-4", "memory": "keep me", "messages": []},
    }

    response = service.delete_empty_memories(memory)

    assert response == {
        "deleted_count": 3,
        "message": "Deleted 3 empty memories",
    }
    assert memory.deletes == ["mem-1", "mem-2", "mem-3"]
    assert set(memory.records) == {"mem-4"}


def test_admin_service_delete_empty_memories_falls_back_to_postgres():
    service = _make_admin_service()

    class _GetAllEmptyMemory(_FakeMemory):
        def get_all(self, *, user_id=None, agent_id=None, run_id=None):
            return []

    memory = _GetAllEmptyMemory()
    rows = [
        ("mem-1", {"memory": ""}),
        ("mem-2", {"messages": [{"role": "user", "content": "still here"}]}),
        ("mem-3", {"content": "   "}),
        ("ignore-me",),
    ]
    memory.records = {
        "mem-1": {"id": "mem-1", "memory": ""},
        "mem-2": {
            "id": "mem-2",
            "messages": [{"role": "user", "content": "still here"}],
        },
        "mem-3": {"id": "mem-3", "content": "   "},
    }

    service._postgres_fallback_query = MagicMock(return_value=rows)

    response = service.delete_empty_memories(memory)

    service._postgres_fallback_query.assert_called_once_with(
        "SELECT id, payload FROM {table}"
    )
    assert response == {
        "deleted_count": 2,
        "message": "Deleted 2 empty memories",
    }
    assert memory.deletes == ["mem-1", "mem-3"]
    assert set(memory.records) == {"mem-2"}


def test_admin_service_delete_empty_memories_uses_postgres_row_uuid_when_payload_lacks_id():
    service = _make_admin_service()

    class _GetAllEmptyMemory(_FakeMemory):
        def get_all(self, *, user_id=None, agent_id=None, run_id=None):
            return []

    memory = _GetAllEmptyMemory()
    memory.records = {
        "pg-row-1": {"id": "pg-row-1", "memory": ""},
        "pg-row-2": {"id": "pg-row-2", "memory": "keep me"},
    }
    service._postgres_fallback_query = MagicMock(
        return_value=[
            ("pg-row-1", {"memory": "", "user_id": "user-1"}),
            ("pg-row-2", {"memory": "keep me", "user_id": "user-1"}),
        ]
    )

    response = service.delete_empty_memories(memory)

    assert response == {
        "deleted_count": 1,
        "message": "Deleted 1 empty memories",
    }
    assert memory.deletes == ["pg-row-1"]
    assert set(memory.records) == {"pg-row-2"}


def test_admin_service_delete_empty_memories_continues_after_delete_failure():
    service = _make_admin_service()

    class _PartiallyFailingMemory(_FakeMemory):
        def get_all(self, *, user_id=None, agent_id=None, run_id=None):
            return list(self.records.values())

        def delete(self, memory_id):
            if memory_id == "mem-2":
                raise RuntimeError("boom")
            super().delete(memory_id)

    memory = _PartiallyFailingMemory()
    memory.records = {
        "mem-1": {"id": "mem-1", "memory": ""},
        "mem-2": {"id": "mem-2", "content": ""},
        "mem-3": {"id": "mem-3", "messages": [{"role": "user", "content": ""}]},
    }

    response = service.delete_empty_memories(memory)

    assert response == {
        "deleted_count": 2,
        "message": "Deleted 2 empty memories",
    }
    assert memory.deletes == ["mem-1", "mem-3"]
    assert set(memory.records) == {"mem-2"}


def test_admin_service_list_memories_uses_postgres_row_uuid_when_payload_lacks_id():
    service = _make_admin_service()

    class _GetAllEmptyMemory(_FakeMemory):
        def get_all(self, *, user_id=None, agent_id=None, run_id=None):
            return []

    memory = _GetAllEmptyMemory()
    service._postgres_fallback_query = MagicMock(
        return_value=[
            (
                "pg-row-1",
                {
                    "memory": "visible fallback memory",
                    "user_id": "user-1",
                    "anchor": {"created_at": "2026-06-01T12:00:00Z"},
                },
            ),
        ]
    )

    page = service.list_memories(memory, page=1, page_size=20)

    assert page["total_items"] == 1
    assert page["total_pages"] == 1
    item = page["items"][0]
    assert item["memory_id"] == "pg-row-1"
    assert item["scope"] == "user"
    assert item["scope_id"] == "user-1"
    assert item["content"] == "visible fallback memory"
    assert item["freshness"].created_at == "2026-06-01T12:00:00Z"


def test_admin_service_extract_content_fallback_for_top_level_data():
    """Regression: ``_extract_content`` must surface ``payload.data`` when the
    fallback row carries the memory text in a top-level ``"data"`` field
    (i.e. none of the canonical ``memory`` / ``content`` / ``messages``
    fields are populated).

    The test builds a fallback row with the exact failing shape observed in
    production (``data``, ``type``, ``anchor``, ``created_at``, ``user_id``)
    and asserts the list item's ``content`` is the non-empty string held in
    ``"data"``.  See the notepad ``.omo/notepads/cms-memory-cards-empty/
    issues.md`` 2026-06-16 entry for the live QA evidence and the matching
    CMS symptom (empty memory cards).
    """
    service = _make_admin_service()

    class _GetAllEmptyMemory(_FakeMemory):
        def get_all(self, *, user_id=None, agent_id=None, run_id=None):
            return []

    memory = _GetAllEmptyMemory()
    service._postgres_fallback_query = MagicMock(
        return_value=[
            (
                "pg-row-data-1",
                {
                    "data": "remember this from the payload data field",
                    "type": "note",
                    "anchor": {"created_at": "2026-06-01T12:00:00Z"},
                    "created_at": "2026-06-01T12:00:00Z",
                    "user_id": "user-1",
                },
            ),
        ]
    )

    page = service.list_memories(memory, page=1, page_size=20)

    assert page["total_items"] == 1
    assert page["total_pages"] == 1
    item = page["items"][0]
    assert item["memory_id"] == "pg-row-data-1"
    # The regression: the content must come from the top-level "data"
    # field on the fallback row, not be empty because none of the
    # canonical "memory" / "content" / "messages" fields are populated.
    assert item["content"] == "remember this from the payload data field"
    assert item["scope"] == "user"
    assert item["scope_id"] == "user-1"
    assert item["freshness"].created_at == "2026-06-01T12:00:00Z"


def test_admin_service_fallback_row_synthesizes_memory_id_and_metadata():
    """Regression: a fallback row whose top-level payload carries
    ``type``, ``anchor``, ``created_at``, and ``decay_half_life_days``
    (and **no** nested ``metadata`` key) must surface a non-empty
    ``memory_id`` and a synthesized ``metadata`` dict so the list UI
    can render type/anchor/half-life for these rows.

    Background
    ----------
    The PostgreSQL fallback rows produced by ``SELECT id, payload FROM
    {table}`` carry the actual memory attributes as **top-level**
    payload fields (``type``, ``anchor``, ``created_at``,
    ``decay_half_life_days``, ``user_id``) and lack a nested
    ``metadata`` dict.  Live evidence (see
    ``.omo/notepads/cms-memory-cards-empty/issues.md`` 2026-06-16):
    ``has_data=2044, has_memory=0, has_metadata=0, has_id=0`` — every
    fallback row in production has zero of the canonical
    ``memory``/``content``/``messages`` fields and zero rows have a
    ``metadata`` key.

    Contract (Task 2 follow-up)
    ----------------------------
    The admin list must return, for each fallback row:

    * ``memory_id`` — the SQL row UUID (already locked by
      :func:`test_admin_service_list_memories_uses_postgres_row_uuid_when_payload_lacks_id`).
      Re-locked here so a refactor cannot silently drop the
      row-id-as-``memory_id`` step.
    * ``metadata`` — a dict (never ``None``) containing at least
      ``type``, ``anchor``, ``created_at``, and ``decay_half_life_days``
      synthesised from the top-level payload fields.  The current list
      UI reads ``metadata.type`` and ``metadata.anchor`` to render the
      type pill and anchor context, and ``metadata.decay_half_life_days``
      to apply the plugin-authority decay formula.
    * ``freshness.created_at`` — the row's ``created_at`` so the CMS
      can compute the recency display value.

    Contrast with :func:`test_admin_service_extract_content_fallback_for_top_level_data`
    ------------------------------------------------------------------------------------
    The earlier regression locks the **content** path: ``_extract_content``
    must read ``payload.data``.  This test locks the **identity and
    metadata** path: the fallback loader must surface
    ``type``/``anchor``/``decay_half_life_days`` from the top-level
    payload, and the SQL row UUID must become ``memory_id``.  The two
    regressions fail independently — fixing one does not satisfy the
    other — so each is locked at the service layer to prevent silent
    regressions during the production normalisation work.

    Failure mode (red state)
    ------------------------
    Today, ``_load_postgres_fallback_records`` only synthesises a
    ``metadata`` dict when the payload's ``anchor.created_at`` is set,
    and even then it stores **only** ``created_at`` (not ``type``,
    ``anchor``, or ``decay_half_life_days``).  The test therefore fails
    on the first ``metadata[key]`` assertion that the current code
    cannot satisfy.
    """
    service = _make_admin_service()

    class _GetAllEmptyMemory(_FakeMemory):
        def get_all(self, *, user_id=None, agent_id=None, run_id=None):
            return []

    memory = _GetAllEmptyMemory()
    fallback_anchor = {"created_at": "2026-06-01T12:00:00Z"}
    fallback_type = "note"
    fallback_decay_half_life_days = 30
    fallback_created_at = "2026-06-01T12:00:00Z"
    service._postgres_fallback_query = MagicMock(
        return_value=[
            (
                "pg-row-meta-1",
                {
                    "data": "remember this from the payload data field",
                    "type": fallback_type,
                    "anchor": fallback_anchor,
                    "created_at": fallback_created_at,
                    "decay_half_life_days": fallback_decay_half_life_days,
                    "user_id": "user-1",
                },
            ),
        ]
    )

    page = service.list_memories(memory, page=1, page_size=20)

    assert page["total_items"] == 1
    assert page["total_pages"] == 1
    item = page["items"][0]

    # The SQL row UUID must surface as memory_id when the payload
    # carries no ``id`` field.  This is the identity contract the CMS
    # relies on for per-row actions (visit, copy, edit, delete).
    assert item["memory_id"] == "pg-row-meta-1"
    assert item["memory_id"], "memory_id must be non-empty for fallback rows"

    # The list UI must never receive ``metadata=None`` for a fallback
    # row — the type pill and anchor context both read from this dict.
    # A None here is exactly the failure mode that renders empty
    # memory cards in the CMS.
    assert isinstance(item["metadata"], dict), (
        "fallback rows must surface a synthesized metadata dict, "
        "not None"
    )

    # The synthesized metadata must contain the type the CMS renders
    # in the type pill.  Top-level ``type`` on the payload is the only
    # source for fallback rows.
    assert item["metadata"].get("type") == fallback_type, (
        "metadata.type must be synthesized from the top-level payload "
        "type so the CMS type pill can render for fallback rows"
    )

    # The synthesized metadata must contain the anchor object the CMS
    # uses for anchor context (timestamp, source reference, etc.).
    assert item["metadata"].get("anchor") == fallback_anchor, (
        "metadata.anchor must be synthesized from the top-level "
        "payload anchor object"
    )

    # The freshness block must reflect the row's created_at so the CMS
    # can compute the recency display value.  This is the only field
    # the current production code happens to surface correctly (it
    # reads it from the anchor-synthesized metadata); we lock it
    # explicitly so a future refactor cannot drop the wiring.
    assert item["freshness"].created_at == fallback_created_at, (
        "freshness.created_at must be the payload's top-level "
        "created_at so the CMS can render the recency display"
    )

    # The synthesized metadata must surface decay_half_life_days so
    # the CMS can apply the plugin-authority decay formula without
    # having to fall back to deriveHalfLifeDays(type) for every
    # fallback row.
    assert item["metadata"].get("decay_half_life_days") == (
        fallback_decay_half_life_days
    ), (
        "metadata.decay_half_life_days must be synthesized from the "
        "top-level payload decay_half_life_days"
    )


def test_admin_service_health_payload_includes_visit_db_path():
    db_path = _make_temp_db_path()
    try:
        service = _make_admin_service(path=db_path)
        payload = service.health()
        assert payload["status"] == "ok"
        assert payload["service"] == "admin-cms"
        assert payload["visit_db_path"] == db_path
    finally:
        if os.path.exists(db_path):
            os.unlink(db_path)


# ---------------------------------------------------------------------------
# Worklist: list filters, sort, freshness decay fields, summary, keep
# ---------------------------------------------------------------------------


def _iso_days_ago(days: float) -> str:
    """Return the UTC ISO timestamp *days* before now (fixture clock)."""
    from datetime import datetime, timedelta, timezone

    return (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()


class _CorpusMemory(_FakeMemory):
    """Memory double whose unscoped ``get_all()`` returns the whole corpus.

    ``update`` merges metadata like mem0 does, so keep/pin writes that send
    one key must leave the other keys in place.
    """

    def get_all(self, *, user_id=None, agent_id=None, run_id=None):
        if user_id is None and agent_id is None and run_id is None:
            return list(self.records.values())
        return super().get_all(user_id=user_id, agent_id=agent_id, run_id=run_id)

    def update(self, memory_id, data, metadata=None):
        record = self.records.get(memory_id)
        if record is None:
            return None
        record["memory"] = data
        if metadata is not None:
            record["metadata"] = {**record.get("metadata", {}), **metadata}
        self.updates.append({"memory_id": memory_id, "data": data, "metadata": metadata})
        return record


def _corpus_records() -> dict[str, dict[str, Any]]:
    """Eight memories covering every worklist queue.

    a: decision, 3h old, text "Ship it"          -> recent_24h, duplicate with b
    b: untyped, 3d old, text "ship   IT"         -> recent_7d, duplicate with a
    c: procedure, 100d old                       -> stale (7-day half-life)
    d: untyped, 200d old                         -> stale (30-day fallback)
    e: procedure 150d old, explicit 3650d, pending -> kept, not stale
    f: type "  ", no created_at                  -> untyped, neutral recency
    g, h: empty text, untyped                    -> never duplicates
    """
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


def _corpus_service_and_memory() -> tuple[AdminService, _CorpusMemory]:
    memory = _CorpusMemory()
    memory.records = _corpus_records()
    return _make_admin_service(), memory


def _ids(page: dict[str, Any]) -> list[str]:
    return [item["memory_id"] for item in page["items"]]


def _freshness(item: dict[str, Any]) -> dict[str, Any]:
    """Return an item's freshness block as a plain dict."""
    freshness = item["freshness"]
    return freshness.model_dump() if hasattr(freshness, "model_dump") else freshness


def test_list_type_missing_keeps_untyped_rows_before_paging():
    service, memory = _corpus_service_and_memory()
    page = service.list_memories(
        memory, page=1, page_size=2, type_missing=True
    )
    assert page["total_items"] == 5
    assert page["total_pages"] == 3
    assert len(page["items"]) == 2
    tail = service.list_memories(memory, page=3, page_size=2, type_missing=True)
    assert len(_ids(tail)) == 1
    assert set(_ids(page)) | set(_ids(tail)) <= {"b", "d", "f", "g", "h"}


def test_list_recent_keeps_rows_created_inside_the_window():
    service, memory = _corpus_service_and_memory()
    last_day = service.list_memories(memory, page=1, page_size=20, recent="24h")
    assert _ids(last_day) == ["a"]
    last_week = service.list_memories(
        memory, page=1, page_size=20, recent="7d", sort="created_asc"
    )
    assert _ids(last_week) == ["b", "a"]


def test_list_stale_keeps_rows_below_retrieval_recency_threshold():
    service, memory = _corpus_service_and_memory()
    page = service.list_memories(memory, page=1, page_size=20, stale=True)
    assert sorted(_ids(page)) == ["c", "d"]
    assert page["total_items"] == 2


def test_list_duplicate_counts_whole_corpus_before_other_filters():
    service, memory = _corpus_service_and_memory()
    page = service.list_memories(memory, page=1, page_size=20, duplicate=True)
    assert sorted(_ids(page)) == ["a", "b"]
    # The duplicate partner (b) is untyped, yet a still counts as duplicate.
    typed = service.list_memories(
        memory, page=1, page_size=20, type="decision", duplicate=True
    )
    assert _ids(typed) == ["a"]


def test_list_duplicate_ignores_blank_content():
    service, memory = _corpus_service_and_memory()
    page = service.list_memories(memory, page=1, page_size=20, duplicate=True)
    assert "g" not in _ids(page) and "h" not in _ids(page)


def test_list_combined_worklist_filters_intersect():
    service, memory = _corpus_service_and_memory()
    both = service.list_memories(
        memory, page=1, page_size=20, type_missing=True, stale=True
    )
    assert _ids(both) == ["d"]
    none = service.list_memories(
        memory, page=1, page_size=20, stale=True, pinned="pending"
    )
    assert none["total_items"] == 0 and none["total_pages"] == 0


def test_list_sort_created_desc_and_asc_put_undated_last():
    service, memory = _corpus_service_and_memory()
    newest_first = _ids(service.list_memories(
        memory, page=1, page_size=20, sort="created_desc"))
    oldest_first = _ids(service.list_memories(
        memory, page=1, page_size=20, sort="created_asc"))
    assert newest_first == ["a", "b", "c", "e", "d", "f", "g", "h"]
    assert oldest_first == ["d", "e", "c", "b", "a", "f", "g", "h"]


def test_list_sort_recency_asc_puts_most_stale_first():
    service, memory = _corpus_service_and_memory()
    page = service.list_memories(memory, page=1, page_size=20, sort="recency_asc")
    scores = [_freshness(item)["recency_score"] for item in page["items"]]
    assert scores == sorted(scores)
    assert _ids(page)[:2] == ["c", "d"]


def test_list_without_sort_keeps_store_order():
    service, memory = _corpus_service_and_memory()
    page = service.list_memories(memory, page=1, page_size=20)
    assert _ids(page) == list(_corpus_records())


@pytest.mark.parametrize(
    ("param", "summary_key"),
    [
        ({}, "total"),
        ({"type_missing": True}, "untyped"),
        ({"stale": True}, "stale"),
        ({"duplicate": True}, "duplicates"),
        ({"pinned": "pending"}, "pending"),
        ({"recent": "24h"}, "recent_24h"),
        ({"recent": "7d"}, "recent_7d"),
    ],
)
@pytest.mark.parametrize(
    "created",
    [
        (None, None),
        (_iso_days_ago(10), None),
        (None, _iso_days_ago(1)),
        (_iso_days_ago(10), _iso_days_ago(1)),
    ],
)
def test_worklist_summary_counts_equal_matching_list_totals(param, summary_key, created):
    service, memory = _corpus_service_and_memory()
    window = parse_created_window(*created)
    summary = service.worklist_summary(memory, window)
    listed = service.list_memories(
        memory, page=1, page_size=1, created_window=window, **param
    )
    assert listed["total_items"] == summary[summary_key]


def test_worklist_summary_numbers_for_fixture_corpus():
    service, memory = _corpus_service_and_memory()
    assert service.worklist_summary(memory) == {
        "total": 8,
        "pending": 1,
        "untyped": 5,
        "stale": 2,
        "duplicates": 2,
        "recent_24h": 1,
        "recent_7d": 2,
    }


def test_worklist_summary_reads_postgres_fallback_when_mem0_is_empty():
    class _EmptyGetAll(_CorpusMemory):
        def get_all(self, *, user_id=None, agent_id=None, run_id=None):
            return []

    memory = _EmptyGetAll()
    service = _make_admin_service()
    service._postgres_fallback_query = MagicMock(return_value=[
        ("pg-1", {"data": "Same  text", "type": "decision",
                  "created_at": _iso_days_ago(1), "user_id": "u"}),
        ("pg-2", {"data": "same text", "user_id": "u",
                  "created_at": _iso_days_ago(300), "pinned": "pending"}),
        ("pg-3", {"data": "unique", "type": "stable-fact",
                  "created_at": _iso_days_ago(0.1), "user_id": "u"}),
    ])
    assert service.worklist_summary(memory) == {
        "total": 3,
        "pending": 1,
        "untyped": 1,
        "stale": 1,
        "duplicates": 2,
        "recent_24h": 1,
        "recent_7d": 2,
    }


@pytest.mark.parametrize(
    ("metadata", "usable"),
    [
        ({"type": "decision"}, True),
        ({"memory_type": "stable-fact"}, True),
        ({"type": "", "memory_type": "procedure"}, True),
        ({"type": "  ", "memory_type": "procedure"}, False),
        ({"memory_type": 3}, False),
        ({}, False),
        (None, False),
    ],
)
def test_has_usable_type_reads_type_then_memory_type_like_retrieval(metadata, usable):
    assert _has_usable_type(metadata) is usable


def test_memory_type_field_moves_row_out_of_untyped_and_into_type_filter():
    service, memory = _corpus_service_and_memory()
    memory.records["i"] = {"id": "i", "memory": "legacy label", "metadata": {
        "memory_type": "stable-fact", "created_at": _iso_days_ago(1)}}
    summary = service.worklist_summary(memory)
    assert summary["untyped"] == 5
    assert "i" not in _ids(
        service.list_memories(memory, page=1, page_size=20, type_missing=True)
    )
    assert _ids(service.list_memories(memory, page=1, page_size=20, type="stable-fact")) == ["i"]


def test_list_freshness_reports_recency_and_effective_half_life():
    service, memory = _corpus_service_and_memory()
    items = {
        item["memory_id"]: _freshness(item)
        for item in service.list_memories(memory, page=1, page_size=20)["items"]
    }
    # decision: 30-day type default, 0.125 days old.
    assert items["a"]["effective_half_life_days"] == 30.0
    assert items["a"]["half_life_source"] == "type"
    assert items["a"]["recency_score"] == pytest.approx(0.5 ** (0.125 / 30), rel=1e-3)
    # procedure, 100 days old: 7-day type default, stale.
    assert items["c"]["effective_half_life_days"] == 7.0
    assert items["c"]["half_life_source"] == "type"
    assert items["c"]["recency_score"] == pytest.approx(0.5 ** (100 / 7), abs=1e-6)
    # untyped: 30-day fallback.
    assert items["d"]["effective_half_life_days"] == 30.0
    assert items["d"]["half_life_source"] == "fallback"
    # explicit 3650 wins over the procedure default and stays explicit.
    assert items["e"]["decay_half_life_days"] == 3650.0
    assert items["e"]["effective_half_life_days"] == 3650.0
    assert items["e"]["half_life_source"] == "explicit"
    assert items["e"]["recency_score"] == pytest.approx(0.5 ** (150 / 3650), rel=1e-3)
    # no created_at: neutral recency, blank type falls back.
    assert items["f"]["recency_score"] == 0.5
    assert items["f"]["created_at"] is None
    assert items["f"]["half_life_source"] == "fallback"


@pytest.mark.parametrize(
    ("explicit", "expected"),
    [(0.5, 0.5), (2.5, 2.5), (14, 14.0)],
)
def test_explicit_positive_float_half_life_is_honoured(explicit, expected):
    service = _make_admin_service()
    memory = _CorpusMemory()
    memory.records = {"x": {"id": "x", "memory": "float life", "metadata": {
        "type": "procedure", "decay_half_life_days": explicit,
        "created_at": _iso_days_ago(1)}}}
    freshness = _freshness(service.list_memories(memory, page=1, page_size=5)["items"][0])
    assert freshness["decay_half_life_days"] == expected
    assert freshness["effective_half_life_days"] == expected
    assert freshness["half_life_source"] == "explicit"


@pytest.mark.parametrize("invalid", [0, -3, 0.0, True, "5", None])
def test_invalid_explicit_half_life_falls_back_to_type(invalid):
    service = _make_admin_service()
    memory = _CorpusMemory()
    memory.records = {"x": {"id": "x", "memory": "bad life", "metadata": {
        "type": "procedure", "decay_half_life_days": invalid,
        "created_at": _iso_days_ago(1)}}}
    freshness = _freshness(service.list_memories(memory, page=1, page_size=5)["items"][0])
    assert freshness["decay_half_life_days"] is None
    assert freshness["effective_half_life_days"] == 7.0
    assert freshness["half_life_source"] == "type"


def test_expired_ttl_quarters_recency_in_freshness():
    service = _make_admin_service()
    memory = _CorpusMemory()
    memory.records = {"x": {"id": "x", "memory": "expired", "metadata": {
        "type": "decision", "created_at": _iso_days_ago(1),
        "ttl_expires_at": _iso_days_ago(1)}}}
    freshness = _freshness(service.list_memories(memory, page=1, page_size=5)["items"][0])
    assert freshness["recency_score"] == pytest.approx(0.25 * 0.5 ** (1 / 30), rel=1e-3)


def test_keep_memory_merges_decay_and_preserves_pin_and_text():
    service, memory = _corpus_service_and_memory()
    memory.records["c"]["metadata"]["pinned"] = True
    detail = service.keep_memory(memory, "c")
    assert detail["metadata"]["decay_half_life_days"] == 3650
    assert detail["metadata"]["type"] == "procedure"
    assert detail["metadata"]["impersonated_by"] == ADMIN_IMPERSONATOR
    assert detail["pinned"] is True
    assert detail["content"] == "old procedure"
    freshness = detail["freshness"].model_dump()
    assert freshness["half_life_source"] == "explicit"
    assert freshness["recency_score"] == pytest.approx(0.5 ** (100 / 3650), rel=1e-3)
    assert memory.updates[-1]["metadata"] == {
        "decay_half_life_days": 3650.0,
        "impersonated_by": ADMIN_IMPERSONATOR,
    }


def test_keep_memory_keeps_pending_pin_state():
    service, memory = _corpus_service_and_memory()
    detail = service.keep_memory(memory, "e")
    assert detail["pinned"] == "pending"
    assert detail["metadata"]["decay_half_life_days"] == 3650


def test_keep_memory_unknown_id_raises_not_found():
    from services.admin_service import AdminMemoryNotFoundError

    service, memory = _corpus_service_and_memory()
    with pytest.raises(AdminMemoryNotFoundError):
        service.keep_memory(memory, "missing")
    assert memory.updates == []


def test_refresh_memory_sets_refresh_fields_and_changes_nothing_else():
    service, memory = _corpus_service_and_memory()
    memory.records["c"]["metadata"]["pinned"] = True
    before = dict(memory.records["c"]["metadata"])
    detail = service.refresh_memory(memory, "c")

    metadata = detail["metadata"]
    assert metadata["refreshed_at"]
    assert metadata["refresh_count"] == 1
    assert detail["content"] == "old procedure"
    assert detail["pinned"] is True
    assert {key: metadata[key] for key in before} == before
    assert "decay_half_life_days" not in metadata
    assert "ttl_expires_at" not in metadata
    assert memory.updates[-1]["metadata"] == {
        "refreshed_at": metadata["refreshed_at"],
        "refresh_count": 1,
        "impersonated_by": ADMIN_IMPERSONATOR,
    }


def test_refresh_memory_increments_count_on_each_refresh():
    service, memory = _corpus_service_and_memory()
    service.refresh_memory(memory, "c")
    detail = service.refresh_memory(memory, "c")
    assert detail["metadata"]["refresh_count"] == 2
    assert detail["freshness"].model_dump()["refresh_count"] == 2
    assert detail["freshness"].model_dump()["refreshed_at"] == detail["metadata"]["refreshed_at"]


def test_refresh_memory_raises_the_recency_of_an_old_memory():
    service, memory = _corpus_service_and_memory()
    before = _freshness(service.get_memory(memory, "c"))
    after = _freshness(service.refresh_memory(memory, "c"))
    assert before["created_at"] == after["created_at"]
    assert before["recency_score"] < 0.05
    assert after["recency_score"] == pytest.approx(1.0, abs=1e-3)
    assert after["refreshed_at"] is not None
    assert after["refresh_count"] == 1


def test_refreshed_memory_leaves_the_stale_queue():
    service, memory = _corpus_service_and_memory()
    assert "c" in _ids(service.list_memories(memory, page=1, page_size=20, stale=True))
    service.refresh_memory(memory, "c")
    stale_ids = _ids(service.list_memories(memory, page=1, page_size=20, stale=True))
    assert "c" not in stale_ids
    assert "d" in stale_ids


def test_refresh_memory_keeps_created_date_filters_on_created_at():
    service, memory = _corpus_service_and_memory()
    service.refresh_memory(memory, "c")
    last_week = service.list_memories(memory, page=1, page_size=20, recent="7d")
    assert "c" not in _ids(last_week)


def test_refresh_memory_unknown_id_raises_not_found():
    from services.admin_service import AdminMemoryNotFoundError

    service, memory = _corpus_service_and_memory()
    with pytest.raises(AdminMemoryNotFoundError):
        service.refresh_memory(memory, "missing")
    assert memory.updates == []


def test_freshness_refresh_count_is_zero_for_malformed_counts():
    from services.admin_service import _extract_refresh_count, _extract_refreshed_at

    assert _extract_refresh_count({"refresh_count": True}) == 0
    assert _extract_refresh_count({"refresh_count": -2}) == 0
    assert _extract_refresh_count({"refresh_count": "3"}) == 0
    assert _extract_refresh_count(None) == 0
    assert _extract_refreshed_at({"refreshed_at": "garbage"}) is None
    assert _extract_refreshed_at({}) is None


# ---------------------------------------------------------------------------
# Detail freshness reads created_at from the same source as the list
# ---------------------------------------------------------------------------


def test_admin_service_detail_created_at_reads_top_level_payload_field():
    """Regression: mem0 ``get`` keeps ``created_at`` top-level, not in metadata.

    The detail used to read only ``metadata`` and the anchor, so its freshness
    created_at was null and the CMS showed no age.
    """
    service = _make_admin_service()
    memory = _FakeMemory()
    memory.records["mem-dated"] = {
        "id": "mem-dated",
        "memory": "dated memory",
        "user_id": "alice:project:55beee9bb38d",
        "created_at": "2026-06-01T12:00:00+00:00",
        "metadata": {"type": "note"},
    }

    detail = service.get_memory(memory, "mem-dated")

    assert detail["freshness"].created_at == "2026-06-01T12:00:00+00:00"


def test_admin_service_detail_and_list_report_same_created_at_for_fallback_row():
    """A PostgreSQL fallback row shows the same created_at in list and detail."""
    service = _make_admin_service()
    payload = {
        "data": "fallback memory",
        "user_id": "alice",
        "created_at": "2026-06-02T08:30:00+00:00",
    }
    service._postgres_fallback_query = MagicMock(
        return_value=[("row-dated", payload)]
    )
    listing = service.list_memories(_FakeMemory(), page=1, page_size=20)
    list_item = listing["items"][0]

    detail_memory = _FakeMemory()
    detail_memory.records["row-dated"] = {
        "id": "row-dated",
        "memory": "fallback memory",
        "user_id": "alice",
        "created_at": payload["created_at"],
        "metadata": {},
    }
    detail = service.get_memory(detail_memory, "row-dated")

    assert list_item["freshness"].created_at == "2026-06-02T08:30:00+00:00"
    assert detail["freshness"].created_at == list_item["freshness"].created_at


def test_project_directory_cache_expires_after_ttl():
    now = [100.0]
    cache = _ProjectDirectoryCache(clock=lambda: now[0])
    directory = build_project_directory([], {})
    cache.put(directory, cache.generation)
    now[0] = 100.0 + _PROJECT_DIRECTORY_TTL_SECONDS - 1
    assert cache.get() is directory
    now[0] = 100.0 + _PROJECT_DIRECTORY_TTL_SECONDS
    assert cache.get() is None


def test_project_directory_cache_rejects_load_started_before_invalidate():
    cache = _ProjectDirectoryCache()
    generation = cache.generation
    cache.invalidate()
    cache.put(build_project_directory([], {}), generation)
    assert cache.get() is None


class _CountingCorpusMemory(_CorpusMemory):
    """Corpus double that counts unscoped corpus reads (one per directory load)."""

    def __init__(self) -> None:
        super().__init__()
        self.corpus_reads = 0

    def get_all(self, *, user_id=None, agent_id=None, run_id=None):
        if user_id is None and agent_id is None and run_id is None:
            self.corpus_reads += 1
        return super().get_all(user_id=user_id, agent_id=agent_id, run_id=run_id)


_PROJECT_HASH = "abcdef012345"


def _project_corpus_service() -> tuple[AdminService, _CountingCorpusMemory]:
    memory = _CountingCorpusMemory()
    memory.records = {
        "a": {"id": "a", "memory": "Ship it", "user_id": f"u1:project:{_PROJECT_HASH}",
              "metadata": {"type": "decision", "created_at": _iso_days_ago(0.125)}},
        "c": {"id": "c", "memory": "old procedure", "user_id": f"u1:project:{_PROJECT_HASH}",
              "metadata": {"type": "procedure", "created_at": _iso_days_ago(100)}},
        "h": {"id": "h", "memory": "", "metadata": {}},
    }
    service = AdminService(
        visit_store=VisitStore(path=":memory:"),
        project_alias_store=InMemoryProjectAliasStore(),
    )
    return service, memory


def test_get_memory_reuses_project_directory_within_ttl():
    service, memory = _project_corpus_service()
    service.get_memory(memory, "a")
    service.get_memory(memory, "c")
    assert memory.corpus_reads == 1


def test_alias_set_and_delete_refresh_cached_project_name():
    service, memory = _project_corpus_service()
    assert service.get_memory(memory, "a")["project"]["source"] != "alias"
    service.set_project_alias(memory, _PROJECT_HASH, "Renamed")
    renamed = service.get_memory(memory, "a")["project"]
    assert (renamed["name"], renamed["source"]) == ("Renamed", "alias")
    service.delete_project_alias(memory, _PROJECT_HASH)
    assert service.get_memory(memory, "a")["project"]["source"] != "alias"


@pytest.mark.parametrize(
    "write",
    [
        pytest.param(
            lambda service, memory: service.keep_memory(memory, "c"), id="keep"
        ),
        pytest.param(
            lambda service, memory: service.set_memory_pin(
                memory, "c", "approve"
            ),
            id="pin",
        ),
        pytest.param(
            lambda service, memory: service.update_memory(
                memory,
                "c",
                AdminMemoryUpdateRequest(
                    messages=[AdminMessage(role="user", content="old procedure")],
                    metadata={"type": "procedure"},
                ),
            ),
            id="update",
        ),
        pytest.param(
            lambda service, memory: service.delete_memory(memory, "h"), id="delete"
        ),
    ],
)
def test_memory_writes_invalidate_cached_project_directory(write):
    service, memory = _project_corpus_service()
    service.get_memory(memory, "a")
    assert memory.corpus_reads == 1
    write(service, memory)
    service.get_memory(memory, "a")
    assert memory.corpus_reads == 2


def test_list_memories_reads_corpus_fresh_not_from_detail_cache():
    service, memory = _project_corpus_service()
    service.get_memory(memory, "a")
    reads_before = memory.corpus_reads
    service.list_memories(memory, page=1, page_size=20)
    assert memory.corpus_reads > reads_before


def _dated_records() -> dict[str, dict[str, Any]]:
    """Fixed-date corpus for created-window tests (no relative clocks).

    x1: 2026-11-30T23:30Z decision   x6: 2026-12-01T00:30+01:00 (= 2026-11-30T23:30Z)
    x2: 2026-12-01T00:00Z            x3: 2026-12-01T23:59:59Z untyped
    x4: 2026-12-02T00:00Z, text as x1 (duplicate)   x5: no created_at
    """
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


def _dated_service_and_memory() -> tuple[AdminService, _CorpusMemory]:
    memory = _CorpusMemory()
    memory.records = _dated_records()
    return _make_admin_service(), memory


def _created_list(memory: _CorpusMemory, service: AdminService, **kwargs: Any) -> list[str]:
    window = parse_created_window(kwargs.pop("created_from", None), kwargs.pop("created_to", None))
    page = service.list_memories(
        memory, page=1, page_size=100, created_window=window, **kwargs
    )
    return sorted(_ids(page))


def test_parse_created_window_is_none_without_bounds():
    assert parse_created_window(None, None) is None


def test_parse_created_window_date_bounds_cover_whole_utc_days():
    window = parse_created_window("2026-12-01", "2026-12-01")
    assert window.start == parse_created_window("2026-12-01T00:00:00Z", None).start
    assert window.end == parse_created_window("2026-12-02T00:00:00Z", None).start
    assert window.end_exclusive is True
    assert window.contains(parse_created_window("2026-12-01T23:59:59.999Z", None).start)
    assert not window.contains(parse_created_window("2026-12-02T00:00:00Z", None).start)


def test_parse_created_window_datetime_upper_bound_is_inclusive():
    window = parse_created_window(None, "2026-12-01T00:00:00+00:00")
    assert window.end_exclusive is False
    assert window.contains(parse_created_window("2026-12-01T00:00:00Z", None).start)
    assert not window.contains(parse_created_window("2026-12-01T00:00:01Z", None).start)


@pytest.mark.parametrize(
    ("created_from", "created_to"),
    [
        ("2026-12-01T00:00:00", None),
        (None, "2026-12-01T00:00:00"),
        ("2026-13-01", None),
        ("2026-02-30", None),
        ("yesterday", None),
        ("", None),
        ("2026-12-02", "2026-12-01"),
        ("2026-12-02T00:00:00+00:00", "2026-12-01"),
        ("2026-12-01T00:00:00+01:00", "2026-11-30T22:59:59+00:00"),
    ],
)
def test_parse_created_window_rejects_naive_malformed_and_reversed_bounds(
    created_from, created_to
):
    with pytest.raises(ValueError):
        parse_created_window(created_from, created_to)


def test_parse_created_window_accepts_same_instant_as_both_bounds():
    window = parse_created_window("2026-12-01T00:00:00+00:00", "2026-12-01T00:00:00Z")
    assert window.start == window.end and window.end_exclusive is False


def test_list_created_date_bounds_are_utc_days_inclusive():
    service, memory = _dated_service_and_memory()
    assert _created_list(memory, service, created_from="2026-12-01") == [
        "x2", "x3", "x4",
    ]
    assert _created_list(
        memory, service, created_from="2026-12-01", created_to="2026-12-01"
    ) == ["x2", "x3"]


def test_list_created_datetime_upper_bound_is_exact_and_inclusive():
    service, memory = _dated_service_and_memory()
    assert _created_list(
        memory, service, created_to="2026-12-01T00:00:00+00:00"
    ) == ["x1", "x2", "x6"]


def test_list_created_offset_datetime_crosses_utc_midnight():
    service, memory = _dated_service_and_memory()
    # 2026-12-01T00:00+01:00 is 2026-11-30T23:00Z: x1 and x6 (23:30Z) are inside it,
    # while the date-valued bound 2026-12-01 (a UTC day) leaves them out.
    assert _created_list(
        memory, service, created_from="2026-12-01T00:00:00+01:00"
    ) == ["x1", "x2", "x3", "x4", "x6"]
    assert _created_list(memory, service, created_from="2026-12-01") == ["x2", "x3", "x4"]


def test_list_created_window_excludes_rows_without_created_at():
    service, memory = _dated_service_and_memory()
    assert "x5" in _ids(service.list_memories(memory, page=1, page_size=100))
    assert "x5" not in _created_list(memory, service, created_from="2000-01-01")
    assert "x5" not in _created_list(memory, service, created_to="2100-01-01")


def test_list_created_window_combines_with_filters_and_sorts_before_paging():
    service, memory = _dated_service_and_memory()
    window_kwargs = {"created_from": "2026-12-01", "created_to": "2026-12-02"}
    assert _created_list(memory, service, type="decision", **window_kwargs) == ["x4"]
    # x4's duplicate partner x1 is outside the window, so x4 is not a duplicate here.
    assert _created_list(memory, service, duplicate=True, **window_kwargs) == []
    assert _created_list(memory, service, query="ship", **window_kwargs) == ["x4"]
    window = parse_created_window("2026-11-30", "2026-12-01")
    paged = service.list_memories(
        memory, page=2, page_size=2, created_window=window, sort="created_asc"
    )
    assert paged["total_items"] == 4
    # x1 and x6 share the 23:30Z instant, so page 1 holds both in some order.
    first = service.list_memories(
        memory, page=1, page_size=2, created_window=window, sort="created_asc"
    )
    assert sorted(_ids(first)) == ["x1", "x6"]
    assert _ids(paged) == ["x2", "x3"]


def test_list_created_window_duplicates_count_inside_the_window_only():
    service, memory = _dated_service_and_memory()
    # x1 and x4 are duplicates, but a window that holds only one of them has none.
    assert _created_list(
        memory, service, duplicate=True, created_from="2026-12-01"
    ) == []
    assert _created_list(
        memory, service, duplicate=True, created_from="2026-11-30"
    ) == ["x1", "x4"]


def test_created_range_returns_utc_bounds_and_ignores_undated_rows():
    service, memory = _dated_service_and_memory()
    assert service.created_range(memory) == {
        "earliest": "2026-11-30T23:30:00+00:00",
        "latest": "2026-12-02T00:00:00+00:00",
    }


def test_created_range_is_null_without_any_dated_row():
    memory = _CorpusMemory()
    memory.records = {"n": {"id": "n", "memory": "x", "metadata": {}}}
    assert _make_admin_service().created_range(memory) == {
        "earliest": None,
        "latest": None,
    }


class _EmptyGetAllMemory(_CorpusMemory):
    def get_all(self, *, user_id=None, agent_id=None, run_id=None):
        return []


def test_created_window_applies_on_postgres_fallback_path():
    memory = _EmptyGetAllMemory()
    service = _make_admin_service()
    service._postgres_fallback_query = MagicMock(return_value=[
        ("pg-1", {"data": "old", "type": "decision",
                  "created_at": "2026-11-30T12:00:00+00:00", "user_id": "u"}),
        ("pg-2", {"data": "day", "user_id": "u",
                  "created_at": "2026-12-01T12:00:00+00:00"}),
        ("pg-3", {"data": "undated", "type": "decision", "user_id": "u"}),
    ])
    window = parse_created_window("2026-12-01", "2026-12-01")
    page = service.list_memories(memory, page=1, page_size=10, created_window=window)
    assert _ids(page) == ["pg-2"]
    summary = service.worklist_summary(memory, window)
    assert summary == {
        "total": 1,
        "pending": 0,
        "untyped": 1,
        "stale": 0,
        "duplicates": 0,
        "recent_24h": 0,
        "recent_7d": 0,
    }
    assert service.created_range(memory) == {
        "earliest": "2026-11-30T12:00:00+00:00",
        "latest": "2026-12-01T12:00:00+00:00",
    }


# -----------------------------------------------------------------------
# list_memories(pinned_first=True): pin rank before paging
# -----------------------------------------------------------------------


def _pinned_order_records() -> dict[str, dict[str, Any]]:
    """Approved pins p1-p3, pending q1, plain r1-r3 with mixed ages and projects.

    p1: approved, 10d, decision            p2: approved, 1d, procedure
    p3: approved, 5d, decision, alpha      q1: pending, 2d, alpha
    r1: plain, 0.5d                        r2: plain, 20d, decision
    r3: plain, undated, alpha
    """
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


def _pinned_order_service(
    records: dict[str, dict[str, Any]] | None = None,
) -> tuple[AdminService, _CorpusMemory]:
    memory = _CorpusMemory()
    memory.records = records if records is not None else _pinned_order_records()
    return _make_admin_service(), memory


def test_pinned_first_orders_pins_then_pending_then_rest_newest_first():
    service, memory = _pinned_order_service()
    page = service.list_memories(memory, page=1, page_size=20, pinned_first=True)
    assert _ids(page) == ["p2", "p3", "p1", "q1", "r1", "r2", "r3"]
    assert page["total_items"] == 7


def test_pinned_first_pins_span_page_boundary_across_pages():
    service, memory = _pinned_order_service()
    pages = [
        _ids(service.list_memories(
            memory, page=number, page_size=2, pinned_first=True))
        for number in (1, 2, 3, 4)
    ]
    assert pages == [["p2", "p3"], ["p1", "q1"], ["r1", "r2"], ["r3"]]


def test_pinned_first_applies_sort_within_each_rank():
    service, memory = _pinned_order_service()
    ascending = _ids(service.list_memories(
        memory, page=1, page_size=20, sort="created_asc", pinned_first=True))
    assert ascending == ["p1", "p3", "p2", "q1", "r2", "r1", "r3"]
    stale_first = _ids(service.list_memories(
        memory, page=1, page_size=20, sort="recency_asc", pinned_first=True))
    assert sorted(stale_first[:3]) == ["p1", "p2", "p3"]
    assert stale_first[3] == "q1"
    assert sorted(stale_first[4:]) == ["r1", "r2", "r3"]


def test_pinned_first_combines_with_type_project_and_created_window():
    service, memory = _pinned_order_service()
    typed = _ids(service.list_memories(
        memory, page=1, page_size=20, type="decision", pinned_first=True))
    assert typed == ["p3", "p1", "r2"]
    in_project = _ids(service.list_memories(
        memory, page=1, page_size=20, project="alpha", pinned_first=True))
    assert in_project == ["p3", "q1", "r3"]
    window = parse_created_window(_iso_days_ago(6), None)
    dated = service.list_memories(
        memory, page=1, page_size=20, created_window=window, pinned_first=True)
    assert _ids(dated) == ["p2", "p3", "q1", "r1"]
    assert dated["total_items"] == 4
    assert dated["pinned_total"] == 2


def test_pinned_first_false_or_omitted_keeps_store_order():
    service, memory = _pinned_order_service()
    omitted = service.list_memories(memory, page=1, page_size=20)
    explicit = service.list_memories(
        memory, page=1, page_size=20, pinned_first=False)
    assert _ids(omitted) == list(_pinned_order_records())
    assert _ids(explicit) == _ids(omitted)


def test_pinned_first_sort_without_pinned_first_is_unchanged():
    service, memory = _pinned_order_service()
    page = service.list_memories(memory, page=1, page_size=20, sort="created_asc")
    assert _ids(page) == ["r2", "p1", "p3", "q1", "p2", "r1", "r3"]


def test_pinned_total_counts_approved_pins_across_all_pages():
    service, memory = _pinned_order_service()
    page = service.list_memories(memory, page=1, page_size=1, pinned_first=True)
    assert page["pinned_total"] == 3
    assert page["total_items"] == 7


def test_pinned_total_is_zero_without_pins_and_respects_filters():
    service, memory = _pinned_order_service({
        "r1": {"id": "r1", "memory": "plain", "metadata": {}},
    })
    empty = service.list_memories(memory, page=1, page_size=20, pinned_first=True)
    assert empty["pinned_total"] == 0
    service, memory = _pinned_order_service()
    assert service.list_memories(memory, page=1, page_size=20)["pinned_total"] == 3
    assert service.list_memories(
        memory, page=1, page_size=20, project="alpha")["pinned_total"] == 1
    assert service.list_memories(
        memory, page=1, page_size=20, type="procedure")["pinned_total"] == 1


def test_pinned_total_honours_pinned_filter():
    service, memory = _pinned_order_service()
    approved = service.list_memories(
        memory, page=1, page_size=1, pinned="true", pinned_first=True)
    assert approved["total_items"] == 3
    assert approved["pinned_total"] == 3
    pending = service.list_memories(
        memory, page=1, page_size=20, pinned="pending", pinned_first=True)
    assert _ids(pending) == ["q1"]
    assert pending["pinned_total"] == 0


def test_pinned_first_reads_postgres_fallback_rows():
    service = _make_admin_service()
    memory = _FakeMemory()
    memory.get_all = lambda *args, **kwargs: []
    fallback_rows = [
        ("pg-plain", {"data": "plain", "user_id": "u1",
                      "created_at": "2026-01-01T00:00:00Z"}),
        ("pg-pending", {"data": "pending", "user_id": "u1", "pinned": "pending",
                        "created_at": "2026-03-01T00:00:00Z"}),
        ("pg-approved", {"data": "approved", "user_id": "u1", "pinned": True,
                         "created_at": "2026-02-01T00:00:00Z"}),
    ]
    service._postgres_fallback_query = MagicMock(return_value=fallback_rows)
    memory.get_all = lambda *a, **k: []
    page = service.list_memories(memory, page=1, page_size=20, pinned_first=True)
    assert _ids(page) == ["pg-approved", "pg-pending", "pg-plain"]
    assert page["pinned_total"] == 1


# -----------------------------------------------------------------------
# list_memories(visited=...): visit filter before paging
# -----------------------------------------------------------------------


class _CountingVisitStore(VisitStore):
    """VisitStore that records every batched aggregate read."""

    def __init__(self) -> None:
        super().__init__(path=":memory:")
        self.batch_calls: list[list[str]] = []

    def get_aggregates_for_memories(self, memory_ids):
        ids = list(memory_ids)
        self.batch_calls.append(ids)
        return super().get_aggregates_for_memories(ids)


def _visited_service(
    records: dict[str, dict[str, Any]] | None = None,
    visits: tuple[str, ...] = (),
) -> tuple[AdminService, Any, _CountingVisitStore]:
    store = _CountingVisitStore()
    for memory_id in visits:
        store.record_visit(memory_id, reason="detail_open")
    service = AdminService(visit_store=store)
    memory = _CorpusMemory()
    memory.records = records if records is not None else _pinned_order_records()
    store.batch_calls.clear()
    return service, memory, store


def test_visited_filter_keeps_visited_or_never_visited_before_paging():
    service, memory, _ = _visited_service(visits=("p2", "r1"))
    visited = service.list_memories(memory, page=1, page_size=20, visited="visited")
    assert _ids(visited) == ["p2", "r1"]
    assert visited["total_items"] == 2
    never = service.list_memories(memory, page=1, page_size=20, visited="never")
    assert _ids(never) == ["p1", "p3", "q1", "r2", "r3"]
    assert never["total_items"] == 5
    assert never["total_pages"] == 1


def test_visited_omitted_keeps_every_row():
    service, memory, _ = _visited_service(visits=("p2",))
    omitted = service.list_memories(memory, page=1, page_size=20)
    assert _ids(omitted) == list(_pinned_order_records())
    assert omitted["total_items"] == 7


def test_visited_filter_combines_with_project_window_and_pinned_first():
    service, memory, _ = _visited_service(visits=("p3", "q1", "p2"))
    window = parse_created_window(_iso_days_ago(6), None)
    visited = service.list_memories(
        memory, page=1, page_size=20, project="alpha",
        created_window=window, pinned_first=True, visited="visited",
    )
    assert _ids(visited) == ["p3", "q1"]
    assert visited["total_items"] == 2
    assert visited["pinned_total"] == 1
    # r3 is undated, so the created window drops it: no unvisited row remains.
    empty = service.list_memories(
        memory, page=1, page_size=20, project="alpha",
        created_window=window, pinned_first=True, visited="never",
    )
    assert _ids(empty) == []
    assert empty["total_items"] == 0
    assert empty["pinned_total"] == 0
    never_in_project = service.list_memories(
        memory, page=1, page_size=20, project="alpha",
        pinned_first=True, visited="never",
    )
    assert _ids(never_in_project) == ["r3"]
    assert never_in_project["pinned_total"] == 0


def test_visited_filter_pinned_total_counts_only_visited_pins():
    service, memory, _ = _visited_service(visits=("p2", "r1"))
    page = service.list_memories(memory, page=1, page_size=1, visited="visited")
    assert page["total_items"] == 2
    assert page["pinned_total"] == 1
    assert page["total_pages"] == 2


def test_visited_filter_page_boundaries_follow_filtered_rows():
    service, memory, _ = _visited_service(visits=("p2", "r1"))
    pages = [
        _ids(service.list_memories(
            memory, page=number, page_size=2, visited="never"))
        for number in (1, 2, 3, 4)
    ]
    assert pages == [["p1", "p3"], ["q1", "r2"], ["r3"], []]


def test_visited_filter_batches_one_aggregate_read_over_all_candidates():
    service, memory, store = _visited_service(visits=("p2",))
    service.list_memories(memory, page=1, page_size=2, visited="never")
    assert len(store.batch_calls) == 1
    assert sorted(store.batch_calls[0]) == sorted(_pinned_order_records())


def test_visited_absent_reads_aggregates_for_the_page_only():
    service, memory, store = _visited_service(visits=("p2",))
    service.list_memories(memory, page=1, page_size=2)
    assert store.batch_calls == [["p1", "p2"]]


def test_visited_filter_applies_on_postgres_fallback_path():
    memory = _EmptyGetAllMemory()
    store = _CountingVisitStore()
    store.record_visit("pg-approved", reason="detail_open")
    service = AdminService(visit_store=store)
    service._postgres_fallback_query = MagicMock(return_value=[
        ("pg-plain", {"data": "plain", "user_id": "u"}),
        ("pg-approved", {"data": "approved", "user_id": "u", "pinned": True}),
    ])
    visited = service.list_memories(
        memory, page=1, page_size=20, visited="visited", pinned_first=True)
    assert _ids(visited) == ["pg-approved"]
    assert visited["pinned_total"] == 1
    never = service.list_memories(memory, page=1, page_size=20, visited="never")
    assert _ids(never) == ["pg-plain"]


def test_visited_filter_handles_more_than_one_thousand_candidates():
    records = {
        f"bulk-{index:04d}": {
            "id": f"bulk-{index:04d}",
            "memory": f"row {index}",
            "metadata": {"type": "decision"},
        }
        for index in range(1100)
    }
    service, memory, store = _visited_service(
        records=records,
        visits=("bulk-0007", "bulk-0999", "bulk-1099"),
    )
    visited = service.list_memories(memory, page=1, page_size=100, visited="visited")
    assert visited["total_items"] == 3
    assert sorted(_ids(visited)) == ["bulk-0007", "bulk-0999", "bulk-1099"]
    assert len(store.batch_calls) == 1
    assert len(store.batch_calls[0]) == 1100


def test_visit_store_batched_aggregates_chunk_the_id_list(monkeypatch):
    from services import visit_store as visit_store_module

    monkeypatch.setattr(visit_store_module, "_AGGREGATE_ID_CHUNK_SIZE", 400)
    store = VisitStore(path=":memory:")
    store.record_visit("chunk-0003", reason="detail_open")
    store.record_visit("chunk-0003", reason="edit_save")
    store.record_visit("chunk-1150", reason="detail_open")
    statements: list[str] = []
    connection = store._open()
    connection.set_trace_callback(statements.append)
    try:
        aggregates = store.get_aggregates_for_memories(
            [f"chunk-{index:04d}" for index in range(1200)]
        )
    finally:
        connection.set_trace_callback(None)
    selects = [sql for sql in statements if sql.lstrip().startswith("SELECT memory_id")]
    assert len(selects) == 3
    assert aggregates["chunk-0003"].total_visits == 2
    assert aggregates["chunk-1150"].total_visits == 1
    assert aggregates["chunk-0004"].total_visits == 0
    assert len(aggregates) == 1200
