"""Pinned-memory metadata rules: agent coercion, admin preservation and copy stripping.

Covers the write-side guarantee that only ``POST /admin/memories/{id}/pin``
can store ``pinned: true``. No live dependencies are used.
"""
from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api_models import AdminMemoryCopyRequest, AdminMemoryCreateRequest, AdminMessage, MemoryCreate, Message
from services import memory_service as memory_service_module
from services.admin_service import AdminService
from services.anchor_service import AnchorService
from services.memory_service import MemoryService
from services.pinned_memory import (
    coerce_agent_pinned,
    pinned_state,
    preserve_pinned,
    strip_pinned,
)
from services.visit_store import VisitStore


# ---------------------------------------------------------------------------
# coerce_agent_pinned
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "requested",
    [True, 1, ["x"], {"a": 1}],
    ids=["bool-true", "int-1", "non-empty-list", "non-empty-dict"],
)
def test_agent_truthy_pin_request_is_coerced_to_pending(requested: Any) -> None:
    assert coerce_agent_pinned({"pinned": requested, "source": "chat"}) == {
        "pinned": "pending",
        "source": "chat",
    }


def test_agent_pending_string_is_kept() -> None:
    assert coerce_agent_pinned({"pinned": "pending"}) == {"pinned": "pending"}


@pytest.mark.parametrize(
    "value",
    [False, None, 0, "", [], {}, "true", "approved", "PENDING"],
    ids=["false", "none", "zero", "empty-string", "empty-list", "empty-dict",
         "true-string", "other-string", "case-variant"],
)
def test_agent_falsy_or_other_string_drops_the_key(value: Any) -> None:
    assert coerce_agent_pinned({"pinned": value, "source": "chat"}) == {"source": "chat"}


def test_agent_metadata_without_pinned_is_returned_unchanged() -> None:
    metadata = {"source": "chat"}
    assert coerce_agent_pinned(metadata) is metadata
    assert coerce_agent_pinned(None) is None


def test_coerce_does_not_mutate_its_input() -> None:
    metadata = {"pinned": True}
    coerce_agent_pinned(metadata)
    assert metadata == {"pinned": True}


# ---------------------------------------------------------------------------
# preserve_pinned / strip_pinned / pinned_state
# ---------------------------------------------------------------------------


def test_preserve_pinned_keeps_existing_approved_value_over_payload() -> None:
    assert preserve_pinned({"pinned": "pending", "a": 1}, {"pinned": True}) == {
        "pinned": True,
        "a": 1,
    }


def test_preserve_pinned_removes_payload_pin_when_record_has_none() -> None:
    assert preserve_pinned({"pinned": True}, {"source": "chat"}) == {}


def test_preserve_pinned_keeps_existing_null_value() -> None:
    assert preserve_pinned({"pinned": True}, {"pinned": None}) == {"pinned": None}


def test_strip_pinned_drops_key_from_copy() -> None:
    source = {"pinned": True, "type": "decision"}
    assert strip_pinned(source) == {"type": "decision"}
    assert source == {"pinned": True, "type": "decision"}
    assert strip_pinned(None) == {}


@pytest.mark.parametrize(
    ("metadata", "expected"),
    [
        ({"pinned": True}, True),
        ({"pinned": "pending"}, "pending"),
        ({"pinned": "true"}, None),
        ({"pinned": False}, None),
        ({"pinned": None}, None),
        ({}, None),
        (None, None),
    ],
)
def test_pinned_state_reads_only_approved_or_pending(
    metadata: dict[str, Any] | None, expected: Any
) -> None:
    assert pinned_state(metadata) == expected


# ---------------------------------------------------------------------------
# Agent write paths (POST /memories and PUT /memories/{id}) coerce pinned
# ---------------------------------------------------------------------------


class _CapturingMemory:
    """Stand-in mem0 instance; ``add_memories`` is patched, so it is never called."""


@pytest.fixture
def captured_adds(monkeypatch: pytest.MonkeyPatch) -> list[dict[str, Any]]:
    calls: list[dict[str, Any]] = []

    def fake_add_memories(memory_instance: Any, *, messages: Any, observation: Any, **params: Any) -> dict[str, Any]:
        calls.append(params)
        return {"results": [{"id": "mem-1", "event": "ADD"}]}

    monkeypatch.setattr(memory_service_module, "add_memories", fake_add_memories)
    return calls


def _memory_service() -> MemoryService:
    return MemoryService(
        retrieval_service=None,  # type: ignore[arg-type]
        anchor_service=AnchorService(),
    )


def test_agent_post_memories_with_pinned_true_stores_pending(captured_adds) -> None:
    payload = MemoryCreate(
        messages=[Message(role="user", content="commit like X")],
        user_id="alice",
        infer=False,
        metadata={"pinned": True, "capture_kind": "explicit"},
    )
    _memory_service().add(_CapturingMemory(), payload)

    (params,) = captured_adds
    assert params["metadata"]["pinned"] == "pending"
    assert params["metadata"]["capture_kind"] == "explicit"
    assert payload.metadata == {"pinned": True, "capture_kind": "explicit"}


def test_agent_post_memories_with_pinned_string_is_dropped(captured_adds) -> None:
    payload = MemoryCreate(
        messages=[Message(role="user", content="x")],
        user_id="alice",
        infer=False,
        metadata={"pinned": "true"},
    )
    _memory_service().add(_CapturingMemory(), payload)

    (params,) = captured_adds
    assert "pinned" not in params["metadata"]


class _UpdatingMemory:
    def __init__(self) -> None:
        self.updates: list[dict[str, Any]] = []

    def update(
        self, *, memory_id: str, data: str, metadata: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        self.updates.append({"memory_id": memory_id, "data": data, "metadata": metadata})
        return {"message": "ok"}


def test_agent_put_memories_coerces_pinned_true_to_pending() -> None:
    memory = _UpdatingMemory()
    _memory_service().update(
        memory, "mem-1", {"data": "edited", "metadata": {"pinned": True}}
    )
    (update,) = memory.updates
    assert update["metadata"]["pinned"] == "pending"


def test_agent_put_memories_without_metadata_is_unchanged() -> None:
    memory = _StoredMemory({"id": "mem-1", "memory": "old", "metadata": {"type": "note"}})
    _memory_service().update(memory, "mem-1", {"data": "edited"})
    (update,) = memory.updates
    assert update["data"] == "edited"
    assert update["metadata"] is None


class _StoredMemory(_UpdatingMemory):
    def __init__(self, record: Any) -> None:
        super().__init__()
        self.record = record
        self.gets: list[str] = []

    def get(self, memory_id: str) -> Any:
        self.gets.append(memory_id)
        if isinstance(self.record, Exception):
            raise self.record
        return self.record


def test_agent_put_text_change_on_approved_pin_resets_to_pending() -> None:
    memory = _StoredMemory(
        {"id": "mem-1", "memory": "old rule", "metadata": {"pinned": True}}
    )
    _memory_service().update(memory, "mem-1", {"memory": "new rule"})
    (update,) = memory.updates
    assert update["data"] == "new rule"
    assert update["metadata"] == {"pinned": "pending"}


def test_agent_put_text_change_keeps_other_metadata_on_reset() -> None:
    memory = _StoredMemory(
        {"id": "mem-1", "memory": "old rule", "metadata": {"pinned": True}}
    )
    _memory_service().update(
        memory, "mem-1", {"data": "new rule", "metadata": {"type": "decision"}}
    )
    (update,) = memory.updates
    assert update["data"] == "new rule"
    assert update["metadata"] == {"type": "decision", "pinned": "pending"}


def test_agent_put_same_text_on_approved_pin_keeps_approval() -> None:
    memory = _StoredMemory(
        {"id": "mem-1", "memory": "same rule", "metadata": {"pinned": True}}
    )
    _memory_service().update(memory, "mem-1", {"memory": "same rule"})
    (update,) = memory.updates
    assert update["data"] == "same rule"
    assert update["metadata"] is None


def test_agent_put_text_change_on_pending_or_unpinned_is_unchanged() -> None:
    for metadata in ({"pinned": "pending"}, {"type": "note"}):
        memory = _StoredMemory({"id": "mem-1", "memory": "old", "metadata": metadata})
        _memory_service().update(memory, "mem-1", {"memory": "new"})
        (update,) = memory.updates
        assert update["data"] == "new"
        assert update["metadata"] is None


def test_agent_put_unreadable_stored_record_is_unchanged() -> None:
    memory = _StoredMemory(RuntimeError("backend down"))
    _memory_service().update(memory, "mem-1", {"memory": "new"})
    (update,) = memory.updates
    assert update["data"] == "new"


def test_agent_put_without_text_key_reuses_stored_text_and_keeps_pin() -> None:
    memory = _StoredMemory(
        {"id": "mem-1", "memory": "old", "metadata": {"pinned": True}}
    )
    _memory_service().update(memory, "mem-1", {"metadata": {"type": "note"}})
    assert memory.gets == ["mem-1"]
    (update,) = memory.updates
    assert update["data"] == "old"
    assert update["metadata"] == {"type": "note"}


# ---------------------------------------------------------------------------
# Admin write paths: generic edits never grant or revoke a pin, copies strip it
# ---------------------------------------------------------------------------


class _AdminFakeMemory:
    def __init__(self) -> None:
        self.records: dict[str, dict[str, Any]] = {}
        self.adds: list[dict[str, Any]] = []

    def add(self, *, messages, metadata=None, user_id=None, agent_id=None, run_id=None):
        memory_id = f"mem-{len(self.records) + 1}"
        record = {
            "id": memory_id,
            "memory": messages[0].get("content", ""),
            "metadata": dict(metadata or {}),
            "user_id": user_id,
        }
        self.records[memory_id] = record
        self.adds.append(record)
        return record

    def get(self, memory_id):
        return self.records.get(memory_id)

    def update(self, memory_id, data, metadata=None):
        # mem0 merges metadata on update; mirror that so null/absent semantics hold.
        record = self.records[memory_id]
        record["memory"] = data
        if metadata is not None:
            record["metadata"] = {**record["metadata"], **metadata}
        return {"message": "Memory updated successfully!"}


def _admin_service() -> AdminService:
    return AdminService(visit_store=VisitStore(path=":memory:"))


def test_admin_generic_update_cannot_grant_pin() -> None:
    memory = _AdminFakeMemory()
    memory.records["mem-1"] = {"id": "mem-1", "memory": "x", "metadata": {"type": "decision"}}
    from api_models import AdminMemoryUpdateRequest

    detail = _admin_service().update_memory(
        memory,
        "mem-1",
        AdminMemoryUpdateRequest(
            messages=[AdminMessage(role="user", content="x")],
            metadata={"pinned": True, "type": "decision"},
        ),
    )
    assert detail["pinned"] is None
    assert "pinned" not in detail["metadata"]


def test_admin_generic_update_text_change_resets_approved_pin_to_pending() -> None:
    memory = _AdminFakeMemory()
    memory.records["mem-1"] = {"id": "mem-1", "memory": "x", "metadata": {"pinned": True}}
    from api_models import AdminMemoryUpdateRequest

    detail = _admin_service().update_memory(
        memory,
        "mem-1",
        AdminMemoryUpdateRequest(
            messages=[AdminMessage(role="user", content="y")],
            metadata={"pinned": True, "type": "decision"},
        ),
    )
    assert detail["pinned"] == "pending"
    assert detail["metadata"]["pinned"] == "pending"


def test_admin_generic_update_same_text_keeps_approved_pin() -> None:
    memory = _AdminFakeMemory()
    memory.records["mem-1"] = {"id": "mem-1", "memory": "x", "metadata": {"pinned": True}}
    from api_models import AdminMemoryUpdateRequest

    detail = _admin_service().update_memory(
        memory,
        "mem-1",
        AdminMemoryUpdateRequest(
            messages=[AdminMessage(role="user", content="x")],
            metadata={"pinned": "pending", "type": "decision"},
        ),
    )
    assert detail["pinned"] is True
    assert detail["metadata"]["pinned"] is True


def test_admin_create_drops_pinned_from_payload() -> None:
    memory = _AdminFakeMemory()
    detail = _admin_service().create_memory(
        memory,
        AdminMemoryCreateRequest(
            scope="user",
            scope_id="alice",
            messages=[AdminMessage(role="user", content="rule")],
            metadata={"pinned": True},
        ),
    )
    assert "pinned" not in detail["metadata"]
    assert "pinned" not in memory.adds[0]["metadata"]


def test_admin_copy_strips_pinned_from_target() -> None:
    memory = _AdminFakeMemory()
    memory.records["src"] = {
        "id": "src",
        "memory": "commit like X",
        "metadata": {"pinned": True, "type": "procedure"},
        "user_id": "alice",
    }
    result = _admin_service().copy_memory(
        memory,
        "src",
        AdminMemoryCopyRequest(target_scope="user", target_scope_id="bob"),
    )
    target = memory.records[result["target_memory_id"]]
    assert "pinned" not in target["metadata"]
    assert target["metadata"]["type"] == "procedure"
    assert memory.records["src"]["metadata"]["pinned"] is True


# ---------------------------------------------------------------------------
# Admin pin decisions and the pinned list filter
# ---------------------------------------------------------------------------


def _record(memory_id: str, metadata: dict[str, Any]) -> dict[str, Any]:
    return {"id": memory_id, "memory": f"text {memory_id}", "metadata": metadata}


@pytest.mark.parametrize(
    ("before", "decision", "expected"),
    [
        ({}, "approve", True),
        ({"pinned": "pending"}, "approve", True),
        ({"pinned": True}, "approve", True),
        ({"pinned": True}, "reject", None),
        ({"pinned": "pending"}, "reject", None),
        ({"pinned": True}, "unpin", None),
    ],
)
def test_set_memory_pin_writes_approved_or_cleared_state(
    before: dict[str, Any], decision: str, expected: Any
) -> None:
    memory = _AdminFakeMemory()
    memory.records["mem-1"] = _record("mem-1", {"type": "procedure", **before})

    detail = _admin_service().set_memory_pin(memory, "mem-1", decision)

    assert detail["pinned"] is expected
    assert detail["metadata"]["type"] == "procedure"
    assert detail["metadata"]["impersonated_by"] == "admin"


def test_set_memory_pin_unknown_id_raises_not_found() -> None:
    from services.admin_service import AdminMemoryNotFoundError

    with pytest.raises(AdminMemoryNotFoundError):
        _admin_service().set_memory_pin(_AdminFakeMemory(), "missing", "approve")


def test_list_memories_pinned_filter_selects_approved_or_pending() -> None:
    class _ListMemory(_AdminFakeMemory):
        def get_all(self, **_: Any) -> list[dict[str, Any]]:
            return list(self.records.values())

    memory = _ListMemory()
    memory.records = {
        "approved": _record("approved", {"pinned": True}),
        "pending": _record("pending", {"pinned": "pending"}),
        "plain": _record("plain", {"type": "decision"}),
    }

    def ids(pinned: str | None) -> list[str]:
        page = _admin_service().list_memories(
            memory, scope="user", scope_id="alice", page=1, page_size=20, pinned=pinned,
        )
        return sorted(item["memory_id"] for item in page["items"])

    assert ids(None) == ["approved", "pending", "plain"]
    assert ids("true") == ["approved"]
    assert ids("pending") == ["pending"]
    listed = _admin_service().list_memories(
        memory, scope="user", scope_id="alice", page=1, page_size=20, pinned="true",
    )
    assert listed["items"][0]["pinned"] is True
