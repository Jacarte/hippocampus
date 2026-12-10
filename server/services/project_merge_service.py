"""Merge, move and copy project memories, with a manifest that can undo them.

Rows live in the vector table (``mem0_memories``).  A merge or move re-scopes
rows in place: only ``payload.user_id`` and ``payload.project_id`` change, so
ids, vectors, ``created_at`` and pins are kept.  A copy inserts a new row that
reuses the source vector.  Nothing calls mem0 ``add()``, so no LLM runs.

Every operation runs in one transaction and writes a manifest row to
``mem0_merge_manifests``.  The manifest holds the old scope of each moved row,
a full snapshot (payload and vector text) of each deleted duplicate, and the
source alias that a merge removed.  :meth:`ProjectMergeService.undo` replays it
in reverse, all or nothing.

Events carry ids, hashes and counts only, never memory text.
"""

from __future__ import annotations

import json
import logging
import uuid
from collections import Counter
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import AbstractContextManager, contextmanager
from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Protocol

from .admin_service import ADMIN_IMPERSONATOR, _content_hash
from .pg_conn import transaction as pg_transaction
from .pg_conn import vector_table
from .pinned_memory import PINNED_METADATA_KEY, PINNED_PENDING, pinned_state
from .project_names import ProjectAliasStore, project_hash_from_scope_id
from .query_events import setup_events_logger

#: Table that records every merge, move and copy so it can be undone.
MANIFEST_TABLE: str = "mem0_merge_manifests"

#: Preview lists at most this many duplicate pairs (the count is always exact).
PREVIEW_DUPLICATE_LIMIT: int = 50
PREVIEW_TEXT_CHARS: int = 120
MANIFEST_LIST_LIMIT: int = 50
#: A project delete preview shows at most this many memories, text cut to the preview length.
DELETE_PREVIEW_SAMPLE: int = 5
DELETE_PREVIEW_TEXT_CHARS: int = 80

SKIP_NOT_FOUND: str = "not_found"
SKIP_SAME_PROJECT: str = "same_project"
SKIP_NOT_IN_PROJECT: str = "not_in_project"

#: Undo conflict reasons: the row is gone, or it exists but its scope changed (or its id is taken).
CONFLICT_MISSING: str = "missing"
CONFLICT_CHANGED: str = "changed_since_operation"

logger = logging.getLogger(__name__)

_PROJECT_MARKER: str = ":project:"
_COPIED_FROM_KEY: str = "copied_from"
_IMPERSONATED_BY_KEY: str = "impersonated_by"
_DATETIME_MAX: datetime = datetime.max.replace(tzinfo=timezone.utc)


class ProjectMergeError(ValueError):
    """A request that is well-formed but cannot be applied (maps to 400)."""


class ProjectNotFoundError(LookupError):
    """A project hash that the corpus does not know (maps to 404)."""


class ManifestNotFoundError(LookupError):
    """An undo for a manifest id that does not exist (maps to 404)."""


class ManifestAlreadyUndoneError(RuntimeError):
    """An undo for a manifest that was already undone (maps to 409)."""


class MergeConflictError(RuntimeError):
    """A row changed between planning and writing; the whole operation rolled back (maps to 409)."""


class ProjectScopeError(RuntimeError):
    """A project delete matched a row whose scope is not that project (maps to 409); nothing was deleted."""


class UndoConflictError(RuntimeError):
    """Rows changed since the manifest wrote them; nothing was undone (maps to 409).

    ``restorable`` counts the rows that would have been restored or re-inserted.
    """

    def __init__(self, conflicts: list[dict[str, str]], restorable: int) -> None:
        super().__init__(f"{len(conflicts)} row(s) changed since this operation")
        self.conflicts = conflicts
        self.restorable = restorable


@dataclass(frozen=True)
class ScopeRow:
    """A vector-table row as the merge planner sees it (no vector)."""

    id: str
    payload: dict[str, Any]

    @property
    def user_id(self) -> str:
        return str(self.payload.get("user_id") or "")

    @property
    def project_hash(self) -> str | None:
        return project_hash_from_scope_id(self.user_id)

    @property
    def project_id(self) -> str | None:
        value = self.payload.get("project_id")
        if isinstance(value, str) and value.strip():
            return value.strip()
        return None

    @property
    def approved_pin(self) -> bool:
        """True only for an approved pin (JSON ``true``); ``pending`` counts as unpinned."""
        return pinned_state(self.payload) is True

    @property
    def text(self) -> str:
        for key in ("data", "memory"):
            value = self.payload.get(key)
            if isinstance(value, str):
                return value
        return ""

    @property
    def content_hash(self) -> str | None:
        return _content_hash(self.text)

    @property
    def created_order(self) -> datetime:
        """``created_at`` as an aware datetime; rows without one sort last."""
        raw = self.payload.get("created_at")
        if isinstance(raw, str):
            try:
                parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
            except ValueError:
                parsed = None
            if parsed is not None:
                return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
        return _DATETIME_MAX


@dataclass(frozen=True)
class DuplicatePair:
    """Two exact copies, one kept and one deleted.

    ``pin_decided`` is true when an approved pin, not age, chose the keeper.
    """

    keep: ScopeRow
    drop: ScopeRow
    pin_decided: bool


@dataclass(frozen=True)
class MergePlan:
    duplicates: list[DuplicatePair]
    #: Source rows that stay and move to the target, oldest first.
    moved: list[ScopeRow]


@dataclass(frozen=True)
class DeletedRow:
    """Snapshot of a row removed by a merge, taken from ``DELETE ... RETURNING``."""

    id: str
    payload: dict[str, Any]
    vector: str


@dataclass(frozen=True)
class ManifestRecord:
    """A manifest; a ``delete`` manifest has no target project."""

    id: str
    kind: str
    created_at: datetime
    source_hash: str | None
    source_name: str | None
    source_alias: str | None
    target_hash: str | None
    target_name: str | None
    state: str
    moved: list[dict[str, Any]]
    deleted: list[dict[str, Any]]


@dataclass(frozen=True)
class ManifestSummary:
    id: str
    kind: str
    created_at: datetime
    source_hash: str | None
    source_name: str | None
    target_hash: str | None
    target_name: str | None
    moved: int
    deleted: int
    state: str


class MergeUnitOfWork(Protocol):
    """Row operations inside one transaction.  Guarded writes return ``False`` on a miss."""

    def scope_rows(self, project_hash: str, *, lock: bool = False) -> list[ScopeRow]: ...

    def rows_by_ids(self, memory_ids: Sequence[str]) -> dict[str, ScopeRow]: ...

    def current_user_id(self, memory_id: str) -> str | None: ...

    def move_scope(
        self, memory_id: str, expected_user_id: str, user_id: str, project_id: str | None
    ) -> bool:
        """Set ``user_id``; set ``project_id`` when given, else leave it untouched."""

    def restore_scope(
        self,
        memory_id: str,
        expected_user_id: str,
        expected_project_id: str | None,
        user_id: str,
        project_id: str | None,
    ) -> bool:
        """Set ``user_id`` and ``project_id`` if both still match the expected scope.

        A ``None`` project_id removes the key.  ``None`` expected_project_id matches a missing key.
        """

    def delete_row(self, memory_id: str, expected_user_id: str) -> DeletedRow | None: ...

    def delete_scope_rows(self, project_hash: str) -> list[DeletedRow]:
        """Delete every row of the project, returning each with its vector (one statement)."""

    def insert_row(self, memory_id: str, vector: str, payload: dict[str, Any]) -> bool:
        """Insert a row; ``False`` when the id already exists."""

    def insert_copy(
        self, new_id: str, source_id: str, expected_user_id: str, payload: dict[str, Any]
    ) -> bool:
        """Insert *payload* under *new_id* with the source row's vector."""

    def insert_manifest(self, record: ManifestRecord) -> None: ...

    def lock_manifest(self, manifest_id: str) -> ManifestRecord | None: ...

    def set_manifest_state(self, manifest_id: str, state: str) -> None: ...

    def list_manifests(self, limit: int) -> list[ManifestSummary]: ...


class MergeRepository(Protocol):
    def transaction(self) -> AbstractContextManager[MergeUnitOfWork]:
        """Yield a unit of work; commit on success, roll back on any exception."""


def _is_safe_identifier(name: str) -> bool:
    return name.replace("_", "").isalnum()


def _scope_expression(user_id: str, project_id: str | None) -> tuple[str, list[Any]]:
    expression = "jsonb_set(payload, '{user_id}', to_jsonb(%s::text))"
    params: list[Any] = [user_id]
    if project_id is not None:
        expression = "jsonb_set(" + expression + ", '{project_id}', to_jsonb(%s::text))"
        params.append(project_id)
    return expression, params


def ensure_merge_schema(manifest_table: str = MANIFEST_TABLE) -> None:
    """Create the manifest table and its count columns (idempotent; run once at server startup)."""
    if not _is_safe_identifier(manifest_table):
        raise ValueError("table names must be alphanumeric/underscore")
    with pg_transaction() as connection:
        with connection.cursor() as cursor:
            cursor.execute("SELECT pg_advisory_xact_lock(hashtext('mem0_merge_schema'))")
        unit = PostgresUnitOfWork(connection, vector_table(), manifest_table)
        unit.ensure_manifest_table()
        unit.ensure_manifest_kinds()
        unit.ensure_manifest_counts()


class PostgresUnitOfWork:
    """Raw SQL against the vector table and the manifest table on one connection."""

    def __init__(self, connection: Any, table: str, manifest_table: str) -> None:
        self._connection = connection
        self._table = table
        self._manifest = manifest_table

    def _fetch(self, sql: str, params: Sequence[Any] = ()) -> list[tuple[Any, ...]]:
        with self._connection.cursor() as cursor:
            cursor.execute(sql, tuple(params))
            return cursor.fetchall()

    def _write(self, sql: str, params: Sequence[Any]) -> int:
        with self._connection.cursor() as cursor:
            cursor.execute(sql, tuple(params))
            return cursor.rowcount

    def ensure_manifest_table(self) -> None:
        self._write(
            f"""
            CREATE TABLE IF NOT EXISTS {self._manifest} (
                id uuid PRIMARY KEY,
                kind text NOT NULL CHECK (kind IN ('merge', 'move', 'copy', 'delete')),
                created_at timestamptz NOT NULL DEFAULT now(),
                source_hash text,
                source_name text,
                source_alias text,
                target_hash text,
                target_name text,
                state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'undone')),
                moved jsonb NOT NULL DEFAULT '[]'::jsonb,
                deleted jsonb NOT NULL DEFAULT '[]'::jsonb,
                undone_at timestamptz
            )
            """,
            (),
        )

    def ensure_manifest_kinds(self) -> None:
        """Migrate a manifest table made by an older version (idempotent; run at startup only).

        Adds ``delete`` to the kind CHECK (the constraint keeps the name Postgres gave it
        on creation) and drops NOT NULL on the target, which a delete does not have.
        """
        self._write(
            f"ALTER TABLE {self._manifest} DROP CONSTRAINT IF EXISTS {self._manifest}_kind_check",
            (),
        )
        self._write(
            f"ALTER TABLE {self._manifest} ADD CONSTRAINT {self._manifest}_kind_check "
            "CHECK (kind IN ('merge', 'move', 'copy', 'delete'))",
            (),
        )
        for column in ("target_hash", "target_name"):
            self._write(f"ALTER TABLE {self._manifest} ALTER COLUMN {column} DROP NOT NULL", ())

    def ensure_manifest_counts(self) -> None:
        """Count columns for the read-only Grafana role (never the jsonb arrays, which hold memory text)."""
        for column, source in (("moved_count", "moved"), ("deleted_count", "deleted")):
            self._write(
                f"ALTER TABLE {self._manifest} ADD COLUMN IF NOT EXISTS {column} integer "
                f"GENERATED ALWAYS AS (jsonb_array_length({source})) STORED",
                (),
            )

    def scope_rows(self, project_hash: str, *, lock: bool = False) -> list[ScopeRow]:
        sql = (
            f"SELECT id::text, payload FROM {self._table} "
            "WHERE payload->>'user_id' LIKE %s"
        )
        if lock:
            sql += " FOR UPDATE"
        rows = self._fetch(sql, (f"%{_PROJECT_MARKER}{project_hash}",))
        return [ScopeRow(str(row_id), dict(payload)) for row_id, payload in rows]

    def rows_by_ids(self, memory_ids: Sequence[str]) -> dict[str, ScopeRow]:
        rows = self._fetch(
            f"SELECT id::text, payload FROM {self._table} "
            "WHERE id = ANY(%s::uuid[]) FOR UPDATE",
            (list(memory_ids),),
        )
        return {str(row_id): ScopeRow(str(row_id), dict(payload)) for row_id, payload in rows}

    def current_user_id(self, memory_id: str) -> str | None:
        rows = self._fetch(
            f"SELECT payload->>'user_id' FROM {self._table} WHERE id = %s::uuid",
            (memory_id,),
        )
        return rows[0][0] if rows else None

    def move_scope(
        self, memory_id: str, expected_user_id: str, user_id: str, project_id: str | None
    ) -> bool:
        expression, params = _scope_expression(user_id, project_id)
        return self._write(
            f"UPDATE {self._table} SET payload = {expression} "
            "WHERE id = %s::uuid AND payload->>'user_id' = %s",
            [*params, memory_id, expected_user_id],
        ) == 1

    def restore_scope(
        self,
        memory_id: str,
        expected_user_id: str,
        expected_project_id: str | None,
        user_id: str,
        project_id: str | None,
    ) -> bool:
        expression, params = _scope_expression(user_id, project_id)
        if project_id is None:
            expression = f"({expression}) - 'project_id'"
        return self._write(
            f"UPDATE {self._table} SET payload = {expression} "
            "WHERE id = %s::uuid AND payload->>'user_id' = %s "
            "AND payload->>'project_id' IS NOT DISTINCT FROM %s",
            [*params, memory_id, expected_user_id, expected_project_id],
        ) == 1

    def delete_row(self, memory_id: str, expected_user_id: str) -> DeletedRow | None:
        rows = self._fetch(
            f"DELETE FROM {self._table} "
            "WHERE id = %s::uuid AND payload->>'user_id' = %s "
            "RETURNING id::text, payload, vector::text",
            (memory_id, expected_user_id),
        )
        if not rows:
            return None
        row_id, payload, vector = rows[0]
        return DeletedRow(id=str(row_id), payload=dict(payload), vector=str(vector))

    def delete_scope_rows(self, project_hash: str) -> list[DeletedRow]:
        rows = self._fetch(
            f"DELETE FROM {self._table} WHERE payload->>'user_id' LIKE %s "
            "RETURNING id::text, payload, vector::text",
            (f"%{_PROJECT_MARKER}{project_hash}",),
        )
        return [
            DeletedRow(id=str(row_id), payload=dict(payload), vector=str(vector))
            for row_id, payload, vector in rows
        ]

    def insert_row(self, memory_id: str, vector: str, payload: dict[str, Any]) -> bool:
        return self._write(
            f"INSERT INTO {self._table} (id, vector, payload) "
            "VALUES (%s::uuid, %s::vector, %s::jsonb) ON CONFLICT (id) DO NOTHING",
            (memory_id, vector, json.dumps(payload)),
        ) == 1

    def insert_copy(
        self, new_id: str, source_id: str, expected_user_id: str, payload: dict[str, Any]
    ) -> bool:
        return self._write(
            f"INSERT INTO {self._table} (id, vector, payload) "
            f"SELECT %s::uuid, vector, %s::jsonb FROM {self._table} "
            "WHERE id = %s::uuid AND payload->>'user_id' = %s",
            (new_id, json.dumps(payload), source_id, expected_user_id),
        ) == 1

    def insert_manifest(self, record: ManifestRecord) -> None:
        self._write(
            f"INSERT INTO {self._manifest} (id, kind, source_hash, source_name, source_alias, "
            "target_hash, target_name, state, moved, deleted) "
            "VALUES (%s::uuid, %s, %s, %s, %s, %s, %s, 'active', %s::jsonb, %s::jsonb)",
            (
                record.id,
                record.kind,
                record.source_hash,
                record.source_name,
                record.source_alias,
                record.target_hash,
                record.target_name,
                json.dumps(record.moved),
                json.dumps(record.deleted),
            ),
        )

    def lock_manifest(self, manifest_id: str) -> ManifestRecord | None:
        rows = self._fetch(
            "SELECT id::text, kind, created_at, source_hash, source_name, source_alias, "
            "target_hash, target_name, state, moved, deleted "
            f"FROM {self._manifest} WHERE id = %s::uuid FOR UPDATE",
            (manifest_id,),
        )
        if not rows:
            return None
        (row_id, kind, created_at, source_hash, source_name, source_alias,
         target_hash, target_name, state, moved, deleted) = rows[0]
        return ManifestRecord(
            id=str(row_id), kind=kind, created_at=created_at, source_hash=source_hash,
            source_name=source_name, source_alias=source_alias, target_hash=target_hash,
            target_name=target_name, state=state, moved=list(moved), deleted=list(deleted),
        )

    def set_manifest_state(self, manifest_id: str, state: str) -> None:
        self._write(
            f"UPDATE {self._manifest} SET state = %s, undone_at = now() WHERE id = %s::uuid",
            (state, manifest_id),
        )

    def list_manifests(self, limit: int) -> list[ManifestSummary]:
        rows = self._fetch(
            "SELECT id::text, kind, created_at, source_hash, source_name, target_hash, "
            "target_name, jsonb_array_length(moved), jsonb_array_length(deleted), state "
            f"FROM {self._manifest} ORDER BY created_at DESC, id DESC LIMIT %s",
            (limit,),
        )
        return [
            ManifestSummary(
                id=str(row_id), kind=kind, created_at=created_at, source_hash=source_hash,
                source_name=source_name, target_hash=target_hash, target_name=target_name,
                moved=int(moved), deleted=int(deleted), state=state,
            )
            for (row_id, kind, created_at, source_hash, source_name, target_hash,
                 target_name, moved, deleted, state) in rows
        ]


class PostgresMergeRepository:
    """Runs the merge SQL on the database configured by the ``POSTGRES_*`` variables.

    ``MEM0_TEST_PG_DSN`` overrides the connection for tests.  The vector table
    is ``POSTGRES_COLLECTION`` unless *table* is given.
    """

    def __init__(self, *, table: str | None = None, manifest_table: str = MANIFEST_TABLE) -> None:
        resolved = table or vector_table()
        if not _is_safe_identifier(resolved) or not _is_safe_identifier(manifest_table):
            raise ValueError("table names must be alphanumeric/underscore")
        self._table = resolved
        self._manifest_table = manifest_table

    @contextmanager
    def transaction(self) -> Iterator[PostgresUnitOfWork]:
        with pg_transaction() as connection:
            unit = PostgresUnitOfWork(connection, self._table, self._manifest_table)
            unit.ensure_manifest_table()
            yield unit


def _retarget_user(user_id: str, target_hash: str) -> str:
    prefix, marker, _ = user_id.partition(_PROJECT_MARKER)
    if not marker:
        raise ProjectMergeError(f"memory scope {user_id!r} is not a project scope")
    return f"{prefix}{_PROJECT_MARKER}{target_hash}"


def target_project_id(target_rows: Sequence[ScopeRow]) -> str | None:
    """The project_id most target rows carry (ties: smallest), or ``None``."""
    counts = Counter(row.project_id for row in target_rows if row.project_id)
    if not counts:
        return None
    return min(counts.items(), key=lambda item: (-item[1], item[0]))[0]


def _choose_keeper(source: ScopeRow, target: ScopeRow) -> tuple[ScopeRow, ScopeRow, bool]:
    """Return ``(keep, drop, pin_decided)`` for two exact copies.

    An approved pin on one side always wins.  Otherwise the older row is kept,
    and a tie keeps the row already in the target.
    """
    if source.approved_pin != target.approved_pin:
        keep = source if source.approved_pin else target
        drop = target if keep is source else source
        return keep, drop, True
    keep = source if source.created_order < target.created_order else target
    drop = target if keep is source else source
    return keep, drop, False


def plan_merge(source: Sequence[ScopeRow], target: Sequence[ScopeRow]) -> MergePlan:
    """Pair exact duplicates across source and target and decide what moves.

    Each target row pairs with at most one source row, oldest first.  The
    loser of a pair is deleted; the source rows that are not deleted move.
    """
    target_by_hash: dict[str, list[ScopeRow]] = {}
    for row in sorted(target, key=lambda item: item.created_order):
        content_hash = row.content_hash
        if content_hash is not None:
            target_by_hash.setdefault(content_hash, []).append(row)

    taken_targets: set[str] = set()
    dropped_sources: set[str] = set()
    duplicates: list[DuplicatePair] = []
    for row in sorted(source, key=lambda item: item.created_order):
        content_hash = row.content_hash
        if content_hash is None:
            continue
        partner = next(
            (candidate for candidate in target_by_hash.get(content_hash, [])
             if candidate.id not in taken_targets),
            None,
        )
        if partner is None:
            continue
        taken_targets.add(partner.id)
        keep, drop, pin_decided = _choose_keeper(row, partner)
        duplicates.append(DuplicatePair(keep=keep, drop=drop, pin_decided=pin_decided))
        if drop.id == row.id:
            dropped_sources.add(row.id)

    moved = [row for row in sorted(source, key=lambda item: item.created_order)
             if row.id not in dropped_sources]
    return MergePlan(duplicates=duplicates, moved=moved)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _emit_event(action: str, **fields: Any) -> None:
    """Write one ``project_merge`` JSON line; never fails the request."""
    try:
        event = {"event": "project_merge", "action": action, "ts": _now_iso(), **fields}
        setup_events_logger().info(
            json.dumps(event, separators=(",", ":"), default=str, allow_nan=False)
        )
    except Exception:  # noqa: BLE001 - observability must not change the result
        return


def _known_name(names: Mapping[str, str], project_hash: str) -> str:
    name = names.get(project_hash)
    if name is None:
        raise ProjectNotFoundError(f"unknown project {project_hash!r}")
    return name


def _copy_changed(current: ScopeRow, entry: Mapping[str, Any]) -> bool:
    """True when a copy's text or pin state differs from the manifest snapshot.

    A manifest entry without a snapshot (written before snapshots existed) never matches,
    so such a copy is kept and reported rather than deleted.
    """
    return (
        "content_hash" not in entry
        or current.content_hash != entry["content_hash"]
        or pinned_state(current.payload) != entry.get("pinned")
    )


def _copied_payload(
    row: ScopeRow, new_user_id: str, project_id: str | None
) -> dict[str, Any]:
    """Payload for a copy: pin stripped, provenance stamped, timestamps reset."""
    payload = deepcopy(row.payload)
    payload.pop(PINNED_METADATA_KEY, None)
    payload["user_id"] = new_user_id
    if project_id is not None:
        payload["project_id"] = project_id
    payload[_COPIED_FROM_KEY] = {
        "source_memory_id": row.id,
        "source_scope": "user",
        "source_scope_id": row.user_id,
    }
    payload[_IMPERSONATED_BY_KEY] = ADMIN_IMPERSONATOR
    now = _now_iso()
    payload["created_at"] = now
    payload["updated_at"] = now
    return payload


class ProjectMergeService:
    """Preview, merge, move, copy and undo project memories.

    Args:
        repository: Transactional storage (Postgres in production).
        alias_store: Source aliases are removed on merge and restored on undo.
        invalidate_directory: Called after every write so the CMS project
            listing is not served from a stale cache.
    """

    def __init__(
        self,
        repository: MergeRepository,
        alias_store: ProjectAliasStore,
        invalidate_directory: Callable[[], None],
    ) -> None:
        self._repository = repository
        self._alias_store = alias_store
        self._invalidate_directory = invalidate_directory

    def preview(
        self, source_hash: str, target_hash: str, names: Mapping[str, str]
    ) -> dict[str, Any]:
        """Describe a merge without writing anything."""
        source_name = _known_name(names, source_hash)
        target_name = _known_name(names, target_hash)
        with self._repository.transaction() as unit:
            source_rows = unit.scope_rows(source_hash)
            target_rows = unit.scope_rows(target_hash)
        plan = plan_merge(source_rows, target_rows)
        project_id = target_project_id(target_rows)
        return {
            "source": {"hash": source_hash, "name": source_name, "count": len(source_rows)},
            "target": {
                "hash": target_hash,
                "name": target_name,
                "project_id": project_id,
                "count": len(target_rows),
            },
            "to_move": len(plan.moved),
            "exact_duplicates": len(plan.duplicates),
            "duplicates": [
                {
                    "keep_id": pair.keep.id,
                    "drop_id": pair.drop.id,
                    "text_preview": pair.drop.text[:PREVIEW_TEXT_CHARS],
                }
                for pair in plan.duplicates[:PREVIEW_DUPLICATE_LIMIT]
            ],
            "pinned_in_source": sum(1 for row in source_rows if row.approved_pin),
            "will_set_project_id": project_id,
        }

    def merge(
        self,
        source_hash: str,
        target_hash: str,
        confirm_name: str,
        names: Mapping[str, str],
    ) -> dict[str, Any]:
        """Move every source memory into the target and delete exact duplicates.

        Raises:
            ProjectMergeError: ``confirm_name`` is not the target's exact name.
            MergeConflictError: A planned row changed; nothing was written.
        """
        if source_hash == target_hash:
            raise ProjectMergeError("source and target must be different projects")
        source_name = _known_name(names, source_hash)
        target_name = _known_name(names, target_hash)
        if confirm_name != target_name:
            raise ProjectMergeError("confirm_name must equal the target project name exactly")
        alias_before = self._alias_store.load().get(source_hash)
        manifest_id = str(uuid.uuid4())

        with self._repository.transaction() as unit:
            source_rows = unit.scope_rows(source_hash, lock=True)
            target_rows = unit.scope_rows(target_hash, lock=True)
            plan = plan_merge(source_rows, target_rows)
            project_id = target_project_id(target_rows)
            moved = [
                self._move_row(unit, row, target_hash, project_id) for row in plan.moved
            ]
            deleted = [self._delete_duplicate(unit, pair.drop) for pair in plan.duplicates]
            unit.insert_manifest(ManifestRecord(
                id=manifest_id, kind="merge", created_at=datetime.now(timezone.utc),
                source_hash=source_hash, source_name=source_name, source_alias=alias_before,
                target_hash=target_hash, target_name=target_name, state="active",
                moved=moved, deleted=deleted,
            ))

        self._remove_alias_after_commit(source_hash)
        self._invalidate_directory()
        kept_pins = sum(1 for pair in plan.duplicates if pair.pin_decided)
        _emit_event(
            "merge", manifest_id=manifest_id, source_hash=source_hash, target_hash=target_hash,
            moved=len(moved), deleted=len(deleted), kept_pins=kept_pins,
        )
        return {
            "manifest_id": manifest_id,
            "moved": len(moved),
            "deleted_duplicates": len(deleted),
            "kept_pins": kept_pins,
        }

    def move(
        self, memory_ids: Sequence[str], target_hash: str, names: Mapping[str, str]
    ) -> dict[str, Any]:
        """Re-scope the chosen memories into the target project; ids and pins are kept."""
        _known_name(names, target_hash)
        return self._transfer_selected(memory_ids, target_hash, names, kind="move")

    def copy_to_project(
        self, memory_ids: Sequence[str], target_hash: str, names: Mapping[str, str]
    ) -> dict[str, Any]:
        """Insert a copy of each chosen memory in the target project."""
        _known_name(names, target_hash)
        return self._transfer_selected(memory_ids, target_hash, names, kind="copy")

    def _transfer_selected(
        self,
        memory_ids: Sequence[str],
        target_hash: str,
        names: Mapping[str, str],
        *,
        kind: str,
    ) -> dict[str, Any]:
        target_name = _known_name(names, target_hash)
        manifest_id = str(uuid.uuid4())
        skipped: list[dict[str, str]] = []
        entries: list[dict[str, Any]] = []
        with self._repository.transaction() as unit:
            target_rows = unit.scope_rows(target_hash, lock=True)
            project_id = target_project_id(target_rows)
            rows = unit.rows_by_ids(memory_ids)
            source_hashes: set[str | None] = set()
            for memory_id in dict.fromkeys(memory_ids):
                row = rows.get(memory_id)
                if row is None:
                    skipped.append({"id": memory_id, "reason": SKIP_NOT_FOUND})
                    continue
                if row.project_hash is None:
                    skipped.append({"id": memory_id, "reason": SKIP_NOT_IN_PROJECT})
                    continue
                if row.project_hash == target_hash:
                    skipped.append({"id": memory_id, "reason": SKIP_SAME_PROJECT})
                    continue
                source_hashes.add(row.project_hash)
                if kind == "move":
                    entries.append(self._move_row(unit, row, target_hash, project_id))
                else:
                    entries.append(self._insert_copy(unit, row, target_hash, project_id))

            source_hash = next(iter(source_hashes)) if len(source_hashes) == 1 else None
            unit.insert_manifest(ManifestRecord(
                id=manifest_id, kind=kind, created_at=datetime.now(timezone.utc),
                source_hash=source_hash,
                source_name=names.get(source_hash) if source_hash else None,
                source_alias=None, target_hash=target_hash, target_name=target_name,
                state="active", moved=entries, deleted=[],
            ))

        self._invalidate_directory()
        _emit_event(
            kind, manifest_id=manifest_id, target_hash=target_hash,
            count=len(entries), skipped=len(skipped),
        )
        if kind == "move":
            return {"manifest_id": manifest_id, "moved": len(entries), "skipped": skipped}
        return {"manifest_id": manifest_id, "copied": len(entries), "skipped": skipped}

    def preview_delete(self, project_hash: str, names: Mapping[str, str]) -> dict[str, Any]:
        """Describe a project delete without writing anything.

        Raises:
            ProjectNotFoundError: The corpus holds no memory under the hash.
        """
        with self._repository.transaction() as unit:
            rows = unit.scope_rows(project_hash)
        if not rows:
            raise ProjectNotFoundError(f"unknown project {project_hash!r}")
        ordered = sorted(rows, key=lambda row: (row.created_order, row.id))
        return {
            "project": {
                "hash": project_hash,
                "name": _known_name(names, project_hash),
                "count": len(rows),
            },
            "memories": len(rows),
            "pinned": sum(1 for row in rows if row.approved_pin),
            "pending_pins": sum(1 for row in rows if pinned_state(row.payload) == PINNED_PENDING),
            "sample": [
                {"id": row.id, "text_preview": row.text[:DELETE_PREVIEW_TEXT_CHARS]}
                for row in ordered[:DELETE_PREVIEW_SAMPLE]
            ],
        }

    def delete_project(
        self, project_hash: str, confirm_name: str, names: Mapping[str, str]
    ) -> dict[str, Any]:
        """Delete every memory of the project, snapshotting rows and vectors for undo.

        Raises:
            ProjectMergeError: ``confirm_name`` is not the project's exact name.
            ProjectNotFoundError: The corpus holds no memory under the hash.
            ProjectScopeError: A matched row is not scoped to this project; nothing was deleted.
            MergeConflictError: The row set changed during the delete; nothing was deleted.
        """
        project_name = _known_name(names, project_hash)
        if confirm_name != project_name:
            raise ProjectMergeError("confirm_name must equal the project name exactly")
        alias_before = self._alias_store.load().get(project_hash)
        manifest_id = str(uuid.uuid4())

        with self._repository.transaction() as unit:
            rows = unit.scope_rows(project_hash, lock=True)
            if not rows:
                raise ProjectNotFoundError(f"unknown project {project_hash!r}")
            if any(row.project_hash != project_hash for row in rows):
                raise ProjectScopeError(f"project {project_hash!r} matched a memory outside its scope")
            removed = unit.delete_scope_rows(project_hash)
            if len(removed) != len(rows):
                raise MergeConflictError(f"project {project_hash!r} changed during the operation")
            deleted = [
                {
                    "id": gone.id,
                    "user_id": gone.payload.get("user_id"),
                    "payload": gone.payload,
                    "vector": gone.vector,
                }
                for gone in removed
            ]
            pinned = sum(1 for row in rows if row.approved_pin)
            unit.insert_manifest(ManifestRecord(
                id=manifest_id, kind="delete", created_at=datetime.now(timezone.utc),
                source_hash=project_hash, source_name=project_name, source_alias=alias_before,
                target_hash=None, target_name=None, state="active",
                moved=[], deleted=deleted,
            ))

        self._remove_alias_after_commit(project_hash)
        self._invalidate_directory()
        _emit_event(
            "delete", manifest_id=manifest_id, source_hash=project_hash,
            deleted=len(deleted), pinned=pinned,
        )
        return {"manifest_id": manifest_id, "deleted": len(deleted)}

    def list_manifests(self) -> list[dict[str, Any]]:
        """The newest manifests first, at most :data:`MANIFEST_LIST_LIMIT`."""
        with self._repository.transaction() as unit:
            summaries = unit.list_manifests(MANIFEST_LIST_LIMIT)
        return [
            {
                "id": summary.id,
                "kind": summary.kind,
                "created_at": summary.created_at.isoformat(),
                "source": (
                    {"hash": summary.source_hash, "name": summary.source_name or ""}
                    if summary.source_hash else None
                ),
                "target": (
                    {"hash": summary.target_hash, "name": summary.target_name}
                    if summary.target_hash else None
                ),
                "moved": summary.moved,
                "deleted": summary.deleted,
                "state": summary.state,
            }
            for summary in summaries
        ]

    def undo(self, manifest_id: str, *, skip_conflicts: bool = False) -> dict[str, Any]:
        """Reverse a manifest's writes.

        By default all or nothing.  With *skip_conflicts*, a moved row that is missing or
        whose user_id/project_id changed since is left as it is, a deleted duplicate whose
        id is present is not re-inserted, and each skipped row is reported in ``conflicts``.
        A copy is removed only while its text hash and pin state still match the manifest
        snapshot; an edited or pinned copy is reported as ``changed_since_operation``.
        Everything else is restored in the same transaction, and the manifest is marked undone.

        Raises:
            ManifestNotFoundError: No manifest with that id.
            ManifestAlreadyUndoneError: The manifest was already undone.
            UndoConflictError: Some rows changed since and *skip_conflicts* is false;
                nothing was undone.
        """
        restored = 0
        reinserted = 0
        conflicts: list[dict[str, str]] = []
        with self._repository.transaction() as unit:
            manifest = unit.lock_manifest(manifest_id)
            if manifest is None:
                raise ManifestNotFoundError(f"no merge manifest {manifest_id!r}")
            if manifest.state == "undone":
                raise ManifestAlreadyUndoneError(f"merge manifest {manifest_id!r} is already undone")
            for entry in manifest.moved:
                if entry.get("created"):
                    current = unit.rows_by_ids([entry["id"]]).get(entry["id"])
                    if current is not None and _copy_changed(current, entry):
                        conflicts.append({"id": entry["id"], "reason": CONFLICT_CHANGED})
                        continue
                    removed = unit.delete_row(entry["id"], entry["new_user_id"])
                    if removed is None:
                        conflicts.append(self._conflict(unit, entry["id"]))
                    else:
                        restored += 1
                    continue
                if unit.restore_scope(
                    entry["id"], entry["new_user_id"], entry["new_project_id"],
                    entry["old_user_id"], entry.get("old_project_id"),
                ):
                    restored += 1
                else:
                    conflicts.append(self._conflict(unit, entry["id"]))
            for entry in manifest.deleted:
                if unit.insert_row(entry["id"], entry["vector"], entry["payload"]):
                    reinserted += 1
                else:
                    conflicts.append({"id": entry["id"], "reason": CONFLICT_CHANGED})
            if conflicts and not skip_conflicts:
                raise UndoConflictError(conflicts, restorable=restored + reinserted)
            unit.set_manifest_state(manifest_id, "undone")

        if manifest.source_hash and manifest.source_alias:
            self._restore_alias_after_commit(manifest.source_hash, manifest.source_alias)
        self._invalidate_directory()
        _emit_event(
            "undo", manifest_id=manifest_id, restored=restored, reinserted=reinserted,
            skipped=len(conflicts),
        )
        result: dict[str, Any] = {"restored": restored, "reinserted": reinserted, "conflicts": conflicts}
        if skip_conflicts:
            result["skipped"] = len(conflicts)
        return result

    def _remove_alias_after_commit(self, project_hash: str) -> None:
        """The rows are already committed, so an alias failure is logged, not raised."""
        try:
            self._alias_store.delete(project_hash)
        except Exception:  # noqa: BLE001
            logger.warning("merged project alias could not be removed", exc_info=True)

    def _restore_alias_after_commit(self, project_hash: str, name: str) -> None:
        try:
            self._alias_store.set(project_hash, name)
        except Exception:  # noqa: BLE001
            logger.warning("source project alias could not be restored", exc_info=True)

    def _move_row(
        self, unit: MergeUnitOfWork, row: ScopeRow, target_hash: str, project_id: str | None
    ) -> dict[str, Any]:
        new_user_id = _retarget_user(row.user_id, target_hash)
        if not unit.move_scope(row.id, row.user_id, new_user_id, project_id):
            raise MergeConflictError(f"memory {row.id} changed during the operation")
        return {
            "id": row.id,
            "old_user_id": row.user_id,
            "old_project_id": row.payload.get("project_id"),
            "new_user_id": new_user_id,
            "new_project_id": project_id if project_id is not None else row.payload.get("project_id"),
        }

    def _insert_copy(
        self, unit: MergeUnitOfWork, row: ScopeRow, target_hash: str, project_id: str | None
    ) -> dict[str, Any]:
        new_id = str(uuid.uuid4())
        new_user_id = _retarget_user(row.user_id, target_hash)
        payload = _copied_payload(row, new_user_id, project_id)
        if not unit.insert_copy(new_id, row.id, row.user_id, payload):
            raise MergeConflictError(f"memory {row.id} changed during the operation")
        copied = ScopeRow(new_id, payload)
        return {
            "id": new_id,
            "created": True,
            "source_id": row.id,
            "new_user_id": new_user_id,
            "content_hash": copied.content_hash,
            "pinned": pinned_state(payload),
        }

    def _delete_duplicate(self, unit: MergeUnitOfWork, row: ScopeRow) -> dict[str, Any]:
        removed = unit.delete_row(row.id, row.user_id)
        if removed is None:
            raise MergeConflictError(f"memory {row.id} changed during the operation")
        return {
            "id": removed.id,
            "user_id": row.user_id,
            "payload": removed.payload,
            "vector": removed.vector,
        }

    @staticmethod
    def _conflict(unit: MergeUnitOfWork, memory_id: str) -> dict[str, str]:
        current = unit.current_user_id(memory_id)
        reason = CONFLICT_MISSING if current is None else CONFLICT_CHANGED
        return {"id": memory_id, "reason": reason}


__all__ = [
    "MANIFEST_TABLE",
    "ManifestAlreadyUndoneError",
    "ManifestNotFoundError",
    "MergeConflictError",
    "PostgresMergeRepository",
    "ProjectMergeError",
    "ProjectMergeService",
    "ProjectNotFoundError",
    "ProjectScopeError",
    "UndoConflictError",
    "ensure_merge_schema",
    "plan_merge",
    "target_project_id",
]
