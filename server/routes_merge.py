"""``/admin`` routes for merging, moving and copying project memories, and undoing them.

Mutating routes take the same ``X-Admin-Token`` gate as pin approval; it is
passed in by :func:`create_merge_router` so this module does not import
``server``.  The preview and the manifest list are read-only and need no token.
"""

from __future__ import annotations

import uuid
from collections.abc import Callable
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Path, Request

from api_models import PROJECT_HASH_PATTERN
from api_models_merge import (
    MemoryCopyResponse,
    MemoryMoveResponse,
    MemoryTransferRequest,
    MergeManifestSummary,
    MergeUndoRequest,
    MergeUndoResponse,
    ProjectDeletePreviewResponse,
    ProjectDeleteRequest,
    ProjectDeleteResponse,
    ProjectMergePreviewRequest,
    ProjectMergePreviewResponse,
    ProjectMergeRequest,
    ProjectMergeResponse,
)
from services.project_merge_service import (
    ManifestAlreadyUndoneError,
    ManifestNotFoundError,
    MergeConflictError,
    PostgresMergeRepository,
    ProjectMergeError,
    ProjectMergeService,
    ProjectNotFoundError,
    ProjectScopeError,
    UndoConflictError,
)
from services.runtime import get_memory_instance


def _repository() -> PostgresMergeRepository:
    return PostgresMergeRepository()


def _project_names(request: Request) -> dict[str, str]:
    """``hash -> display name`` for every project, as the CMS shows them."""
    memory_instance = get_memory_instance(request)
    admin = request.app.state.admin_service
    return {entry["hash"]: entry["name"] for entry in admin.list_projects(memory_instance)}


def _service(request: Request) -> ProjectMergeService:
    admin = request.app.state.admin_service
    return ProjectMergeService(
        _repository(), admin.project_alias_store, admin.invalidate_project_directory
    )


def _run(operation: Callable[[], Any]) -> Any:
    """Map merge-service errors to HTTP status codes."""
    try:
        return operation()
    except ProjectNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ManifestNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ProjectMergeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ManifestAlreadyUndoneError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ProjectScopeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except MergeConflictError as exc:
        raise HTTPException(status_code=409, detail={
            "code": "concurrent_change", "message": str(exc), "retryable": True,
        }) from exc
    except UndoConflictError as exc:
        raise HTTPException(status_code=409, detail={
            "code": "undo_conflict",
            "message": str(exc),
            "conflicts": exc.conflicts,
            "restorable": exc.restorable,
            "can_skip_conflicts": True,
            "retryable": False,
        }) from exc


def create_merge_router(token_guard: Callable[..., None]) -> APIRouter:
    """Build the merge router; *token_guard* is the ``X-Admin-Token`` dependency."""
    router = APIRouter()

    @router.post(
        "/admin/projects/merge/preview",
        summary="Preview a project merge (read-only)",
        response_model=ProjectMergePreviewResponse,
    )
    def preview_project_merge(
        payload: ProjectMergePreviewRequest, request: Request
    ) -> dict[str, Any]:
        names = _project_names(request)
        return _run(lambda: _service(request).preview(
            payload.source_hash, payload.target_hash, names
        ))

    @router.post(
        "/admin/projects/merge",
        summary="Merge one project into another (undoable)",
        response_model=ProjectMergeResponse,
        dependencies=[Depends(token_guard)],
    )
    def merge_project(payload: ProjectMergeRequest, request: Request) -> dict[str, Any]:
        names = _project_names(request)
        return _run(lambda: _service(request).merge(
            payload.source_hash, payload.target_hash, payload.confirm_name, names
        ))

    @router.post(
        "/admin/projects/{project_hash}/delete/preview",
        summary="Preview deleting a project (read-only)",
        response_model=ProjectDeletePreviewResponse,
    )
    def preview_project_delete(
        project_hash: Annotated[str, Path(pattern=PROJECT_HASH_PATTERN)], request: Request
    ) -> dict[str, Any]:
        names = _project_names(request)
        return _run(lambda: _service(request).preview_delete(project_hash, names))

    @router.post(
        "/admin/projects/{project_hash}/delete",
        summary="Delete every memory of a project (undoable)",
        response_model=ProjectDeleteResponse,
        dependencies=[Depends(token_guard)],
    )
    def delete_project(
        project_hash: Annotated[str, Path(pattern=PROJECT_HASH_PATTERN)],
        payload: ProjectDeleteRequest,
        request: Request,
    ) -> dict[str, Any]:
        names = _project_names(request)
        return _run(lambda: _service(request).delete_project(
            project_hash, payload.confirm_name, names
        ))

    @router.post(
        "/admin/memories/move",
        summary="Move memories into another project (undoable)",
        response_model=MemoryMoveResponse,
        dependencies=[Depends(token_guard)],
    )
    def move_memories(payload: MemoryTransferRequest, request: Request) -> dict[str, Any]:
        names = _project_names(request)
        return _run(lambda: _service(request).move(
            payload.memory_ids, payload.target_hash, names
        ))

    @router.post(
        "/admin/memories/copy-to-project",
        summary="Copy memories into another project (undoable)",
        response_model=MemoryCopyResponse,
        dependencies=[Depends(token_guard)],
    )
    def copy_memories_to_project(
        payload: MemoryTransferRequest, request: Request
    ) -> dict[str, Any]:
        names = _project_names(request)
        return _run(lambda: _service(request).copy_to_project(
            payload.memory_ids, payload.target_hash, names
        ))

    @router.get(
        "/admin/merges",
        summary="List merge, move and copy manifests, newest first",
        response_model=list[MergeManifestSummary],
    )
    def list_merge_manifests(request: Request) -> list[dict[str, Any]]:
        return _run(lambda: _service(request).list_manifests())

    @router.post(
        "/admin/merges/{manifest_id}/undo",
        summary="Undo a merge, move or copy; skip_conflicts undoes the rows that still match",
        response_model=MergeUndoResponse,
        response_model_exclude_none=True,
        dependencies=[Depends(token_guard)],
    )
    def undo_merge(
        manifest_id: str,
        request: Request,
        payload: MergeUndoRequest | None = None,
    ) -> dict[str, Any]:
        try:
            canonical = str(uuid.UUID(manifest_id))
        except ValueError as exc:
            raise HTTPException(status_code=404, detail="no merge manifest") from exc
        skip_conflicts = payload.skip_conflicts if payload is not None else False
        return _run(lambda: _service(request).undo(canonical, skip_conflicts=skip_conflicts))

    return router
