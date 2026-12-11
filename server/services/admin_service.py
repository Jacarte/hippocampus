"""Admin CMS service scaffold for cross-user memory management.

:class:`AdminService` centralizes the audit-stamping and orchestration rules
the v1 internal CMS relies on so that route handlers (Task 3) can stay thin.

The service is the **single** place that:

* Stamps ``impersonated_by=admin`` on every CMS-initiated write.
* Attaches ``copied_from={ source_memory_id, source_scope, source_scope_id }``
  provenance on copy operations.
* Persists visit telemetry through :class:`VisitStore`, keeping the
  counters independent of mem0 metadata.

The service is **narrow** by design — Task 5/6 will fill in the concrete
list/detail/create/update/delete/copy/visit flows.  The methods exposed
here are thin placeholders that already enforce the audit-stamping rules and
delegated persistence, so Task 3 can wire routes and Task 5/6/9 can replace
the placeholders without changing the seam.

Visit telemetry persistence lives in :class:`~services.visit_store.VisitStore`
and is injected so tests can point the service at an in-memory SQLite
database (``":memory:"``) without touching the real ``MEM0_VISIT_DB_PATH``.
"""
from __future__ import annotations

import hashlib
import logging
import os
import re
import time
from collections import Counter
from collections.abc import Callable
from copy import deepcopy
from dataclasses import dataclass
from datetime import date, datetime, timezone
from typing import Any, Literal

from api_models import (
    AdminAuditInfo,
    AdminFreshnessInfo,
    AdminPinDecision,
    AdminScopesResponse,
    AdminMemoryCopyRequest,
    AdminMemoryCreateRequest,
    AdminMemorySort,
    AdminMemoryUpdateRequest,
    AdminPopularityInfo,
    AdminRecentWindow,
    CopiedFromInfo,
    ScopeType,
    VisitReason,
)

from .anchor_service import AnchorService
from .project_names import (
    PostgresProjectAliasStore,
    ProjectAliasStore,
    ProjectDirectory,
    build_project_directory,
    project_hash_from_scope_id,
)
from .pinned_memory import (
    PINNED_METADATA_KEY,
    PINNED_PENDING,
    pinned_state,
    preserve_pinned,
    strip_pinned,
)
from .retrieval_service import HeuristicReranker
from .tracing import trace_backend_operation
from .visit_store import VisitAggregates, VisitStore

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Audit constants
# ---------------------------------------------------------------------------

#: Literal value used to stamp ``impersonated_by`` on every admin write.
ADMIN_IMPERSONATOR: str = "admin"

#: Metadata key for the copy-provenance object on the *target* memory.
_COPIED_FROM_METADATA_KEY: str = "copied_from"

#: Metadata key for the impersonation stamp.
_IMPERSONATED_BY_METADATA_KEY: str = "impersonated_by"

#: Metadata key for the explicit half-life that the server applies to decay.
_DECAY_HALF_LIFE_METADATA_KEY: str = "decay_half_life_days"

#: Half-life written by ``POST /admin/memories/{id}/keep``: effectively no decay.
_KEEP_HALF_LIFE_DAYS: float = 3650.0

#: Metadata keys written by ``POST /admin/memories/{id}/refresh``.
_REFRESHED_AT_METADATA_KEY: str = "refreshed_at"
_REFRESH_COUNT_METADATA_KEY: str = "refresh_count"

#: Recency below this value is "stale" in the worklist (same cut-off the CMS shows).
STALE_RECENCY_THRESHOLD: float = 0.05

#: Worklist "recent" windows, measured from the displayed ``created_at``.
_RECENT_WINDOW_SECONDS: dict[str, float] = {
    "recent_24h": 24 * 3600.0,
    "recent_7d": 7 * 24 * 3600.0,
}

#: Length of one UTC day, the upper bound of a date-valued ``created_to``.
_SECONDS_PER_DAY: float = 24 * 3600.0

#: Shape of a date-only ``created_from`` / ``created_to`` value (``2026-12-01``).
_CREATED_DATE_PATTERN: re.Pattern[str] = re.compile(r"\d{4}-\d{2}-\d{2}")

#: How long a project directory read for a detail response is reused.
_PROJECT_DIRECTORY_TTL_SECONDS: float = 30.0

#: Scorer that supplies the retrieval service's recency and half-life
#: formulas. Only its pure methods are used, so the decay math is not copied.
_RECENCY_SCORER: HeuristicReranker = HeuristicReranker()


class _ProjectDirectoryCache:
    """Hold one project directory for a short TTL, with write invalidation.

    ``invalidate`` bumps a generation counter, so a load that started before
    a write cannot store its older directory after the invalidation.
    """

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._generation = 0
        self._entry: tuple[float, ProjectDirectory] | None = None

    @property
    def generation(self) -> int:
        return self._generation

    def get(self) -> ProjectDirectory | None:
        if self._entry is None:
            return None
        stored_at, directory = self._entry
        if self._clock() - stored_at >= _PROJECT_DIRECTORY_TTL_SECONDS:
            self._entry = None
            return None
        return directory

    def put(self, directory: ProjectDirectory, generation: int) -> None:
        if generation == self._generation:
            self._entry = (self._clock(), directory)

    def invalidate(self) -> None:
        self._generation += 1
        self._entry = None


class AdminMemoryNotFoundError(ValueError):
    """Raised when a memory addressed by id does not exist.

    Routes that need a 404 use this subclass; other admin paths keep raising
    plain ``ValueError`` and map to 400.
    """


class AdminProjectAliasNotFoundError(AdminMemoryNotFoundError):
    """Raised when ``DELETE /admin/projects/{hash}`` has no alias to remove."""


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _scope_param_name(scope: ScopeType) -> str:
    """Return the mem0 keyword-argument name for the given admin scope.

    Args:
        scope: One of ``"user"``, ``"agent"``, ``"run"``.

    Returns:
        The matching mem0 keyword (``"user_id"``, ``"agent_id"``, ``"run_id"``).

    Raises:
        ValueError: If *scope* is not a known admin scope literal.
    """
    if scope == "user":
        return "user_id"
    if scope == "agent":
        return "agent_id"
    if scope == "run":
        return "run_id"
    raise ValueError(f"unsupported scope: {scope!r}")


# ---------------------------------------------------------------------------
# mem0 2.0.0 response-shape adapters
# ---------------------------------------------------------------------------
#
# mem0 2.0.0 tightened the wire shape of several admin-facing methods:
#
# * ``get_all()`` now requires a ``filters`` dict (not top-level entity
#   keyword args) and returns ``{"results": [...]}`` instead of a bare list.
# * ``add()`` returns ``{"results": [...]}`` (a list of ``MemoryItem`` dicts)
#   instead of a single flat record dict.
# * ``update()`` returns ``{"message": "Memory updated successfully!"}`` and
#   no longer echoes the updated record; the caller must re-fetch via
#   ``get(memory_id)`` to read the post-update state.
#
# The helpers below centralise the *only* places that need to know about
# these shape changes so the rest of the service can keep operating on the
# pre-2.0.0 shapes it was written for.  Each helper accepts the union of
# return shapes seen across the mem0 1.x → 2.x boundary, so the existing
# ``_FakeMemory`` test doubles (which still emit the older flat shapes)
# remain valid.


def _unwrap_results(result: Any) -> list[Any]:
    """Normalise a mem0 ``get_all`` / list-style return into a flat list.

    mem0 2.0.0 wraps the result list in a ``{"results": [...]}`` dict (and
    historically some backends used ``{"data": [...]}``); older versions and
    several test doubles return the list directly.  This helper is the
    single place that knows about the wrapping so the rest of the service
    can iterate over a plain list.

    Args:
        result: The raw value returned by a mem0 list-style call.  May be
            ``None``, a list, a dict with a ``"results"`` or ``"data"`` key
            whose value is a list, or any other shape (returned as an empty
            list).

    Returns:
        The inner list, or an empty list when the input is missing or has
        an unrecognised shape.  Never raises — the caller is expected to
        treat an empty list as "no records available".
    """
    if result is None:
        return []
    if isinstance(result, list):
        return result
    if isinstance(result, dict):
        inner = result.get("results")
        if isinstance(inner, list):
            return inner
        inner = result.get("data")
        if isinstance(inner, list):
            return inner
    return []


def _extract_memory_id_from_add_result(result: Any) -> str:
    """Extract a memory id from a mem0 ``add()`` response.

    mem0 2.0.0 returns ``{"results": [<memory item>, ...]}`` where each
    item carries ``"id"`` and ``"memory"`` keys.  Older versions returned
    the memory item directly.  This helper accepts both shapes (and
    nested variants) and returns the first non-empty id it finds.

    Args:
        result: The raw value returned by a mem0 ``add()`` call.

    Returns:
        The extracted id string, or an empty string when no id could be
        found.  Never raises.
    """
    if result is None:
        return ""
    if isinstance(result, dict):
        # 2.0.0: {"results": [<item>]}
        nested = result.get("results")
        if isinstance(nested, list) and nested:
            first = nested[0]
            if isinstance(first, dict):
                for key in ("id", "memory_id"):
                    value = first.get(key)
                    if isinstance(value, str) and value:
                        return value
        # Some backends wrap as {"memory": {...}}
        inner = result.get("memory")
        if isinstance(inner, dict):
            for key in ("id", "memory_id"):
                value = inner.get(key)
                if isinstance(value, str) and value:
                    return value
        # Flat record (older mem0, test doubles).
        for key in ("id", "memory_id"):
            value = result.get(key)
            if isinstance(value, str) and value:
                return value
    if isinstance(result, str):
        return result
    return ""


def _normalize_update_response(
    updated: Any,
    memory_id: str,
    memory_instance: Any,
) -> dict[str, Any]:
    """Normalise a mem0 ``update()`` response into a usable record dict.

    mem0 2.0.0 returns ``{"message": "Memory updated successfully!"}``
    instead of echoing the updated record.  Older versions (and the
    in-test ``_FakeMemory.update``) returned a full record dict with
    ``"messages"`` and ``"metadata"`` fields.  Centralising the
    "either the response is a usable record or fall back to get()"
    branch here means :meth:`AdminService.update_memory` only needs to
    call the helper and trust its return value.

    Args:
        updated: The raw value returned by a mem0 ``update()`` call.
        memory_id: Identifier of the memory being updated.  Used to
            fall back to ``memory_instance.get(memory_id)`` when *updated*
            is not a usable record dict.
        memory_instance: The mem0 memory instance.  Only invoked when a
            re-fetch is required.

    Returns:
        A normalized record dict carrying at minimum ``"id"``.  Raises
        :class:`ValueError` when the memory cannot be located after the
        update — i.e. the write succeeded but the post-state is
        unreadable, which the route layer surfaces as ``400``.
    """
    if isinstance(updated, dict) and "messages" in updated:
        # Pre-2.0.0 / test-double shape: the response is the full record.
        return updated
    # mem0 2.0.0 (and any future "ack-only" shape): re-fetch.
    fetched = memory_instance.get(memory_id)
    if fetched is None:
        raise ValueError(f"memory {memory_id!r} not found after update")
    if not isinstance(fetched, dict):
        raise ValueError(
            f"memory {memory_id!r} returned an unexpected post-update shape"
        )
    return fetched


def _build_get_all_filters(scope: str, scope_id: str | None) -> dict[str, Any]:
    """Build a mem0 2.0.0 ``filters`` dict from an admin scope pair.

    mem0 2.0.0 rejects top-level entity keyword arguments and requires a
    ``filters`` dict that includes at least one of ``user_id``,
    ``agent_id``, or ``run_id``.  This helper is the single place that
    maps the admin ``(scope, scope_id)`` pair onto that dict so the rest
    of the service can stay agnostic of the mem0 2.0.0 contract change.

    Args:
        scope: One of ``"user"``, ``"agent"``, ``"run"``.
        scope_id: The scope identifier (e.g. user id).

    Returns:
        A ``filters`` dict ready to pass to ``memory_instance.get_all``.
    """
    if scope not in ("user", "agent", "run"):
        raise ValueError(f"unsupported scope: {scope!r}")
    key = f"{scope}_id"
    return {key: scope_id}


# ---------------------------------------------------------------------------
# AdminService
# ---------------------------------------------------------------------------


def _has_recorded_visit(
    aggregates_by_id: dict[str, VisitAggregates], memory_id: str
) -> bool:
    """Return ``True`` when *memory_id* has at least one recorded visit.

    Ids missing from *aggregates_by_id* (including the empty id of a record
    without one) have no visits.
    """
    aggregate = aggregates_by_id.get(memory_id)
    return aggregate is not None and not aggregate.never_visited


class AdminService:
    """Orchestrate admin CMS memory flows and centralize audit stamping.

    Args:
        visit_store: Backing :class:`VisitStore` for visit telemetry.  When
            omitted, a default store is created from ``MEM0_VISIT_DB_PATH``
            (see :func:`services.runtime.get_admin_runtime_options`).
        anchor_service: Optional :class:`AnchorService` used to normalize
            memory metadata in the same way as the public
            :class:`~services.memory_service.MemoryService`.  When omitted,
            a default :class:`AnchorService` is instantiated.
        project_alias_store: Backing store for CMS project names.  When
            omitted, the ``mem0_project_aliases`` PostgreSQL table is used.
    """

    def __init__(
        self,
        *,
        visit_store: VisitStore | None = None,
        anchor_service: AnchorService | None = None,
        project_alias_store: ProjectAliasStore | None = None,
    ) -> None:
        self._visit_store = visit_store or VisitStore()
        self._anchor_service = anchor_service or AnchorService()
        self._project_alias_store = project_alias_store or PostgresProjectAliasStore()
        self._project_directory_cache = _ProjectDirectoryCache()

    # -- introspection ----------------------------------------------------

    @property
    def visit_store(self) -> VisitStore:
        """Return the backing :class:`VisitStore` (used by tests)."""
        return self._visit_store

    def health(self) -> dict[str, Any]:
        """Return a small ``/admin/health`` payload describing readiness.

        Returns:
            A dict with ``status`` (``"ok"``), ``service`` (``"admin-cms"``),
            and ``visit_db_path`` (the SQLite path this service is bound to).
        """
        return {
            "status": "ok",
            "service": "admin-cms",
            "visit_db_path": self._visit_store.path,
        }

    # -- scopes introspection --------------------------------------------

    def list_scopes(self, memory_instance: Any) -> AdminScopesResponse:
        """Extract distinct scope identifiers from all stored memories.

        mem0's ``get_all()`` requires at least one identifier, so the
        method tries multiple fallback strategies in order:

        1. ``get_all()`` with no arguments
        2. ``get_all(filters={})`` with an empty filter dict
        3. ``get_all(limit=100000)`` with a large limit
        4. Direct PostgreSQL query on the pgvector table (reads
           ``payload->>'user_id'`` / ``agent_id`` / ``run_id`` from the
           ``POSTGRES_COLLECTION`` table)
        5. Graceful return of empty lists when all strategies fail

        For each successful call the method scans every record for
        top-level ``user_id``, ``agent_id``, ``run_id`` and metadata
        ``project`` / ``project_id`` keys, collecting distinct values.

        Returns:
            An :class:`AdminScopesResponse` with distinct ``users``,
            ``agents``, ``runs``, and ``projects`` lists.
        """
        strategies = [
            ("no_args", lambda: memory_instance.get_all()),
            ("empty_filters", lambda: memory_instance.get_all(filters={})),
            ("large_limit", lambda: memory_instance.get_all(limit=100000)),
        ]

        records: list[dict[str, Any]] = []
        for strategy_name, strategy_fn in strategies:
            try:
                result = strategy_fn()
            except Exception as exc:
                logger.debug(
                    "list_scopes: strategy %r failed: %s", strategy_name, exc
                )
                continue
            unwrapped = _unwrap_results(result)
            if unwrapped:
                records = [r for r in unwrapped if isinstance(r, dict)]
                logger.debug(
                    "list_scopes: strategy %r returned %d records",
                    strategy_name,
                    len(records),
                )
                break
        else:
            # 4th strategy: direct PostgreSQL query — final fallback when
            # the mem0 API refuses to return all records without a scope
            # identifier.
            try:
                rows = self._postgres_fallback_query(
                    "SELECT DISTINCT "
                    "payload->>'user_id' AS user_id, "
                    "payload->>'agent_id' AS agent_id, "
                    "payload->>'run_id' AS run_id "
                    "FROM {table} "
                    "WHERE payload->>'user_id' IS NOT NULL "
                    "OR payload->>'agent_id' IS NOT NULL "
                    "OR payload->>'run_id' IS NOT NULL"
                )
                seen: set[tuple[str | None, str | None, str | None]]
                seen = set()
                for user_id, agent_id, run_id in rows:
                    key = (user_id, agent_id, run_id)
                    if key in seen:
                        continue
                    seen.add(key)
                    record: dict[str, Any] = {}
                    if user_id:
                        record["user_id"] = user_id
                    if agent_id:
                        record["agent_id"] = agent_id
                    if run_id:
                        record["run_id"] = run_id
                    records.append(record)
                logger.debug(
                    "list_scopes: postgres fallback returned %d records",
                    len(records),
                )
            except Exception as exc:
                logger.warning(
                    "list_scopes: postgres fallback failed: %s", exc
                )

            if not records:
                logger.warning(
                    "list_scopes: all strategies exhausted — returning empty scopes"
                )

        users: set[str] = set()
        agents: set[str] = set()
        runs: set[str] = set()
        projects: set[str] = set()

        for record in records:
            if not isinstance(record, dict):
                continue
            uid = record.get("user_id")
            if isinstance(uid, str) and uid:
                users.add(uid)
            aid = record.get("agent_id")
            if isinstance(aid, str) and aid:
                agents.add(aid)
            rid = record.get("run_id")
            if isinstance(rid, str) and rid:
                runs.add(rid)
            # Also check metadata for project identifiers
            metadata = record.get("metadata")
            if isinstance(metadata, dict):
                for meta_key in ("project", "project_id"):
                    meta_val = metadata.get(meta_key)
                    if isinstance(meta_val, str) and meta_val:
                        projects.add(meta_val)

        return AdminScopesResponse(
            users=sorted(users),
            agents=sorted(agents),
            runs=sorted(runs),
            projects=sorted(projects),
        )

    # -- write paths (these own audit stamping) ---------------------------

    def create_memory(
        self,
        memory_instance: Any,
        payload: AdminMemoryCreateRequest,
    ) -> dict[str, Any]:
        """Create a memory and stamp ``impersonated_by=admin`` on its metadata.

        Args:
            memory_instance: The mem0 memory instance to write to.
            payload: Validated :class:`AdminMemoryCreateRequest`.

        Returns:
            A dict shaped like :class:`AdminMemoryCreateResponse` with the
            stored fields plus ``impersonated_by="admin"``.

        Raises:
            ValueError: When ``scope``/``scope_id`` are missing or the
                underlying memory instance rejects the write.
        """
        scope = payload.scope
        scope_id = payload.scope_id
        if not scope or not scope_id:
            raise ValueError("scope and scope_id are required for admin create")
        scope_param = _scope_param_name(scope)
        # A new memory cannot be pinned directly; pins go through set_memory_pin.
        prepared_metadata = self._stamp_write_metadata(strip_pinned(payload.metadata))
        trace_backend_operation(
            "admin.create_memory",
            scope=scope,
            message_count=len(payload.messages),
            impersonator=ADMIN_IMPERSONATOR,
        )
        result = memory_instance.add(
            messages=[message.model_dump() for message in payload.messages],
            metadata=prepared_metadata,
            **{scope_param: scope_id},
        )
        self._project_directory_cache.invalidate()
        memory_id = _extract_memory_id_from_add_result(result)
        if not memory_id:
            memory_id = self._extract_memory_id(result)
        return {
            "memory_id": memory_id,
            "scope": scope,
            "scope_id": scope_id,
            "messages": list(payload.messages),
            "metadata": prepared_metadata,
            "impersonated_by": ADMIN_IMPERSONATOR,
        }

    def update_memory(
        self,
        memory_instance: Any,
        memory_id: str,
        payload: AdminMemoryUpdateRequest,
    ) -> dict[str, Any]:
        """Update a memory and re-stamp ``impersonated_by=admin`` on metadata.

        The audit stamp is re-applied so the latest editor is always visible,
        and any prior ``copied_from`` provenance is preserved when the new
        metadata does not include an explicit override.

        Args:
            memory_instance: The mem0 memory instance to write to.
            memory_id: Identifier of the memory to update.
            payload: Validated :class:`AdminMemoryUpdateRequest`.

        Returns:
            A dict shaped like :class:`AdminMemoryDetailResponse` with the
            updated content, metadata, popularity/freshness aggregates, and
            the audit block.

        Raises:
            ValueError: When the memory does not exist.
        """
        existing = memory_instance.get(memory_id)
        if existing is None:
            raise ValueError(f"memory {memory_id!r} not found")
        existing_metadata = self._safe_metadata(existing)
        carried_copied_from = self._extract_copied_from(existing_metadata)
        text = payload.messages[0].content if payload.messages else ""
        prepared_metadata = preserve_pinned(
            self._stamp_write_metadata(
                payload.metadata, copied_from=carried_copied_from
            ),
            existing_metadata,
        )
        if (
            pinned_state(existing_metadata) is True
            and text != self._extract_content(existing)
        ):
            # An approved pin whose text changes must be re-approved.
            prepared_metadata[PINNED_METADATA_KEY] = PINNED_PENDING
        trace_backend_operation(
            "admin.update_memory",
            memory_id=memory_id,
            has_messages=bool(payload.messages),
            impersonator=ADMIN_IMPERSONATOR,
        )
        # mem0 2.0.0 update() takes data as a plain string (text content),
        # not a dict.  Metadata is passed as a separate keyword argument.
        updated = memory_instance.update(
            memory_id=memory_id,
            data=text,
            metadata=prepared_metadata,
        )
        self._project_directory_cache.invalidate()

        # mem0's update() return shape varies across versions and backends;
        # see :func:`_normalize_update_response` for the full compatibility
        # matrix.  The helper centralises the "either return a usable
        # record or fall back to get(memory_id)" branch.
        normalized = _normalize_update_response(
            updated, memory_id, memory_instance
        )

        try:
            record = self._anchor_service.normalize_record(normalized)
            project_directory = self._cached_project_directory(memory_instance)
            return self._assemble_detail_item(record, project_directory)
        except AttributeError as exc:
            logger = logging.getLogger(__name__)
            logger.error(
                "AttributeError during update detail assembly for memory %s: %s",
                memory_id, exc, exc_info=True
            )
            raise
        except Exception as exc:
            raise ValueError(
                f"failed to assemble detail for memory {memory_id!r} "
                f"after update: {exc}"
            ) from exc

    def set_memory_pin(
        self,
        memory_instance: Any,
        memory_id: str,
        decision: AdminPinDecision,
    ) -> dict[str, Any]:
        """Apply an admin pin decision and return the refreshed detail.

        ``approve`` stores ``metadata.pinned = true`` from any state. ``reject``
        and ``unpin`` store ``pinned = None``: mem0 update merges metadata, so
        an absent key would keep the old value. Only this method may store
        ``true``.

        Args:
            memory_instance: The mem0 memory instance to write to.
            memory_id: Identifier of the memory to pin, reject or unpin.
            decision: ``"approve"``, ``"reject"`` or ``"unpin"``.

        Returns:
            A dict shaped like :class:`AdminMemoryDetailResponse`.

        Raises:
            AdminMemoryNotFoundError: When the memory does not exist.
        """
        existing = memory_instance.get(memory_id)
        if existing is None:
            raise AdminMemoryNotFoundError(f"memory {memory_id!r} not found")
        pinned_value = True if decision == "approve" else None
        trace_backend_operation(
            "admin.set_memory_pin",
            memory_id=memory_id,
            decision=decision,
            impersonator=ADMIN_IMPERSONATOR,
        )
        memory_instance.update(
            memory_id=memory_id,
            data=self._extract_content(existing),
            metadata=self._stamp_write_metadata({PINNED_METADATA_KEY: pinned_value}),
        )
        self._project_directory_cache.invalidate()
        return self.get_memory(memory_instance, memory_id)

    def delete_memory(
        self, memory_instance: Any, memory_id: str
    ) -> dict[str, Any]:
        """Delete a memory by id.

        Args:
            memory_instance: The mem0 memory instance to write to.
            memory_id: Identifier of the memory to delete.

        Returns:
            A dict shaped like :class:`AdminMemoryDeleteResponse` with
            ``memory_id`` and ``deleted=True``.

        Raises:
            ValueError: When the memory does not exist.
        """
        existing = memory_instance.get(memory_id)
        if existing is None:
            raise ValueError(f"memory {memory_id!r} not found")
        trace_backend_operation("admin.delete_memory", memory_id=memory_id)
        memory_instance.delete(memory_id=memory_id)
        self._project_directory_cache.invalidate()
        return {"memory_id": memory_id, "deleted": True}

    def delete_empty_memories(self, memory_instance: Any) -> dict[str, Any]:
        trace_backend_operation("admin.delete_empty_memories")
        try:
            raw_records = memory_instance.get_all()
        except Exception:
            raw_records = []

        # Unwrap dict-wrapped response BEFORE checking emptiness so the
        # ``mem0 2.0.0`` ``{"results": [...]}`` shape is treated as a list.
        raw_records = _unwrap_results(raw_records) if isinstance(raw_records, dict) else raw_records
        if not raw_records:
            try:
                raw_records = self._load_postgres_fallback_records()
            except Exception:
                raw_records = []
        raw_records = _unwrap_results(raw_records) if isinstance(raw_records, dict) else raw_records

        records = self._anchor_service.normalize_payload(raw_records) or []
        if not isinstance(records, list):
            records = list(records) if records else []

        deleted_count = 0
        for record in records:
            if self._extract_content(record).strip() != "":
                continue
            memory_id = self._extract_memory_id(record)
            if not memory_id:
                continue
            try:
                memory_instance.delete(memory_id=memory_id)
            except Exception:
                logger.warning("Failed to delete empty memory %s", memory_id, exc_info=True)
                continue
            deleted_count += 1
        self._project_directory_cache.invalidate()

        return {
            "deleted_count": deleted_count,
            "message": f"Deleted {deleted_count} empty memories",
        }

    def copy_memory(
        self,
        memory_instance: Any,
        source_memory_id: str,
        payload: AdminMemoryCopyRequest,
    ) -> dict[str, Any]:
        """Copy a memory into a new scope and stamp copy provenance.

        Read-source → create-target semantics per the locked CMS contract:
        the source memory is **not** mutated, deleted, or rebound.  A new
        memory is created in the target scope with the source's messages
        and a deep-copied metadata dict.  The new memory is stamped with
        both ``impersonated_by=admin`` and a
        ``copied_from={ source_memory_id, source_scope, source_scope_id }``
        provenance object built from the source's inferred scope.

        Compare with :meth:`create_memory` (no source) and
        :meth:`update_memory` (mutates an existing record) — copy is the
        only flow that introduces a new memory under a different scope
        while preserving the source.

        Args:
            memory_instance: The mem0 memory instance to write to.
            source_memory_id: Identifier of the memory being copied.
            payload: Validated :class:`AdminMemoryCopyRequest` carrying
                ``target_scope`` and ``target_scope_id``.

        Returns:
            A dict shaped like :class:`AdminMemoryCopyResponse` with the
            new target id, the provenance object, and the impersonation
            stamp.

        Raises:
            ValueError: When the source memory does not exist, the target
                scope is missing, or the underlying memory instance rejects
                the write.  The source memory is guaranteed to be
                unchanged in all of these failure paths (the new write is
                only attempted after the source has been read).
        """
        source_record = memory_instance.get(source_memory_id)
        if source_record is None:
            raise ValueError(f"memory {source_memory_id!r} not found")
        source_metadata = self._safe_metadata(source_record)
        source_scope, source_scope_id = self._extract_scope_from_record(
            source_record
        )
        if not source_scope_id:
            source_scope, source_scope_id = self._infer_source_scope(
                source_metadata
            )
        copied_from = CopiedFromInfo(
            source_memory_id=source_memory_id,
            source_scope=source_scope,
            source_scope_id=source_scope_id,
        )

        target_scope = payload.target_scope
        target_scope_id = payload.target_scope_id
        if not target_scope or not target_scope_id:
            raise ValueError("target_scope and target_scope_id are required")

        target_param = _scope_param_name(target_scope)
        target_metadata = self._stamp_write_metadata(
            strip_pinned(source_metadata), copied_from=copied_from
        )
        messages = self._extract_source_messages(source_record)
        trace_backend_operation(
            "admin.copy_memory",
            source_memory_id=source_memory_id,
            target_scope=target_scope,
            impersonator=ADMIN_IMPERSONATOR,
        )
        result = memory_instance.add(
            messages=messages,
            metadata=target_metadata,
            **{target_param: target_scope_id},
        )
        self._project_directory_cache.invalidate()
        target_memory_id = _extract_memory_id_from_add_result(result)
        if not target_memory_id:
            normalized_result = (
                self._anchor_service.normalize_record(result)
                if isinstance(result, dict)
                else result
            )
            target_memory_id = self._extract_memory_id(normalized_result)
        return {
            "source_memory_id": source_memory_id,
            "target_memory_id": target_memory_id,
            "target_scope": target_scope,
            "target_scope_id": target_scope_id,
            "copied_from": copied_from,
            "impersonated_by": ADMIN_IMPERSONATOR,
        }

    # -- read paths (placeholders filled by Task 5) -----------------------

    def list_memories(
        self,
        memory_instance: Any,
        *,
        scope: ScopeType | None = None,
        scope_id: str | None = None,
        page: int,
        page_size: int,
        query: str | None = None,
        type: str | None = None,
        project: str | None = None,
        pinned: Literal["true", "pending"] | None = None,
        type_missing: bool = False,
        stale: bool = False,
        duplicate: bool = False,
        recent: AdminRecentWindow | None = None,
        sort: AdminMemorySort | None = None,
        created_window: AdminCreatedWindow | None = None,
        pinned_first: bool = False,
        visited: Literal["visited", "never"] | None = None,
        run_id: str | None = None,
    ) -> dict[str, Any]:
        """List memories with normalized aggregates.

        When both ``scope`` and ``scope_id`` are provided the listing is
        scoped to that particular user/agent/run.  When either is omitted
        the method returns **all** memories across all scopes, with each
        item carrying its own ``scope``/``scope_id`` inferred from the
        stored record's top-level fields.

        The returned records are passed through :class:`AnchorService` for
        metadata normalization so the CMS always sees a stable, anchor-aware
        shape.  Per-memory popularity and freshness are computed from the
        dedicated visit store and attached as Pydantic models.

        When *query* is provided the listing is filtered to memories whose
        extracted ``content`` contains the query as a case-insensitive
        substring (whitespace-trimmed).  An empty/whitespace-only query
        is treated as no filter.  The filter is applied **before** paging
        so ``total_items`` / ``total_pages`` reflect the filtered count.

        When *type* or *project* is provided the listing is further filtered
        by exact case-insensitive metadata matches. ``type`` matches
        ``metadata.type`` (or ``metadata.memory_type`` when ``type`` is
        absent); ``project`` matches either ``metadata.project`` or
        ``metadata.project_id``. Empty/whitespace-only values are treated as
        no filter. These metadata filters are also applied **before** paging.

        Worklist filters, also applied **before** paging:

        * ``type_missing`` keeps rows whose ``metadata.type`` (else
          ``memory_type``) is absent, blank, or not a string.
        * ``stale`` keeps rows whose recency is below
          :data:`STALE_RECENCY_THRESHOLD`, using the retrieval decay formula.
        * ``duplicate`` keeps rows whose normalized content hash occurs more
          than once among the records loaded for this request.  For an
          unscoped listing that is the whole corpus.
        * ``recent`` keeps rows whose displayed ``created_at`` is within the
          last ``24h`` or ``7d``; the same windows as the summary's
          ``recent_24h`` / ``recent_7d``.
        * ``sort`` orders the rows: ``created_desc`` / ``created_asc`` by the
          displayed ``created_at`` (undated rows last), ``recency_asc`` by
          recency, most stale first.  ``None`` keeps the store order.
        * ``created_window`` keeps rows whose displayed ``created_at`` lies in
          the window; rows without a parseable ``created_at`` are excluded.
          It narrows the corpus before duplicate groups are counted.
        * ``pinned_first`` orders the rows before paging by pin rank: approved
          pins first, then pending pins, then the rest.  Within each rank the
          ``sort`` applies; when ``sort`` is ``None`` the rank is ordered
          newest created first (``created_desc``).  Filters are unchanged.
        * ``visited`` keeps rows with at least one recorded visit
          (``"visited"``) or none (``"never"``).  Visit aggregates are read
          for the filtered candidates in one batched call, not per row.
        * ``pinned_total`` counts the approved pins among the rows that match
          every filter (the ``pinned`` filter included), across all pages.

        Args:
            memory_instance: The mem0 memory instance to read from.
            scope: ``"user"`` / ``"agent"`` / ``"run"``.  When omitted
                all scopes are returned.
            scope_id: Identifier within the chosen scope.  When omitted
                all scopes are returned.
            page: 1-indexed page number; must be ``>= 1``.
            page_size: Items per page; must be ``>= 1``.
            query: Optional case-insensitive substring filter applied to
                the extracted memory content; ``None`` or whitespace-only
                means no filter.
            type: Optional case-insensitive exact filter on
                ``metadata.type``; ``None`` or whitespace-only means no
                filter.
            project: Optional case-insensitive exact filter on
                ``metadata.project`` or ``metadata.project_id``; ``None`` or
                whitespace-only means no filter.
            pinned: ``"true"`` keeps approved pins, ``"pending"`` keeps
                requested pins; ``None`` means no filter.
            type_missing: ``True`` keeps rows without a usable ``type``.
            stale: ``True`` keeps rows with recency below the threshold.
            duplicate: ``True`` keeps rows in a duplicate-content group.
            recent: ``"24h"`` or ``"7d"`` keeps rows created inside that
                window; ``None`` means no filter.
            sort: Sort order (see above); ``None`` keeps the store order.
            created_window: Optional creation-time window (see above);
                ``None`` means no filter.
            pinned_first: ``True`` orders approved pins, then pending pins,
                then the rest, before paging (see above).
            visited: ``"visited"`` keeps rows with a recorded visit,
                ``"never"`` keeps rows without one; ``None`` means no filter.
            run_id: Optional exact filter on the top-level ``run_id`` (the
                pi session id); ``None`` or whitespace-only means no filter.

        Returns:
            A dict with ``items``, ``page``, ``page_size``, ``total_items``,
            ``total_pages`` and ``pinned_total`` keys.  Each item carries ``memory_id``,
            ``scope``, ``scope_id``, ``content``, ``metadata``,
            ``popularity`` (:class:`AdminPopularityInfo`) and ``freshness``
            (:class:`AdminFreshnessInfo`) fields.

        Raises:
            ValueError: When ``page`` or ``page_size`` is invalid.
        """
        if page < 1:
            raise ValueError("page must be >= 1")
        if page_size < 1:
            raise ValueError("page_size must be >= 1")

        normalized_query = (query or "").strip()
        normalized_type = (type or "").strip()
        normalized_project = (project or "").strip()
        normalized_run_id = (run_id or "").strip()
        scope_provided = scope is not None and scope_id is not None and bool(scope_id)
        now_timestamp = _now_timestamp()

        # ``scope_provided`` is the guard: when it is true, both
        # ``scope`` and ``scope_id`` are non-None.  Pre-bind the
        # narrowed copies here so the two ``if scope_provided:``
        # branches below are statically type-safe; the asserts also
        # act as a runtime safety net if a future refactor breaks the
        # invariant (failing fast with a clear message rather than
        # calling mem0 with ``None``).
        narrowed_scope: ScopeType | None = scope if scope_provided else None
        narrowed_scope_id: str | None = scope_id if scope_provided else None

        if scope_provided:
            # The asserts narrow ``narrowed_scope`` / ``narrowed_scope_id``
            # to their non-None types for the call sites below; they
            # also act as a runtime safety net on the ``scope_provided``
            # invariant (the original ``scope``/``scope_id`` are
            # already known to be non-None by the boolean expression
            # that computed ``scope_provided``).
            assert narrowed_scope is not None
            assert narrowed_scope_id is not None
            scope_param = _scope_param_name(narrowed_scope)
            trace_backend_operation(
                "admin.list_memories",
                scope=narrowed_scope,
                scope_param=scope_param,
                page=page,
                page_size=page_size,
                has_query=bool(normalized_query),
            )
            # mem0 2.0.0 requires a ``filters`` dict (top-level entity
            # kwargs are rejected); the in-test ``_FakeMemory`` is the
            # opposite — it still needs top-level kwargs.
            filters = _build_get_all_filters(narrowed_scope, narrowed_scope_id)
            try:
                raw_records = memory_instance.get_all(
                    filters=filters, top_k=100000
                )
            except TypeError:
                # Fallback for _FakeMemory (and older mem0) that rejects
                # ``filters`` and expects top-level entity kwargs.
                raw_records = memory_instance.get_all(
                    **{scope_param: narrowed_scope_id}
                )
        else:
            trace_backend_operation(
                "admin.list_memories",
                scope=None,
                page=page,
                page_size=page_size,
                has_query=bool(normalized_query),
            )
            raw_records = self._load_unscoped_records(memory_instance)

        # Project names are derived from the whole corpus, so a scoped listing
        # reads the unscoped corpus for them.
        project_directory = self._project_directory(
            self._load_unscoped_records(memory_instance) if scope_provided else raw_records
        )
        items = self._normalized_records(raw_records)

        # Duplicate groups count the loaded corpus, narrowed by the created
        # window, so they are taken before any other filter narrows the rows.
        if created_window is not None:
            items = [
                record
                for record in items
                if _within_created_window(
                    record, self._safe_metadata(record), created_window
                )
            ]
        duplicate_counts = self._content_hash_counts(items) if duplicate else None

        if normalized_query:
            needle = normalized_query.casefold()
            def _matches(record: Any) -> bool:
                if needle in self._extract_content(record).casefold():
                    return True
                metadata = self._safe_metadata(record)
                if metadata:
                    for value in metadata.values():
                        if isinstance(value, str) and needle in value.casefold():
                            return True
                return False
            items = [record for record in items if _matches(record)]

        if normalized_type:
            type_needle = normalized_type.casefold()

            def _matches_type(record: Any) -> bool:
                memory_type = _memory_type_of(self._safe_metadata(record))
                return (
                    isinstance(memory_type, str)
                    and memory_type.casefold() == type_needle
                )

            items = [record for record in items if _matches_type(record)]

        if normalized_project:
            project_needle = normalized_project.casefold()

            def _matches_project(record: Any) -> bool:
                metadata = self._safe_metadata(record)
                if metadata:
                    for key in ("project", "project_id"):
                        value = metadata.get(key)
                        if isinstance(value, str) and value.casefold() == project_needle:
                            return True
                project_hash = project_hash_from_scope_id(
                    self._extract_scope_from_record(record)[1]
                )
                if project_hash is None:
                    return False
                if project_hash == normalized_project:
                    return True
                return project_directory.resolve(project_hash).name.casefold() == project_needle

            items = [record for record in items if _matches_project(record)]

        if normalized_run_id:
            items = [
                record
                for record in items
                if self._run_id_of(record) == normalized_run_id
            ]

        if pinned is not None:
            items = [
                record
                for record in items
                if pinned_state(self._safe_metadata(record))
                == (True if pinned == "true" else "pending")
            ]

        if type_missing:
            items = [
                record
                for record in items
                if not _has_usable_type(self._safe_metadata(record))
            ]

        if duplicate_counts is not None:
            items = [
                record
                for record in items
                if self._is_duplicate(record, duplicate_counts)
            ]

        if recent is not None:
            recent_cutoff = now_timestamp - _RECENT_WINDOW_SECONDS[f"recent_{recent}"]
            items = [
                record
                for record in items
                if _created_at_or_after(
                    record, self._safe_metadata(record), recent_cutoff
                )
            ]

        if stale:
            items = [
                record
                for record in items
                if _recency_for(
                    record, self._safe_metadata(record), now_timestamp
                )
                < STALE_RECENCY_THRESHOLD
            ]

        candidate_aggregates: dict[str, VisitAggregates] | None = None
        if visited is not None:
            candidate_aggregates = self._visit_store.get_aggregates_for_memories(
                self._extract_memory_ids(items)
            )
            wants_visited = visited == "visited"
            items = [
                record
                for record in items
                if _has_recorded_visit(
                    candidate_aggregates, self._extract_memory_id(record)
                )
                == wants_visited
            ]

        pinned_total = sum(
            1 for record in items if pinned_state(self._safe_metadata(record)) is True
        )
        if pinned_first:
            items = self._pinned_first_records(
                items, sort or "created_desc", now_timestamp
            )
        elif sort is not None:
            items = self._sorted_records(items, sort, now_timestamp)

        total_items = len(items)
        start = (page - 1) * page_size
        end = start + page_size
        page_items = items[start:end]
        total_pages = (
            (total_items + page_size - 1) // page_size if total_items else 0
        )

        max_total = self._visit_store.max_total_visits()
        aggregates = (
            candidate_aggregates
            if candidate_aggregates is not None
            else self._visit_store.get_aggregates_for_memories(
                self._extract_memory_ids(page_items)
            )
        )

        if scope_provided:
            # Narrow the pre-bound copies from ``... | None`` to their
            # concrete types (see the assertion block earlier in this
            # method for the invariant explanation).
            assert narrowed_scope is not None
            assert narrowed_scope_id is not None
            assembled_items = [
                self._assemble_list_item(
                    record=record,
                    scope=narrowed_scope,
                    scope_id=narrowed_scope_id,
                    aggregates_by_id=aggregates,
                    max_total=max_total,
                    now_timestamp=now_timestamp,
                    project_directory=project_directory,
                )
                for record in page_items
            ]
        else:
            assembled_items = []
            for record in page_items:
                item_scope, item_scope_id = self._extract_scope_from_record(record)
                assembled_items.append(
                    self._assemble_list_item(
                        record=record,
                        scope=item_scope,
                        scope_id=item_scope_id,
                        aggregates_by_id=aggregates,
                        max_total=max_total,
                        now_timestamp=now_timestamp,
                        project_directory=project_directory,
                    )
                )

        return {
            "items": assembled_items,
            "page": page,
            "page_size": page_size,
            "total_items": total_items,
            "total_pages": total_pages,
            "pinned_total": pinned_total,
        }

    def worklist_summary(
        self,
        memory_instance: Any,
        created_window: AdminCreatedWindow | None = None,
    ) -> dict[str, int]:
        """Count the worklist queues over the corpus in one scan.

        Reads the same record source as the unscoped :meth:`list_memories`
        (mem0 ``get_all`` with the PostgreSQL fallback) and applies the same
        predicates as the list filters, so each count equals the
        ``total_items`` of the matching list query.  With ``created_window``
        every count is taken over the rows inside that window only.

        Returns:
            A dict with ``total``, ``pending`` (``pinned == "pending"``),
            ``untyped`` (no usable ``metadata.type`` or ``memory_type``),
            ``stale`` (recency below :data:`STALE_RECENCY_THRESHOLD`), ``duplicates`` (rows in a
            duplicate-content group), ``recent_24h`` and ``recent_7d``
            (``created_at`` within the window).
        """
        now_timestamp = _now_timestamp()
        items = self._normalized_records(self._load_unscoped_records(memory_instance))
        if created_window is not None:
            items = [
                record
                for record in items
                if _within_created_window(
                    record, self._safe_metadata(record), created_window
                )
            ]
        duplicate_counts = self._content_hash_counts(items)
        recent_cutoffs = {
            name: now_timestamp - window
            for name, window in _RECENT_WINDOW_SECONDS.items()
        }
        counts = {
            "total": len(items),
            "pending": 0,
            "untyped": 0,
            "stale": 0,
            "duplicates": 0,
            "recent_24h": 0,
            "recent_7d": 0,
        }
        for record in items:
            metadata = self._safe_metadata(record)
            if pinned_state(metadata) == PINNED_PENDING:
                counts["pending"] += 1
            if not _has_usable_type(metadata):
                counts["untyped"] += 1
            if _recency_for(record, metadata, now_timestamp) < STALE_RECENCY_THRESHOLD:
                counts["stale"] += 1
            if self._is_duplicate(record, duplicate_counts):
                counts["duplicates"] += 1
            for name, cutoff in recent_cutoffs.items():
                if _created_at_or_after(record, metadata, cutoff):
                    counts[name] += 1
        return counts

    def created_range(self, memory_instance: Any) -> dict[str, str | None]:
        """Return the earliest and latest displayed ``created_at`` in the corpus.

        Rows without a parseable ``created_at`` are ignored.  Both values are
        UTC ISO 8601 strings, or ``None`` when no row has a usable date.
        """
        timestamps = [
            timestamp
            for record in self._normalized_records(
                self._load_unscoped_records(memory_instance)
            )
            if (
                timestamp := _created_timestamp_of(
                    record, self._safe_metadata(record)
                )
            )
            is not None
        ]
        if not timestamps:
            return {"earliest": None, "latest": None}
        return {
            "earliest": _utc_iso(min(timestamps)),
            "latest": _utc_iso(max(timestamps)),
        }

    # -- project names ----------------------------------------------------

    def list_projects(self, memory_instance: Any) -> list[dict[str, Any]]:
        """Return every project with its name, source, and memory count.

        One scan of the unscoped corpus (the same source as
        :meth:`list_memories`).  Sorted by ``count`` descending, then hash.

        Returns:
            Dicts shaped like :class:`AdminProjectEntry`.
        """
        return self._project_directory(
            self._load_unscoped_records(memory_instance)
        ).listing()

    def cached_project_names(self, memory_instance: Any) -> dict[str, str]:
        """Return ``hash -> display name`` from the short-lived project directory cache.

        For request paths that only need names (rework proposal listings), so one
        request does not rescan the corpus. Counts from :meth:`list_projects` are
        always fresh; names may lag by up to the cache TTL.
        """
        directory = self._cached_project_directory(memory_instance)
        return {entry["hash"]: entry["name"] for entry in directory.listing()}

    def set_project_alias(
        self, memory_instance: Any, project_hash: str, name: str
    ) -> dict[str, Any]:
        """Save *name* as the alias of *project_hash* and return its entry.

        Args:
            memory_instance: The mem0 memory instance to count memories in.
            project_hash: 12- or 24-char project hash (validated by the route).
            name: Readable name; the route has already trimmed and length-checked it.

        Returns:
            A dict shaped like :class:`AdminProjectEntry`.
        """
        trace_backend_operation("admin.set_project_alias", project_hash=project_hash)
        self._project_alias_store.set(project_hash, name)
        self._project_directory_cache.invalidate()
        return self._project_directory(
            self._load_unscoped_records(memory_instance)
        ).entry(project_hash)

    def delete_project_alias(
        self, memory_instance: Any, project_hash: str
    ) -> dict[str, Any]:
        """Remove the alias of *project_hash* and return the resolved entry.

        Raises:
            AdminProjectAliasNotFoundError: When no alias is saved for the hash.
        """
        trace_backend_operation("admin.delete_project_alias", project_hash=project_hash)
        deleted = self._project_alias_store.delete(project_hash)
        self._project_directory_cache.invalidate()
        if not deleted:
            raise AdminProjectAliasNotFoundError(
                f"no alias saved for project {project_hash!r}"
            )
        return self._project_directory(
            self._load_unscoped_records(memory_instance)
        ).entry(project_hash)

    @property
    def project_alias_store(self) -> ProjectAliasStore:
        """Alias store shared with the project merge service."""
        return self._project_alias_store

    def invalidate_project_directory(self) -> None:
        """Drop the cached project directory after a write made outside this service."""
        self._project_directory_cache.invalidate()

    def keep_memory(self, memory_instance: Any, memory_id: str) -> dict[str, Any]:
        """Mark a memory as one that should not decay.

        Writes ``metadata.decay_half_life_days`` = 3650 through the same
        update path as :meth:`set_memory_pin`: only that key is sent, mem0
        merges it into the stored metadata, and the text is written back
        unchanged.  ``pinned`` is therefore never touched.

        Args:
            memory_instance: The mem0 memory instance to write to.
            memory_id: Identifier of the memory to keep.

        Returns:
            A dict shaped like :class:`AdminMemoryDetailResponse`.

        Raises:
            AdminMemoryNotFoundError: When the memory does not exist.
        """
        existing = memory_instance.get(memory_id)
        if existing is None:
            raise AdminMemoryNotFoundError(f"memory {memory_id!r} not found")
        trace_backend_operation(
            "admin.keep_memory",
            memory_id=memory_id,
            impersonator=ADMIN_IMPERSONATOR,
        )
        memory_instance.update(
            memory_id=memory_id,
            data=self._extract_content(existing),
            metadata=self._stamp_write_metadata(
                {_DECAY_HALF_LIFE_METADATA_KEY: _KEEP_HALF_LIFE_DAYS}
            ),
        )
        self._project_directory_cache.invalidate()
        return self.get_memory(memory_instance, memory_id)

    def refresh_memory(self, memory_instance: Any, memory_id: str) -> dict[str, Any]:
        """Make a memory rank as new again without changing its created date.

        Writes ``metadata.refreshed_at`` (now, UTC ISO) and increments
        ``metadata.refresh_count`` through the same update path as
        :meth:`keep_memory`, so only those keys change: ``created_at``, text,
        ``type``, ``pinned``, ``decay_half_life_days`` and ``ttl_expires_at``
        are untouched.  Recency counts from the later of ``created_at`` and
        ``refreshed_at`` (see ``HeuristicReranker``).

        Args:
            memory_instance: The mem0 memory instance to write to.
            memory_id: Identifier of the memory to refresh.

        Returns:
            A dict shaped like :class:`AdminMemoryDetailResponse`.

        Raises:
            AdminMemoryNotFoundError: When the memory does not exist.
        """
        existing = memory_instance.get(memory_id)
        if existing is None:
            raise AdminMemoryNotFoundError(f"memory {memory_id!r} not found")
        previous_count = (self._safe_metadata(existing) or {}).get(
            _REFRESH_COUNT_METADATA_KEY
        )
        if isinstance(previous_count, bool) or not isinstance(previous_count, int):
            previous_count = 0
        trace_backend_operation(
            "admin.refresh_memory",
            memory_id=memory_id,
            impersonator=ADMIN_IMPERSONATOR,
        )
        memory_instance.update(
            memory_id=memory_id,
            data=self._extract_content(existing),
            metadata=self._stamp_write_metadata(
                {
                    _REFRESHED_AT_METADATA_KEY: _utc_iso(_now_timestamp()),
                    _REFRESH_COUNT_METADATA_KEY: max(previous_count, 0) + 1,
                }
            ),
        )
        self._project_directory_cache.invalidate()
        return self.get_memory(memory_instance, memory_id)

    def get_memory(self, memory_instance: Any, memory_id: str) -> dict[str, Any]:
        """Scaffold: return a detail payload for *memory_id*.

        Args:
            memory_instance: The mem0 memory instance to read from.
            memory_id: Identifier of the memory to look up.

        Returns:
            A dict shaped like :class:`AdminMemoryDetailResponse` with
            ``memory_id``, ``scope``, ``scope_id``, ``content``,
            ``metadata``, ``popularity``, ``freshness``, and ``audit``
            fields.

        Raises:
            ValueError: When the memory does not exist.
        """
        raw = memory_instance.get(memory_id)
        if raw is None:
            raise ValueError(f"memory {memory_id!r} not found")
        record = (
            self._anchor_service.normalize_record(raw)
            if isinstance(raw, dict)
            else raw
        )
        project_directory = self._cached_project_directory(memory_instance)
        return self._assemble_detail_item(record, project_directory)

    # -- visit path (delegates to VisitStore) ----------------------------

    def record_visit(
        self,
        memory_instance: Any,
        memory_id: str,
        reason: VisitReason,
    ) -> dict[str, Any]:
        """Record a visit event through the dedicated :class:`VisitStore`.

        Unlike the public :meth:`MemoryService.get` flow, this method writes
        a row to the dedicated visit telemetry SQLite database (and updates
        the matching aggregate) instead of mutating the mem0 metadata.  The
        underlying memory is **not** mutated; this method only checks that
        it exists before writing to the visit store.

        The visit write is idempotent in the count sense only — each call
        adds exactly one visit event, and repeated calls monotonically
        increase ``total_visits`` and refresh ``last_visited_at`` (see
        :meth:`services.visit_store.VisitStore.record_visit` for the full
        predictability contract).

        Args:
            memory_instance: The mem0 memory instance — used to confirm the
                memory exists before recording the visit.  The memory itself
                is not mutated.
            memory_id: Identifier of the memory being visited.
            reason: Closed ``VisitReason`` literal
                (``"detail_open"`` / ``"edit_save"`` / ``"copy_source"``).

        Returns:
            A dict shaped like :class:`AdminMemoryVisitResponse` with
            ``memory_id``, ``total_visits``, ``last_visited_at``, and
            ``reason`` fields.

        Raises:
            ValueError: When the memory does not exist.
        """
        existing = memory_instance.get(memory_id)
        if existing is None:
            raise ValueError(f"memory {memory_id!r} not found")
        trace_backend_operation(
            "admin.record_visit", memory_id=memory_id, reason=reason
        )
        aggregates = self._visit_store.record_visit(memory_id, reason=reason)
        return {
            "memory_id": memory_id,
            "total_visits": aggregates.total_visits,
            "last_visited_at": aggregates.last_visited_at,
            "reason": reason,
        }

    # -- internal helpers -------------------------------------------------

    @staticmethod
    def _postgres_fallback_query(query: str) -> list[tuple[Any, ...]]:
        """Execute a PostgreSQL query and return the fetched rows.

        Connects to the PostgreSQL database using environment variables
        for configuration (``POSTGRES_HOST``, ``POSTGRES_PORT``,
        ``POSTGRES_DB``, ``POSTGRES_USER``, ``POSTGRES_PASSWORD``) and
        substitutes ``{table}`` in the query with the
        ``POSTGRES_COLLECTION`` table name.

        Args:
            query: SQL query string.  Use ``{table}`` as a placeholder
                for the configured collection table name.

        Returns:
            A list of row tuples from the query result.

        Raises:
            ImportError: When neither ``psycopg2`` nor ``psycopg`` is
                installed.
            Exception: Any PostgreSQL connection or query error.
        """
        try:
            import psycopg2  # type: ignore[import-untyped]
        except ImportError:
            import psycopg as psycopg2  # type: ignore[import-untyped,no-redef]

        conn = psycopg2.connect(
            host=os.environ.get("POSTGRES_HOST", "localhost"),
            port=int(os.environ.get("POSTGRES_PORT", "5432")),
            dbname=os.environ.get("POSTGRES_DB", "postgres"),
            user=os.environ.get("POSTGRES_USER", "postgres"),
            password=os.environ.get("POSTGRES_PASSWORD"),
        )
        table = os.environ.get("POSTGRES_COLLECTION", "mem0_memories")
        try:
            with conn.cursor() as cur:
                cur.execute(query.format(table=table))
                return cur.fetchall()
        finally:
            conn.close()

    def _assemble_list_item(
        self,
        *,
        record: dict[str, Any],
        scope: ScopeType,
        scope_id: str,
        aggregates_by_id: dict[str, VisitAggregates],
        max_total: int,
        project_directory: ProjectDirectory,
        now_timestamp: float | None = None,
    ) -> dict[str, Any]:
        """Build a list-item payload from a raw memory record.

        The shape mirrors :class:`AdminMemoryListItem` in
        :mod:`api_models`: identity, scope, content, metadata, and the
        popularity/freshness raw fields the CMS needs for display.

        Separation guarantee (Task 6): the returned ``popularity`` and
        ``freshness`` blocks are derived from disjoint sources — visit
        telemetry for popularity, ``last_visited_at`` /
        ``created_at`` / ``decay_half_life_days`` / ``ttl_expires_at``
        for freshness — and **never** collapse into a single combined
        score.  See :class:`AdminPopularityInfo` and
        :class:`AdminFreshnessInfo` for the wire shapes and the contrast
        between the two blocks.

        Args:
            record: A normalized mem0 record (post
                :meth:`AnchorService.normalize_payload`).
            scope: Admin scope type echoed into the payload.
            scope_id: Admin scope identifier echoed into the payload.
            aggregates_by_id: Pre-fetched :class:`VisitAggregates` map for
                the page (computed once per call to avoid per-row lookups).
            max_total: The peak ``total_visits`` across all memories
                (denominator for ``visit_ratio``).
            project_directory: Names and counts for the request's corpus.
            now_timestamp: Epoch seconds used for the recency score; the
                current time when omitted.

        Returns:
            A dict shaped like :class:`AdminMemoryListItem`.
        """
        memory_id = self._extract_memory_id(record)
        aggregate = aggregates_by_id.get(
            memory_id,
            VisitAggregates(
                memory_id=memory_id,
                total_visits=0,
                last_visited_at=None,
            ),
        )
        metadata = self._safe_metadata(record)
        return {
            "memory_id": memory_id,
            "scope": scope,
            "scope_id": scope_id,
            "content": self._extract_content(record),
            "metadata": metadata,
            "pinned": pinned_state(metadata),
            "popularity": self._popularity_payload(aggregate, max_total),
            "freshness": self._freshness_payload(
                aggregate, metadata, record, now_timestamp=now_timestamp
            ),
            "project": project_directory.project_ref(scope_id),
            "run_id": self._run_id_of(record),
        }

    def _load_unscoped_records(self, memory_instance: Any) -> list[Any]:
        """Return every raw record for the unscoped listing and the summary.

        Asks mem0 for all memories and falls back to the PostgreSQL table
        when mem0 returns nothing.  Errors from either source yield an
        empty list rather than failing the request.
        """
        try:
            raw_records = memory_instance.get_all()
        except Exception:
            raw_records = []
        # Fall back to PostgreSQL if mem0 get_all() returned nothing
        if not raw_records:
            try:
                raw_records = self._load_postgres_fallback_records()
            except Exception:
                raw_records = []
        return raw_records

    def _cached_project_directory(self, memory_instance: Any) -> ProjectDirectory:
        """Return the project directory for a detail response, reusing a recent read.

        Lists, summaries and project listings do not use this cache: they read
        the corpus themselves so their counts are never stale.
        """
        cached = self._project_directory_cache.get()
        if cached is not None:
            return cached
        generation = self._project_directory_cache.generation
        directory = self._project_directory(self._load_unscoped_records(memory_instance))
        self._project_directory_cache.put(directory, generation)
        return directory

    def _project_directory(self, corpus: Any) -> ProjectDirectory:
        """Build the project names and counts for raw corpus records.

        A failure to read the alias table is logged and the directory falls
        back to derived, legacy, and unknown names.
        """
        try:
            aliases = self._project_alias_store.load()
        except Exception:
            logger.warning(
                "project aliases unavailable; using derived and legacy names",
                exc_info=True,
            )
            aliases = {}
        return build_project_directory(_unwrap_results(corpus), aliases)

    def _normalized_records(self, raw_records: Any) -> list[Any]:
        """Unwrap, normalise and re-anchor raw records for the admin pipeline.

        ``_unwrap_results`` handles dict-wrapped mem0 responses.
        ``AnchorService.normalize_payload`` may clear fallback anchors, which
        :meth:`_restore_fallback_anchors` puts back.
        """
        records = _unwrap_results(raw_records)
        items = self._anchor_service.normalize_payload(records) or []
        if not isinstance(items, list):
            items = list(items) if items else []
        self._restore_fallback_anchors(items)
        return items

    def _content_hash_counts(self, records: list[Any]) -> Counter[str]:
        """Count how many records share each normalized content hash.

        Records with blank content have no hash and are not counted, so
        empty memories never form a duplicate group.
        """
        counts: Counter[str] = Counter()
        for record in records:
            content_hash = _content_hash(self._extract_content(record))
            if content_hash is not None:
                counts[content_hash] += 1
        return counts

    def _is_duplicate(self, record: Any, counts: Counter[str]) -> bool:
        """Return True when *record*'s content hash occurs more than once."""
        content_hash = _content_hash(self._extract_content(record))
        return content_hash is not None and counts[content_hash] > 1

    def _pinned_first_records(
        self, records: list[Any], sort: AdminMemorySort, now_timestamp: float
    ) -> list[Any]:
        """Order approved pins, then pending pins, then the rest; *sort* within each rank."""
        approved: list[Any] = []
        pending: list[Any] = []
        rest: list[Any] = []
        for record in records:
            state = pinned_state(self._safe_metadata(record))
            if state is True:
                approved.append(record)
            elif state == PINNED_PENDING:
                pending.append(record)
            else:
                rest.append(record)
        return [
            record
            for bucket in (approved, pending, rest)
            for record in self._sorted_records(bucket, sort, now_timestamp)
        ]

    @staticmethod
    def _sorted_records(
        records: list[Any], sort: AdminMemorySort, now_timestamp: float
    ) -> list[Any]:
        """Order records by *sort*; ties keep store order.

        ``created_*`` sorts put rows without a parseable ``created_at`` last
        in either direction.  ``recency_asc`` puts the most stale rows first.
        """
        if sort == "recency_asc":
            return sorted(
                records,
                key=lambda record: _recency_for(
                    record, _safe_metadata_of(record), now_timestamp
                ),
            )
        dated: list[tuple[float, Any]] = []
        undated: list[Any] = []
        for record in records:
            created_timestamp = HeuristicReranker._parse_timestamp(
                _record_created_at(_safe_metadata_of(record), record)
            )
            if created_timestamp is None:
                undated.append(record)
            else:
                dated.append((created_timestamp, record))
        dated.sort(key=lambda pair: pair[0], reverse=sort == "created_desc")
        return [record for _, record in dated] + undated

    def _load_postgres_fallback_records(self) -> list[dict[str, Any]]:
        """Load fallback records from the PostgreSQL ``mem0_memories`` table.

        The SQL fallback query (``SELECT id, payload FROM {table}``) returns
        rows that the canonical mem0 ``memory.get_all(...)`` path missed
        (e.g. when the in-memory store is empty but rows exist in the
        backing PostgreSQL table).  Live evidence (see
        ``.omo/notepads/cms-memory-cards-empty/issues.md`` 2026-06-16)
        shows these rows carry the actual memory attributes as
        **top-level** payload fields (``data``, ``type``, ``anchor``,
        ``created_at``, ``decay_half_life_days``, ``user_id``) and
        typically lack both the canonical ``memory``/``content``/
        ``messages`` content fields and a nested ``metadata`` dict.

        To keep the rest of the admin pipeline (content extraction,
        freshness, type/anchor rendering) working against the same shapes
        it sees for scoped-path records, this loader normalises the
        fallback row into the canonical shape **before** the record
        reaches :class:`AnchorService` or the list/detail extractors:

        * The SQL row UUID is stamped as ``record["id"]`` whenever the
          payload itself does not carry an ``id`` field.  This is the
          identity contract the CMS relies on for per-row actions
          (visit, copy, edit, delete) — locked by
          ``test_admin_service_list_memories_uses_postgres_row_uuid_when_payload_lacks_id``.
        * A non-empty top-level ``payload["data"]`` string is copied to
          ``payload["memory"]`` so the existing
          :meth:`AdminService._extract_content` branch picks it up.
          This is the only way to surface fallback rows through the
          canonical content extractor without coupling the extractor
          to the ``data`` field — keeps the extractor shape simple and
          centralises the data-shape adaptation in the loader.  Only
          runs when no canonical content field is already populated, so
          scoped-path records (which never go through this loader) and
          fallback rows that already carry ``memory`` are not mutated.
        * A ``record["metadata"]`` dict is synthesised from the
          top-level payload fields ``type``, ``anchor``,
          ``decay_half_life_days``, and ``created_at`` (with
          ``anchor.created_at`` as a secondary source for ``created_at``
          when the top-level field is absent).  When the payload already
          carries a nested ``metadata`` dict, the synthesised fields are
          merged in (never overwriting existing keys), so callers that
          pass richer metadata downstream are preserved.
        * The original top-level ``anchor`` is preserved on the record
          under the private marker ``_admin_fallback_anchor`` so the
          post-normalize step in
          :meth:`AdminService.list_memories` can re-inject it into
          ``record["metadata"]["anchor"]`` after
          :class:`AnchorService` strips/validates it.  The marker is
          removed once the re-injection is done; it never reaches the
          response payload.

        The normalisations are fallback-only: scoped-path records
        returned by ``memory.get_all(...)`` are never routed through
        this function, so the canonical content/metadata shapes are
        left untouched on the main list path.

        Returns:
            A list of dict-shaped records ready to be fed to
            :meth:`AnchorService.normalize_payload`.  Empty when the
            fallback query returns no rows.
        """
        rows = self._postgres_fallback_query("SELECT id, payload FROM {table}")
        records: list[dict[str, Any]] = []
        for row in rows or []:
            if not row:
                continue
            row_id: Any = None
            payload: Any = None
            if len(row) >= 2:
                row_id, payload = row[0], row[1]
            elif len(row) == 1:
                payload = row[0]
            if not isinstance(payload, dict):
                continue
            record = dict(payload)
            row_id_str = str(row_id) if row_id is not None else ""
            if row_id_str and not self._extract_memory_id(record):
                record["id"] = row_id_str
            self._promote_fallback_data_to_memory(record)
            original_anchor = record.get("anchor")
            record["metadata"] = self._synthesize_fallback_metadata(record)
            if isinstance(original_anchor, dict) and original_anchor:
                record["_admin_fallback_anchor"] = original_anchor
            records.append(record)
        return records

    @staticmethod
    def _restore_fallback_anchors(items: list[Any]) -> list[Any]:
        """Re-inject fallback anchors into ``record["metadata"]["anchor"]``.

        :class:`AnchorService` normalises the ``anchor`` field on each
        memory record and, in non-strict mode, replaces
        ``metadata["anchor"]`` with ``None`` whenever the anchor dict
        does not carry a ``type`` key.  The live PostgreSQL fallback
        rows store anchors as ``{"created_at": "..."}`` only (no
        ``type``), so the normalize step would wipe the synthesised
        anchor from :meth:`_load_postgres_fallback_records` for every
        fallback row.

        To keep the loader's synthesised metadata intact for the
        downstream list/detail extractors, this helper walks the
        record list and, for every record carrying the private marker
        ``_admin_fallback_anchor``, copies the original anchor into
        ``record["metadata"]["anchor"]`` and removes the marker.  The
        marker is only set by
        :meth:`_load_postgres_fallback_records`, so scoped-path
        records are never touched.

        Called from :meth:`AdminService.list_memories` immediately
        after :meth:`AnchorService.normalize_payload` returns.  Must
        run after normalize (so the clobber has already happened) and
        before the records reach :meth:`_assemble_list_item` (so the
        list extractor sees the restored anchor).

        Args:
            items: A list of records returned by
                :meth:`AnchorService.normalize_payload`.  May contain
                ``None`` entries and non-dict values, which are passed
                through unchanged.

        Returns:
            The same list, with fallback anchors restored and the
            private marker removed.  Returned for chaining
            convenience; the input list is mutated in place.
        """
        for record in items or []:
            if not isinstance(record, dict):
                continue
            stashed = record.pop("_admin_fallback_anchor", None)
            if not isinstance(stashed, dict) or not stashed:
                continue
            metadata = record.get("metadata")
            if not isinstance(metadata, dict):
                metadata = {}
                record["metadata"] = metadata
            metadata["anchor"] = stashed
        return items

    @staticmethod
    def _promote_fallback_data_to_memory(record: dict[str, Any]) -> None:
        """Copy ``payload.data`` into ``payload.memory`` for fallback rows.

        The PostgreSQL ``mem0_memories.payload`` rows surfaced by the
        fallback query carry the memory text in a top-level ``"data"``
        field rather than the canonical ``"memory"`` / ``"content"`` /
        ``"messages"`` fields.  Mutating the record in place to populate
        ``record["memory"]`` lets the existing
        :meth:`AdminService._extract_content` branch read the text
        without coupling the extractor to the fallback shape.

        Only fires when the top-level ``data`` field is a non-empty
        string and no canonical content field is already populated, so
        fallback rows that already carry ``memory`` (or ``content`` /
        ``messages``) are not overwritten.  This keeps the function
        safe to call against any dict-shaped record — scoped-path
        records that happen to pass through this loader will not be
        mutated because they do not have a top-level ``"data"`` field.

        Args:
            record: A dict-shaped record loaded from the PostgreSQL
                fallback query.  Mutated in place; ``record["memory"]``
                is set when the promotion runs.
        """
        payload_data = record.get("data")
        if not (isinstance(payload_data, str) and payload_data):
            return
        existing_memory = record.get("memory")
        if isinstance(existing_memory, str) and existing_memory:
            return
        record["memory"] = payload_data

    @staticmethod
    def _synthesize_fallback_metadata(record: dict[str, Any]) -> dict[str, Any]:
        """Return a metadata dict lifted from the payload's top-level fields.

        The fallback query returns rows that store their canonical
        attributes (``type``, ``anchor``, ``decay_half_life_days``,
        ``created_at``) at the **top level** of ``payload`` rather than
        under a nested ``"metadata"`` key.  The list and detail
        extractors (``_safe_metadata``, ``_freshness_payload``,
        ``_extract_decay_half_life_days``, etc.) all read from
        ``record["metadata"]``, so this helper builds that dict from the
        top-level fields when the payload does not already carry one.

        Merge policy:

        * If ``record["metadata"]`` is already a dict, start from a copy
          of it and only fill in keys that are missing or invalid for
          the target type.  Canonical payload metadata wins; top-level
          fields are a **secondary** source.
        * If the payload has no ``metadata`` key (the common fallback
          case), the synthesised dict is returned.
        * The synthesised dict is returned even when no fields are
          liftable, so callers that unconditionally read
          ``record["metadata"]`` still see a dict rather than ``None``.

        Field lifting rules:

        * ``type`` — copied when the top-level field is a non-empty
          string and the existing metadata has no string ``type``.
        * ``anchor`` — copied when the top-level field is a dict and
          the existing metadata has no dict ``anchor``.
        * ``decay_half_life_days`` — copied when the top-level field is
          a positive int (bool is rejected, matching
          :func:`_extract_decay_half_life_days`).
        * ``created_at`` — copied from the top-level ``created_at``
          string when present, otherwise from
          ``anchor["created_at"]`` as a secondary source.
        * ``pinned`` — copied from the top-level payload when the
          metadata has no ``pinned`` key, so pin badges and the
          ``pinned`` list filter see fallback rows.

        Args:
            record: A dict-shaped record loaded from the PostgreSQL
                fallback query.  Not mutated; the synthesised dict is
                returned as a fresh copy.

        Returns:
            A dict containing the lifted metadata fields, plus any
            fields the payload already carried under ``metadata``.  An
            empty dict is returned when the payload exposes no
            liftable fields and no nested metadata.
        """
        existing_metadata = record.get("metadata")
        metadata: dict[str, Any] = (
            dict(existing_metadata) if isinstance(existing_metadata, dict) else {}
        )
        if not isinstance(metadata.get("type"), str):
            payload_type = record.get("type")
            if isinstance(payload_type, str) and payload_type:
                metadata["type"] = payload_type
        if not isinstance(metadata.get("anchor"), dict):
            payload_anchor = record.get("anchor")
            if isinstance(payload_anchor, dict) and payload_anchor:
                metadata["anchor"] = payload_anchor
        current_half_life = metadata.get("decay_half_life_days")
        if isinstance(current_half_life, bool) or not isinstance(current_half_life, int):
            payload_half_life = record.get("decay_half_life_days")
            if (
                isinstance(payload_half_life, int)
                and not isinstance(payload_half_life, bool)
                and payload_half_life >= 1
            ):
                metadata["decay_half_life_days"] = payload_half_life
        if not isinstance(metadata.get("created_at"), str):
            created_at = record.get("created_at")
            if not (isinstance(created_at, str) and created_at):
                anchor = record.get("anchor")
                if isinstance(anchor, dict):
                    anchor_created_at = anchor.get("created_at")
                    if isinstance(anchor_created_at, str) and anchor_created_at:
                        created_at = anchor_created_at
            if isinstance(created_at, str) and created_at:
                metadata["created_at"] = created_at
        if PINNED_METADATA_KEY not in metadata and PINNED_METADATA_KEY in record:
            metadata[PINNED_METADATA_KEY] = record[PINNED_METADATA_KEY]
        return metadata

    def _assemble_detail_item(
        self, record: dict[str, Any], project_directory: ProjectDirectory
    ) -> dict[str, Any]:
        """Build a detail-item payload from a raw memory record.

        The shape mirrors :class:`AdminMemoryDetailResponse` in
        :mod:`api_models`: identity, scope, content, metadata,
        popularity/freshness raw fields, plus an :class:`AdminAuditInfo`
        block that exposes ``impersonated_by`` and ``copied_from``
        provenance for admin-initiated writes.

        The scope/scope_id are **inferred from the stored metadata** (not
        the request path) so the detail payload is consistent with the
        way the memory was actually persisted.

        Separation guarantee (Task 6): ``popularity`` comes from the
        dedicated visit store, ``freshness`` reads decay inputs from the
        memory's metadata, and ``never_visited`` flows through the
        freshness block as a first-class field — clients do not have to
        null-check ``last_visited_at`` to keep never-visited memories
        cold.  No combined score is computed at this layer.

        Args:
            record: A normalized mem0 record (post
                :meth:`AnchorService.normalize_payload`).
            project_directory: Names and counts for the corpus the record
                belongs to.

        Returns:
            A dict shaped like :class:`AdminMemoryDetailResponse`.
        """
        memory_id = self._extract_memory_id(record)
        metadata = self._safe_metadata(record)
        scope, scope_id = self._extract_scope_from_record(record)
        if not scope_id:
            scope, scope_id = self._infer_source_scope(metadata)
        aggregate = self._visit_store.get_aggregates(memory_id)
        max_total = self._visit_store.max_total_visits()
        return {
            "memory_id": memory_id,
            "scope": scope,
            "scope_id": scope_id,
            "content": self._extract_content(record),
            "metadata": metadata,
            "pinned": pinned_state(metadata),
            "popularity": self._popularity_payload(aggregate, max_total),
            "freshness": self._freshness_payload(aggregate, metadata, record),
            "run_id": self._run_id_of(record),
            "audit": AdminAuditInfo(
                impersonated_by=self._extract_impersonated_by(metadata),
                copied_from=self._extract_copied_from(metadata),
            ),
            "project": project_directory.project_ref(scope_id),
        }

    def _stamp_write_metadata(
        self,
        metadata: dict[str, Any] | None,
        *,
        copied_from: CopiedFromInfo | None = None,
    ) -> dict[str, Any]:
        """Stamp ``impersonated_by=admin`` and (optionally) ``copied_from``.

        Args:
            metadata: Existing metadata to copy and stamp; ``None`` becomes
                an empty dict.
            copied_from: Provenance object to attach when present.  When
                ``None`` the existing ``copied_from`` key (if any) on
                *metadata* is preserved verbatim.

        Returns:
            A new dict (deep-copied) with the audit stamp applied.
        """
        prepared: dict[str, Any] = deepcopy(metadata) if metadata else {}
        prepared[_IMPERSONATED_BY_METADATA_KEY] = ADMIN_IMPERSONATOR
        if copied_from is not None:
            prepared[_COPIED_FROM_METADATA_KEY] = copied_from.model_dump()
        return prepared

    @staticmethod
    def _popularity_payload(
        aggregate: VisitAggregates, max_total: int
    ) -> AdminPopularityInfo:
        """Build a :class:`AdminPopularityInfo` payload from a store aggregate.

        The :class:`AdminPopularityInfo` shape is reused across list-item,
        detail, and copy responses; returning a Pydantic instance keeps
        callers (FastAPI response models, CMS clients) and tests consistent.

        ``visit_ratio`` is computed as ``total_visits / max_total`` capped at
        ``1.0``.  When the store has no recorded visits ``max_total`` is
        ``0`` and the ratio is reported as ``0.0``.  The ratio is a
        *popularity* signal only — it carries no decay information and is
        intentionally distinct from the freshness block.

        Compare with :meth:`_freshness_payload`, which returns the
        decay-input block; the two helpers are deliberately not combined
        and the resulting blocks do not share fields.

        Args:
            aggregate: The :class:`VisitAggregates` row for the memory.
            max_total: The highest ``total_visits`` value across all memories
                in the visit store (denominator for the ratio).

        Returns:
            An :class:`AdminPopularityInfo` Pydantic model.
        """
        if max_total <= 0:
            visit_ratio = 0.0
        else:
            visit_ratio = min(1.0, aggregate.total_visits / max_total)
        return AdminPopularityInfo(
            total_visits=aggregate.total_visits,
            visit_ratio=visit_ratio,
        )

    @staticmethod
    def _freshness_payload(
        aggregate: VisitAggregates,
        metadata: dict[str, Any] | None,
        record: dict[str, Any] | None = None,
        *,
        now_timestamp: float | None = None,
    ) -> AdminFreshnessInfo:
        """Build an :class:`AdminFreshnessInfo` payload from store + metadata.

        Reused across list-item, detail, and copy responses; returning a
        Pydantic instance keeps the contract shape uniform.

        The CMS uses these raw fields to compute recency/decay display
        values using the client plugin's authoritative formulas — this
        helper does not compute a combined plugin score.

        ``never_visited`` is copied from the aggregate so the wire shape
        exposes an explicit "cold" flag — never-visited memories must
        never be inferred client-side from a null ``last_visited_at``
        (the freshness block is the only authority the CMS reads).

        Compare with :meth:`_popularity_payload`, which returns the
        visit-telemetry block; the two helpers are deliberately not
        combined and the resulting blocks do not share fields.

        Args:
            aggregate: The :class:`VisitAggregates` row for the memory.
            metadata: The memory's metadata dict (or ``None``); used to
                read the decay-input fields ``created_at``,
                ``decay_half_life_days``, and ``ttl_expires_at``.
            record: The raw memory record (or ``None``); used as a
                fallback source for ``created_at`` from the ``anchor``
                object when ``metadata`` has no ``created_at``, and as the
                top-level ``created_at`` source for the recency score.
            now_timestamp: Epoch seconds for the recency score; the current
                time when omitted.

        Returns:
            An :class:`AdminFreshnessInfo` Pydantic model.
        """
        half_life_days, half_life_source = HeuristicReranker._half_life_with_source(
            metadata or {}
        )
        return AdminFreshnessInfo(
            last_visited_at=aggregate.last_visited_at,
            never_visited=aggregate.never_visited,
            created_at=_record_created_at(metadata, record),
            refreshed_at=_extract_refreshed_at(metadata),
            refresh_count=_extract_refresh_count(metadata),
            decay_half_life_days=_extract_decay_half_life_days(metadata),
            ttl_expires_at=_extract_ttl_expires_at(metadata),
            recency_score=_recency_for(
                record,
                metadata,
                _now_timestamp() if now_timestamp is None else now_timestamp,
            ),
            effective_half_life_days=half_life_days,
            half_life_source=half_life_source,
        )

    @staticmethod
    def _safe_metadata(record: Any) -> dict[str, Any] | None:
        """Return ``record['metadata']`` as a dict, or ``None`` when missing."""
        if not isinstance(record, dict):
            return None
        metadata = record.get("metadata")
        return metadata if isinstance(metadata, dict) else None

    @staticmethod
    def _run_id_of(record: Any) -> str | None:
        """Return the top-level ``run_id`` (the pi session id) or ``None`` when absent or blank."""
        if not isinstance(record, dict):
            return None
        value = record.get("run_id")
        if isinstance(value, str) and value.strip():
            return value.strip()
        return None

    @staticmethod
    def _extract_memory_id(record: Any) -> str:
        """Extract the ``memory_id``/``id`` field from a raw record."""
        if isinstance(record, str):
            return record
        if not isinstance(record, dict):
            return ""
        for key in ("id", "memory_id"):
            value = record.get(key)
            if isinstance(value, str) and value:
                return value
        return ""

    @staticmethod
    def _extract_memory_ids(records: list[Any]) -> list[str]:
        """Return the memory ids from a list of raw records."""
        ids: list[str] = []
        for record in records or []:
            memory_id = AdminService._extract_memory_id(record)
            if memory_id:
                ids.append(memory_id)
        return ids

    @staticmethod
    def _extract_content(record: Any) -> str:
        """Return a stable text representation of the memory's content."""
        if not isinstance(record, dict):
            return ""
        if isinstance(record.get("memory"), str):
            return record["memory"]
        if isinstance(record.get("content"), str):
            return record["content"]
        messages = record.get("messages")
        if isinstance(messages, list) and messages:
            parts: list[str] = []
            for message in messages:
                if isinstance(message, dict):
                    content = message.get("content")
                    if isinstance(content, str):
                        parts.append(content)
            return "\n".join(parts)
        return ""

    @staticmethod
    def _extract_scope_from_record(
        record: dict[str, Any],
    ) -> tuple[ScopeType, str]:
        """Extract ``(scope, scope_id)`` from a memory record's top-level fields.

        Mem0 stores scope identifiers (``user_id``, ``agent_id``, ``run_id``)
        as top-level fields on each record.  This helper reads them back so
        the admin list can display per-memory scope info even when no
        global scope filter was applied.

        Args:
            record: A normalized mem0 record (post
                :class:`AnchorService` normalisation).

        Returns:
            A ``(scope, scope_id)`` pair.  Falls back to ``("user", "")``
            when the record has no recognised scope field.
        """
        if not isinstance(record, dict):
            return "user", ""
        for scope, key in (
            ("user", "user_id"),
            ("agent", "agent_id"),
            ("run", "run_id"),
        ):
            value = record.get(key)
            if isinstance(value, str) and value:
                return scope, value  # type: ignore[return-value]
        return "user", ""

    @staticmethod
    def _extract_source_messages(record: Any) -> list[dict[str, str]]:
        """Return copy-able messages from a source record, or a single blank.

        mem0 stores memories as a list of ``messages``; when the source
        record does not carry them (e.g. legacy / read-only paths) we fall
        back to the textual ``memory`` field so the copy still preserves
        content.
        """
        if not isinstance(record, dict):
            return [{"role": "user", "content": ""}]
        messages = record.get("messages")
        if isinstance(messages, list) and messages:
            normalized: list[dict[str, str]] = []
            for message in messages:
                if not isinstance(message, dict):
                    continue
                role = message.get("role")
                content = message.get("content")
                if isinstance(content, str):
                    normalized.append(
                        {
                            "role": role if isinstance(role, str) else "user",
                            "content": content,
                        }
                    )
            if normalized:
                return normalized
        memory = record.get("memory") or record.get("content")
        if isinstance(memory, str) and memory:
            return [{"role": "user", "content": memory}]
        return [{"role": "user", "content": ""}]

    @staticmethod
    def _infer_source_scope(
        metadata: dict[str, Any] | None,
    ) -> tuple[ScopeType, str]:
        """Infer a ``(scope, scope_id)`` pair from a memory's metadata.

        Memories created through the public API do not store a scope in
        metadata; this helper falls back to the safest default
        (``("user", "")``) so callers that need a real identifier can
        detect the empty id and refuse the copy.
        """
        if not isinstance(metadata, dict):
            return "user", ""
        for scope, key in (
            ("user", "user_id"),
            ("agent", "agent_id"),
            ("run", "run_id"),
        ):
            value = metadata.get(key)
            if isinstance(value, str) and value:
                return scope, value  # type: ignore[return-value]
        return "user", ""

    @staticmethod
    def _extract_impersonated_by(metadata: dict[str, Any] | None) -> str | None:
        """Return the ``impersonated_by`` stamp from metadata, or ``None``."""
        if not isinstance(metadata, dict):
            return None
        value = metadata.get(_IMPERSONATED_BY_METADATA_KEY)
        return value if isinstance(value, str) and value else None

    @staticmethod
    def _extract_copied_from(
        metadata: dict[str, Any] | None,
    ) -> CopiedFromInfo | None:
        """Reconstruct a :class:`CopiedFromInfo` from stored metadata, if any."""
        if not isinstance(metadata, dict):
            return None
        raw = metadata.get(_COPIED_FROM_METADATA_KEY)
        if not isinstance(raw, dict):
            return None
        try:
            return CopiedFromInfo.model_validate(raw)
        except Exception:
            return None

# ---------------------------------------------------------------------------
# Module-level helpers (reused by other services in future tasks)
# ---------------------------------------------------------------------------


def _extract_created_at(metadata: dict[str, Any] | None) -> str | None:
    """Return ``created_at`` from metadata, or ``None`` when not present."""
    if not isinstance(metadata, dict):
        return None
    value = metadata.get("created_at")
    return value if isinstance(value, str) else None


def _record_created_at(
    metadata: dict[str, Any] | None, record: dict[str, Any] | None
) -> str | None:
    """Return the displayed ``created_at``: top-level, then metadata, then the anchor.

    The top-level payload field comes first because mem0 ``get`` returns the
    stored ``created_at`` there, while ``metadata`` may not carry one.
    """
    if isinstance(record, dict):
        top_level = record.get("created_at")
        if isinstance(top_level, str) and top_level:
            return top_level
    created_at = _extract_created_at(metadata)
    if created_at is None and isinstance(record, dict):
        anchor = record.get("anchor")
        if isinstance(anchor, dict):
            anchor_ts = anchor.get("created_at")
            if isinstance(anchor_ts, str):
                created_at = anchor_ts
    return created_at


def _recency_for(
    record: Any, metadata: dict[str, Any] | None, now_timestamp: float
) -> float:
    """Return the retrieval service's recency score for a stored record.

    The record is shaped the way the retrieval scorer reads a candidate:
    top-level ``created_at`` first, then ``metadata``.
    """
    candidate: dict[str, Any] = dict(record) if isinstance(record, dict) else {}
    candidate["metadata"] = metadata or {}
    return _RECENCY_SCORER._recency_score(candidate, now_timestamp=now_timestamp)


def _memory_type_of(metadata: dict[str, Any] | None) -> Any:
    """Return the stored type as the retrieval service reads it: ``type``, else ``memory_type``."""
    if not isinstance(metadata, dict):
        return None
    return metadata.get("type") or metadata.get("memory_type")


def _has_usable_type(metadata: dict[str, Any] | None) -> bool:
    """Return True when the stored memory type is a non-blank string."""
    memory_type = _memory_type_of(metadata)
    return isinstance(memory_type, str) and bool(memory_type.strip())


def _created_timestamp_of(
    record: Any, metadata: dict[str, Any] | None
) -> float | None:
    """Return the displayed ``created_at`` as epoch seconds, or ``None``."""
    return HeuristicReranker._parse_timestamp(_record_created_at(metadata, record))


def _created_at_or_after(
    record: Any, metadata: dict[str, Any] | None, cutoff: float
) -> bool:
    """Return True when the displayed ``created_at`` parses to ``cutoff`` or later."""
    created_timestamp = _created_timestamp_of(record, metadata)
    return created_timestamp is not None and created_timestamp >= cutoff


def _within_created_window(
    record: Any, metadata: dict[str, Any] | None, window: AdminCreatedWindow
) -> bool:
    """Return True when the displayed ``created_at`` lies inside ``window``."""
    created_timestamp = _created_timestamp_of(record, metadata)
    return created_timestamp is not None and window.contains(created_timestamp)


def _utc_iso(timestamp: float) -> str:
    """Return epoch seconds as a UTC ISO 8601 string."""
    return datetime.fromtimestamp(timestamp, tz=timezone.utc).isoformat()


@dataclass(frozen=True)
class AdminCreatedWindow:
    """Creation-time bounds on the displayed ``created_at``, as epoch seconds.

    ``start`` is inclusive.  ``end`` is inclusive, or exclusive when
    ``end_exclusive`` is set (a date-valued upper bound covers its whole UTC
    day).  ``None`` leaves that side open.
    """

    start: float | None
    end: float | None
    end_exclusive: bool

    def contains(self, timestamp: float) -> bool:
        """Return True when ``timestamp`` lies inside the window."""
        if self.start is not None and timestamp < self.start:
            return False
        if self.end is None:
            return True
        return timestamp < self.end if self.end_exclusive else timestamp <= self.end


def _parse_created_bound(value: str, name: str) -> tuple[float, bool]:
    """Return ``(epoch seconds, is_date)`` for one ``created_*`` query value.

    A date (``2026-12-01``) is the start of that UTC day.  A datetime must
    carry an offset; a naive one is rejected.

    Raises:
        ValueError: When the value is neither form.
    """
    if _CREATED_DATE_PATTERN.fullmatch(value):
        try:
            day = date.fromisoformat(value)
        except ValueError as exc:
            raise ValueError(f"{name} is not a valid date: {value!r}") from exc
        start_of_day = datetime(day.year, day.month, day.day, tzinfo=timezone.utc)
        return start_of_day.timestamp(), True
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError(
            f"{name} must be an ISO 8601 date or offset-aware datetime: {value!r}"
        ) from exc
    if parsed.tzinfo is None:
        raise ValueError(
            f"{name} must include a UTC offset, e.g. 2026-12-01T00:00:00+01:00"
        )
    return parsed.timestamp(), False


def parse_created_window(
    created_from: str | None, created_to: str | None
) -> AdminCreatedWindow | None:
    """Build the creation window from the ``created_from`` / ``created_to`` values.

    Each value is an ISO 8601 date (a UTC day: ``created_to`` covers the whole
    day) or an offset-aware datetime (``created_to`` is an exact inclusive
    bound).  Returns ``None`` when both are omitted.

    Raises:
        ValueError: When a value is malformed or naive, or ``created_from``
            is after ``created_to``.
    """
    if created_from is None and created_to is None:
        return None
    start: float | None = None
    end: float | None = None
    end_exclusive = False
    if created_from is not None:
        start, _ = _parse_created_bound(created_from, "created_from")
    if created_to is not None:
        end, is_date = _parse_created_bound(created_to, "created_to")
        if is_date:
            end += _SECONDS_PER_DAY
            end_exclusive = True
    if start is not None and end is not None:
        empty = start >= end if end_exclusive else start > end
        if empty:
            raise ValueError("created_from must not be after created_to")
    return AdminCreatedWindow(start=start, end=end, end_exclusive=end_exclusive)


def _safe_metadata_of(record: Any) -> dict[str, Any] | None:
    """Return ``record['metadata']`` when it is a dict, else ``None``."""
    if not isinstance(record, dict):
        return None
    metadata = record.get("metadata")
    return metadata if isinstance(metadata, dict) else None


def _content_hash(content: str) -> str | None:
    """Return sha256 of the casefolded, whitespace-collapsed content.

    ``None`` when the content is blank.
    """
    normalized = " ".join(content.casefold().split())
    if not normalized:
        return None
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()


def _now_timestamp() -> float:
    """Return the current time as epoch seconds (UTC)."""
    return datetime.now(timezone.utc).timestamp()


def _extract_refreshed_at(metadata: dict[str, Any] | None) -> str | None:
    """Return ``metadata.refreshed_at`` when it parses as an ISO timestamp, else ``None``."""
    value = (metadata or {}).get(_REFRESHED_AT_METADATA_KEY)
    if HeuristicReranker._parse_timestamp(value) is None:
        return None
    return value


def _extract_refresh_count(metadata: dict[str, Any] | None) -> int:
    """Return ``metadata.refresh_count`` as a non-negative int; ``0`` when absent or malformed."""
    value = (metadata or {}).get(_REFRESH_COUNT_METADATA_KEY)
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        return 0
    return value


def _extract_decay_half_life_days(
    metadata: dict[str, Any] | None,
) -> float | None:
    """Return an explicit positive ``decay_half_life_days``, or ``None``.

    Accepts ints and floats like the retrieval service does; booleans and
    non-positive values are ignored.
    """
    if not isinstance(metadata, dict):
        return None
    value = metadata.get("decay_half_life_days")
    if isinstance(value, bool):
        # Pydantic distinguishes bool from number; reject booleans.
        return None
    if isinstance(value, (int, float)) and value > 0:
        return float(value)
    return None


def _extract_ttl_expires_at(metadata: dict[str, Any] | None) -> str | None:
    """Return ``ttl_expires_at`` from metadata, or ``None``."""
    if not isinstance(metadata, dict):
        return None
    value = metadata.get("ttl_expires_at")
    return value if isinstance(value, str) else None


__all__ = [
    "AdminService",
    "ADMIN_IMPERSONATOR",
]
