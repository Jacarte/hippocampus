"""Session (``run_id``) filter and field on the admin memory list and detail.

Offline: the memory double is an in-memory dict and visits go to a ``:memory:`` store.
"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from services.admin_service import AdminService
from services.visit_store import VisitStore


class _RecordsMemory:
    def __init__(self, records: dict[str, dict[str, Any]]) -> None:
        self.records = records

    def get_all(self, *args: Any, **kwargs: Any) -> list[dict[str, Any]]:
        return list(self.records.values())

    def get(self, memory_id: str) -> dict[str, Any] | None:
        return self.records.get(memory_id)


def _service() -> AdminService:
    return AdminService(visit_store=VisitStore(path=":memory:"))


def _records() -> dict[str, dict[str, Any]]:
    return {
        "s1": {"id": "s1", "memory": "first", "run_id": "sess-a",
               "user_id": "u", "metadata": {}},
        "s2": {"id": "s2", "memory": "second", "run_id": "sess-b",
               "user_id": "u", "metadata": {}},
        "s3": {"id": "s3", "memory": "third", "run_id": "sess-a",
               "user_id": "u", "metadata": {}},
        "s4": {"id": "s4", "memory": "no session", "user_id": "u", "metadata": {}},
    }


def _ids(page: dict[str, Any]) -> list[str]:
    return [item["memory_id"] for item in page["items"]]


def test_run_id_filter_keeps_only_that_session_before_paging() -> None:
    memory = _RecordsMemory(_records())
    page = _service().list_memories(memory, page=1, page_size=1, run_id="sess-a")
    assert page["total_items"] == 2
    assert page["total_pages"] == 2
    assert _ids(page) == ["s1"]


def test_run_id_filter_combines_with_other_filters() -> None:
    records = _records()
    records["s3"]["metadata"] = {"pinned": True}
    page = _service().list_memories(
        _RecordsMemory(records), page=1, page_size=20, run_id="sess-a", pinned="true"
    )
    assert _ids(page) == ["s3"]


def test_blank_run_id_is_no_filter() -> None:
    page = _service().list_memories(_RecordsMemory(_records()), page=1, page_size=20, run_id="  ")
    assert page["total_items"] == 4


def test_list_item_carries_run_id_or_null() -> None:
    page = _service().list_memories(_RecordsMemory(_records()), page=1, page_size=20)
    by_id = {item["memory_id"]: item for item in page["items"]}
    assert by_id["s1"]["run_id"] == "sess-a"
    assert by_id["s4"]["run_id"] is None


def test_detail_carries_run_id_and_null_when_absent() -> None:
    service = _service()
    memory = _RecordsMemory(_records())
    assert service.get_memory(memory, "s2")["run_id"] == "sess-b"
    assert service.get_memory(memory, "s4")["run_id"] is None
