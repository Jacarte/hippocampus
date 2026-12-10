"""Rework service: grouping, prompt and reply parsing, runs, proposals, apply and undo.

Pure tests run everywhere. Tests marked ``pg`` need a throwaway Postgres with pgvector and
``MEM0_TEST_PG_DSN`` set (they are skipped otherwise). The real LLM is never called: a
fake ``memory.llm`` answers ``generate_response(messages=...)``.
"""

from __future__ import annotations

import json
import math
import os
import time
import uuid
from collections.abc import Iterator
from typing import Any

import pytest

from services import pg_conn, rework_service
from services.pinned_memory import PINNED_METADATA_KEY
from services.rework_service import (
    MAX_GROUP_SIZE,
    MalformedModelOutput,
    ReworkConflictError,
    ReworkNotFoundError,
    ReworkSelectionError,
    ReworkService,
    ReworkStaleError,
    ScopeRecord,
    build_messages,
    group_memories,
    parse_model_output,
    text_digest,
)

PROJECT_HASH = "abcdef012345"
PROJECT_USER = f"default-user:project:{PROJECT_HASH}"
DIMS = 1024

requires_pg = pytest.mark.skipif(
    not os.environ.get("MEM0_TEST_PG_DSN"),
    reason="set MEM0_TEST_PG_DSN to a throwaway pgvector database",
)


def _vector(*components: tuple[int, float]) -> list[float]:
    vector = [0.0] * DIMS
    for index, value in components:
        vector[index] = value
    return vector


def _near(angle: float) -> list[float]:
    """Unit vectors whose pairwise cosine is ``cos(angle difference)``."""
    return _vector((0, math.cos(angle)), (1, math.sin(angle)))


def _record(memory_id: str, vector: list[float], *, text: str = "x", pinned: Any = None,
            created_at: str = "2026-01-01T00:00:00+00:00") -> ScopeRecord:
    return ScopeRecord(memory_id=memory_id, text=text, vector=vector, user_id=PROJECT_USER,
                       pinned=pinned, created_at=created_at)


def _ids(groups: list[list[ScopeRecord]]) -> list[list[str]]:
    return [[record.memory_id for record in group] for group in groups]


# ---------------------------------------------------------------------------
# Grouping
# ---------------------------------------------------------------------------


def test_group_memories_joins_records_above_threshold_and_keeps_singletons() -> None:
    records = [
        _record("a", _near(0.0), created_at="2026-01-01"),
        _record("b", _near(0.2), created_at="2026-01-02"),  # cosine ~0.98
        _record("c", _vector((2, 1.0)), created_at="2026-01-03"),  # orthogonal
    ]

    groups = group_memories(records, threshold=0.82)

    assert _ids(groups) == [["a", "b"], ["c"]]


def test_group_memories_threshold_decides_membership() -> None:
    records = [_record("a", _near(0.0)), _record("b", _near(0.2))]

    assert _ids(group_memories(records, threshold=0.99)) == [["a"], ["b"]]
    assert _ids(group_memories(records, threshold=0.5)) == [["a", "b"]]


def test_group_memories_caps_group_size() -> None:
    records = [_record(f"m{i:02d}", _near(0.0), created_at=f"2026-01-{i + 1:02d}") for i in range(10)]

    groups = group_memories(records, threshold=0.82)

    assert [len(group) for group in groups] == [MAX_GROUP_SIZE, 10 - MAX_GROUP_SIZE]


def test_group_memories_compares_to_seed_only_and_handles_zero_vectors() -> None:
    records = [
        _record("seed", _near(0.0), created_at="2026-01-01"),
        _record("near", _near(0.5), created_at="2026-01-02"),  # cos(0.5) ~0.88 to seed
        _record("zero", _vector(), created_at="2026-01-03"),
    ]

    assert _ids(group_memories(records, threshold=0.82)) == [["seed", "near"], ["zero"]]


def test_threshold_must_be_in_range() -> None:
    with pytest.raises(ValueError):
        ReworkService(similarity_threshold=0.0)
    with pytest.raises(ValueError):
        ReworkService(similarity_threshold=1.5)


def test_threshold_env_must_be_a_number(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MEM0_REWORK_SIMILARITY_THRESHOLD", "high")
    with pytest.raises(ValueError):
        ReworkService()


def test_threshold_defaults_to_082(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("MEM0_REWORK_SIMILARITY_THRESHOLD", raising=False)
    service = ReworkService()
    assert service._threshold == 0.82


# ---------------------------------------------------------------------------
# Prompt and reply parsing
# ---------------------------------------------------------------------------


def test_build_messages_sends_ids_texts_and_pin_flags_as_json() -> None:
    group = [_record("a", _near(0.0), text="Use pytest -q"),
             _record("b", _near(0.1), text="Pinned fact", pinned=True)]

    messages = build_messages(group)

    assert [m["role"] for m in messages] == ["system", "user"]
    assert "never invent" in messages[0]["content"].lower()
    body = json.loads(messages[1]["content"].split("\n", 1)[1])
    assert body == [
        {"id": "a", "text": "Use pytest -q", "pinned": False},
        {"id": "b", "text": "Pinned fact", "pinned": True},
    ]


def _group3() -> list[ScopeRecord]:
    return [_record("a", _near(0.0)), _record("b", _near(0.1)), _record("c", _near(0.2))]


def test_parse_accepts_plain_and_fenced_json_lists() -> None:
    reply = json.dumps([
        {"action": "DROP", "target_ids": ["b"], "new_text": None, "reason": "dup", "confidence": 0.9},
    ])

    plain = parse_model_output(reply, _group3())
    fenced = parse_model_output(f"```json\n{reply}\n```", _group3())

    assert plain == fenced
    assert plain[0].action == "DROP"
    assert plain[0].target_ids == ("b",)
    assert plain[0].confidence == 0.9


def test_parse_keep_entries_produce_no_proposal() -> None:
    reply = json.dumps([
        {"action": "KEEP", "target_ids": ["a"], "new_text": None, "reason": "fine", "confidence": 1},
    ])

    assert parse_model_output(reply, _group3()) == []


def test_parse_accepts_merge_and_update() -> None:
    reply = json.dumps([
        {"action": "MERGE", "target_ids": ["a", "b"], "new_text": "Use pytest -q.",
         "reason": "same", "confidence": 0.8},
        {"action": "UPDATE", "target_ids": ["c"], "new_text": "Clearer c.",
         "reason": "wording", "confidence": 0.6},
    ])

    proposals = parse_model_output(reply, _group3())

    assert [p.action for p in proposals] == ["MERGE", "UPDATE"]
    assert proposals[0].new_text == "Use pytest -q."


@pytest.mark.parametrize(
    "raw",
    [
        None,
        "Sure! Here is the list: []",
        "{\"action\": \"DROP\"}",
        "not json at all",
        json.dumps([{"action": "REWRITE", "target_ids": ["a"], "reason": "r", "confidence": 0.5}]),
        json.dumps([{"action": "DROP", "target_ids": ["zzz"], "reason": "r", "confidence": 0.5}]),
        json.dumps([{"action": "DROP", "target_ids": ["a", "a"], "reason": "r", "confidence": 0.5}]),
        json.dumps([{"action": "DROP", "target_ids": [], "reason": "r", "confidence": 0.5}]),
        json.dumps([{"action": "DROP", "target_ids": ["a"], "reason": "r", "confidence": 1.5}]),
        json.dumps([{"action": "DROP", "target_ids": ["a"], "reason": "r", "confidence": True}]),
        json.dumps([{"action": "DROP", "target_ids": ["a"], "confidence": 0.5}]),
        json.dumps([{"action": "DROP", "target_ids": ["a"], "new_text": "x", "reason": "r", "confidence": 0.5}]),
        json.dumps([{"action": "UPDATE", "target_ids": ["a", "b"], "new_text": "x", "reason": "r", "confidence": 0.5}]),
        json.dumps([{"action": "UPDATE", "target_ids": ["a"], "new_text": "  ", "reason": "r", "confidence": 0.5}]),
        json.dumps([{"action": "MERGE", "target_ids": ["a"], "new_text": "x", "reason": "r", "confidence": 0.5}]),
        json.dumps([{"action": "MERGE", "target_ids": ["a", "b"], "reason": "r", "confidence": 0.5}]),
        json.dumps([
            {"action": "DROP", "target_ids": ["a"], "reason": "r", "confidence": 0.5},
            {"action": "UPDATE", "target_ids": ["a"], "new_text": "x", "reason": "r", "confidence": 0.5},
        ]),
    ],
)
def test_parse_rejects_malformed_replies_as_a_whole(raw: Any) -> None:
    with pytest.raises(MalformedModelOutput):
        parse_model_output(raw, _group3())


def test_parse_never_drops_a_pinned_memory() -> None:
    group = [_record("a", _near(0.0), pinned=True), _record("b", _near(0.1))]
    reply = json.dumps([{"action": "DROP", "target_ids": ["a"], "reason": "dup", "confidence": 0.9}])

    with pytest.raises(MalformedModelOutput):
        parse_model_output(reply, group)


def test_merge_with_two_pinned_memories_is_rejected() -> None:
    group = [_record("a", _near(0.0), pinned=True), _record("b", _near(0.1), pinned="pending")]
    reply = json.dumps([{"action": "MERGE", "target_ids": ["a", "b"], "new_text": "x",
                         "reason": "r", "confidence": 0.5}])

    with pytest.raises(MalformedModelOutput):
        parse_model_output(reply, group)




# ---------------------------------------------------------------------------
# Postgres-backed behaviour
# ---------------------------------------------------------------------------


class FakeLLM:
    """Answers ``generate_response(messages=...)`` with scripted replies; counts calls."""

    def __init__(self, replies: list[Any] | None = None, *, on_call: Any = None, delay: float = 0.0) -> None:
        self._replies = list(replies or [])
        self._on_call = on_call
        self._delay = delay
        self.calls = 0

    def generate_response(self, messages: list[dict[str, str]]) -> Any:
        self.calls += 1
        if self._on_call is not None:
            self._on_call(self.calls)
        if self._delay:
            time.sleep(self._delay)
        if self._replies:
            return self._replies.pop(0)
        return "[]"


class FakeMemory:
    """Stand-in for mem0 ``Memory``: ``update`` merges into the payload like mem0 does (no embedding)."""

    def __init__(self, llm: FakeLLM, table: str) -> None:
        self.llm = llm
        self.table = table
        self.updates: list[dict[str, Any]] = []

    def update(self, memory_id: str, data: str, metadata: dict[str, Any] | None = None) -> None:
        self.updates.append({"memory_id": memory_id, "data": data, "metadata": metadata})
        patch = {"data": data, **(metadata or {})}
        with pg_conn.transaction() as conn, conn.cursor() as cur:
            cur.execute(
                f"UPDATE {self.table} SET payload = payload || %s::jsonb WHERE id::text = %s",
                (json.dumps(patch), memory_id),
            )


@pytest.fixture
def pg_table(monkeypatch: pytest.MonkeyPatch, rework_table_names: tuple[str, str]) -> Iterator[str]:
    """Memory table for one test; the rework tables come from the conftest fixture (unique names)."""
    name = f"rework_test_{uuid.uuid4().hex[:10]}"
    monkeypatch.setenv("POSTGRES_COLLECTION", name)
    with pg_conn.transaction() as conn, conn.cursor() as cur:
        cur.execute("CREATE EXTENSION IF NOT EXISTS vector")
        cur.execute(f"CREATE TABLE {name} (id uuid primary key, vector vector({DIMS}), payload jsonb)")
    try:
        yield name
    finally:
        with pg_conn.transaction() as conn, conn.cursor() as cur:
            cur.execute(f"DROP TABLE IF EXISTS {name}")


def test_rework_test_tables_are_never_the_production_names(rework_table_names: tuple[str, str]) -> None:
    """Guard: while a test runs, the rework constants point away from the production tables."""
    assert (rework_service.RUNS_TABLE, rework_service.PROPOSALS_TABLE) == rework_table_names
    assert rework_service.RUNS_TABLE not in ("mem0_rework_runs", "mem0_rework_proposals")
    assert rework_service.PROPOSALS_TABLE not in ("mem0_rework_runs", "mem0_rework_proposals")


def test_rework_table_names_come_from_env_and_must_be_plain_identifiers(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("MEM0_REWORK_RUNS_TABLE", raising=False)
    assert rework_service._table_from_env("MEM0_REWORK_RUNS_TABLE", "mem0_rework_runs") == "mem0_rework_runs"
    monkeypatch.setenv("MEM0_REWORK_RUNS_TABLE", "rework_runs_alt")
    assert rework_service._table_from_env("MEM0_REWORK_RUNS_TABLE", "mem0_rework_runs") == "rework_runs_alt"
    monkeypatch.setenv("MEM0_REWORK_RUNS_TABLE", "runs; DROP TABLE x")
    with pytest.raises(ValueError):
        rework_service._table_from_env("MEM0_REWORK_RUNS_TABLE", "mem0_rework_runs")


def _insert(table: str, memory_id: str, vector: list[float], payload: dict[str, Any]) -> str:
    base = {"user_id": PROJECT_USER, "created_at": "2026-01-01T00:00:00+00:00"}
    base.update(payload)
    literal = "[" + ",".join(repr(x) for x in vector) + "]"
    with pg_conn.transaction() as conn, conn.cursor() as cur:
        cur.execute(
            f"INSERT INTO {table} (id, vector, payload) VALUES (%s::uuid, %s::vector, %s::jsonb)",
            (memory_id, literal, json.dumps(base)),
        )
    return memory_id


def _row(table: str, memory_id: str) -> tuple[dict[str, Any], str] | None:
    with pg_conn.transaction() as conn, conn.cursor() as cur:
        cur.execute(f"SELECT payload, vector::text FROM {table} WHERE id::text = %s", (memory_id,))
        found = cur.fetchone()
    return (dict(found[0]), found[1]) if found else None


def _id() -> str:
    return str(uuid.uuid4())


def _project_run(service: ReworkService, memory: FakeMemory, *, project_hash: str = PROJECT_HASH) -> str:
    run_id = service.create_run(project_hash=project_hash, memory_ids=None)
    service.execute_run(memory, run_id)
    return run_id


def _single_pending(service: ReworkService, run_id: str) -> dict[str, Any]:
    page = service.list_proposals(status="pending", run_id=run_id, page=1, page_size=50, project_names={})
    assert page["total_items"] == 1, page
    return page["items"][0]


@requires_pg
def test_run_skips_singletons_and_makes_one_call_per_multi_group(pg_table: str) -> None:
    _insert(pg_table, _id(), _near(0.0), {"data": "alpha"})
    _insert(pg_table, _id(), _near(0.1), {"data": "alpha again"})
    _insert(pg_table, _id(), _vector((5, 1.0)), {"data": "unrelated"})
    llm = FakeLLM(replies=["[]"])
    service = ReworkService()

    run_id = _project_run(service, FakeMemory(llm, pg_table))

    assert llm.calls == 1
    run = service.get_run(run_id)
    assert (run["state"], run["groups_total"], run["groups_done"], run["calls"]) == ("done", 1, 1, 1)


@requires_pg
def test_run_with_no_multi_memory_group_makes_no_llm_call(pg_table: str) -> None:
    _insert(pg_table, _id(), _vector((0, 1.0)), {"data": "one"})
    _insert(pg_table, _id(), _vector((7, 1.0)), {"data": "two"})
    llm = FakeLLM()
    service = ReworkService()

    run_id = _project_run(service, FakeMemory(llm, pg_table))

    assert llm.calls == 0
    assert service.get_run(run_id)["state"] == "done"


@requires_pg
def test_run_stores_proposals_and_records_malformed_reply_as_error(pg_table: str) -> None:
    # Explicit created_at order: the first pair is visited (and answered) first.
    first, second = _id(), _id()
    _insert(pg_table, first, _near(0.0), {"data": "pytest -q is the server command",
                                          "created_at": "2026-01-01T00:00:00+00:00"})
    _insert(pg_table, second, _near(0.1), {"data": "run pytest -q for the server",
                                           "created_at": "2026-01-02T00:00:00+00:00"})
    _insert(pg_table, _id(), _vector((9, 1.0)), {"data": "other a", "created_at": "2026-02-01T00:00:00+00:00"})
    _insert(pg_table, _id(), _vector((9, 1.0), (10, 0.01)),
            {"data": "other b", "created_at": "2026-02-02T00:00:00+00:00"})
    reply_ok = json.dumps([{"action": "DROP", "target_ids": [second], "new_text": None,
                            "reason": "restates the first", "confidence": 0.9}])
    llm = FakeLLM(replies=[f"```json\n{reply_ok}\n```", "Here you go: many words"])
    service = ReworkService()

    run_id = _project_run(service, FakeMemory(llm, pg_table))

    run = service.get_run(run_id)
    assert run["proposals"]["pending"] == 1
    assert run["proposals"]["error"] == 1
    assert run["calls"] == 2
    error_page = service.list_proposals(status="error", run_id=run_id, page=1, page_size=50, project_names={})
    assert error_page["items"][0]["reason"].startswith("malformed model output")
    assert error_page["items"][0]["new_text"] is None


@requires_pg
def test_run_records_timeout_as_error_and_does_not_replay(pg_table: str) -> None:
    _insert(pg_table, _id(), _near(0.0), {"data": "a"})
    _insert(pg_table, _id(), _near(0.1), {"data": "b"})
    llm = FakeLLM(delay=0.5)
    service = ReworkService(call_timeout=0.05)

    run_id = _project_run(service, FakeMemory(llm, pg_table))

    run = service.get_run(run_id)
    assert run["proposals"]["error"] == 1
    assert run["calls"] == 1
    assert llm.calls == 1
    page = service.list_proposals(status="error", run_id=run_id, page=1, page_size=5, project_names={})
    assert page["items"][0]["reason"] == "llm call timed out"


class _DelayedLLM:
    """Sleeps for ``delays[n]`` seconds on the n-th call (0 once the list runs out)."""

    def __init__(self, delays: list[float]) -> None:
        self._delays = delays
        self.calls = 0

    def generate_response(self, messages: list[dict[str, str]]) -> Any:
        index = self.calls
        self.calls += 1
        if index < len(self._delays) and self._delays[index]:
            time.sleep(self._delays[index])
        return "[]"


def _pairs_for_groups(table: str, count: int) -> None:
    for index in range(count):
        _insert(table, _id(), _vector((index * 2, 1.0)), {"data": f"a{index}"})
        _insert(table, _id(), _vector((index * 2, 1.0), (index * 2 + 1, 0.01)), {"data": f"b{index}"})


@requires_pg
def test_run_stops_after_five_consecutive_timeouts_with_a_reason(pg_table: str) -> None:
    _pairs_for_groups(pg_table, 7)
    llm = _DelayedLLM([0.3] * 7)
    service = ReworkService(call_timeout=0.05)

    run_id = _project_run(service, FakeMemory(llm, pg_table))

    run = service.get_run(run_id)
    assert run["state"] == "failed"
    assert run["failure_reason"] == "stopped after 5 consecutive LLM call timeouts"
    assert (run["groups_total"], run["groups_done"], run["calls"]) == (7, 5, 5)
    assert llm.calls == 5
    assert run["proposals"]["error"] == 5


@requires_pg
def test_a_reply_between_timeouts_resets_the_consecutive_count(pg_table: str) -> None:
    _pairs_for_groups(pg_table, 12)
    llm = _DelayedLLM([0.3, 0.3, 0.3, 0.3, 0.0] + [0.3] * 7)
    service = ReworkService(call_timeout=0.05)

    run_id = _project_run(service, FakeMemory(llm, pg_table))

    run = service.get_run(run_id)
    assert run["state"] == "failed"
    assert run["failure_reason"] == "stopped after 5 consecutive LLM call timeouts"
    assert (run["groups_done"], run["calls"]) == (10, 10)
    assert run["proposals"]["error"] == 9


@requires_pg
def test_a_run_without_timeouts_has_no_failure_reason(pg_table: str) -> None:
    _pairs_for_groups(pg_table, 2)
    service = ReworkService()

    run_id = _project_run(service, FakeMemory(FakeLLM(), pg_table))

    run = service.get_run(run_id)
    assert (run["state"], run["failure_reason"]) == ("done", None)


@requires_pg
def test_run_enforces_call_cap(pg_table: str) -> None:
    for index in range(3):
        _insert(pg_table, _id(), _vector((index * 2, 1.0)), {"data": f"a{index}"})
        _insert(pg_table, _id(), _vector((index * 2, 1.0), (index * 2 + 1, 0.01)), {"data": f"b{index}"})
    llm = FakeLLM()
    service = ReworkService(call_cap=2)

    run_id = _project_run(service, FakeMemory(llm, pg_table))

    assert llm.calls == 2
    run = service.get_run(run_id)
    assert run["state"] == "done"
    assert (run["groups_total"], run["groups_done"], run["calls"], run["call_cap"]) == (3, 2, 2, 2)


@requires_pg
def test_cancel_stops_the_run_before_the_next_call(pg_table: str) -> None:
    _insert(pg_table, _id(), _vector((0, 1.0)), {"data": "a"})
    _insert(pg_table, _id(), _vector((0, 1.0), (1, 0.01)), {"data": "a2"})
    _insert(pg_table, _id(), _vector((2, 1.0)), {"data": "b"})
    _insert(pg_table, _id(), _vector((2, 1.0), (3, 0.01)), {"data": "b2"})
    service = ReworkService()
    run_id = service.create_run(project_hash=PROJECT_HASH, memory_ids=None)
    llm = FakeLLM(on_call=lambda _calls: service.cancel_run(run_id))

    service.execute_run(FakeMemory(llm, pg_table), run_id)

    assert llm.calls == 1
    assert service.get_run(run_id)["state"] == "cancelled"


@requires_pg
def test_run_accepts_explicit_memory_ids(pg_table: str) -> None:
    first, second, outside = _id(), _id(), _id()
    _insert(pg_table, first, _near(0.0), {"data": "a"})
    _insert(pg_table, second, _near(0.1), {"data": "b"})
    _insert(pg_table, outside, _near(0.0), {"data": "c"})
    llm = FakeLLM()
    service = ReworkService()

    run_id = service.create_run(project_hash=None, memory_ids=[first, second])
    service.execute_run(FakeMemory(llm, pg_table), run_id)

    assert llm.calls == 1
    assert service.get_run(run_id)["groups_total"] == 1


@requires_pg
def test_run_events_carry_ids_and_counts_but_no_memory_text(pg_table: str, capsys: pytest.CaptureFixture[str]) -> None:
    secret = "the deployment password lives in vault"
    _insert(pg_table, _id(), _near(0.0), {"data": secret})
    _insert(pg_table, _id(), _near(0.1), {"data": secret + " too"})
    service = ReworkService()

    _project_run(service, FakeMemory(FakeLLM(), pg_table))

    lines = [line for line in capsys.readouterr().out.splitlines() if '"event":"rework"' in line]
    assert lines and all(line.startswith('{"event":"rework"') for line in lines)
    assert all(secret not in line for line in lines)


@requires_pg
def test_apply_update_of_approved_pin_with_new_text_makes_it_pending(pg_table: str) -> None:
    memory_id = _id()
    _insert(pg_table, memory_id, _near(0.0), {"data": "old wording", "pinned": True})
    _insert(pg_table, _id(), _near(0.1), {"data": "old wording too"})
    reply = json.dumps([{"action": "UPDATE", "target_ids": [memory_id], "new_text": "new wording",
                         "reason": "clearer", "confidence": 0.7}])
    service = ReworkService()
    memory = FakeMemory(FakeLLM([reply]), pg_table)
    run_id = _project_run(service, memory)
    proposal = _single_pending(service, run_id)

    outcome = service.apply_proposal(memory, proposal["id"])

    assert (outcome.status, outcome.pin_demoted) == ("applied", True)
    payload, _vector_text = _row(pg_table, memory_id)
    assert payload["data"] == "new wording"
    assert payload["pinned"] == "pending"
    assert payload["created_at"] == "2026-01-01T00:00:00+00:00"
    assert memory.updates[-1]["metadata"] == {PINNED_METADATA_KEY: "pending"}


@requires_pg
def test_apply_update_with_same_text_keeps_the_approved_pin(pg_table: str) -> None:
    memory_id = _id()
    _insert(pg_table, memory_id, _near(0.0), {"data": "stable wording", "pinned": True})
    _insert(pg_table, _id(), _near(0.1), {"data": "stable wording twin"})
    reply = json.dumps([{"action": "UPDATE", "target_ids": [memory_id], "new_text": "stable wording",
                         "reason": "no change", "confidence": 0.7}])
    service = ReworkService()
    memory = FakeMemory(FakeLLM([reply]), pg_table)
    proposal = _single_pending(service, _project_run(service, memory))

    outcome = service.apply_proposal(memory, proposal["id"])

    assert outcome.pin_demoted is False
    payload, _ = _row(pg_table, memory_id)
    assert payload["pinned"] is True
    assert memory.updates[-1]["metadata"] == {PINNED_METADATA_KEY: True}
    assert service.list_proposals(status="applied", run_id=None, page=1, page_size=5, project_names={})["total_items"] == 1


@requires_pg
def test_apply_update_keeps_pending_pin_pending(pg_table: str) -> None:
    memory_id = _id()
    _insert(pg_table, memory_id, _near(0.0), {"data": "pending pin text", "pinned": "pending"})
    _insert(pg_table, _id(), _near(0.1), {"data": "pending pin text 2"})
    reply = json.dumps([{"action": "UPDATE", "target_ids": [memory_id], "new_text": "pending pin reworded",
                         "reason": "clearer", "confidence": 0.7}])
    service = ReworkService()
    memory = FakeMemory(FakeLLM([reply]), pg_table)
    proposal = _single_pending(service, _project_run(service, memory))

    service.apply_proposal(memory, proposal["id"])

    payload, _ = _row(pg_table, memory_id)
    assert payload["pinned"] == "pending"
    assert memory.updates[-1]["metadata"] == {PINNED_METADATA_KEY: "pending"}


@requires_pg
def test_apply_update_with_admin_edit_then_undo_restores_text_and_pin(pg_table: str) -> None:
    memory_id = _id()
    _insert(pg_table, memory_id, _near(0.0), {"data": "original text", "pinned": True})
    _insert(pg_table, _id(), _near(0.1), {"data": "original text twin"})
    reply = json.dumps([{"action": "UPDATE", "target_ids": [memory_id], "new_text": "model text",
                         "reason": "r", "confidence": 0.7}])
    service = ReworkService()
    memory = FakeMemory(FakeLLM([reply]), pg_table)
    proposal = _single_pending(service, _project_run(service, memory))

    assert service.apply_proposal(memory, proposal["id"], new_text="admin edited text").pin_demoted is True
    payload, _ = _row(pg_table, memory_id)
    assert payload["data"] == "admin edited text"
    assert payload["pinned"] == "pending"
    assert service.list_proposals(status=None, run_id=None, page=1, page_size=5, project_names={})["items"][0]["new_text"] == "admin edited text"

    assert service.undo_proposal(memory, proposal["id"]) == "undone"
    payload, _ = _row(pg_table, memory_id)
    assert payload["data"] == "original text"
    assert payload["pinned"] is True


@requires_pg
def test_apply_drop_snapshots_row_and_undo_reinserts_it_with_vector(pg_table: str) -> None:
    keep_id, drop_id = _id(), _id()
    _insert(pg_table, keep_id, _near(0.0), {"data": "run pytest -q", "created_at": "2026-01-01T00:00:00+00:00"})
    _insert(pg_table, drop_id, _near(0.05), {"data": "run pytest -q", "created_at": "2026-01-02T00:00:00+00:00"})
    before = _row(pg_table, drop_id)
    reply = json.dumps([{"action": "DROP", "target_ids": [drop_id], "reason": "exact duplicate",
                         "confidence": 0.95}])
    service = ReworkService()
    memory = FakeMemory(FakeLLM([reply]), pg_table)
    proposal = _single_pending(service, _project_run(service, memory))

    service.apply_proposal(memory, proposal["id"])
    assert _row(pg_table, drop_id) is None
    assert _row(pg_table, keep_id) is not None

    service.undo_proposal(memory, proposal["id"])
    assert _row(pg_table, drop_id) == before


@requires_pg
def test_apply_merge_keeps_oldest_then_undo_restores_all_rows(pg_table: str) -> None:
    oldest, middle, newest = _id(), _id(), _id()
    _insert(pg_table, oldest, _near(0.0), {"data": "fact one", "created_at": "2026-01-01T00:00:00+00:00"})
    _insert(pg_table, middle, _near(0.05), {"data": "fact one again", "created_at": "2026-01-02T00:00:00+00:00"})
    _insert(pg_table, newest, _near(0.1), {"data": "fact one twice", "created_at": "2026-01-03T00:00:00+00:00"})
    before = {mid: _row(pg_table, mid) for mid in (oldest, middle, newest)}
    reply = json.dumps([{"action": "MERGE", "target_ids": [middle, newest, oldest],
                         "new_text": "fact one (merged)", "reason": "same fact", "confidence": 0.8}])
    service = ReworkService()
    memory = FakeMemory(FakeLLM([reply]), pg_table)
    proposal = _single_pending(service, _project_run(service, memory))

    service.apply_proposal(memory, proposal["id"])
    assert _row(pg_table, middle) is None and _row(pg_table, newest) is None
    kept, _ = _row(pg_table, oldest)
    assert kept["data"] == "fact one (merged)"

    service.undo_proposal(memory, proposal["id"])
    kept_after, _ = _row(pg_table, oldest)
    assert kept_after["data"] == "fact one"
    assert _row(pg_table, middle) == before[middle]
    assert _row(pg_table, newest) == before[newest]


@requires_pg
def test_apply_merge_keeps_the_pinned_row_not_the_oldest(pg_table: str) -> None:
    oldest, pinned = _id(), _id()
    _insert(pg_table, oldest, _near(0.0), {"data": "same", "created_at": "2026-01-01T00:00:00+00:00"})
    _insert(pg_table, pinned, _near(0.05), {"data": "same too", "pinned": True,
                                            "created_at": "2026-01-05T00:00:00+00:00"})
    reply = json.dumps([{"action": "MERGE", "target_ids": [oldest, pinned], "new_text": "same merged",
                         "reason": "same", "confidence": 0.8}])
    service = ReworkService()
    memory = FakeMemory(FakeLLM([reply]), pg_table)
    proposal = _single_pending(service, _project_run(service, memory))

    outcome = service.apply_proposal(memory, proposal["id"])

    assert outcome.pin_demoted is True
    assert _row(pg_table, oldest) is None
    kept, _ = _row(pg_table, pinned)
    assert kept["data"] == "same merged"
    assert kept["pinned"] == "pending"
    assert memory.updates[-1]["metadata"] == {PINNED_METADATA_KEY: "pending"}

    assert service.undo_proposal(memory, proposal["id"]) == "undone"
    restored, _ = _row(pg_table, pinned)
    assert restored["data"] == "same too"
    assert restored["pinned"] is True
    assert memory.updates[-1]["metadata"] == {PINNED_METADATA_KEY: True}


@requires_pg
def test_apply_merge_with_same_text_keeps_the_approved_pin(pg_table: str) -> None:
    oldest, pinned = _id(), _id()
    _insert(pg_table, oldest, _near(0.0), {"data": "same", "created_at": "2026-01-01T00:00:00+00:00"})
    _insert(pg_table, pinned, _near(0.05), {"data": "same merged", "pinned": True,
                                            "created_at": "2026-01-05T00:00:00+00:00"})
    reply = json.dumps([{"action": "MERGE", "target_ids": [oldest, pinned], "new_text": "same merged",
                         "reason": "same", "confidence": 0.8}])
    service = ReworkService()
    memory = FakeMemory(FakeLLM([reply]), pg_table)
    proposal = _single_pending(service, _project_run(service, memory))

    assert service.apply_proposal(memory, proposal["id"]).pin_demoted is False
    kept, _ = _row(pg_table, pinned)
    assert kept["pinned"] is True


@requires_pg
def test_stale_proposal_is_refused_and_stays_pending(pg_table: str) -> None:
    keep_id, drop_id = _id(), _id()
    _insert(pg_table, keep_id, _near(0.0), {"data": "fact"})
    _insert(pg_table, drop_id, _near(0.05), {"data": "fact"})
    reply = json.dumps([{"action": "DROP", "target_ids": [drop_id], "reason": "dup", "confidence": 0.9}])
    service = ReworkService()
    memory = FakeMemory(FakeLLM([reply]), pg_table)
    proposal = _single_pending(service, _project_run(service, memory))
    with pg_conn.transaction() as conn, conn.cursor() as cur:
        cur.execute(f"UPDATE {pg_table} SET payload = payload || '{{\"data\": \"edited\"}}' WHERE id::text = %s",
                    (drop_id,))

    with pytest.raises(ReworkConflictError):
        service.apply_proposal(memory, proposal["id"])

    assert _row(pg_table, drop_id) is not None
    assert service.list_proposals(status="pending", run_id=None, page=1, page_size=5, project_names={})["total_items"] == 1


@requires_pg
def test_undo_refuses_when_the_applied_text_changed(pg_table: str) -> None:
    memory_id = _id()
    _insert(pg_table, memory_id, _near(0.0), {"data": "first"})
    _insert(pg_table, _id(), _near(0.1), {"data": "first twin"})
    reply = json.dumps([{"action": "UPDATE", "target_ids": [memory_id], "new_text": "second",
                         "reason": "r", "confidence": 0.5}])
    service = ReworkService()
    memory = FakeMemory(FakeLLM([reply]), pg_table)
    proposal = _single_pending(service, _project_run(service, memory))
    service.apply_proposal(memory, proposal["id"])
    with pg_conn.transaction() as conn, conn.cursor() as cur:
        cur.execute(f"UPDATE {pg_table} SET payload = payload || '{{\"data\": \"third\"}}' WHERE id::text = %s",
                    (memory_id,))

    with pytest.raises(ReworkConflictError):
        service.undo_proposal(memory, proposal["id"])


@requires_pg
def test_reject_and_repeat_actions_conflict(pg_table: str) -> None:
    _insert(pg_table, _id(), _near(0.0), {"data": "a"})
    _insert(pg_table, _id(), _near(0.1), {"data": "a2"})
    reply = json.dumps([{"action": "UPDATE", "target_ids": [_single_ids(pg_table)[0]], "new_text": "b",
                         "reason": "r", "confidence": 0.5}])
    service = ReworkService()
    memory = FakeMemory(FakeLLM([reply]), pg_table)
    proposal = _single_pending(service, _project_run(service, memory))

    assert service.reject_proposal(proposal["id"]) == "rejected"
    with pytest.raises(ReworkConflictError):
        service.reject_proposal(proposal["id"])
    with pytest.raises(ReworkConflictError):
        service.apply_proposal(memory, proposal["id"])
    with pytest.raises(ReworkNotFoundError):
        service.reject_proposal(_id())


def _single_ids(table: str) -> list[str]:
    with pg_conn.transaction() as conn, conn.cursor() as cur:
        cur.execute(f"SELECT id::text FROM {table} ORDER BY id::text")
        return [row[0] for row in cur.fetchall()]


@requires_pg
def test_list_proposals_names_projects_and_get_run_counts(pg_table: str) -> None:
    memory_id = _id()
    _insert(pg_table, memory_id, _near(0.0), {"data": "one"})
    _insert(pg_table, _id(), _near(0.1), {"data": "one twin"})
    reply = json.dumps([{"action": "UPDATE", "target_ids": [memory_id], "new_text": "uno",
                         "reason": "translate", "confidence": 0.4}])
    service = ReworkService()
    run_id = _project_run(service, FakeMemory(FakeLLM([reply]), pg_table))

    page = service.list_proposals(
        status=None, run_id=run_id, page=1, page_size=10,
        project_names={PROJECT_HASH: "gluepay-core"},
    )

    item = page["items"][0]
    assert item["action"] == "UPDATE"
    assert item["items"][0] == {
        "memory_id": memory_id,
        "text": "one",
        "project": {"hash": PROJECT_HASH, "name": "gluepay-core"},
        "pinned": None,
    }
    run = service.get_run(run_id)
    assert run["proposals"] == {"pending": 1, "applied": 0, "rejected": 0, "error": 0, "undone": 0, "deleted": 0}
    with pytest.raises(ReworkNotFoundError):
        service.get_run(_id())
    with pytest.raises(ReworkNotFoundError):
        service.get_run("not-a-uuid")


@requires_pg
def test_proposal_items_carry_the_live_pin_state_and_drop_it_once_deleted(pg_table: str) -> None:
    service = ReworkService()
    proposal_id, (approved, pending, plain), _memory = _merge_of_three(service, pg_table)
    with pg_conn.transaction() as conn, conn.cursor() as cur:
        cur.execute(f"UPDATE {pg_table} SET payload = payload || '{{\"pinned\": true}}' WHERE id::text = %s", (approved,))
        cur.execute(f"UPDATE {pg_table} SET payload = payload || '{{\"pinned\": \"pending\"}}' WHERE id::text = %s", (pending,))

    item = service.list_proposals(status="pending", run_id=None, page=1, page_size=5, project_names={})["items"][0]

    assert [(memory["memory_id"], memory["pinned"]) for memory in item["items"]] == [
        (approved, True), (pending, "pending"), (plain, None),
    ]
    service.reject_proposal(proposal_id)
    rejected = service.list_proposals(status="rejected", run_id=None, page=1, page_size=5, project_names={})["items"][0]
    assert [memory["pinned"] for memory in rejected["items"]] == [True, "pending", None]

    service.delete_memories(proposal_id, [pending])
    deleted = service.list_proposals(status="deleted", run_id=None, page=1, page_size=5, project_names={})["items"][0]
    assert [memory["pinned"] for memory in deleted["items"]] == [None, None, None]


def test_text_digest_is_exact() -> None:
    assert text_digest("a") != text_digest("a ")
    assert text_digest("a") == text_digest("a")


@requires_pg
def test_ensure_rework_schema_creates_both_tables_and_is_idempotent(pg_table: str) -> None:
    from services.rework_service import ensure_rework_schema

    ensure_rework_schema()
    ensure_rework_schema()
    with pg_conn.transaction() as conn, conn.cursor() as cur:
        cur.execute(
            "SELECT to_regclass(%s) IS NOT NULL, to_regclass(%s) IS NOT NULL",
            (rework_service.RUNS_TABLE, rework_service.PROPOSALS_TABLE),
        )
        assert cur.fetchone() == (True, True)


# ---------------------------------------------------------------------------
# Runs as first-class items, proposal counts and sorting, bulk apply and reject
# ---------------------------------------------------------------------------


def _drop_replies(pairs: list[tuple[str, str]], confidences: list[float]) -> list[str]:
    """One DROP reply per pair, dropping the second (newer) memory."""
    return [
        json.dumps([{"action": "DROP", "target_ids": [second], "new_text": None,
                     "reason": "restates the first", "confidence": confidence}])
        for (_first, second), confidence in zip(pairs, confidences, strict=True)
    ]


def _seed_pairs(table: str, count: int) -> list[tuple[str, str]]:
    """``count`` near-duplicate pairs; group i is visited before group i + 1."""
    pairs = []
    for index in range(count):
        first = _insert(table, _id(), _vector((index * 2, 1.0)),
                        {"data": f"fact {index}", "created_at": f"2026-01-{index + 1:02d}T00:00:00+00:00"})
        second = _insert(table, _id(), _vector((index * 2, 1.0), (index * 2 + 1, 0.01)),
                         {"data": f"fact {index} again", "created_at": f"2026-02-{index + 1:02d}T00:00:00+00:00"})
        pairs.append((first, second))
    return pairs


def _run_with_replies(service: ReworkService, table: str, replies: list[str], *,
                      project_hash: str = PROJECT_HASH) -> tuple[str, FakeMemory]:
    memory = FakeMemory(FakeLLM(replies), table)
    return _project_run(service, memory, project_hash=project_hash), memory


def _statuses(table: str) -> dict[str, str]:
    with pg_conn.transaction() as conn, conn.cursor() as cur:
        cur.execute(f"SELECT id::text, payload->>'data' FROM {table}")
        return {row[0]: row[1] for row in cur.fetchall()}


@requires_pg
def test_list_runs_is_newest_first_with_scope_names_and_counts(pg_table: str) -> None:
    _seed_pairs(pg_table, 2)
    service = ReworkService()
    older = service.create_run(project_hash=PROJECT_HASH, memory_ids=None)
    newer = service.create_run(project_hash=None, memory_ids=[_single_ids(pg_table)[0]])

    page = service.list_runs(page=1, page_size=1, project_names={PROJECT_HASH: "gluepay-core"})

    assert page["total_items"] == 2
    assert page["page_size"] == 1
    assert [item["id"] for item in page["items"]] == [newer]
    assert page["items"][0]["scope"] == {"kind": "selection", "project": None, "memory_count": 1}
    second_page = service.list_runs(page=2, page_size=1, project_names={PROJECT_HASH: "gluepay-core"})
    project_run = second_page["items"][0]
    assert project_run["id"] == older
    assert project_run["scope"] == {
        "kind": "project",
        "project": {"hash": PROJECT_HASH, "name": "gluepay-core"},
        "memory_count": 4,
    }
    assert project_run["state"] == "queued"
    assert project_run["finished_at"] is None
    assert project_run["bulk"] is None
    assert project_run["proposals"] == {"pending": 0, "applied": 0, "rejected": 0, "error": 0, "undone": 0, "deleted": 0}


@requires_pg
def test_run_memory_count_is_the_number_of_memories_loaded(pg_table: str) -> None:
    _seed_pairs(pg_table, 2)
    _insert(pg_table, _id(), _vector((9, 1.0)), {"data": "other project", "user_id": "default-user:project:ffffffffffff"})
    service = ReworkService()

    run_id, _memory = _run_with_replies(service, pg_table, [])

    run = service.get_run(run_id, {PROJECT_HASH: "gluepay-core"})
    assert run["scope"]["memory_count"] == 4
    assert run["state"] == "done"
    assert run["finished_at"] is not None


@requires_pg
def test_run_created_before_the_scope_columns_is_filled_in_on_read(pg_table: str) -> None:
    from services.rework_service import ensure_rework_schema

    _seed_pairs(pg_table, 1)
    ensure_rework_schema()
    legacy_id = _id()
    with pg_conn.transaction() as conn, conn.cursor() as cur:
        cur.execute(
            f"INSERT INTO {rework_service.RUNS_TABLE} (id, scope, state, call_cap) "
            "VALUES (%s::uuid, %s::jsonb, 'done', 300)",
            (legacy_id, json.dumps({"project_hash": PROJECT_HASH})),
        )
    service = ReworkService()

    run = service.get_run(legacy_id, {})

    assert run["scope"] == {"kind": "project", "project": {"hash": PROJECT_HASH, "name": f"unknown {PROJECT_HASH[:8]}"},
                            "memory_count": 2}
    with pg_conn.transaction() as conn, conn.cursor() as cur:
        cur.execute(f"SELECT scope_kind, project_hash, memory_count FROM {rework_service.RUNS_TABLE} WHERE id = %s::uuid",
                    (legacy_id,))
        assert cur.fetchone() == ("project", PROJECT_HASH, 2)


@requires_pg
def test_proposal_counts_ignore_the_status_filter_and_sort_by_confidence_and_action(pg_table: str) -> None:
    pairs = _seed_pairs(pg_table, 3)
    replies = _drop_replies(pairs, [0.2, 0.9, 0.5])
    replies[1] = json.dumps([{"action": "UPDATE", "target_ids": [pairs[1][1]], "new_text": "x",
                              "reason": "reword", "confidence": 0.9}])
    service = ReworkService()
    run_id, _memory = _run_with_replies(service, pg_table, replies)
    first_pending = service.list_proposals(status="pending", run_id=run_id, page=1, page_size=50,
                                           project_names={}, sort="confidence_desc")
    service.reject_proposal(first_pending["items"][0]["id"])

    filtered = service.list_proposals(status="pending", run_id=run_id, page=1, page_size=50, project_names={})

    assert filtered["total_items"] == 2
    assert filtered["counts"] == {"pending": 2, "applied": 0, "rejected": 1, "error": 0, "undone": 0, "deleted": 0}

    by_confidence = service.list_proposals(status=None, run_id=run_id, page=1, page_size=50,
                                           project_names={}, sort="confidence_desc")
    assert [item["confidence"] for item in by_confidence["items"]] == [0.9, 0.5, 0.2]
    ascending = service.list_proposals(status=None, run_id=run_id, page=1, page_size=50,
                                       project_names={}, sort="confidence_asc")
    assert [item["confidence"] for item in ascending["items"]] == [0.2, 0.5, 0.9]
    alias = service.list_proposals(status=None, run_id=run_id, page=1, page_size=50,
                                   project_names={}, sort="confidence")
    assert alias["items"] == by_confidence["items"]
    by_action = service.list_proposals(status=None, run_id=run_id, page=1, page_size=50,
                                       project_names={}, sort="action")
    assert [item["action"] for item in by_action["items"]] == ["DROP", "DROP", "UPDATE"]
    with pytest.raises(ValueError):
        service.list_proposals(status=None, run_id=run_id, page=1, page_size=5, project_names={}, sort="name")


@requires_pg
def test_bulk_apply_processes_every_pending_proposal_of_the_run(pg_table: str) -> None:
    pairs = _seed_pairs(pg_table, 3)
    service = ReworkService()
    run_id, memory = _run_with_replies(service, pg_table, _drop_replies(pairs, [0.9, 0.9, 0.9]))

    started = service.start_bulk(run_id, "apply")
    assert started == {"action": "apply", "state": "running", "total": 3, "done": 0, "failed": 0,
                       "failed_reasons": {}, "pins_demoted": 0}
    service.execute_bulk(memory, run_id, "apply")

    remaining = _statuses(pg_table)
    assert all(second not in remaining for _first, second in pairs)
    run = service.get_run(run_id, {})
    assert run["bulk"] == {"action": "apply", "state": "done", "total": 3, "done": 3, "failed": 0,
                           "failed_reasons": {}, "pins_demoted": 0}
    assert run["proposals"]["applied"] == 3
    assert run["proposals"]["pending"] == 0


@requires_pg
def test_bulk_apply_counts_pins_demoted_by_new_text_and_sends_them_to_pending(pg_table: str) -> None:
    pinned_id = _id()
    _insert(pg_table, pinned_id, _vector((0, 1.0)),
            {"data": "fact 0", "pinned": True, "created_at": "2026-01-01T00:00:00+00:00"})
    _insert(pg_table, _id(), _vector((0, 1.0), (1, 0.01)),
            {"data": "fact 0 again", "created_at": "2026-02-01T00:00:00+00:00"})
    _insert(pg_table, _id(), _vector((2, 1.0)), {"data": "fact 1", "created_at": "2026-01-02T00:00:00+00:00"})
    dropped_id = _insert(pg_table, _id(), _vector((2, 1.0), (3, 0.01)),
                         {"data": "fact 1 again", "created_at": "2026-02-02T00:00:00+00:00"})
    update_reply = json.dumps([{"action": "UPDATE", "target_ids": [pinned_id], "new_text": "fact 0 reworded",
                                "reason": "clearer", "confidence": 0.9}])
    drop_reply = json.dumps([{"action": "DROP", "target_ids": [dropped_id], "new_text": None,
                              "reason": "dup", "confidence": 0.9}])
    service = ReworkService()
    run_id, memory = _run_with_replies(service, pg_table, [update_reply, drop_reply])

    service.start_bulk(run_id, "apply")
    service.execute_bulk(memory, run_id, "apply")

    run = service.get_run(run_id, {})
    assert run["bulk"] == {"action": "apply", "state": "done", "total": 2, "done": 2, "failed": 0,
                           "failed_reasons": {}, "pins_demoted": 1}
    payload, _ = _row(pg_table, pinned_id)
    assert (payload["data"], payload["pinned"]) == ("fact 0 reworded", "pending")


@requires_pg
def test_bulk_apply_of_same_text_on_an_approved_pin_demotes_nothing(pg_table: str) -> None:
    pinned_id = _id()
    _insert(pg_table, pinned_id, _vector((0, 1.0)), {"data": "fact 0", "pinned": True})
    _insert(pg_table, _id(), _vector((0, 1.0), (1, 0.01)), {"data": "fact 0 again"})
    reply = json.dumps([{"action": "UPDATE", "target_ids": [pinned_id], "new_text": "fact 0",
                         "reason": "no change", "confidence": 0.9}])
    service = ReworkService()
    run_id, memory = _run_with_replies(service, pg_table, [reply])

    service.start_bulk(run_id, "apply")
    service.execute_bulk(memory, run_id, "apply")

    assert service.get_run(run_id, {})["bulk"]["pins_demoted"] == 0
    payload, _ = _row(pg_table, pinned_id)
    assert payload["pinned"] is True


@requires_pg
def test_bulk_apply_skips_a_stale_proposal_and_never_overwrites_it(pg_table: str) -> None:
    pairs = _seed_pairs(pg_table, 3)
    service = ReworkService()
    run_id, memory = _run_with_replies(service, pg_table, _drop_replies(pairs, [0.9, 0.9, 0.9]))
    edited_id = pairs[1][1]
    with pg_conn.transaction() as conn, conn.cursor() as cur:
        cur.execute(f"UPDATE {pg_table} SET payload = payload || '{{\"data\": \"edited by hand\"}}' "
                    "WHERE id::text = %s", (edited_id,))

    service.start_bulk(run_id, "apply")
    service.execute_bulk(memory, run_id, "apply")

    rows = _statuses(pg_table)
    assert rows[edited_id] == "edited by hand"
    assert pairs[0][1] not in rows and pairs[2][1] not in rows
    run = service.get_run(run_id, {})
    assert run["bulk"]["done"] == 2
    assert run["bulk"]["failed"] == 1
    assert run["bulk"]["failed_reasons"] == {"stale": 1}
    assert run["bulk"]["state"] == "done"
    assert run["proposals"]["pending"] == 1


@requires_pg
def test_each_proposal_applied_by_bulk_is_still_undoable(pg_table: str) -> None:
    pairs = _seed_pairs(pg_table, 2)
    service = ReworkService()
    run_id, memory = _run_with_replies(service, pg_table, _drop_replies(pairs, [0.9, 0.9]))
    service.start_bulk(run_id, "apply")
    service.execute_bulk(memory, run_id, "apply")
    applied = service.list_proposals(status="applied", run_id=run_id, page=1, page_size=10,
                                     project_names={}, sort="created")["items"]

    assert service.undo_proposal(memory, applied[0]["id"]) == "undone"

    assert pairs[0][1] in _statuses(pg_table)
    assert pairs[1][1] not in _statuses(pg_table)


@requires_pg
def test_bulk_reject_marks_every_pending_proposal_rejected(pg_table: str) -> None:
    pairs = _seed_pairs(pg_table, 3)
    service = ReworkService()
    run_id, memory = _run_with_replies(service, pg_table, _drop_replies(pairs, [0.9, 0.9, 0.9]))

    service.start_bulk(run_id, "reject")
    service.execute_bulk(memory, run_id, "reject")

    assert len(_statuses(pg_table)) == 6
    run = service.get_run(run_id, {})
    assert run["bulk"]["state"] == "done"
    assert (run["bulk"]["total"], run["bulk"]["done"], run["bulk"]["failed"]) == (3, 3, 0)
    assert run["proposals"]["rejected"] == 3


@requires_pg
def test_only_one_bulk_per_run_and_only_for_a_finished_run(pg_table: str) -> None:
    pairs = _seed_pairs(pg_table, 1)
    service = ReworkService()
    queued = service.create_run(project_hash=PROJECT_HASH, memory_ids=None)
    with pytest.raises(ReworkConflictError):
        service.start_bulk(queued, "reject")

    run_id, _memory = _run_with_replies(service, pg_table, _drop_replies(pairs, [0.9]))
    service.start_bulk(run_id, "reject")
    with pytest.raises(ReworkConflictError, match="already running"):
        service.start_bulk(run_id, "apply")
    with pytest.raises(ValueError):
        service.start_bulk(run_id, "undo")
    with pytest.raises(ReworkNotFoundError):
        service.start_bulk(_id(), "reject")


@requires_pg
def test_cancel_stops_the_bulk_before_the_next_proposal(
    pg_table: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    pairs = _seed_pairs(pg_table, 3)
    service = ReworkService()
    run_id, memory = _run_with_replies(service, pg_table, _drop_replies(pairs, [0.9, 0.9, 0.9]))
    original_reject = ReworkService.reject_proposal

    def reject_then_cancel(self: ReworkService, proposal_id: str) -> str:
        result = original_reject(self, proposal_id)
        self.cancel_bulk(run_id)
        return result

    monkeypatch.setattr(ReworkService, "reject_proposal", reject_then_cancel)
    service.start_bulk(run_id, "reject")
    service.execute_bulk(memory, run_id, "reject")

    run = service.get_run(run_id, {})
    assert run["bulk"]["state"] == "cancelled"
    assert (run["bulk"]["done"], run["bulk"]["total"]) == (1, 3)
    assert run["proposals"]["pending"] == 2


@requires_pg
def test_cancel_without_a_running_bulk_conflicts_and_unknown_run_is_not_found(pg_table: str) -> None:
    pairs = _seed_pairs(pg_table, 1)
    service = ReworkService()
    run_id, _memory = _run_with_replies(service, pg_table, _drop_replies(pairs, [0.9]))

    with pytest.raises(ReworkConflictError):
        service.cancel_bulk(run_id)
    with pytest.raises(ReworkNotFoundError):
        service.cancel_bulk(_id())


@requires_pg
def test_bulk_events_carry_counts_but_no_memory_text(pg_table: str, capsys: pytest.CaptureFixture[str]) -> None:
    secret = "the staging token is stored in the vault"
    pairs = _seed_pairs(pg_table, 2)
    with pg_conn.transaction() as conn, conn.cursor() as cur:
        cur.execute(f"UPDATE {pg_table} SET payload = payload || %s::jsonb", (json.dumps({"data": secret}),))
    service = ReworkService()
    run_id, memory = _run_with_replies(service, pg_table, _drop_replies(pairs, [0.9, 0.9]))
    capsys.readouterr()

    service.start_bulk(run_id, "reject")
    service.execute_bulk(memory, run_id, "reject")

    lines = [line for line in capsys.readouterr().out.splitlines() if '"event":"rework"' in line]
    bulk_lines = [line for line in lines if '"op":"bulk_' in line]
    assert [json.loads(line)["op"] for line in bulk_lines] == ["bulk_started", "bulk_finished"]
    assert json.loads(bulk_lines[-1])["done"] == 2
    assert all(secret not in line for line in lines)


@requires_pg
def test_startup_marks_an_interrupted_bulk_failed_so_the_run_can_be_bulked_again(pg_table: str) -> None:
    pairs = _seed_pairs(pg_table, 1)
    service = ReworkService()
    run_id, _memory = _run_with_replies(service, pg_table, _drop_replies(pairs, [0.9]))
    service.start_bulk(run_id, "reject")

    from services.rework_service import ensure_rework_schema

    ensure_rework_schema()

    assert service.get_run(run_id, {})["bulk"]["state"] == "failed"
    assert service.start_bulk(run_id, "reject")["state"] == "running"


# ---------------------------------------------------------------------------
# Delete memories of a proposal, undo the delete, reopen rejected proposals
# ---------------------------------------------------------------------------


def _merge_of_three(service: ReworkService, table: str, text: str = "same fact") -> tuple[str, list[str], FakeMemory]:
    """A pending MERGE proposal over three near-identical memories (oldest first)."""
    ids = [
        _insert(table, _id(), _near(angle), {"data": f"{text} {index}",
                                             "created_at": f"2026-01-0{index + 1}T00:00:00+00:00"})
        for index, angle in enumerate((0.0, 0.05, 0.1))
    ]
    reply = json.dumps([{"action": "MERGE", "target_ids": ids, "new_text": "merged fact",
                         "reason": "same fact", "confidence": 0.9}])
    memory = FakeMemory(FakeLLM([reply]), table)
    proposal = _single_pending(service, _project_run(service, memory))
    return proposal["id"], ids, memory


@requires_pg
def test_delete_subset_removes_only_the_selected_rows_and_marks_proposal_deleted(pg_table: str) -> None:
    service = ReworkService()
    proposal_id, (first, second, third), _memory = _merge_of_three(service, pg_table)

    assert service.delete_memories(proposal_id, [second]) == 1

    remaining = _statuses(pg_table)
    assert first in remaining and third in remaining and second not in remaining
    page = service.list_proposals(status="deleted", run_id=None, page=1, page_size=5, project_names={})
    assert [item["id"] for item in page["items"]] == [proposal_id]
    assert page["items"][0]["status"] == "deleted"


@requires_pg
def test_delete_without_ids_removes_every_memory_of_the_proposal(pg_table: str) -> None:
    service = ReworkService()
    proposal_id, ids, _memory = _merge_of_three(service, pg_table)

    assert service.delete_memories(proposal_id, None) == 3

    assert not set(ids) & set(_statuses(pg_table))


@requires_pg
def test_delete_works_for_rejected_proposals_and_refuses_applied_or_deleted_ones(pg_table: str) -> None:
    service = ReworkService()
    rejected_id, _ids, _memory = _merge_of_three(service, pg_table)
    service.reject_proposal(rejected_id)
    assert service.delete_memories(rejected_id, None) == 3

    pairs = _seed_pairs(pg_table, 1)
    run_id, memory = _run_with_replies(service, pg_table, _drop_replies(pairs, [0.9]), project_hash=PROJECT_HASH)
    applied = _single_pending(service, run_id)
    service.apply_proposal(memory, applied["id"])

    with pytest.raises(ReworkConflictError):
        service.delete_memories(applied["id"], None)
    with pytest.raises(ReworkConflictError):
        service.delete_memories(rejected_id, None)


@requires_pg
def test_delete_rejects_ids_outside_the_proposal_and_empty_selections(pg_table: str) -> None:
    service = ReworkService()
    proposal_id, ids, _memory = _merge_of_three(service, pg_table)
    outsider = _insert(pg_table, _id(), _vector((40, 1.0)), {"data": "unrelated"})

    with pytest.raises(ReworkSelectionError):
        service.delete_memories(proposal_id, [outsider])
    with pytest.raises(ReworkSelectionError):
        service.delete_memories(proposal_id, [])
    assert set(ids) <= set(_statuses(pg_table))
    assert service.list_proposals(status="pending", run_id=None, page=1, page_size=5, project_names={})["total_items"] == 1


@requires_pg
def test_delete_is_stale_when_a_memory_changed_and_deletes_nothing(pg_table: str) -> None:
    service = ReworkService()
    proposal_id, ids, _memory = _merge_of_three(service, pg_table)
    with pg_conn.transaction() as conn, conn.cursor() as cur:
        cur.execute(f"UPDATE {pg_table} SET payload = payload || '{{\"data\": \"edited\"}}' WHERE id::text = %s",
                    (ids[1],))

    with pytest.raises(ReworkStaleError):
        service.delete_memories(proposal_id, None)

    assert set(ids) <= set(_statuses(pg_table))
    assert service.list_proposals(status="pending", run_id=None, page=1, page_size=5, project_names={})["total_items"] == 1


@requires_pg
def test_undo_of_a_delete_restores_rows_with_vectors_and_returns_pending(pg_table: str) -> None:
    service = ReworkService()
    proposal_id, ids, memory = _merge_of_three(service, pg_table)
    before = {memory_id: _row(pg_table, memory_id) for memory_id in ids}
    service.delete_memories(proposal_id, None)

    assert service.undo_proposal(memory, proposal_id) == "pending"

    assert {memory_id: _row(pg_table, memory_id) for memory_id in ids} == before
    proposal = service.list_proposals(status="pending", run_id=None, page=1, page_size=5, project_names={})["items"][0]
    assert proposal["id"] == proposal_id
    assert service.apply_proposal(memory, proposal_id).status == "applied"


@requires_pg
def test_undo_of_a_delete_skips_a_row_whose_id_exists_again(pg_table: str) -> None:
    service = ReworkService()
    proposal_id, (first, second, third), memory = _merge_of_three(service, pg_table)
    service.delete_memories(proposal_id, [second])
    with pg_conn.transaction() as conn, conn.cursor() as cur:
        cur.execute(f"INSERT INTO {pg_table} (id, vector, payload) VALUES (%s::uuid, %s::vector, %s::jsonb)",
                    (second, "[" + ",".join(repr(x) for x in _near(0.0)) + "]",
                     json.dumps({"data": "written again", "user_id": PROJECT_USER})))

    assert service.undo_proposal(memory, proposal_id) == "pending"

    payload, _ = _row(pg_table, second)
    assert payload["data"] == "written again"
    page = service.list_proposals(status="pending", run_id=None, page=1, page_size=5, project_names={})
    assert page["total_items"] == 1


@requires_pg
def test_deleted_proposal_can_be_deleted_again_after_undo(pg_table: str) -> None:
    service = ReworkService()
    proposal_id, ids, memory = _merge_of_three(service, pg_table)
    service.delete_memories(proposal_id, [ids[0]])
    service.undo_proposal(memory, proposal_id)

    assert service.delete_memories(proposal_id, [ids[2]]) == 1

    assert set(ids) - set(_statuses(pg_table)) == {ids[2]}
    service.undo_proposal(memory, proposal_id)
    assert set(ids) <= set(_statuses(pg_table))


@requires_pg
def test_reopen_only_moves_a_rejected_proposal_back_to_pending(pg_table: str) -> None:
    service = ReworkService()
    proposal_id, _ids, _memory = _merge_of_three(service, pg_table)

    with pytest.raises(ReworkConflictError):
        service.reopen_proposal(proposal_id)
    service.reject_proposal(proposal_id)

    assert service.reopen_proposal(proposal_id) == "pending"
    with pytest.raises(ReworkConflictError):
        service.reopen_proposal(proposal_id)
    with pytest.raises(ReworkNotFoundError):
        service.reopen_proposal(_id())


@requires_pg
def test_bulk_reopen_moves_every_rejected_proposal_with_progress(pg_table: str) -> None:
    pairs = _seed_pairs(pg_table, 3)
    service = ReworkService()
    run_id, memory = _run_with_replies(service, pg_table, _drop_replies(pairs, [0.9, 0.9, 0.9]))
    service.start_bulk(run_id, "reject")
    service.execute_bulk(memory, run_id, "reject")

    started = service.start_bulk(run_id, "reopen")
    assert started == {"action": "reopen", "state": "running", "total": 3, "done": 0, "failed": 0,
                       "failed_reasons": {}, "pins_demoted": 0}
    service.execute_bulk(memory, run_id, "reopen")

    run = service.get_run(run_id, {})
    assert run["bulk"] == {"action": "reopen", "state": "done", "total": 3, "done": 3, "failed": 0,
                           "failed_reasons": {}, "pins_demoted": 0}
    assert run["proposals"]["pending"] == 3
    assert run["proposals"]["rejected"] == 0


@requires_pg
def test_counts_include_deleted_for_proposals_and_runs(pg_table: str) -> None:
    service = ReworkService()
    proposal_id, _ids, _memory = _merge_of_three(service, pg_table)
    run_id = service.list_proposals(status=None, run_id=None, page=1, page_size=5, project_names={})["items"][0]["run_id"]

    service.delete_memories(proposal_id, [_ids[0]])

    page = service.list_proposals(status=None, run_id=run_id, page=1, page_size=5, project_names={})
    assert page["counts"] == {"pending": 0, "applied": 0, "rejected": 0, "error": 0, "undone": 0, "deleted": 1}
    assert service.get_run(run_id, {})["proposals"]["deleted"] == 1


@requires_pg
def test_ddl_migration_adds_deleted_at_to_proposals_created_by_the_previous_version(pg_table: str) -> None:
    from services.rework_service import ensure_rework_schema

    runs, proposals = rework_service.RUNS_TABLE, rework_service.PROPOSALS_TABLE
    with pg_conn.transaction() as conn, conn.cursor() as cur:
        cur.execute(
            f"""CREATE TABLE {runs} (
                id uuid PRIMARY KEY, scope jsonb NOT NULL, state text NOT NULL,
                groups_total integer NOT NULL DEFAULT 0, groups_done integer NOT NULL DEFAULT 0,
                calls integer NOT NULL DEFAULT 0, call_cap integer NOT NULL,
                created_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz NULL)"""
        )
        cur.execute(
            f"""CREATE TABLE {proposals} (
                id uuid PRIMARY KEY, run_id uuid NOT NULL REFERENCES {runs}(id),
                group_ids jsonb NOT NULL, action text NOT NULL, target_ids jsonb NOT NULL,
                new_text text NULL, reason text NOT NULL, confidence double precision NULL,
                old_texts jsonb NOT NULL, status text NOT NULL,
                created_at timestamptz NOT NULL DEFAULT now(), applied_at timestamptz NULL,
                undone_at timestamptz NULL)"""
        )

    ensure_rework_schema()
    ensure_rework_schema()

    with pg_conn.transaction() as conn, conn.cursor() as cur:
        cur.execute(
            "SELECT count(*) FROM information_schema.columns "
            "WHERE table_name = %s AND column_name = 'deleted_at'",
            (proposals,),
        )
        assert cur.fetchone() == (1,)
    service = ReworkService()
    proposal_id, ids, _memory = _merge_of_three(service, pg_table)
    assert service.delete_memories(proposal_id, None) == 3


@requires_pg
def test_delete_and_reopen_events_carry_counts_but_no_memory_text(
    pg_table: str, capsys: pytest.CaptureFixture[str]
) -> None:
    secret = "the deploy key lives in the password manager"
    service = ReworkService()
    proposal_id, ids, memory = _merge_of_three(service, pg_table, text=secret)
    capsys.readouterr()

    service.delete_memories(proposal_id, [ids[0]])
    service.undo_proposal(memory, proposal_id)

    lines = [line for line in capsys.readouterr().out.splitlines() if '"event":"rework"' in line]
    delete_line = json.loads(next(line for line in lines if '"op":"delete"' in line))
    assert (delete_line["action"], delete_line["deleted"]) == ("MERGE", 1)
    assert any('"op":"undo_delete"' in line for line in lines)
    assert all(secret not in line for line in lines)
