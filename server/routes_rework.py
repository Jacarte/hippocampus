"""``/admin/rework`` routes: start, list, watch and cancel runs; bulk apply or reject a run's proposals;
review, apply, reject and undo proposals.

Every route that starts a run or changes a memory requires the ``X-Admin-Token`` dependency
passed in by :func:`build_rework_router`. Reads are open, as for the other admin reads.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request

from api_models_rework import (
    ReworkBulkRequest,
    ReworkBulkResponse,
    ReworkProposalApplyRequest,
    ReworkProposalApplyResponse,
    ReworkProposalDeleteRequest,
    ReworkProposalDeleteResponse,
    ReworkProposalPage,
    ReworkRunCancelResponse,
    ReworkRunCreateRequest,
    ReworkRunCreateResponse,
    ReworkRunItem,
    ReworkRunPage,
)
from services.runtime import get_memory_instance
from services.rework_service import (
    ReworkConflictError,
    ReworkNotFoundError,
    ReworkSelectionError,
    ReworkService,
)
from services.tracing import trace_backend_error

PROPOSAL_PAGE_SIZE_MAX: int = 200
RUN_PAGE_SIZE_MAX: int = 100


def build_rework_router(require_admin_token: Callable[..., None]) -> APIRouter:
    """Return the rework router with *require_admin_token* guarding every mutating route."""
    router = APIRouter(prefix="/admin/rework", tags=["admin-rework"])
    service = ReworkService()
    token_guard = [Depends(require_admin_token)]

    @router.post("/runs", response_model=ReworkRunCreateResponse, dependencies=token_guard,
                 summary="Start a rework run for a project or a set of memories")
    def create_run(payload: ReworkRunCreateRequest, request: Request) -> dict[str, Any]:
        memory_instance = get_memory_instance(request)

        def handler() -> dict[str, Any]:
            run_id = service.create_run(
                project_hash=payload.project_hash, memory_ids=payload.memory_ids
            )
            service.start_run(memory_instance, run_id)
            return {"run_id": run_id}

        return _execute("rework_create_run", handler)

    @router.get("/runs", response_model=ReworkRunPage,
                summary="List rework runs, newest first")
    def list_runs(
        request: Request,
        page: int = Query(default=1, ge=1),
        page_size: int = Query(default=20, ge=1, le=RUN_PAGE_SIZE_MAX),
    ) -> dict[str, Any]:
        memory_instance = get_memory_instance(request)

        def handler() -> dict[str, Any]:
            names = request.app.state.admin_service.cached_project_names(memory_instance)
            return service.list_runs(page=page, page_size=page_size, project_names=names)

        return _execute("rework_list_runs", handler)

    @router.get("/runs/{run_id}", response_model=ReworkRunItem,
                summary="Progress, scope, proposal counts and bulk state of a rework run")
    def get_run(run_id: str, request: Request) -> dict[str, Any]:
        memory_instance = get_memory_instance(request)

        def handler() -> dict[str, Any]:
            names = request.app.state.admin_service.cached_project_names(memory_instance)
            return service.get_run(run_id, names)

        return _execute("rework_get_run", handler)

    @router.post("/runs/{run_id}/cancel", response_model=ReworkRunCancelResponse,
                 dependencies=token_guard, summary="Cancel a queued or running rework run")
    def cancel_run(run_id: str) -> dict[str, Any]:
        return _execute(
            "rework_cancel_run", lambda: {"state": service.cancel_run(run_id)}
        )

    @router.post("/runs/{run_id}/bulk", response_model=ReworkBulkResponse, status_code=202,
                 dependencies=token_guard,
                 summary="Apply or reject every pending proposal of a finished run in the background")
    def start_bulk(run_id: str, payload: ReworkBulkRequest, request: Request) -> dict[str, Any]:
        memory_instance = get_memory_instance(request)

        def handler() -> dict[str, Any]:
            bulk = service.start_bulk(run_id, payload.action)
            service.start_bulk_thread(memory_instance, run_id, payload.action)
            return {"bulk": bulk}

        return _execute("rework_start_bulk", handler)

    @router.post("/runs/{run_id}/bulk/cancel", response_model=ReworkBulkResponse, status_code=202,
                 dependencies=token_guard,
                 summary="Stop a running bulk action before its next proposal")
    def cancel_bulk(run_id: str) -> dict[str, Any]:
        return _execute("rework_cancel_bulk", lambda: {"bulk": service.cancel_bulk(run_id)})

    @router.get("/proposals", response_model=ReworkProposalPage,
                summary="List rework proposals with status counts for the run filter")
    def list_proposals(
        request: Request,
        status: Literal["pending", "applied", "rejected", "undone", "error", "deleted"] | None = None,
        run_id: str | None = None,
        sort: Literal["created", "confidence", "confidence_desc", "confidence_asc", "action"] = "created",
        page: int = Query(default=1, ge=1),
        page_size: int = Query(default=50, ge=1, le=PROPOSAL_PAGE_SIZE_MAX),
    ) -> dict[str, Any]:
        memory_instance = get_memory_instance(request)

        def handler() -> dict[str, Any]:
            names = request.app.state.admin_service.cached_project_names(memory_instance)
            return service.list_proposals(
                status=status,
                run_id=run_id,
                page=page,
                page_size=page_size,
                project_names=names,
                sort=sort,
            )

        return _execute("rework_list_proposals", handler)

    @router.post("/proposals/{proposal_id}/apply", response_model=ReworkProposalApplyResponse,
                 dependencies=token_guard,
                 summary="Apply a pending rework proposal")
    def apply_proposal(
        proposal_id: str,
        request: Request,
        payload: ReworkProposalApplyRequest | None = None,
    ) -> dict[str, Any]:
        memory_instance = get_memory_instance(request)
        new_text = payload.new_text if payload is not None else None

        def handler() -> dict[str, Any]:
            outcome = service.apply_proposal(memory_instance, proposal_id, new_text)
            return {"status": outcome.status, "pin_demoted": outcome.pin_demoted}

        return _execute("rework_apply_proposal", handler)

    @router.post("/proposals/{proposal_id}/reject", dependencies=token_guard,
                 summary="Reject a pending rework proposal")
    def reject_proposal(proposal_id: str) -> dict[str, Any]:
        return _execute(
            "rework_reject_proposal",
            lambda: {"status": service.reject_proposal(proposal_id)},
        )

    @router.post("/proposals/{proposal_id}/reopen", dependencies=token_guard,
                 summary="Send a rejected rework proposal back to pending")
    def reopen_proposal(proposal_id: str) -> dict[str, Any]:
        return _execute(
            "rework_reopen_proposal",
            lambda: {"status": service.reopen_proposal(proposal_id)},
        )

    @router.post("/proposals/{proposal_id}/delete", response_model=ReworkProposalDeleteResponse,
                 dependencies=token_guard,
                 summary="Delete the memories of a pending or rejected rework proposal (undoable)")
    def delete_memories(
        proposal_id: str,
        request: Request,
        payload: ReworkProposalDeleteRequest | None = None,
    ) -> dict[str, Any]:
        memory_ids = payload.memory_ids if payload is not None else None

        def handler() -> dict[str, Any]:
            deleted = service.delete_memories(proposal_id, memory_ids)
            request.app.state.admin_service.invalidate_project_directory()
            return {"status": "deleted", "deleted": deleted}

        return _execute("rework_delete_memories", handler)

    @router.post("/proposals/{proposal_id}/undo", dependencies=token_guard,
                 summary="Undo an applied rework proposal, or restore the memories of a deleted one")
    def undo_proposal(proposal_id: str, request: Request) -> dict[str, Any]:
        memory_instance = get_memory_instance(request)

        def handler() -> dict[str, Any]:
            status = service.undo_proposal(memory_instance, proposal_id)
            request.app.state.admin_service.invalidate_project_directory()
            return {"status": status}

        return _execute("rework_undo_proposal", handler)

    return router


def _execute(operation: str, handler: Callable[[], Any]) -> Any:
    try:
        return handler()
    except ReworkNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ReworkConflictError as exc:
        raise HTTPException(
            status_code=409,
            detail={"code": "rework_conflict", "message": str(exc), "retryable": False},
        ) from exc
    except ReworkSelectionError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except HTTPException:
        raise
    except Exception as exc:
        trace_backend_error(operation, exc)
        raise HTTPException(status_code=500, detail=str(exc)) from exc
