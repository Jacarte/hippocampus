"""Read-only entity endpoints: entities of one memory and entity-linking coverage.

No admin token: nothing is written. A missing entity table reads as no entities, not an error.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException

from services.entity_service import entity_coverage, memory_entities
from services.tracing import trace_backend_error


def build_entities_router() -> APIRouter:
    """Return the router for ``/admin/memories/{id}/entities`` and ``/admin/entities/coverage``."""
    router = APIRouter(prefix="/admin", tags=["admin-entities"])

    @router.get("/memories/{memory_id}/entities",
                summary="Entities linked to one memory, with other memories sharing each")
    def list_memory_entities(memory_id: str) -> dict[str, Any]:
        return {"memory_id": memory_id, "entities": _execute("admin_memory_entities",
                                                             lambda: memory_entities(memory_id))}

    @router.get("/entities/coverage",
                summary="Memories with at least one entity-linking row")
    def get_entity_coverage() -> dict[str, int]:
        return _execute("admin_entity_coverage", entity_coverage)

    return router


def _execute(operation: str, handler: Any) -> Any:
    try:
        return handler()
    except Exception as exc:
        trace_backend_error(operation, exc)
        raise HTTPException(status_code=500, detail=str(exc)) from exc
