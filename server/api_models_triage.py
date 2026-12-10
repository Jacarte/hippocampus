"""Request and response models for ``POST /admin/memories/{id}/triage``."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from api_models import PinnedState

TRIAGE_REASON_MAX_CHARS: int = 300
TRIAGE_PREVIEW_MAX_CHARS: int = 120
TRIAGE_SIMILAR_MAX: int = 3


class TriageRequest(BaseModel):
    """Optional body. Triage takes no options, so any field is refused."""

    model_config = ConfigDict(extra="forbid")


class TriageProject(BaseModel):
    hash: str
    name: str


class TriageSimilar(BaseModel):
    memory_id: str
    text_preview: str = Field(max_length=TRIAGE_PREVIEW_MAX_CHARS)
    project: TriageProject | None
    similarity: float = Field(ge=0.0, le=1.0)


class TriageResponse(BaseModel):
    """A proposal only: the admin applies it through the pin or delete endpoints."""

    memory_id: str
    action: Literal["pin", "delete", "keep"]
    confidence: float = Field(ge=0.0, le=1.0)
    reason: str = Field(max_length=TRIAGE_REASON_MAX_CHARS)
    similar: list[TriageSimilar] = Field(max_length=TRIAGE_SIMILAR_MAX)
    pinned: PinnedState
    project: TriageProject | None
