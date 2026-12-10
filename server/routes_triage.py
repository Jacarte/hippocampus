"""``POST /admin/memories/{memory_id}/triage``: a read-only LLM proposal for one memory.

No admin token: the route changes nothing, and the admin applies a suggestion through the
existing pin and delete endpoints. It is still LLM-costly, so it is rate limited per process.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException, Request

from api_models_triage import TriageRequest, TriageResponse
from services.runtime import get_memory_instance
from services.tracing import trace_backend_error
from services.triage_service import (
    TriageMalformedError,
    TriageNotFoundError,
    TriageRateLimitedError,
    TriageService,
    TriageUnavailableError,
)


def build_triage_router() -> APIRouter:
    """Return the triage router; one :class:`TriageService` holds the call budget for the app."""
    router = APIRouter(prefix="/admin/memories", tags=["admin-triage"])
    service = TriageService()

    @router.post("/{memory_id}/triage", response_model=TriageResponse,
                 summary="Propose pin, delete or keep for one memory (never applied here)")
    def triage_memory(
        memory_id: str,
        request: Request,
        payload: TriageRequest | None = None,
    ) -> dict[str, Any]:
        memory_instance = get_memory_instance(request)

        def handler() -> dict[str, Any]:
            names = request.app.state.admin_service.cached_project_names(memory_instance)
            return service.triage(memory_instance, memory_id, names)

        return _execute("admin_triage_memory", handler)

    return router


def _execute(operation: str, handler: Any) -> Any:
    try:
        return handler()
    except TriageNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except TriageRateLimitedError as exc:
        raise HTTPException(
            status_code=429,
            detail=str(exc),
            headers={"Retry-After": str(exc.retry_after)},
        ) from exc
    except TriageUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except TriageMalformedError as exc:
        raise HTTPException(status_code=502, detail=f"triage model output is malformed: {exc}") from exc
    except HTTPException:
        raise
    except Exception as exc:
        trace_backend_error(operation, exc)
        raise HTTPException(status_code=500, detail=str(exc)) from exc
