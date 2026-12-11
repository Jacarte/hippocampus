from __future__ import annotations

import hmac
import logging
import os
import time
from typing import Annotated, Any, Literal

logger = logging.getLogger(__name__)

from fastapi import Depends, FastAPI, Header, HTTPException, Path, Query, Request
from fastapi.responses import JSONResponse, RedirectResponse

from services.codex_memory import memory_from_config

from api_models import (
    PROJECT_HASH_PATTERN,
    AdminMemoryCopyRequest,
    AdminProjectAliasRequest,
    AdminMemoryCreateRequest,
    AdminMemoryPinRequest,
    AdminMemorySort,
    AdminMemoryUpdateRequest,
    AdminMemoryVisitRequest,
    AdminRecentWindow,
    AdminScopesResponse,
    CapabilitiesResponse,
    MemoryCreate,
    RetrieveRequest,
    SearchRequest,
    ScopeType,
    UnifiedQueryRequest,
)
from services.admin_service import (
    AdminCreatedWindow,
    AdminMemoryNotFoundError,
    AdminService,
    parse_created_window,
)
from routes_contradictions import build_contradictions_router
from routes_merge import create_merge_router
from routes_rework import build_rework_router
from routes_entities import build_entities_router
from routes_triage import build_triage_router
from services.project_merge_service import ensure_merge_schema
from services.rework_service import ensure_rework_schema
from services.anchor_service import AnchorService
from services.memory_service import MemoryService
from services.mem0_compat import MemoryWriteError
from services.write_receipts import WriteConflictError, WritePendingError
from services.query_service import QueryService
from services.retrieval_service import RetrievalService, get_decay_settings_from_env
from services.runtime import (
    MemoryFactory,
    get_memory_instance,
    get_runtime_options,
    initialize_memory,
)
from services.tracing import (
    bind_request_id,
    reset_request_id,
    resolve_request_id,
    trace_backend_error,
    trace_backend_request_complete,
    trace_backend_request_start,
)
from prometheus_client import make_asgi_app
from services.metrics import http_request_duration_seconds, http_requests_total

logging.basicConfig(
    level=logging.INFO, format="%(asctime)s - %(levelname)s - %(message)s"
)


def ensure_admin_tables() -> None:
    """Create the rework and merge tables before grafana-pg-init grants read access to them.

    Each table gets its own try: a failed rework schema must not stop the merge table, which
    grafana-pg-init waits for. A failure is logged, not raised: both services also create their
    tables on first use.
    """
    try:
        ensure_rework_schema()
    except Exception:
        logger.exception("rework tables could not be created at startup")
    try:
        ensure_merge_schema()
    except Exception:
        logger.exception("merge tables could not be created at startup")


def create_app(
    *, memory_factory: MemoryFactory = memory_from_config, startup_enabled: bool = True
) -> FastAPI:
    app = FastAPI(
        title="Mem0 REST API",
        description="A REST API for managing and searching memories for your AI Agents and Apps.",
        version="1.0.0",
    )
    app.state.memory_factory = memory_factory
    app.state.memory = None
    app.state.memory_config = None
    # One shared RetrievalService so ranking configuration cannot diverge
    # between endpoints.  Safe to share: it holds configuration only, with no
    # per-request mutable state.  Decay settings are read here, at app
    # construction, so tests can set the env before calling create_app.
    decay_enabled, decay_weight = get_decay_settings_from_env()
    _retrieval = RetrievalService(
        decay_enabled=decay_enabled,
        decay_weight=decay_weight,
    )
    app.state.memory_service = MemoryService(
        retrieval_service=_retrieval,
        anchor_service=AnchorService(),
    )
    app.state.query_service = QueryService(retrieval_service=_retrieval)
    app.state.admin_service = AdminService()

    @app.middleware("http")
    async def correlation_id_middleware(request: Request, call_next: Any) -> Any:
        request_id = resolve_request_id(request.headers)
        request.state.request_id = request_id
        started_at = time.perf_counter()
        token = bind_request_id(request_id)
        trace_backend_request_start(request.method, request.url.path)
        try:
            response = await call_next(request)
        except Exception:
            latency_ms = (time.perf_counter() - started_at) * 1000
            http_requests_total.labels(
                method=request.method, path=request.url.path, status_code=500
            ).inc()
            http_request_duration_seconds.labels(
                method=request.method, path=request.url.path
            ).observe(latency_ms / 1000)
            trace_backend_request_complete(
                request.method,
                request.url.path,
                status_code=500,
                latency_ms=latency_ms,
            )
            raise
        else:
            response.headers["X-Correlation-ID"] = request_id
            latency_ms = (time.perf_counter() - started_at) * 1000
            http_requests_total.labels(
                method=request.method, path=request.url.path, status_code=response.status_code
            ).inc()
            http_request_duration_seconds.labels(
                method=request.method, path=request.url.path
            ).observe(latency_ms / 1000)
            trace_backend_request_complete(
                request.method,
                request.url.path,
                status_code=response.status_code,
                latency_ms=latency_ms,
            )
            return response
        finally:
            reset_request_id(token)

    class _PrometheusASGI:
        """Wraps the Prometheus ASGI app so Starlette routes it correctly.

        ``make_asgi_app()`` returns a closure (function), which ``Route`` treats
        as a regular request handler ``func(request) -> response`` and calls
        with the wrong signature.  Wrapping it in a class makes ``Route``
        detect it as an ASGI callable and invoke it with ``(scope, receive,
        send)`` instead — no trailing-slash redirect, no signature mismatch.
        """

        def __init__(self) -> None:
            self._app = make_asgi_app()

        async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
            await self._app(scope, receive, send)

    app.add_route(
        "/metrics", _PrometheusASGI(), methods=["GET"], include_in_schema=False
    )

    if startup_enabled:

        @app.on_event("startup")
        def startup_initialize_memory() -> None:
            initialize_memory(app)
            ensure_admin_tables()

    @app.get("/", summary="Redirect to documentation", include_in_schema=False)
    def home() -> RedirectResponse:
        return RedirectResponse(url="/docs")

    @app.get("/health", summary="Health check")
    def health() -> dict[str, str]:
        return {"status": "healthy", "service": "mem0-api"}

    @app.post(
        "/configure",
        summary="Configure Mem0",
        dependencies=[Depends(require_pin_admin_token)],
    )
    def set_config(config: dict[str, Any], request: Request) -> dict[str, str]:
        return _execute_service_call(
            "set_config",
            lambda: request.app.state.memory_service.configure(request.app, config),
        )

    @app.post("/memories", summary="Create memories")
    def add_memory(memory_create: MemoryCreate, request: Request) -> JSONResponse:
        memory_instance = get_memory_instance(request)
        response = _execute_service_call(
            "add_memory",
            lambda: request.app.state.memory_service.add(
                memory_instance, memory_create,
                runtime_config=request.app.state.memory_config,
            ),
        )
        return JSONResponse(content=response)

    @app.get("/memories", summary="Get memories")
    def get_all_memories(
        request: Request,
        user_id: str | None = None,
        run_id: str | None = None,
        agent_id: str | None = None,
    ) -> Any:
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "get_all_memories",
            lambda: request.app.state.memory_service.get_all(
                memory_instance,
                user_id=user_id,
                run_id=run_id,
                agent_id=agent_id,
            ),
        )

    @app.get("/memories/{memory_id}", summary="Get a memory")
    def get_memory(memory_id: str, request: Request) -> Any:
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "get_memory",
            lambda: request.app.state.memory_service.get(memory_instance, memory_id),
        )

    @app.post("/search", summary="Search memories")
    def search_memories(search_req: SearchRequest, request: Request) -> Any:
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "search_memories",
            lambda: request.app.state.memory_service.search(
                memory_instance, search_req
            ),
        )

    @app.post("/retrieve", summary="Retrieve memories")
    def retrieve_memories(retrieve_req: RetrieveRequest, request: Request) -> Any:
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "retrieve_memories",
            lambda: request.app.state.memory_service.retrieve(
                memory_instance, retrieve_req
            ),
        )

    @app.put("/memories/{memory_id}", summary="Update a memory")
    def update_memory(
        memory_id: str, updated_memory: dict[str, Any], request: Request
    ) -> Any:
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "update_memory",
            lambda: request.app.state.memory_service.update(
                memory_instance, memory_id, updated_memory
            ),
        )

    @app.get("/memories/{memory_id}/history", summary="Get memory history")
    def memory_history(memory_id: str, request: Request) -> Any:
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "memory_history",
            lambda: request.app.state.memory_service.history(
                memory_instance, memory_id
            ),
        )

    @app.delete("/memories/{memory_id}", summary="Delete a memory")
    def delete_memory(memory_id: str, request: Request) -> dict[str, str]:
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "delete_memory",
            lambda: request.app.state.memory_service.delete(memory_instance, memory_id),
        )

    @app.delete(
        "/memories",
        summary="Delete all memories",
        dependencies=[Depends(require_pin_admin_token)],
    )
    def delete_all_memories(
        request: Request,
        user_id: str | None = None,
        run_id: str | None = None,
        agent_id: str | None = None,
    ) -> dict[str, str]:
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "delete_all_memories",
            lambda: request.app.state.memory_service.delete_all(
                memory_instance,
                user_id=user_id,
                run_id=run_id,
                agent_id=agent_id,
            ),
        )

    @app.post(
        "/reset",
        summary="Reset all memories",
        dependencies=[Depends(require_pin_admin_token)],
    )
    def reset_memory(request: Request) -> dict[str, str]:
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "reset_memory",
            lambda: request.app.state.memory_service.reset(memory_instance),
        )

    @app.post("/query", summary="Query the memory store")
    def unified_query(query_req: UnifiedQueryRequest, request: Request) -> Any:
        """Return normalized memory hits for ``memory_store`` or its ``all`` alias.

        Pydantic rejects unsupported file-corpus selectors before this handler.
        If memory has not initialized, the query service returns an empty,
        non-degraded response. Unlike ``/search`` and ``/retrieve``, this route
        applies its own score threshold and normalized response contract.
        """
        try:
            memory_instance = get_memory_instance(request)
        except Exception:
            memory_instance = None
        logger.info(
            "query user_id=%s corpora=%s query=%r",
            query_req.user_id,
            query_req.corpora,
            query_req.query,
        )
        return _execute_service_call(
            "unified_query",
            lambda: request.app.state.query_service.query(
                query_text=query_req.query,
                corpora=query_req.corpora,
                limit=query_req.limit,
                memory_instance=memory_instance,
                user_id=query_req.user_id,
                min_score_memory=query_req.min_score_memory,
                # ``project`` only labels observability events; forward it
                # solely when the caller supplied one.
                **({"project": query_req.project} if query_req.project else {}),
            ),
        )

    @app.get("/query/capabilities", summary="Describe query capabilities")
    def query_capabilities(request: Request) -> Any:
        """Describe only ``/query`` memory-store behavior.

        The response intentionally excludes the distinct ``/search`` and
        ``/retrieve`` contracts and advertises no file-corpus capability.
        """
        return _execute_service_call(
            "query_capabilities",
            lambda: CapabilitiesResponse(
                memory_store={
                    "lexical": True,
                    "semantic": True,
                    "rerank": False,
                },
            ).model_dump(),
        )

    # ------------------------------------------------------------------
    # Admin CMS routes (additive — no changes to public endpoints)
    # ------------------------------------------------------------------
    # Handlers are thin; every method delegates to AdminService which
    # owns audit stamping, visit persistence, and orchestration rules.
    # ------------------------------------------------------------------

    @app.get("/admin/health", summary="Admin CMS health check")
    def admin_health(request: Request) -> dict[str, Any]:
        """Return a readiness metadata payload for the admin CMS surface.

        Unlike ``GET /health`` (which reports public API status), this
        endpoint returns admin-specific metadata such as the bound visit
        store path.

        Returns:
            A dict with ``status`` (``"ok"``), ``service``
            (``"admin-cms"``), and ``visit_db_path`` (the SQLite path).
        """
        return _execute_service_call(
            "admin_health",
            lambda: request.app.state.admin_service.health(),
        )

    @app.get(
        "/admin/scopes",
        summary="Admin list known scope identifiers",
        response_model=AdminScopesResponse,
    )
    def admin_list_scopes(request: Request) -> AdminScopesResponse:
        """Return distinct user, agent, run, and project identifiers.

        The endpoint tries multiple strategies to enumerate all stored
        memories (since mem0's ``get_all()`` requires an identifier) and
        extracts distinct scope values from the results.

        Returns:
            An :class:`AdminScopesResponse` with ``users``, ``agents``,
            ``runs``, and ``projects`` lists (sorted, no duplicates).
            Lists are empty when no memories are stored or no strategy
            succeeds.
        """
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "admin_list_scopes",
            lambda: request.app.state.admin_service.list_scopes(memory_instance),
        )

    @app.get("/admin/memories", summary="Admin list memories")
    def admin_list_memories(
        request: Request,
        scope: ScopeType | None = None,
        scope_id: str | None = None,
        page: int = Query(default=1, ge=1, description="Page number (1-indexed)."),
        page_size: int = Query(
            default=20,
            ge=1,
            le=100,
            description="Items per page (max 100).",
        ),
        query: str | None = Query(
            default=None,
            description=(
                "Optional case-insensitive substring filter applied to "
                "the extracted memory content.  Whitespace-only is treated "
                "as no filter.  The filter is applied before pagination."
            ),
        ),
        type: str | None = Query(
            default=None,
            description=(
                "Optional case-insensitive exact filter on "
                "metadata.type. Whitespace-only is treated as no filter."
            ),
        ),
        project: str | None = Query(
            default=None,
            description=(
                "Optional case-insensitive exact filter on metadata.project "
                "or metadata.project_id, or on the project hash (exact) or its "
                "resolved name (case-insensitive). Whitespace-only is treated "
                "as no filter."
            ),
        ),
        pinned: Literal["true", "pending"] | None = Query(
            default=None,
            description=(
                "Optional pin-state filter on metadata.pinned: 'true' for "
                "approved pins, 'pending' for requested pins."
            ),
        ),
        type_missing: bool = Query(
            default=False,
            description=(
                "When true, keep only memories without a usable metadata.type "
                "(absent, blank, or not a string)."
            ),
        ),
        stale: bool = Query(
            default=False,
            description=(
                "When true, keep only memories whose retrieval recency is "
                "below 0.05."
            ),
        ),
        duplicate: bool = Query(
            default=False,
            description=(
                "When true, keep only memories whose normalized content "
                "(casefolded, whitespace collapsed) occurs more than once."
            ),
        ),
        recent: AdminRecentWindow | None = Query(
            default=None,
            description=(
                "Keep only memories created within the last '24h' or '7d', "
                "the same windows as the worklist summary's recent_24h and "
                "recent_7d. Omitted means no filter. Combines with the other "
                "filters and with sort."
            ),
        ),
        sort: AdminMemorySort | None = Query(
            default=None,
            description=(
                "Sort order: 'created_desc', 'created_asc' (by created_at, "
                "undated last) or 'recency_asc' (most stale first). Omitted "
                "keeps the store order."
            ),
        ),
        created_from: str | None = Query(
            default=None, description=_CREATED_FROM_DESCRIPTION
        ),
        created_to: str | None = Query(
            default=None, description=_CREATED_TO_DESCRIPTION
        ),
        pinned_first: bool = Query(
            default=False,
            description=(
                "When true, order the whole filtered result before paging: "
                "approved pins first, then pending pins, then the rest. "
                "Within each rank 'sort' applies; without 'sort' newest "
                "created first. Filters and total_items are unchanged. "
                "Response pinned_total counts the approved pins across all pages."
            ),
        ),
        visited: Literal["visited", "never"] | None = Query(
            default=None,
            description=(
                "Visit filter: 'visited' keeps memories with at least one "
                "recorded visit, 'never' keeps memories with none. Omitted "
                "means no filter. Applied before pagination; total_items and "
                "pinned_total reflect it."
            ),
        ),
        run_id: str | None = Query(
            default=None,
            description=(
                "Session filter: exact match on the top-level run_id (the pi "
                "session id). Whitespace-only is treated as no filter. Applied "
                "before pagination."
            ),
        ),
    ) -> dict[str, Any]:
        """Return a paginated list of memories, optionally filtered by scope.

        When ``scope`` and ``scope_id`` are both provided the response is
        scoped to that particular user/agent/run.  When either is omitted
        the endpoint returns **all** memories across all scopes, with each
        item carrying its own ``scope``/``scope_id`` inferred from the
        stored record.

        The response mirrors :class:`AdminMemoryListResponse` and
        includes per-memory popularity and freshness raw fields for the
        CMS.  Each item carries a Pydantic
        :class:`AdminPopularityInfo` / :class:`AdminFreshnessInfo` pair.

        Args:
            scope: ``"user"`` / ``"agent"`` / ``"run"``.  When omitted
                all scopes are returned.
            scope_id: Identifier within the chosen scope.  When omitted
                all scopes are returned.
            page: 1-indexed page number.
            page_size: Items per page (clamped to 100).
            query: Optional case-insensitive substring filter on
                ``content``; ``None`` or whitespace-only means no filter.
            type: Optional case-insensitive exact filter on
                ``metadata.type``.
            project: Optional case-insensitive exact filter on
                ``metadata.project`` or ``metadata.project_id``, or on the
                project hash or resolved name.

        Returns:
            Paginated dict with ``items``, ``page``, ``page_size``,
            ``total_items``, ``total_pages`` and ``pinned_total`` keys.
        """
        created_window = _parse_created_window_or_422(created_from, created_to)
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "admin_list_memories",
            lambda: request.app.state.admin_service.list_memories(
                memory_instance,
                scope=scope,
                scope_id=scope_id,
                page=page,
                page_size=page_size,
                query=query,
                type=type,
                project=project,
                pinned=pinned,
                type_missing=type_missing,
                stale=stale,
                duplicate=duplicate,
                recent=recent,
                sort=sort,
                created_window=created_window,
                pinned_first=pinned_first,
                visited=visited,
                run_id=run_id,
            ),
        )

    @app.get(
        "/admin/worklist/summary",
        summary="Admin worklist queue counts",
    )
    def admin_worklist_summary(
        request: Request,
        created_from: str | None = Query(
            default=None, description=_CREATED_FROM_DESCRIPTION
        ),
        created_to: str | None = Query(
            default=None, description=_CREATED_TO_DESCRIPTION
        ),
    ) -> dict[str, int]:
        """Return the worklist queue counts from one scan of the corpus.

        Keys: ``total``, ``pending``, ``untyped``, ``stale``, ``duplicates``,
        ``recent_24h``, ``recent_7d``.  Each count matches the ``total_items``
        of the equivalent ``GET /admin/memories`` query.  ``created_from`` /
        ``created_to`` narrow every count to that creation window.
        """
        created_window = _parse_created_window_or_422(created_from, created_to)
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "admin_worklist_summary",
            lambda: request.app.state.admin_service.worklist_summary(
                memory_instance, created_window
            ),
        )

    @app.get(
        "/admin/memories/created-range",
        summary="Admin earliest and latest created_at in the corpus",
    )
    def admin_memories_created_range(request: Request) -> dict[str, str | None]:
        """Return ``{earliest, latest}``: the UTC ISO 8601 bounds of ``created_at``.

        Both are ``null`` when no memory has a parseable ``created_at``.  Use it
        to bound the ``created_from`` / ``created_to`` pickers.
        """
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "admin_memories_created_range",
            lambda: request.app.state.admin_service.created_range(memory_instance),
        )

    @app.get(
        "/admin/projects",
        summary="Admin list projects with names and memory counts",
    )
    def admin_list_projects(request: Request) -> list[dict[str, Any]]:
        """Return every project hash with its readable name and memory count.

        Sorted by ``count`` descending.  ``source`` is one of ``alias``,
        ``derived``, ``legacy`` or ``unknown``.
        """
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "admin_list_projects",
            lambda: request.app.state.admin_service.list_projects(memory_instance),
        )

    @app.put("/admin/projects/{project_hash}", summary="Admin rename a project")
    def admin_set_project_alias(
        project_hash: Annotated[str, Path(pattern=PROJECT_HASH_PATTERN)],
        payload: AdminProjectAliasRequest,
        request: Request,
    ) -> dict[str, Any]:
        """Save a readable name for a project hash.

        Returns:
            The project entry (``hash``, ``name``, ``source``, ``count``).

        Raises:
            HTTPException 422: When ``name`` is not 1-80 characters after
                trimming, or ``project_hash`` is not a 12- or 24-char hex hash.
        """
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "admin_set_project_alias",
            lambda: request.app.state.admin_service.set_project_alias(
                memory_instance, project_hash, payload.name
            ),
        )

    @app.delete(
        "/admin/projects/{project_hash}",
        summary="Admin remove a project's saved name",
    )
    def admin_delete_project_alias(
        project_hash: Annotated[str, Path(pattern=PROJECT_HASH_PATTERN)],
        request: Request,
    ) -> dict[str, Any]:
        """Remove the saved name for a project hash.

        Returns:
            The project entry after removal, resolved from the remaining sources.

        Raises:
            HTTPException 404: When no alias is saved for the hash.
        """
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "admin_delete_project_alias",
            lambda: request.app.state.admin_service.delete_project_alias(
                memory_instance, project_hash
            ),
        )

    @app.post("/admin/memories", summary="Admin create memory")
    def admin_create_memory(
        payload: AdminMemoryCreateRequest, request: Request
    ) -> dict[str, Any]:
        """Create a memory under the admin scope with audit stamping.

        The payload specifies ``scope``, ``scope_id``, ``messages``, and
        optional ``metadata``.  ``impersonated_by=admin`` is stamped by
        :class:`AdminService` before the write reaches mem0.

        Returns:
            A dict shaped like :class:`AdminMemoryCreateResponse` with
            ``memory_id``, ``scope``, ``scope_id``, ``messages``,
            ``metadata``, and ``impersonated_by``.
        """
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "admin_create_memory",
            lambda: request.app.state.admin_service.create_memory(
                memory_instance, payload
            ),
        )

    @app.get("/admin/memories/{memory_id}", summary="Admin get memory detail")
    def admin_get_memory(memory_id: str, request: Request) -> dict[str, Any]:
        """Return full detail for a single memory, including audit provenance.

        Args:
            memory_id: Identifier of the memory to retrieve.

        Returns:
            A dict shaped like :class:`AdminMemoryDetailResponse` with
            ``memory_id``, ``scope``, ``scope_id``, ``content``,
            ``metadata``, ``popularity``, ``freshness``, and ``audit``.

        Raises:
            HTTPException 404: When *memory_id* does not exist.
        """
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "admin_get_memory",
            lambda: request.app.state.admin_service.get_memory(
                memory_instance, memory_id
            ),
        )

    @app.put("/admin/memories/{memory_id}", summary="Admin update memory")
    def admin_update_memory(
        memory_id: str, payload: AdminMemoryUpdateRequest, request: Request
    ) -> dict[str, Any]:
        """Update a memory's messages and/or metadata under the admin scope.

        ``impersonated_by=admin`` is re-stamped on the metadata, and any
        prior ``copied_from`` provenance is preserved unless the new
        metadata explicitly overrides it (the request replaces
        ``metadata`` wholesale — there is no field-level merge).

        Compare with ``POST /admin/memories`` (no source) and
        ``POST /admin/memories/{memory_id}/copy`` (creates a new memory
        under a different scope) — update is the only flow that mutates
        an existing record's content/metadata in place.

        Args:
            memory_id: Identifier of the memory to update.
            payload: Updated ``messages`` and optional ``metadata``.

        Returns:
            A dict shaped like :class:`AdminMemoryDetailResponse` with
            the updated fields plus audit block.

        Raises:
            HTTPException 422: When ``messages`` is empty or any message
                has an invalid role (validated by Pydantic).
            HTTPException 400: When *memory_id* does not exist (raised by
                the service's ``ValueError``).
        """
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "admin_update_memory",
            lambda: request.app.state.admin_service.update_memory(
                memory_instance, memory_id, payload
            ),
        )

    @app.delete("/admin/memories/empty", summary="Delete all empty memories")
    def admin_delete_empty_memories(request: Request) -> dict[str, Any]:
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "admin_delete_empty_memories",
            lambda: request.app.state.admin_service.delete_empty_memories(
                memory_instance
            ),
        )

    @app.delete("/admin/memories/{memory_id}", summary="Admin delete memory")
    def admin_delete_memory(memory_id: str, request: Request) -> dict[str, Any]:
        """Delete a memory by id under the admin scope.

        Deletion is intentionally separate from the copy flow: copy
        creates a new record under the target scope without touching the
        source, while delete removes the record entirely.  The two
        endpoints are not coupled.

        Args:
            memory_id: Identifier of the memory to delete.

        Returns:
            A dict with ``memory_id`` and ``deleted=True``.

        Raises:
            HTTPException 400: When *memory_id* does not exist (raised by
                the service's ``ValueError``).
        """
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "admin_delete_memory",
            lambda: request.app.state.admin_service.delete_memory(
                memory_instance, memory_id
            ),
        )

    @app.post(
        "/admin/memories/{memory_id}/copy",
        summary="Admin copy memory to a different scope",
    )
    def admin_copy_memory(
        memory_id: str, payload: AdminMemoryCopyRequest, request: Request
    ) -> dict[str, Any]:
        """Copy a memory into a new scope with full provenance stamping.

        Read-source → create-target semantics: the source memory is **not**
        mutated, deleted, or rebound.  A new memory is created in the
        target scope with the source's messages and metadata, stamped with
        both ``impersonated_by=admin`` and the
        ``copied_from={ source_memory_id, source_scope, source_scope_id }``
        provenance object.

        Compare with ``POST /admin/memories`` (no source — new memory
        only), ``PUT /admin/memories/{memory_id}`` (mutates an existing
        record), and ``DELETE /admin/memories/{memory_id}`` (removes the
        record) — copy is the only flow that introduces a new memory under
        a different scope while preserving the source.

        Args:
            memory_id: Identifier of the source memory to copy.
            payload: ``target_scope`` and ``target_scope_id`` (both
                validated by :class:`AdminMemoryCopyRequest`).

        Returns:
            A dict shaped like :class:`AdminMemoryCopyResponse` with
            ``source_memory_id``, ``target_memory_id``,
            ``target_scope``, ``target_scope_id``, ``copied_from``, and
            ``impersonated_by``.

        Raises:
            HTTPException 422: When ``target_scope`` is not a valid
                scope literal or ``target_scope_id`` is missing.
            HTTPException 400: When the source memory does not exist
                (raised by the service's ``ValueError``).
        """
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "admin_copy_memory",
            lambda: request.app.state.admin_service.copy_memory(
                memory_instance, memory_id, payload
            ),
        )

    @app.post(
        "/admin/memories/{memory_id}/pin",
        summary="Admin approve, reject or unpin a memory's pin",
        dependencies=[Depends(require_pin_admin_token)],
    )
    def admin_set_memory_pin(
        memory_id: str, payload: AdminMemoryPinRequest, request: Request
    ) -> dict[str, Any]:
        """Apply an admin pin decision to a memory.

        ``approve`` sets ``metadata.pinned`` to ``true`` (from any state);
        ``reject`` and ``unpin`` clear it to ``null``. This is the only path
        that can store ``pinned: true``. Agent writes are coerced to
        ``"pending"`` and generic admin edits keep the existing value.

        Args:
            memory_id: Identifier of the memory to decide on.
            payload: ``decision`` - ``approve``, ``reject`` or ``unpin``.

        Returns:
            A dict shaped like :class:`AdminMemoryDetailResponse`.

        Raises:
            HTTPException 401: When ``X-Admin-Token`` is missing or wrong.
            HTTPException 503: When ``MEM0_ADMIN_TOKEN`` is unset or empty.
            HTTPException 404: When the memory does not exist.
        """
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "admin_set_memory_pin",
            lambda: request.app.state.admin_service.set_memory_pin(
                memory_instance, memory_id, payload.decision
            ),
        )

    @app.post(
        "/admin/memories/{memory_id}/keep",
        summary="Admin mark a memory as kept (no decay)",
    )
    def admin_keep_memory(memory_id: str, request: Request) -> dict[str, Any]:
        """Mark a memory so it does not decay.

        Sets ``metadata.decay_half_life_days`` to 3650 and leaves the text and
        ``pinned`` untouched.  No admin token is required.

        Returns:
            A dict shaped like :class:`AdminMemoryDetailResponse`.

        Raises:
            HTTPException 404: When the memory does not exist.
        """
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "admin_keep_memory",
            lambda: request.app.state.admin_service.keep_memory(
                memory_instance, memory_id
            ),
        )

    @app.post(
        "/admin/memories/{memory_id}/refresh",
        summary="Admin refresh a memory's decay age",
    )
    def admin_refresh_memory(memory_id: str, request: Request) -> dict[str, Any]:
        """Make a memory rank as new again without changing its created date.

        Sets ``metadata.refreshed_at`` to now and increments
        ``metadata.refresh_count``.  Text, ``created_at``, ``type``, ``pinned``,
        the explicit half-life and ``ttl_expires_at`` are left untouched.  No
        admin token is required.

        Returns:
            A dict shaped like :class:`AdminMemoryDetailResponse`.

        Raises:
            HTTPException 404: When the memory does not exist.
        """
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "admin_refresh_memory",
            lambda: request.app.state.admin_service.refresh_memory(
                memory_instance, memory_id
            ),
        )

    @app.post(
        "/admin/memories/{memory_id}/visits",
        summary="Admin record a visit for a memory",
    )
    def admin_record_visit(
        memory_id: str, payload: AdminMemoryVisitRequest, request: Request
    ) -> dict[str, Any]:
        """Record a visit event through the dedicated visit telemetry store.

        Unlike ``GET /admin/memories/{memory_id}``, this endpoint
        explicitly writes a visit event.  The underlying memory metadata is
        **not** mutated — only the visit store is updated.

        Args:
            memory_id: Identifier of the memory being visited.
            payload: ``reason`` — one of ``"detail_open"``,
                ``"edit_save"``, or ``"copy_source"``.

        Returns:
            A dict shaped like :class:`AdminMemoryVisitResponse` with
            ``memory_id``, ``total_visits``, ``last_visited_at``, and
            ``reason``.

        Raises:
            HTTPException 404: When the memory does not exist.
        """
        memory_instance = get_memory_instance(request)
        return _execute_service_call(
            "admin_record_visit",
            lambda: request.app.state.admin_service.record_visit(
                memory_instance, memory_id, payload.reason
            ),
        )

    app.include_router(create_merge_router(require_pin_admin_token))
    app.include_router(build_rework_router(require_pin_admin_token))
    app.include_router(build_triage_router())
    app.include_router(build_contradictions_router())
    app.include_router(build_entities_router())
    return app


def require_pin_admin_token(
    x_admin_token: Annotated[str | None, Header()] = None,
) -> None:
    """Gate pin approval and the legacy wipe routes behind ``MEM0_ADMIN_TOKEN``.

    The token is read per request and compared in constant time. It is never
    logged or emitted in events. Fails closed: an unset or blank
    ``MEM0_ADMIN_TOKEN`` rejects every gated request with 503 (the detail text
    still names pin approval).
    """
    expected = os.environ.get("MEM0_ADMIN_TOKEN", "").strip()
    if not expected:
        raise HTTPException(
            status_code=503,
            detail="pin approval disabled: set MEM0_ADMIN_TOKEN",
        )
    provided = (x_admin_token or "").encode()
    if not hmac.compare_digest(provided, expected.encode()):
        raise HTTPException(status_code=401, detail="invalid or missing X-Admin-Token")


_CREATED_FROM_DESCRIPTION = (
    "Optional lower bound on created_at (inclusive): an ISO 8601 date "
    "(a UTC day, e.g. 2026-12-01) or an offset-aware datetime (e.g. "
    "2026-12-01T00:00:00+01:00). Naive datetimes are rejected with 422. "
    "Memories without a parseable created_at are excluded when either bound is set."
)
_CREATED_TO_DESCRIPTION = (
    "Optional upper bound on created_at, inclusive: a date covers its whole "
    "UTC day, a datetime is an exact bound. Same format and 422 rules as "
    "created_from; created_from must not be after created_to."
)


def _parse_created_window_or_422(
    created_from: str | None, created_to: str | None
) -> AdminCreatedWindow | None:
    """Parse the created-date query values; a malformed or empty window is a 422."""
    try:
        return parse_created_window(created_from, created_to)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


def _execute_service_call(operation: str, handler: Any) -> Any:
    try:
        return handler()
    except (WriteConflictError, WritePendingError) as exc:
        raise HTTPException(status_code=409, detail={
            "code": exc.code,
            "message": str(exc),
            "state": getattr(exc, "state", None),
            "retryable": False,
        }) from exc
    except MemoryWriteError as exc:
        trace_backend_error(operation, exc)
        raise HTTPException(status_code=503, detail={
            "code": "memory_write_failed",
            "message": str(exc),
            "retryable": exc.retryable,
        }) from exc
    except AdminMemoryNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except HTTPException:
        raise
    except Exception as exc:
        import traceback
        traceback.print_exc()
        trace_backend_error(operation, exc)
        raise HTTPException(status_code=500, detail=str(exc)) from exc


app = create_app()

if __name__ == "__main__":
    import uvicorn

    options = get_runtime_options()
    # uvicorn requires an import string (not an app object) to use workers>1 or reload
    needs_import_string = options.get("workers", 1) > 1 or options.get("reload", False)
    uvicorn.run("server:app" if needs_import_string else app, **options)
