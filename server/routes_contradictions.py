"""``GET /admin/contradictions``: possible contradictions in one project, read-only.

Open like the other admin reads. It changes nothing and calls no LLM; the CMS starts a Rework
run for a chosen pair through ``POST /admin/rework/runs`` (which needs the admin token).
"""

from __future__ import annotations

import re
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request

from api_models import PROJECT_HASH_PATTERN
from api_models_contradictions import ContradictionPage
from services.contradiction_service import (
    DEFAULT_MIN_SIMILARITY,
    ContradictionService,
    clamp_min_similarity,
    pinned_pair,
)
from services.project_names import project_hash_from_scope_id
from services.runtime import get_memory_instance
from services.tracing import trace_backend_error

CONTRADICTION_LIMIT_DEFAULT: int = 20
CONTRADICTION_LIMIT_MAX: int = 100
_PROJECT_HASH = re.compile(PROJECT_HASH_PATTERN)


def build_contradictions_router() -> APIRouter:
    router = APIRouter(prefix="/admin", tags=["admin-contradictions"])
    service = ContradictionService()

    @router.get("/contradictions", response_model=ContradictionPage,
                summary="Possible contradictions: similar memories in one project whose texts differ")
    def list_contradictions(
        request: Request,
        project: str = Query(min_length=1, max_length=200),
        limit: int = Query(default=CONTRADICTION_LIMIT_DEFAULT, ge=1, le=CONTRADICTION_LIMIT_MAX),
        min_similarity: float = Query(default=DEFAULT_MIN_SIMILARITY),
    ) -> dict[str, Any]:
        project_hash = _project_hash_of(project)
        threshold = clamp_min_similarity(min_similarity)
        memory_instance = get_memory_instance(request)

        def handler() -> dict[str, Any]:
            names = request.app.state.admin_service.cached_project_names(memory_instance)
            scan = service.scan(project_hash, min_similarity=threshold, limit=limit)
            return {
                "project": {"hash": project_hash, "name": names.get(project_hash, project_hash)},
                "min_similarity": round(threshold, 2),
                "scanned": scan.scanned,
                "truncated": scan.truncated,
                "pair_total": scan.pair_total,
                "flagged_total": scan.flagged_total,
                "items": [
                    {
                        "similarity": round(pair.similarity, 4),
                        "heuristic": pair.heuristic,
                        "pinned": pinned_pair(pair),
                        "left": _memory_of(pair.left),
                        "right": _memory_of(pair.right),
                    }
                    for pair in scan.candidates
                ],
            }

        return _execute("admin_list_contradictions", handler)

    return router


def _project_hash_of(value: str) -> str:
    """Accept a 12- or 24-char project hash or a ``...:project:<hash>`` scope id."""
    candidate = (project_hash_from_scope_id(value) or value).strip().lower()
    if not _PROJECT_HASH.fullmatch(candidate):
        raise HTTPException(status_code=422, detail="project must be a project hash or a project scope id")
    return candidate


def _memory_of(record: Any) -> dict[str, Any]:
    return {
        "memory_id": record.memory_id,
        "content": record.text,
        "created_at": record.created_at or None,
        "pinned": record.pinned,
    }


def _execute(operation: str, handler: Any) -> Any:
    try:
        return handler()
    except HTTPException:
        raise
    except Exception as exc:
        trace_backend_error(operation, exc)
        raise HTTPException(status_code=500, detail=str(exc)) from exc
