"""Request and response models for the ``/admin/rework`` proposal workflow."""

from __future__ import annotations

from datetime import datetime
from typing import Literal, Self
from uuid import UUID

from pydantic import BaseModel, Field, model_validator

from api_models import PROJECT_HASH_PATTERN, PinnedState

REWORK_MEMORY_IDS_MAX: int = 200
REWORK_TEXT_MAX_CHARS: int = 8000


class ReworkRunCreateRequest(BaseModel):
    """Scope of one rework run: a project hash or explicit memory ids, never both."""

    project_hash: str | None = Field(default=None, pattern=PROJECT_HASH_PATTERN)
    memory_ids: list[str] | None = Field(default=None, max_length=REWORK_MEMORY_IDS_MAX)

    @model_validator(mode="after")
    def _exactly_one_scope(self) -> Self:
        if (self.project_hash is None) == (self.memory_ids is None):
            raise ValueError("set exactly one of project_hash or memory_ids")
        if self.memory_ids is not None:
            if not self.memory_ids:
                raise ValueError("memory_ids must not be empty")
            for memory_id in self.memory_ids:
                UUID(memory_id)
        return self


class ReworkRunCreateResponse(BaseModel):
    run_id: str


class ReworkProposalCounts(BaseModel):
    pending: int
    applied: int
    rejected: int
    error: int
    undone: int
    deleted: int = 0


class ReworkProject(BaseModel):
    hash: str
    name: str


class ReworkRunScope(BaseModel):
    kind: Literal["project", "selection"]
    project: ReworkProject | None
    memory_count: int


class ReworkBulk(BaseModel):
    """Progress of the latest bulk action on a run. ``done`` counts successes, ``failed`` the rest."""

    action: Literal["apply", "reject", "reopen"]
    state: Literal["running", "done", "cancelled", "failed"]
    total: int
    done: int
    failed: int
    failed_reasons: dict[str, int]
    #: Applies in this bulk that sent an approved pin back to pending (new text on the pin).
    pins_demoted: int


class ReworkRunItem(BaseModel):
    """One run, as the run list and the run detail return it."""

    id: str
    state: Literal["queued", "running", "done", "cancelled", "failed"]
    scope: ReworkRunScope
    created_at: datetime
    finished_at: datetime | None
    groups_total: int
    groups_done: int
    calls: int
    call_cap: int
    proposals: ReworkProposalCounts
    bulk: ReworkBulk | None
    #: Why the run ended ``failed`` (for example the consecutive timeout stop); null otherwise.
    failure_reason: str | None


class ReworkRunPage(BaseModel):
    items: list[ReworkRunItem]
    total_items: int
    page: int
    page_size: int


class ReworkBulkRequest(BaseModel):
    action: Literal["apply", "reject", "reopen"]


class ReworkBulkResponse(BaseModel):
    bulk: ReworkBulk


class ReworkRunCancelResponse(BaseModel):
    state: Literal["queued", "running", "done", "cancelled", "failed"]


class ReworkProposalMemory(BaseModel):
    memory_id: str
    text: str
    project: ReworkProject | None
    #: Live pin state of the memory; null when unpinned, gone, or the proposal is deleted or undone.
    pinned: PinnedState = None


class ReworkProposalItem(BaseModel):
    id: str
    run_id: str
    action: Literal["KEEP", "UPDATE", "DROP", "MERGE"]
    reason: str
    confidence: float | None
    items: list[ReworkProposalMemory]
    new_text: str | None
    status: Literal["pending", "applied", "rejected", "undone", "error", "deleted"]


class ReworkProposalPage(BaseModel):
    items: list[ReworkProposalItem]
    page: int
    page_size: int
    total_items: int
    counts: ReworkProposalCounts


class ReworkProposalApplyRequest(BaseModel):
    """Optional admin edit of the proposed text before applying UPDATE or MERGE."""

    new_text: str | None = Field(default=None, min_length=1, max_length=REWORK_TEXT_MAX_CHARS)


class ReworkProposalApplyResponse(BaseModel):
    status: Literal["applied"]
    #: True when an approved pin got new text and is now pending admin approval again.
    pin_demoted: bool = False


class ReworkProposalDeleteRequest(BaseModel):
    """Memories of the proposal to delete; omitted deletes all of them."""

    memory_ids: list[str] | None = Field(default=None, min_length=1, max_length=REWORK_MEMORY_IDS_MAX)

    @model_validator(mode="after")
    def _ids_are_uuids(self) -> Self:
        for memory_id in self.memory_ids or []:
            UUID(memory_id)
        return self


class ReworkProposalDeleteResponse(BaseModel):
    status: Literal["deleted"]
    deleted: int


class ReworkProposalStatusResponse(BaseModel):
    status: Literal["pending", "applied", "rejected", "undone", "deleted"]

