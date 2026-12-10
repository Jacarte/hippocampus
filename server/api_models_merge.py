"""Request and response models for project merge, move, copy and undo."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field, field_validator, model_validator

from api_models import PROJECT_HASH_PATTERN

#: Most memory ids one move or copy request may carry.
MERGE_TRANSFER_MAX_IDS: int = 200


class ProjectMergePreviewRequest(BaseModel):
    """Source and target project hashes (12 or 24 hex chars)."""

    source_hash: str = Field(pattern=PROJECT_HASH_PATTERN)
    target_hash: str = Field(pattern=PROJECT_HASH_PATTERN)

    @model_validator(mode="after")
    def _hashes_differ(self) -> ProjectMergePreviewRequest:
        if self.source_hash == self.target_hash:
            raise ValueError("source_hash and target_hash must differ")
        return self


class ProjectMergeRequest(ProjectMergePreviewRequest):
    """A merge; ``confirm_name`` must equal the target's display name exactly."""

    confirm_name: str = Field(min_length=1, max_length=200)


class MemoryTransferRequest(BaseModel):
    """Memory ids to move or copy into the project addressed by ``target_hash``."""

    memory_ids: list[str] = Field(min_length=1, max_length=MERGE_TRANSFER_MAX_IDS)
    target_hash: str = Field(pattern=PROJECT_HASH_PATTERN)

    @field_validator("memory_ids")
    @classmethod
    def _ids_are_uuids(cls, value: list[str]) -> list[str]:
        """Canonicalise each id and drop repeats, keeping the first occurrence."""
        canonical: list[str] = []
        for raw in value:
            try:
                memory_id = str(uuid.UUID(raw))
            except ValueError as exc:
                raise ValueError(f"memory id {raw!r} is not a UUID") from exc
            if memory_id not in canonical:
                canonical.append(memory_id)
        return canonical


class ProjectRef(BaseModel):
    hash: str
    name: str


class MergeDuplicate(BaseModel):
    keep_id: str
    drop_id: str
    text_preview: str


class ProjectMergeSource(ProjectRef):
    count: int


class ProjectMergeTarget(ProjectRef):
    project_id: str | None
    count: int


class ProjectMergePreviewResponse(BaseModel):
    source: ProjectMergeSource
    target: ProjectMergeTarget
    to_move: int
    exact_duplicates: int
    duplicates: list[MergeDuplicate]
    pinned_in_source: int
    will_set_project_id: str | None


class ProjectMergeResponse(BaseModel):
    manifest_id: str
    moved: int
    deleted_duplicates: int
    kept_pins: int


class SkippedMemory(BaseModel):
    id: str
    reason: Literal["not_found", "same_project", "not_in_project"]


class MemoryMoveResponse(BaseModel):
    manifest_id: str
    moved: int
    skipped: list[SkippedMemory]


class MemoryCopyResponse(BaseModel):
    manifest_id: str
    copied: int
    skipped: list[SkippedMemory]


class ProjectDeleteRequest(BaseModel):
    """A project delete; ``confirm_name`` must equal the project's display name exactly."""

    confirm_name: str = Field(min_length=1, max_length=200)


class ProjectDeleteProject(ProjectRef):
    count: int


class ProjectDeleteSample(BaseModel):
    id: str
    text_preview: str


class ProjectDeletePreviewResponse(BaseModel):
    project: ProjectDeleteProject
    memories: int
    pinned: int
    pending_pins: int
    sample: list[ProjectDeleteSample]


class ProjectDeleteResponse(BaseModel):
    manifest_id: str
    deleted: int


class MergeManifestSummary(BaseModel):
    id: str
    kind: Literal["merge", "move", "copy", "delete"]
    created_at: datetime
    source: ProjectRef | None
    target: ProjectRef | None
    moved: int
    deleted: int
    state: Literal["active", "undone"]


class UndoConflict(BaseModel):
    id: str
    reason: str


class MergeUndoRequest(BaseModel):
    """Optional body. ``skip_conflicts`` restores what still matches and skips the rest."""

    skip_conflicts: bool = False


class MergeUndoResponse(BaseModel):
    """``skipped`` is present only for a partial undo (the route excludes it otherwise)."""

    restored: int
    reinserted: int
    conflicts: list[UndoConflict]
    skipped: int | None = None
