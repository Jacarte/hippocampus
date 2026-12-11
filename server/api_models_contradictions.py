"""Response models for ``GET /admin/contradictions`` (the possible-contradictions queue)."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel

from api_models import PinnedState


class ContradictionProject(BaseModel):
    hash: str
    name: str


class ContradictionMemory(BaseModel):
    memory_id: str
    content: str
    created_at: str | None
    pinned: PinnedState


class ContradictionPair(BaseModel):
    similarity: float
    heuristic: Literal["numeric_or_negation_diff"] | None
    pinned: bool
    left: ContradictionMemory
    right: ContradictionMemory


class ContradictionPage(BaseModel):
    project: ContradictionProject
    min_similarity: float
    scanned: int
    truncated: bool
    pair_total: int
    flagged_total: int
    items: list[ContradictionPair]
