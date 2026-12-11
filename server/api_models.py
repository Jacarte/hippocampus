from __future__ import annotations

from typing import Annotated, Any, Literal

from pydantic import BaseModel, Field, StringConstraints, model_validator


class Message(BaseModel):
    role: str = Field(..., description="Role of the message (user or assistant).")
    content: str = Field(..., description="Message content.")


class MemoryCreate(BaseModel):
    messages: list[Message] = Field(..., description="List of messages to store.")
    user_id: str | None = None
    agent_id: str | None = None
    run_id: str | None = None
    metadata: dict[str, Any] | None = None
    infer: bool = Field(
        default=True,
        description="Extract durable knowledge; false stores already selected text directly.",
    )
    capture_id: str | None = Field(
        default=None,
        min_length=1,
        max_length=200,
        pattern=r"\S",
        description="Stable, scoped idempotency key for a capture and its retries.",
    )


_ENTITY_ID_KEYS: tuple[str, ...] = ("user_id", "agent_id", "run_id")


def _promote_nested_entity_ids(model: Any) -> Any:
    """Lift ``user_id``/``agent_id``/``run_id`` out of ``filters`` to top level.

    Clients modelled on the mem0 platform SDK send the scope nested, e.g.
    ``{"query": "...", "filters": {"user_id": "u1"}}``, while this server's
    retrieval layer reads the scope from the top-level fields and treats
    everything inside ``filters`` as *metadata* filters.  Without this
    normalization the nested id is stripped as an unknown metadata key, the
    identifier set ends up empty, and mem0 rejects the call with
    "filters must contain at least one of: user_id, agent_id, run_id".

    An explicit top-level value always wins; a duplicate nested key is simply
    dropped.  ``filters`` is reset to ``None`` when nothing but entity ids was
    supplied, so the response ``params`` echo stays free of an empty dict.
    """
    filters = model.filters
    if not isinstance(filters, dict):
        return model
    remaining = dict(filters)
    for key in _ENTITY_ID_KEYS:
        if key not in remaining:
            continue
        value = remaining.pop(key)
        if getattr(model, key, None) is None and isinstance(value, str) and value:
            setattr(model, key, value)
    if len(remaining) != len(filters):
        model.filters = remaining or None
    return model


class SearchRequest(BaseModel):
    query: str = Field(..., description="Search query.")
    user_id: str | None = None
    run_id: str | None = None
    agent_id: str | None = None
    filters: dict[str, Any] | None = None
    project: str | None = Field(
        default=None,
        description=(
            "Optional project identifier (readable id sent by the client; falls "
            "back to the hash parsed from user_id) used only to label "
            "observability events. When omitted it is derived from a "
            "':project:<hash>' user_id suffix. "
            "It is never forwarded to the memory store as a filter."
        ),
    )

    @model_validator(mode="after")
    def promote_nested_entity_ids(self) -> "SearchRequest":
        return _promote_nested_entity_ids(self)


class RetrieveRequest(BaseModel):
    query: str = Field(..., description="Retrieval query.")
    scopes: list[str] = Field(
        ..., min_length=1, description="Requested retrieval scopes."
    )
    user_id: str | None = None
    run_id: str | None = None
    agent_id: str | None = None
    limit: int | None = Field(
        default=None,
        ge=1,
        le=50,
        description="Maximum number of ranked results to return.",
    )
    filters: dict[str, Any] | None = None
    project: str | None = Field(
        default=None,
        description=(
            "Optional project identifier (readable id sent by the client; falls "
            "back to the hash parsed from user_id) used only to label "
            "observability events. When omitted it is derived from a "
            "':project:<hash>' user_id suffix. "
            "It is never forwarded to the memory store as a filter."
        ),
    )
    purpose: Literal["pinned"] | None = Field(
        default=None,
        description=(
            "'pinned' marks a fetch of pinned memories: the semantic threshold "
            "is lowered to 0.0 and retrieval metrics are skipped. Events carry "
            "it as 'purpose'. It is never forwarded to the memory store as a filter."
        ),
    )

    @model_validator(mode="after")
    def promote_nested_entity_ids(self) -> "RetrieveRequest":
        return _promote_nested_entity_ids(self)


# ---------------------------------------------------------------------------
# Unified query models
# ---------------------------------------------------------------------------

CorpusType = Literal["memory_store", "all"]
"""Selectors accepted by ``POST /query``; ``all`` aliases ``memory_store``."""


class MemoryHit(BaseModel):
    """A normalized memory-store hit returned by ``POST /query``."""

    memory_id: str
    content: str
    score: float
    datetime: str | None = None
    corpus: str = "memory_store"
    metadata: dict[str, Any] | None = None


class UnifiedQueryRequest(BaseModel):
    """Request a normalized, score-filtered memory-store query.

    Unlike ``/search`` and ``/retrieve``, this contract exposes normalized
    query hits and query-specific count/degradation metadata. ``all`` is kept as
    a compatibility alias for ``memory_store``; file-corpus selectors and
    filters are unsupported.
    """

    query: str = Field(..., min_length=1, description="Search query.")
    corpora: list[CorpusType] = Field(
        default=["all"],
        description=(
            "Memory-store selector. Both 'memory_store' and the compatibility "
            "alias 'all' query only the memory store."
        ),
    )
    limit: int = Field(
        10,
        ge=1,
        le=50,
        description="Maximum number of score-qualified hits to return.",
    )
    user_id: str | None = Field(
        default=None,
        description=(
            "Optional user identifier forwarded to the memory store for "
            "per-user scoping.  When omitted the server applies no user filter."
        ),
    )
    project: str | None = Field(
        default=None,
        description=(
            "Optional project identifier (readable id sent by the client; falls "
            "back to the hash parsed from user_id) used only to label "
            "observability events. When omitted it is derived from a "
            "':project:<hash>' user_id suffix. "
            "It is never forwarded to the memory store as a filter."
        ),
    )
    min_score_memory: float = Field(
        default=0.5,
        ge=0.0,
        le=1.0,
        description=(
            "Minimum relevance score for memory-store hits (range 0.0–1.0).  "
            "Hits from the memory store with a score strictly below this value "
            "are excluded.  Defaults to 0.5.  Set to 0.0 to disable filtering "
            "for memory-store hits."
        ),
    )


class UnifiedQueryResponse(BaseModel):
    """Normalized memory-only query results and degradation metadata.

    ``total`` counts normalized backend candidates before score filtering,
    whereas ``available_hits_by_corpus`` counts qualifying candidates before
    ``limit`` is applied. The only corpus reported is ``memory_store``.
    """

    hits: list[MemoryHit]
    total: int
    corpora_queried: list[str]
    available_hits_by_corpus: dict[str, int] = Field(default_factory=dict)
    degraded: bool = False
    degradation_reasons: list[str] = []


class CapabilitiesResponse(BaseModel):
    """Capabilities of ``/query``; unrelated ``/search`` and ``/retrieve`` differ."""

    memory_store: dict[str, Any] = Field(
        description=(
            "Memory-store query capabilities. No file-corpus capability is "
            "supported or advertised."
        )
    )


# ---------------------------------------------------------------------------
# Admin / CMS contract models  (Task 1 — locked contract)
# These are the additive admin request/response shapes for the internal CMS.
# Decay scores are NOT computed here; the backend exposes raw fields and the
# CMS computes display values using the client plugin's authoritative
# recency/decay formulas.
# ---------------------------------------------------------------------------

ScopeType = Literal["user", "agent", "run"]
"""Admin scope selector — one of ``user``, ``agent``, or ``run``."""

VisitReason = Literal["detail_open", "edit_save", "copy_source"]
"""Reason an admin visit was recorded."""

AdminMessageRole = Literal["user", "assistant"]
"""Admin message role — restricted to ``"user"`` or ``"assistant"`` per the locked CMS contract."""


class AdminMessage(BaseModel):
    """A single message in an admin create/update request.

    Role is restricted to ``"user"`` or ``"assistant"`` (not the full ``Message``
    model which accepts any string) so the CMS contract stays locked to the
    expected role set.
    """

    role: AdminMessageRole = Field(description="Message role (user or assistant).")
    content: str = Field(description="Message content.")


class CopiedFromInfo(BaseModel):
    """Provenance object attached to copy operations.

    Per the locked contract, ``copied_from`` is an object
    ``{ source_memory_id, source_scope, source_scope_id }`` — not a bare string
    — so the CMS can display full copy provenance without a secondary lookup.
    """

    source_memory_id: str = Field(
        description="Identifier of the memory from which the copy was made."
    )
    source_scope: ScopeType = Field(
        description="Scope type of the source memory."
    )
    source_scope_id: str = Field(
        description="Scope identifier of the source memory."
    )


class AdminPopularityInfo(BaseModel):
    """Persisted visit-aggregate fields for popularity display.

    Decay computation authority: these raw fields are consumed by the CMS;
    the backend does not compute a combined plugin score.

    Field ownership (Task 6):
    * ``total_visits`` — counter from the dedicated visit store
      (see :class:`services.visit_store.VisitStore`).  Lifetime count,
      monotonically increasing per call to ``POST /admin/memories/{id}/visits``.
    * ``visit_ratio`` — ``total_visits / max_total_visits`` capped at
      ``1.0``.  ``max_total_visits`` is the highest ``total_visits``
      across the entire visit store at response time (per-page max when
      the list endpoint is the source).  When no visits have been
      recorded anywhere, ``max_total`` is ``0`` and the ratio is
      reported as ``0.0``.

    Compare with :class:`AdminFreshnessInfo`, which carries the
    decay-input block; the two models are deliberately disjoint and the
    CMS reads each one independently.
    """

    total_visits: int = Field(
        default=0,
        ge=0,
        description="Total number of recorded visits for this memory.",
    )
    visit_ratio: float = Field(
        default=0.0,
        ge=0.0,
        le=1.0,
        description=(
            "Ratio of this memory's visits relative to the most-visited "
            "memory in the same scope (0.0–1.0).  Computed from raw visit "
            "telemetry, not a plugin score.  The denominator is the peak "
            "``total_visits`` across the visit store at response time; "
            "the numerator is the memory's own ``total_visits``.  When no "
            "visits have been recorded anywhere the ratio is ``0.0``."
        ),
    )


class AdminFreshnessInfo(BaseModel):
    """Raw decay-input fields for freshness display.

    The CMS uses these to compute recency/decay via plugin-authority formulas.

    Field ownership (Task 6):
    * ``last_visited_at`` — ISO 8601 timestamp of the most recent visit
      from the dedicated visit store.  ``None`` when the memory has
      never been visited.
    * ``never_visited`` — explicit boolean flag derived from the
      aggregate's ``total_visits == 0``.  This is the single source of
      truth for the CMS "cold" indicator: clients must NOT infer it
      from a null ``last_visited_at`` because future storage changes
      (e.g. epoch timestamps) could change that nullability.
    * ``created_at``, ``decay_half_life_days``, ``ttl_expires_at`` —
      decay inputs read from the memory's metadata.  ``None`` values
      are surfaced as-is so the CMS can fall back to its
      ``deriveHalfLifeDays(type)`` rule and the conditional
      ``ttl_expires_at`` 0.25 multiplier described in the plugin.

    ``recency_score``, ``effective_half_life_days`` and ``half_life_source``
    are computed by the retrieval service's decay formula so the worklist
    stale queue matches ``/retrieve``.  They are not combined with popularity.
    """

    last_visited_at: str | None = Field(
        default=None,
        description=(
            "ISO 8601 timestamp of the last recorded visit, or ``None`` "
            "if the memory has never been visited.  Pairs with "
            "``never_visited``; the CMS should read both fields rather "
            "than null-checking this one."
        ),
    )
    never_visited: bool = Field(
        default=True,
        description=(
            "``True`` when the memory has zero recorded visit events. "
            "Never-visited items remain cold in the UI regardless of "
            "creation time.  This flag is the canonical cold indicator; "
            "do not infer it client-side from a null ``last_visited_at``."
        ),
    )
    created_at: str | None = Field(
        default=None,
        description=(
            "ISO 8601 timestamp of when the memory was created.  Used by the "
            "CMS as the reference point for age-based decay computation."
        ),
    )
    decay_half_life_days: float | None = Field(
        default=None,
        gt=0,
        description=(
            "Explicit positive half-life in days from ``metadata``, as stored. "
            "``None`` when the metadata has no explicit half-life; use "
            "``effective_half_life_days`` for the value the server applies."
        ),
    )
    refreshed_at: str | None = Field(
        default=None,
        description=(
            "ISO 8601 timestamp of the last ``POST /admin/memories/{id}/refresh``, "
            "or ``None`` when never refreshed.  Recency counts from the later of "
            "``created_at`` and this value."
        ),
    )
    refresh_count: int = Field(
        default=0,
        ge=0,
        description="How many times the memory was refreshed; ``0`` when never.",
    )
    ttl_expires_at: str | None = Field(
        default=None,
        description=(
            "Optional ISO 8601 timestamp after which the memory is "
            "considered TTL-expired.  When present and in the past, the "
            "CMS multiplies recency by 0.25 per the plugin formula."
        ),
    )
    recency_score: float | None = Field(
        default=None,
        ge=0,
        le=1,
        description=(
            "Recency in 0..1 from the retrieval service's decay formula "
            "(``0.5 ** (age_days / half_life)``, quartered when the TTL has "
            "passed, 0.5 when no ``created_at`` is parseable).  Stale when "
            "below 0.05."
        ),
    )
    effective_half_life_days: float | None = Field(
        default=None,
        gt=0,
        description=(
            "Half-life in days the server applies: the explicit value, else "
            "the type default, else the fallback."
        ),
    )
    half_life_source: Literal["explicit", "type", "fallback"] | None = Field(
        default=None,
        description=(
            "Where ``effective_half_life_days`` came from: ``explicit`` "
            "(metadata), ``type`` (per-type default) or ``fallback``."
        ),
    )


class AdminAuditInfo(BaseModel):
    """Provenance metadata for admin-initiated write operations."""

    impersonated_by: str | None = Field(
        default=None,
        description=(
            "Who performed the admin action.  Always ``\"admin\"`` for "
            "admin-endpoint creates, updates, and copies."
        ),
    )
    copied_from: CopiedFromInfo | None = Field(
        default=None,
        description=(
            "Copy provenance object if this memory was created via the copy "
            "endpoint.  An object ``{ source_memory_id, source_scope, "
            "source_scope_id }``.  ``None`` for directly created memories."
        ),
    )


PinnedState = Literal[True, "pending"] | None
"""Pin state read from ``metadata.pinned``: approved, requested, or not pinned."""

ProjectNameSource = Literal["alias", "derived", "legacy", "unknown"]
"""How an admin project name was resolved (see ``services/project_names.py``)."""

AdminPinDecision = Literal["approve", "reject", "unpin"]
"""Admin decision applied by ``POST /admin/memories/{memory_id}/pin``."""

AdminMemorySort = Literal["created_desc", "created_asc", "recency_asc"]
"""Sort order accepted by ``GET /admin/memories?sort=``."""

AdminRecentWindow = Literal["24h", "7d"]
"""Creation window accepted by ``GET /admin/memories?recent=``."""


PROJECT_HASH_PATTERN = r"^[0-9a-f]{12}(?:[0-9a-f]{12})?$"
"""Path pattern for ``/admin/projects/{hash}``: 12-char legacy or 24-char hash."""


class AdminProjectRef(BaseModel):
    """Project a memory belongs to, with its readable name."""

    hash: str = Field(description="Segment after ':project:' in the scope id.")
    name: str = Field(description="Display name after alias/derived/legacy/unknown resolution.")
    source: ProjectNameSource = Field(description="Where the name came from.")


class AdminProjectEntry(AdminProjectRef):
    """One row of ``GET /admin/projects`` (and the reply to rename/reset)."""

    count: int = Field(ge=0, description="Memories under this project hash.")
    project_id: str | None = Field(
        default=None,
        description="Git project_id seen on this hash's memories; null when none is known.",
    )


class AdminProjectAliasRequest(BaseModel):
    """Request body for ``PUT /admin/projects/{hash}``."""

    name: Annotated[
        str,
        StringConstraints(strip_whitespace=True, min_length=1, max_length=80),
    ] = Field(description="Readable project name, 1-80 characters after trimming.")


class AdminMemoryListItem(BaseModel):
    """A single memory entry in the paginated admin list response."""

    memory_id: str = Field(description="Unique memory identifier.")
    scope: ScopeType = Field(description="Scope type under which this memory lives.")
    scope_id: str = Field(description="Scope identifier (e.g. user ID, agent ID).")
    content: str = Field(description="Text content of the memory.")
    metadata: dict[str, Any] | None = Field(
        default=None,
        description="Arbitrary metadata attached to the memory.",
    )
    pinned: PinnedState = Field(
        default=None,
        description="Pin state from metadata.pinned: true, 'pending', or null.",
    )
    popularity: AdminPopularityInfo = Field(
        description="Visit-based popularity raw fields.",
    )
    freshness: AdminFreshnessInfo = Field(
        description="Decay-input freshness raw fields.",
    )
    project: AdminProjectRef | None = Field(
        default=None,
        description="Project of the memory's scope id; null for non-project scopes.",
    )
    run_id: str | None = Field(
        default=None,
        description="Pi session id (top-level run_id) the memory was written in; null when absent.",
    )


class AdminMemoryListResponse(BaseModel):
    """Paginated response for ``GET /admin/memories``."""

    items: list[AdminMemoryListItem] = Field(
        description="List of memory entries for the current page.",
    )
    page: int = Field(ge=1, description="Current page number (1-indexed).")
    page_size: int = Field(ge=1, description="Number of items per page.")
    total_items: int = Field(ge=0, description="Total number of matching memories across all pages.")
    total_pages: int = Field(ge=0, description="Total number of pages.")
    pinned_total: int = Field(
        default=0,
        ge=0,
        description="Approved pins matching the filters across all pages.",
    )


class AdminMemoryCreateRequest(BaseModel):
    """Request body for ``POST /admin/memories``."""

    scope: ScopeType = Field(description="Scope type for the new memory.")
    scope_id: str = Field(description="Scope identifier for the new memory.")
    messages: list[AdminMessage] = Field(..., min_length=1, description="Messages to store in the new memory.")
    metadata: dict[str, Any] | None = Field(
        default=None, description="Optional metadata to attach."
    )


class AdminMemoryCreateResponse(BaseModel):
    """Response body for ``POST /admin/memories``."""

    memory_id: str = Field(description="Unique identifier of the created memory.")
    scope: ScopeType = Field(description="Scope type of the created memory.")
    scope_id: str = Field(description="Scope identifier of the created memory.")
    messages: list[AdminMessage] = Field(description="Stored messages.")
    metadata: dict[str, Any] | None = Field(
        default=None, description="Attached metadata (may include audit stamps)."
    )
    impersonated_by: str = Field(
        default="admin", description="Always ``\"admin\"`` for admin-endpoint creates."
    )


class AdminMemoryDetailResponse(BaseModel):
    """Full memory detail response for ``GET /admin/memories/{memory_id}``."""

    memory_id: str = Field(description="Unique memory identifier.")
    scope: ScopeType = Field(description="Scope type of the memory.")
    scope_id: str = Field(description="Scope identifier of the memory.")
    content: str = Field(description="Text content of the memory.")
    metadata: dict[str, Any] | None = Field(
        default=None, description="Arbitrary metadata attached to the memory."
    )
    pinned: PinnedState = Field(
        default=None,
        description="Pin state from metadata.pinned: true, 'pending', or null.",
    )
    popularity: AdminPopularityInfo = Field(
        description="Visit-based popularity raw fields.",
    )
    freshness: AdminFreshnessInfo = Field(
        description="Decay-input freshness raw fields.",
    )
    audit: AdminAuditInfo = Field(
        description="Audit/provenance metadata for admin actions.",
    )
    project: AdminProjectRef | None = Field(
        default=None,
        description="Project of the memory's scope id; null for non-project scopes.",
    )
    run_id: str | None = Field(
        default=None,
        description="Pi session id (top-level run_id) the memory was written in; null when absent.",
    )


class AdminMemoryUpdateRequest(BaseModel):
    """Request body for ``PUT /admin/memories/{memory_id}``."""

    messages: list[AdminMessage] = Field(..., min_length=1, description="Updated messages.")
    metadata: dict[str, Any] | None = Field(
        default=None, description="Replacement metadata (overwrites existing)."
    )


class AdminMemoryDeleteResponse(BaseModel):
    """Response body for ``DELETE /admin/memories/{memory_id}``."""

    memory_id: str = Field(description="Identifier of the deleted memory.")
    deleted: bool = Field(default=True, description="Confirmation flag; always ``true`` on success.")


class AdminMemoryCopyRequest(BaseModel):
    """Request body for ``POST /admin/memories/{memory_id}/copy``."""

    target_scope: ScopeType = Field(description="Target scope type for the copy.")
    target_scope_id: str = Field(description="Target scope identifier for the copy.")


class AdminMemoryCopyResponse(BaseModel):
    """Response body for ``POST /admin/memories/{memory_id}/copy``."""

    source_memory_id: str = Field(description="Identifier of the source memory that was copied.")
    target_memory_id: str = Field(description="Identifier of the newly created target memory.")
    target_scope: ScopeType = Field(description="Scope type of the new memory.")
    target_scope_id: str = Field(description="Scope identifier of the new memory.")
    copied_from: CopiedFromInfo = Field(
        description=(
            "Provenance object ``{ source_memory_id, source_scope, "
            "source_scope_id }`` identifying the source memory.  Corresponds "
            "to the ``copied_from`` field in the target's audit metadata."
        ),
    )
    impersonated_by: str = Field(
        default="admin", description="Always ``\"admin\"`` for admin-endpoint copies."
    )


class AdminMemoryPinRequest(BaseModel):
    """Request body for ``POST /admin/memories/{memory_id}/pin``."""

    decision: AdminPinDecision = Field(
        description="``approve`` pins the memory; ``reject`` and ``unpin`` clear the pin.",
    )


class AdminMemoryVisitRequest(BaseModel):
    """Request body for ``POST /admin/memories/{memory_id}/visits``."""

    reason: VisitReason = Field(description="Why the visit is being recorded.")


class AdminMemoryVisitResponse(BaseModel):
    """Response body for ``POST /admin/memories/{memory_id}/visits``.

    Predictability contract (Task 6):
    * After the first successful call, ``total_visits >= 1`` and
      ``last_visited_at`` is a non-null ISO 8601 string.  Repeated
      calls monotonically increase ``total_visits`` and refresh
      ``last_visited_at`` to the max of the previous value and the
      new event.
    * This response carries visit-telemetry fields only; the
      freshness-decay inputs (``created_at``, ``decay_half_life_days``,
      ``ttl_expires_at``) live in :class:`AdminFreshnessInfo` on the
      list/detail endpoints.  The CMS reads each shape from the
      appropriate endpoint rather than this one.
    """

    memory_id: str = Field(description="Identifier of the visited memory.")
    total_visits: int = Field(ge=0, description="Updated total visit count.")
    last_visited_at: str | None = Field(
        description="ISO 8601 timestamp of the recorded visit.  ``None`` "
        "would indicate a backend bug — the write flow always sets a "
        "timestamp on the event row."
    )
    reason: VisitReason = Field(description="The reason provided in the request.")


# ---------------------------------------------------------------------------
# Admin scope models
# ---------------------------------------------------------------------------


class AdminScopesResponse(BaseModel):
    """Response body for ``GET /admin/scopes``.

    Returns distinct identifiers observed across all stored memories
    for each scope type.  ``projects`` is populated from memory metadata
    (``project`` / ``project_id`` keys) when available.
    """

    users: list[str] = Field(
        default_factory=list,
        description="Distinct user identifiers observed in stored memories.",
    )
    agents: list[str] = Field(
        default_factory=list,
        description="Distinct agent identifiers observed in stored memories.",
    )
    runs: list[str] = Field(
        default_factory=list,
        description="Distinct run identifiers observed in stored memories.",
    )
    projects: list[str] = Field(
        default_factory=list,
        description="Distinct project identifiers observed in memory metadata.",
    )
