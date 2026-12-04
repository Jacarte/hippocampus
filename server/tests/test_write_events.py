"""Tests for the write_event stdout line emitted once per /memories add call.

Covers the service-level wiring, the extraction and save counters, and the
no-memory-text rule. Most cases use an offline fake memory instance; the
duplicate, extraction-failure, replay and stored-type cases run the real mem0
add pipeline against the stubbed providers of test_memory_write_compat.
"""
from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from prometheus_client import REGISTRY
from pytest import CaptureFixture, MonkeyPatch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api_models import MemoryCreate, Message
from services import query_events
from services.anchor_service import AnchorService
from services.mem0_compat import MemoryWriteError, WriteObservation, _ExtractionProxy
from services.memory_policy import MEMORY_POLICY_VERSION
from services.memory_service import MemoryService
from services.write_receipts import WriteReceiptStore
from test_memory_write_compat import (  # noqa: F401 - enables the SDK stubs fixture
    StubVectorStore,
    disable_external_sdk_services,
    extracted,
    memory_with,
)

_PROJECT_HASH = "291b3324279295210e232d18"
_USER = f"default-user:project:{_PROJECT_HASH}"
_SECRET_TEXT = "ultra-secret-memory-body"
_RUNTIME_CONFIG: dict[str, Any] = {
    "llm": {"provider": "litellm", "config": {"model": "test-model"}},
}
_WRITE_EVENT_KEYS = {
    "event", "ts", "request_id", "endpoint", "user_id", "agent_id", "project",
    "infer", "write_status", "skip_reason", "replayed", "extraction_failed",
    "extracted_count", "saved_count", "skipped_duplicate_count",
    "type_decision", "type_stable_fact", "type_procedure", "type_problem_fix",
    "type_untyped", "policy_version", "llm_model", "capture_kind", "latency_ms",
    "error_type",
}


class _FakeMemory:
    """Backend without SDK internals: add() returns or raises the configured value."""

    def __init__(self, outcome: Any) -> None:
        self._outcome = outcome

    def add(self, *, messages: list[dict[str, Any]], **_: Any) -> Any:
        if isinstance(self._outcome, Exception):
            raise self._outcome
        return self._outcome


def _saved_response() -> dict[str, Any]:
    return {"results": [{"id": "mem-1", "memory": _SECRET_TEXT, "event": "ADD"}]}


_PGVECTOR_CONFIG = {"vector_store": {"provider": "pgvector", "config": {
    "host": "db.internal", "port": 5432, "user": "mem0", "dbname": "mem0",
}}}


def _payload(
    *,
    infer: bool = True,
    metadata: dict[str, Any] | None = None,
    capture_id: str | None = None,
) -> MemoryCreate:
    return MemoryCreate(
        messages=[Message(role="user", content=_SECRET_TEXT)],
        user_id=_USER,
        infer=infer,
        metadata=metadata,
        capture_id=capture_id,
    )


def _add(
    memory: Any, payload: MemoryCreate, receipts: WriteReceiptStore | None = None,
) -> Any:
    service = MemoryService(
        retrieval_service=None, anchor_service=AnchorService(),  # type: ignore[arg-type]
        write_receipts=receipts,
    )
    return service.add(memory, payload, runtime_config=_RUNTIME_CONFIG)


def _write(
    memory: _FakeMemory,
    *,
    infer: bool = True,
    metadata: dict[str, Any] | None = None,
) -> Any:
    return _add(memory, _payload(infer=infer, metadata=metadata))


def _stdout_events(capsys: CaptureFixture[str]) -> tuple[str, list[dict[str, Any]]]:
    """Return raw stdout and its parsed lines; every line must be a write_event."""
    out = capsys.readouterr().out
    lines = [line for line in out.splitlines() if line]
    for line in lines:
        assert line.startswith('{"event":')
    events = [json.loads(line) for line in lines]
    assert all(event["event"] == "write_event" for event in events)
    return out, events


def _outcome_count(outcome: str) -> float:
    return REGISTRY.get_sample_value(
        "memory_write_outcomes_total", {"outcome": outcome}
    ) or 0.0


def test_saved_add_emits_one_write_event_without_memory_text(
    capsys: CaptureFixture[str],
) -> None:
    capsys.readouterr()
    _write(_FakeMemory(_saved_response()), metadata={"capture_kind": "overview"})

    out, events = _stdout_events(capsys)
    assert len(events) == 1
    event = events[0]
    assert set(event) == _WRITE_EVENT_KEYS
    assert event["endpoint"] == "add"
    assert event["user_id"] == _USER
    assert event["agent_id"] == ""
    assert event["project"] == _PROJECT_HASH
    assert event["infer"] is True
    assert event["write_status"] == "saved"
    assert event["skip_reason"] is None
    assert event["replayed"] is False
    assert event["extraction_failed"] is False
    assert event["saved_count"] == 1
    assert event["type_untyped"] == 1
    assert event["type_decision"] == event["type_stable_fact"] == 0
    assert event["error_type"] is None
    assert event["policy_version"] == MEMORY_POLICY_VERSION
    assert event["llm_model"] == "test-model"
    assert event["capture_kind"] == "overview"
    assert _SECRET_TEXT not in out


def test_empty_extraction_is_skipped_with_reason_and_counted(
    capsys: CaptureFixture[str],
) -> None:
    capsys.readouterr()
    before = _outcome_count("empty_extraction")

    _write(_FakeMemory({"results": []}))

    _, events = _stdout_events(capsys)
    (event,) = events
    assert event["write_status"] == "skipped"
    assert event["skip_reason"] == "no_new_memories"
    assert event["saved_count"] == 0
    assert event["extracted_count"] == 0
    assert event["skipped_duplicate_count"] == 0
    assert _outcome_count("empty_extraction") == before + 1


def test_failed_add_emits_failed_write_event_and_still_raises(
    capsys: CaptureFixture[str], monkeypatch: MonkeyPatch,
) -> None:
    capsys.readouterr()
    before = _outcome_count("failed")

    with pytest.raises(RuntimeError, match="backend exploded"):
        _write(_FakeMemory(RuntimeError(f"backend exploded {_SECRET_TEXT}")))

    out, events = _stdout_events(capsys)
    (event,) = events
    assert event["write_status"] == "failed"
    assert event["saved_count"] == 0
    assert event["skipped_duplicate_count"] is None
    assert event["extracted_count"] is None
    assert event["extraction_failed"] is False
    assert event["error_type"] == "RuntimeError"
    assert _SECRET_TEXT not in out
    assert _outcome_count("failed") == before + 1


def test_infer_false_write_reports_no_extraction_counts(
    capsys: CaptureFixture[str],
) -> None:
    capsys.readouterr()

    _write(_FakeMemory(_saved_response()), infer=False)

    _, events = _stdout_events(capsys)
    (event,) = events
    assert event["infer"] is False
    assert event["extracted_count"] is None
    assert event["skipped_duplicate_count"] is None
    assert event["write_status"] == "saved"


def test_write_event_emission_failure_does_not_fail_the_write(
    capsys: CaptureFixture[str], monkeypatch: MonkeyPatch,
) -> None:
    def boom(_: str) -> None:
        raise RuntimeError("stdout closed")

    monkeypatch.setattr(query_events, "_write", boom)
    response = _write(_FakeMemory(_saved_response()))

    assert response["write_status"] == "saved"


def test_extraction_proxy_counts_returned_memories_and_labels() -> None:
    class _Llm:
        def generate_response(self, *_: Any, **__: Any) -> str:
            return json.dumps({"memory": [
                {"text": "A", "type": "decision"},
                {"text": "B"},
            ]})

    observation = WriteObservation()
    _ExtractionProxy(_Llm(), observation).generate_response(messages=[])

    assert observation.extracted_count == 2
    assert observation.extracted_types == {"A": "decision"}


def test_record_saved_counts_saved_records_by_stored_type() -> None:
    # "B" was extracted with a label, but the stored payload never carried one.
    observation = WriteObservation(
        extracted_types={"A": "decision", "B": "procedure", "C": "problem-fix"},
        stored_types={"A": "decision", "C": "problem-fix"},
    )

    observation.record_saved({"results": [
        {"id": "1", "memory": "A"},
        {"id": "2", "memory": "B"},
        {"id": "3", "memory": "C"},
    ]})

    assert observation.saved_types == {
        "decision": 1, "stable-fact": 0, "procedure": 0,
        "problem-fix": 1, "untyped": 1,
    }


def test_duplicate_memories_are_skipped_and_counted_by_stored_type(
    capsys: CaptureFixture[str],
) -> None:
    capsys.readouterr()
    existing = SimpleNamespace(
        id="old-1",
        payload={"data": "Decision A", "hash": hashlib.md5(b"Decision A").hexdigest()},
    )
    store = StubVectorStore()
    store.search = lambda **_: [existing]  # type: ignore[method-assign]
    memory = memory_with(json.dumps({"memory": [
        {"text": "Decision A", "type": "decision"},
        {"text": "Decision B", "type": "decision"},
    ]}), vector_store=store)

    response = _add(memory, _payload())

    assert [record["memory"] for record in response["results"]] == ["Decision B"]
    _, events = _stdout_events(capsys)
    (event,) = events
    assert event["write_status"] == "saved"
    assert event["extracted_count"] == 2
    assert event["saved_count"] == 1
    assert event["skipped_duplicate_count"] == 1
    assert event["type_decision"] == 1
    assert event["type_untyped"] == 0
    assert list(store.records.values())[0]["type"] == "decision"


def test_extraction_failure_emits_failed_event_without_extraction_count(
    capsys: CaptureFixture[str],
) -> None:
    capsys.readouterr()
    failed_before = _outcome_count("failed")
    empty_before = _outcome_count("empty_extraction")

    with pytest.raises(MemoryWriteError):
        _add(memory_with("not json"), _payload())

    out, events = _stdout_events(capsys)
    (event,) = events
    assert event["write_status"] == "failed"
    assert event["extraction_failed"] is True
    assert event["extracted_count"] is None
    assert event["skipped_duplicate_count"] is None
    assert event["error_type"] == "MemoryWriteError"
    assert _SECRET_TEXT not in out
    assert _outcome_count("failed") == failed_before + 1
    assert _outcome_count("empty_extraction") == empty_before


def test_replayed_capture_emits_replay_event_and_counts_once(
    capsys: CaptureFixture[str], tmp_path: Path,
) -> None:
    capsys.readouterr()
    memory = memory_with(extracted("Decision A"))
    memory.config = SimpleNamespace(
        llm=SimpleNamespace(config={}),
        model_dump=lambda mode="python": _PGVECTOR_CONFIG,
    )
    receipts = WriteReceiptStore(tmp_path / "receipts.db")
    saved_before = _outcome_count("saved")

    _add(memory, _payload(capture_id="session-a:event-1"), receipts)
    _add(memory, _payload(capture_id="session-a:event-1"), receipts)

    _, events = _stdout_events(capsys)
    first, replay = events
    assert first["replayed"] is False
    assert first["extracted_count"] == 1
    assert replay["replayed"] is True
    assert replay["write_status"] == "saved"
    assert replay["extracted_count"] is None
    assert replay["skipped_duplicate_count"] is None
    assert _outcome_count("saved") == saved_before + 1


def test_infer_false_write_counts_metadata_type_as_stored(
    capsys: CaptureFixture[str],
) -> None:
    capsys.readouterr()
    memory = memory_with("unused")

    _add(memory, _payload(infer=False, metadata={"type": "decision"}))

    _, events = _stdout_events(capsys)
    (event,) = events
    assert event["infer"] is False
    assert event["extracted_count"] is None
    assert event["type_decision"] == 1
    assert event["type_untyped"] == 0
    assert list(memory.vector_store.records.values())[0]["type"] == "decision"
    assert memory.llm.calls == []
