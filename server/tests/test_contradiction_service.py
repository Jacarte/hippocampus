"""Possible contradictions: the pair heuristic, the similarity cut and the read-only route.

Everything here is offline: vectors are synthetic and the Postgres load is replaced by a fake.
The event line is checked for counts only, never memory text.
"""

from __future__ import annotations

import importlib
import json
import math
from typing import Any

import pytest
from fastapi.testclient import TestClient
from pytest import MonkeyPatch

from services import contradiction_service
from services.contradiction_service import (
    ContradictionService,
    clamp_min_similarity,
    find_contradictions,
)
from services.rework_service import ScopeRecord

DIMS = 1024
PROJECT_HASH = "abcdef012345"


def _vector(*components: tuple[int, float]) -> list[float]:
    vector = [0.0] * DIMS
    for index, value in components:
        vector[index] = value
    return vector


def _at(cosine: float) -> list[float]:
    """Unit vector whose cosine with ``_BASE`` is *cosine*."""
    return _vector((0, cosine), (1, math.sqrt(1.0 - cosine * cosine)))


def _record_at(
    memory_id: str,
    text: str,
    angle: float,
    *,
    created_at: str = "2026-01-01T00:00:00+00:00",
) -> ScopeRecord:
    """Record whose vector sits at *angle* radians in the (0, 1) plane."""
    vector = _vector((0, math.cos(angle)), (1, math.sin(angle)))
    return ScopeRecord(
        memory_id=memory_id,
        text=text,
        vector=vector,
        user_id=f"default-user:project:{PROJECT_HASH}",
        pinned=None,
        created_at=created_at,
    )


def _record(
    memory_id: str,
    text: str,
    cosine: float,
    *,
    created_at: str = "2026-01-01T00:00:00+00:00",
    pinned: Any = None,
) -> ScopeRecord:
    return ScopeRecord(
        memory_id=memory_id,
        text=text,
        vector=_at(cosine),
        user_id=f"default-user:project:{PROJECT_HASH}",
        pinned=pinned,
        created_at=created_at,
    )


def _pairs(records: list[ScopeRecord], *, min_similarity: float = 0.8, limit: int = 20) -> list[tuple[str, str]]:
    scan = find_contradictions(records, min_similarity=min_similarity, limit=limit)
    return [(pair.left.memory_id, pair.right.memory_id) for pair in scan.candidates]


def test_numeric_difference_is_flagged() -> None:
    scan = find_contradictions(
        [
            _record("a", "Postgres listens on port 15442", 1.0),
            _record("b", "Postgres listens on port 5432", 0.95, created_at="2026-02-01T00:00:00+00:00"),
        ],
        min_similarity=0.8,
        limit=20,
    )
    assert [pair.heuristic for pair in scan.candidates] == ["numeric_or_negation_diff"]
    assert scan.flagged_total == 1


def test_negation_difference_is_flagged_when_only_one_side_negates() -> None:
    scan = find_contradictions(
        [
            _record("a", "Rework runs use the LLM for each group", 1.0),
            _record("b", "Rework runs do not use the LLM for each group", 0.95),
        ],
        min_similarity=0.8,
        limit=20,
    )
    assert scan.candidates[0].heuristic == "numeric_or_negation_diff"


def test_same_numbers_and_no_negation_is_not_flagged_but_still_listed_by_similarity() -> None:
    scan = find_contradictions(
        [
            _record("a", "Mem0 runs on port 8000 in the server", 1.0),
            _record("b", "The server answers on port 8000 for Mem0", 0.9),
        ],
        min_similarity=0.8,
        limit=20,
    )
    assert len(scan.candidates) == 1
    assert scan.candidates[0].heuristic is None
    assert scan.flagged_total == 0


def test_a_number_on_only_one_side_is_not_a_numeric_conflict() -> None:
    scan = find_contradictions(
        [
            _record("a", "Retries are configured in the worker", 1.0),
            _record("b", "Retries are configured in the worker, 3 attempts", 0.95),
        ],
        min_similarity=0.8,
        limit=20,
    )
    assert scan.candidates[0].heuristic is None


def test_version_numbers_compare_as_whole_tokens() -> None:
    scan = find_contradictions(
        [
            _record("a", "Runs spaCy 3.8.7 in the image", 1.0),
            _record("b", "Runs spaCy 3.8.0 in the image", 0.95),
        ],
        min_similarity=0.8,
        limit=20,
    )
    assert scan.candidates[0].heuristic == "numeric_or_negation_diff"


def test_exact_duplicates_after_normalization_are_excluded() -> None:
    records = [
        _record("a", "Use Vite 6 for builds", 1.0),
        _record("b", "  use   vite 6 for BUILDS ", 1.0),
    ]
    assert _pairs(records) == []


def test_pairs_below_the_similarity_cut_are_excluded() -> None:
    records = [_record("a", "Port 1", 1.0), _record("b", "Port 2", 0.75)]
    assert _pairs(records, min_similarity=0.8) == []
    assert _pairs(records, min_similarity=0.7) == [("a", "b")]


def test_flagged_pairs_rank_before_unflagged_then_by_similarity() -> None:
    # Cosine between two vectors is cos(angle difference): a-b 0.85, c-d 0.99, every other pair below 0.6.
    angle_ab = math.acos(0.85)
    angle_cd = math.acos(0.99)
    records = [
        _record_at("a", "Limit is 4 workers", 0.0, created_at="2026-01-01T00:00:00+00:00"),
        _record_at("b", "Limit is 8 workers", angle_ab, created_at="2026-01-02T00:00:00+00:00"),
        _record_at("c", "Cache lives in Redis", math.pi / 2, created_at="2026-01-03T00:00:00+00:00"),
        _record_at("d", "Cache lives in Valkey", math.pi / 2 + angle_cd, created_at="2026-01-04T00:00:00+00:00"),
    ]
    scan = find_contradictions(records, min_similarity=0.8, limit=20)
    assert [(pair.left.memory_id, pair.right.memory_id) for pair in scan.candidates] == [
        ("a", "b"),
        ("c", "d"),
    ]
    assert [pair.heuristic for pair in scan.candidates] == ["numeric_or_negation_diff", None]


def test_limit_caps_the_returned_pairs_but_pair_total_counts_all() -> None:
    records = [_record(f"m{i}", f"Note number {i} about Redis", 1.0 - i * 0.001, created_at=f"2026-01-0{i}T00:00:00+00:00") for i in range(1, 6)]
    scan = find_contradictions(records, min_similarity=0.8, limit=2)
    assert len(scan.candidates) == 2
    assert scan.pair_total == 10


def test_pinned_flag_is_carried_on_each_side() -> None:
    records = [
        _record("a", "Deploy with compose", 1.0, pinned=True),
        _record("b", "Deploy with compose v2", 0.95, pinned="pending"),
    ]
    scan = find_contradictions(records, min_similarity=0.8, limit=20)
    pair = scan.candidates[0]
    assert contradiction_service.pinned_pair(pair) is True
    assert pair.right.pinned == "pending"


def test_too_few_records_yield_no_pairs() -> None:
    assert find_contradictions([], min_similarity=0.8, limit=20).candidates == []
    assert find_contradictions([_record("a", "x", 1.0)], min_similarity=0.8, limit=20).candidates == []


@pytest.mark.parametrize(
    ("value", "expected"),
    [(0.1, 0.5), (0.5, 0.5), (0.8, 0.8), (0.995, 0.99), (float("nan"), 0.82), (float("inf"), 0.82)],
)
def test_min_similarity_is_clamped_to_half_to_ninety_nine(value: float, expected: float) -> None:
    assert clamp_min_similarity(value) == pytest.approx(expected)


def test_scan_event_carries_counts_only(monkeypatch: MonkeyPatch, capsys: pytest.CaptureFixture[str]) -> None:
    secret = "The API token for the stack is hunter2 on port 9999"
    records = [
        _record("a", secret, 1.0),
        _record("b", "The API token for the stack is hunter3 on port 1111", 0.95),
    ]
    monkeypatch.setattr(ContradictionService, "_load_project", lambda self, project_hash: (records, True))

    ContradictionService().scan(PROJECT_HASH, min_similarity=0.8, limit=20)

    lines = [line for line in capsys.readouterr().out.splitlines() if line.startswith('{"event":"contradictions"')]
    assert len(lines) == 1
    event = json.loads(lines[0])
    assert event["scanned"] == 2
    assert event["truncated"] is True
    assert event["pair_total"] == 1
    assert event["flagged_total"] == 1
    assert event["returned"] == 1
    assert "hunter" not in lines[0]
    assert "token" not in lines[0]


# -- route ------------------------------------------------------------------------------------


class _StubMemory:
    pass


class _StubAdminService:
    def cached_project_names(self, memory_instance: Any) -> dict[str, str]:
        return {PROJECT_HASH: "hippocampus"}


def _client(monkeypatch: MonkeyPatch, records: list[ScopeRecord]) -> TestClient:
    monkeypatch.delenv("MEM0_ADMIN_TOKEN", raising=False)
    monkeypatch.setattr(ContradictionService, "_load_project", lambda self, project_hash: (records, False))
    server = importlib.import_module("server")
    app = server.create_app(memory_factory=lambda _config: _StubMemory(), startup_enabled=False)
    app.state.memory = _StubMemory()
    app.state.admin_service = _StubAdminService()
    return TestClient(app)


def _route_records() -> list[ScopeRecord]:
    return [
        _record("old", "Postgres listens on port 15442", 1.0, created_at="2026-01-01T00:00:00+00:00", pinned=True),
        _record("new", "Postgres listens on port 5432", 0.9, created_at="2026-02-01T00:00:00+00:00"),
    ]


def test_route_is_open_and_returns_the_pair_with_flags(monkeypatch: MonkeyPatch) -> None:
    client = _client(monkeypatch, _route_records())

    response = client.get(f"/admin/contradictions?project={PROJECT_HASH}")

    assert response.status_code == 200
    body = response.json()
    assert body["project"] == {"hash": PROJECT_HASH, "name": "hippocampus"}
    assert body["min_similarity"] == 0.82
    assert body["scanned"] == 2
    assert body["truncated"] is False
    assert body["pair_total"] == 1
    assert body["flagged_total"] == 1
    item = body["items"][0]
    assert item["heuristic"] == "numeric_or_negation_diff"
    assert item["pinned"] is True
    assert item["left"]["memory_id"] == "old"
    assert item["left"]["pinned"] is True
    assert item["right"]["content"] == "Postgres listens on port 5432"
    assert item["right"]["created_at"] == "2026-02-01T00:00:00+00:00"


def test_route_accepts_a_project_scope_id(monkeypatch: MonkeyPatch) -> None:
    client = _client(monkeypatch, _route_records())
    response = client.get(f"/admin/contradictions?project=default-user:project:{PROJECT_HASH}")
    assert response.status_code == 200
    assert response.json()["project"]["hash"] == PROJECT_HASH


@pytest.mark.parametrize("project", ["not-a-hash", "ABCDEF", "default-user:global", "abcdef0123456"])
def test_route_rejects_a_project_that_is_not_a_hash(monkeypatch: MonkeyPatch, project: str) -> None:
    client = _client(monkeypatch, [])
    assert client.get("/admin/contradictions", params={"project": project}).status_code == 422


def test_route_requires_a_project(monkeypatch: MonkeyPatch) -> None:
    client = _client(monkeypatch, [])
    assert client.get("/admin/contradictions").status_code == 422


def test_route_limit_is_bounded_to_one_hundred(monkeypatch: MonkeyPatch) -> None:
    client = _client(monkeypatch, [])
    assert client.get("/admin/contradictions", params={"project": PROJECT_HASH, "limit": 101}).status_code == 422
    assert client.get("/admin/contradictions", params={"project": PROJECT_HASH, "limit": 0}).status_code == 422


def test_route_clamps_min_similarity(monkeypatch: MonkeyPatch) -> None:
    client = _client(monkeypatch, [])
    body = client.get("/admin/contradictions", params={"project": PROJECT_HASH, "min_similarity": 0.2}).json()
    assert body["min_similarity"] == 0.5
    body = client.get("/admin/contradictions", params={"project": PROJECT_HASH, "min_similarity": 1}).json()
    assert body["min_similarity"] == 0.99


def test_differing_numbers_in_unrelated_wording_are_not_flagged() -> None:
    scan = find_contradictions(
        [
            _record("a", "For PR #310 the reviewer asked about the migration compat check on 14 files", 1.0),
            _record("b", "GPE-1312 chose a Go tool, with 3 subcommands, for rollback of sql scripts", 0.95, created_at="2026-02-01T00:00:00+00:00"),
        ],
        min_similarity=0.8,
        limit=20,
    )
    assert scan.pair_total == 1
    assert scan.flagged_total == 0
    assert scan.candidates[0].heuristic is None


def test_many_differing_numbers_are_not_flagged_even_with_similar_wording() -> None:
    scan = find_contradictions(
        [
            _record("a", "Release notes list tickets 101 102 103 for the billing service", 1.0),
            _record("b", "Release notes list tickets 201 202 203 for the billing service", 0.95, created_at="2026-02-01T00:00:00+00:00"),
        ],
        min_similarity=0.8,
        limit=20,
    )
    assert scan.flagged_total == 0
