"""Real-Postgres tests for deleting a whole project and undoing it.

Skipped unless ``MEM0_TEST_PG_DSN`` points at a throwaway database, as in
``test_project_merge_pg``.  Never point this at the live stack.
"""

from __future__ import annotations

import uuid
from typing import Any

import pytest

from test_project_merge_pg import (  # noqa: E402  (also puts server/ on sys.path)
    DSN,
    NAMES,
    SRC,
    SRC_USER,
    TGT,
    TGT_USER,
    PgTables,
    _seed,
    _snapshot,
    _vector,
    tables,  # pytest fixture, re-exported for this module
)

psycopg = pytest.importorskip("psycopg")
from psycopg.types.json import Jsonb  # noqa: E402

from services.project_merge_service import (  # noqa: E402
    PostgresMergeRepository,
    PostgresUnitOfWork,
    ProjectMergeService,
    UndoConflictError,
    ensure_merge_schema,
)
from services.project_names import InMemoryProjectAliasStore  # noqa: E402

pytestmark = pytest.mark.skipif(not DSN, reason="MEM0_TEST_PG_DSN not set")


def _service(tables: PgTables, aliases: InMemoryProjectAliasStore) -> ProjectMergeService:
    repository = PostgresMergeRepository(table=tables.rows, manifest_table=tables.manifests)
    return ProjectMergeService(repository, aliases, lambda: None)


def _count(tables: PgTables, table: str) -> int:
    with psycopg.connect(DSN, autocommit=True) as connection:
        return connection.execute(f"SELECT count(*) FROM {table}").fetchone()[0]


def _manifest_count(tables: PgTables) -> int:
    with psycopg.connect(DSN, autocommit=True) as connection:
        exists = connection.execute("SELECT to_regclass(%s)", (tables.manifests,)).fetchone()[0]
        if exists is None:
            return 0
        return connection.execute(f"SELECT count(*) FROM {tables.manifests}").fetchone()[0]


def test_pg_delete_removes_only_the_project_rows_and_undo_restores_them_with_vectors(
    tables: PgTables,
) -> None:
    ids = _seed(tables)
    before = _snapshot(tables)
    aliases = InMemoryProjectAliasStore({SRC: "old-source-alias"})
    service = _service(tables, aliases)

    result = service.delete_project(SRC, NAMES[SRC], NAMES)

    assert result["deleted"] == 3
    after = _snapshot(tables)
    assert set(after) == {ids["t-dup"], ids["t-other"]}
    for memory_id in after:
        assert after[memory_id] == before[memory_id], "neighbouring rows must be untouched"
    assert aliases.load() == {}

    undone = service.undo(result["manifest_id"])

    assert undone == {"restored": 0, "reinserted": 3, "conflicts": []}
    assert _snapshot(tables) == before
    assert aliases.load() == {SRC: "old-source-alias"}


def test_pg_delete_with_a_recreated_id_is_an_undo_conflict_and_changes_nothing(
    tables: PgTables,
) -> None:
    ids = _seed(tables)
    service = _service(tables, InMemoryProjectAliasStore())
    result = service.delete_project(SRC, NAMES[SRC], NAMES)
    with psycopg.connect(DSN, autocommit=True) as connection:
        connection.execute(
            f"INSERT INTO {tables.rows} (id, vector, payload) "
            "VALUES (%s::uuid, %s::vector, %s::jsonb)",
            (ids["s-plain"], _vector(9), Jsonb({"data": "again", "user_id": TGT_USER})),
        )
    before = _snapshot(tables)

    with pytest.raises(UndoConflictError) as raised:
        service.undo(result["manifest_id"])

    assert raised.value.conflicts == [{"id": ids["s-plain"], "reason": "changed_since_operation"}]
    assert _snapshot(tables) == before


def test_pg_delete_failure_mid_transaction_rolls_back_every_delete(
    tables: PgTables, monkeypatch: pytest.MonkeyPatch
) -> None:
    _seed(tables)
    before = _snapshot(tables)
    aliases = InMemoryProjectAliasStore({SRC: "old-source-alias"})

    def failing_manifest(self: PostgresUnitOfWork, record: Any) -> None:
        raise RuntimeError("injected failure")

    monkeypatch.setattr(PostgresUnitOfWork, "insert_manifest", failing_manifest)

    with pytest.raises(RuntimeError, match="injected failure"):
        _service(tables, aliases).delete_project(SRC, NAMES[SRC], NAMES)

    assert _snapshot(tables) == before
    assert _manifest_count(tables) == 0
    assert aliases.load() == {SRC: "old-source-alias"}


def test_pg_preview_delete_counts_pins_without_writing(tables: PgTables) -> None:
    _seed(tables)
    before = _snapshot(tables)

    preview = _service(tables, InMemoryProjectAliasStore()).preview_delete(SRC, NAMES)

    assert preview["memories"] == 3
    assert preview["pinned"] == 1
    assert preview["pending_pins"] == 0
    assert _snapshot(tables) == before
    assert _manifest_count(tables) == 0


def test_pg_kind_check_migration_adds_delete_to_a_table_from_the_previous_version(
    tables: PgTables,
) -> None:
    """A manifest table made before ``delete`` existed gets the new kind and a nullable target."""
    manifest = tables.manifests
    with psycopg.connect(DSN, autocommit=True) as connection:
        connection.execute(f"""
            CREATE TABLE {manifest} (
                id uuid PRIMARY KEY,
                kind text NOT NULL CHECK (kind IN ('merge', 'move', 'copy')),
                created_at timestamptz NOT NULL DEFAULT now(),
                source_hash text,
                source_name text,
                source_alias text,
                target_hash text NOT NULL,
                target_name text NOT NULL,
                state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'undone')),
                moved jsonb NOT NULL DEFAULT '[]'::jsonb,
                deleted jsonb NOT NULL DEFAULT '[]'::jsonb,
                undone_at timestamptz
            )
        """)
        connection.execute(
            f"INSERT INTO {manifest} (id, kind, target_hash, target_name) "
            "VALUES (%s::uuid, 'merge', %s, 'target-repo')",
            (str(uuid.uuid4()), TGT),
        )

    ensure_merge_schema(manifest)
    ensure_merge_schema(manifest)

    with psycopg.connect(DSN, autocommit=True) as connection:
        assert connection.execute(
            f"SELECT count(*) FROM {manifest} WHERE kind = 'merge'"
        ).fetchone()[0] == 1
        with pytest.raises(psycopg.errors.CheckViolation):
            connection.execute(
                f"INSERT INTO {manifest} (id, kind, target_hash, target_name) "
                "VALUES (%s::uuid, 'bogus', %s, 'x')",
                (str(uuid.uuid4()), TGT),
            )
    _seed(tables)
    service = _service(tables, InMemoryProjectAliasStore())
    result = service.delete_project(SRC, NAMES[SRC], NAMES)

    assert _count(tables, manifest) == 2
    with psycopg.connect(DSN, autocommit=True) as connection:
        kind, target_hash, deleted_count = connection.execute(
            f"SELECT kind, target_hash, deleted_count FROM {manifest} WHERE id = %s::uuid",
            (result["manifest_id"],),
        ).fetchone()
        remaining_users = {
            user for (user,) in connection.execute(
                f"SELECT payload->>'user_id' FROM {tables.rows}"
            ).fetchall()
        }
    assert (kind, target_hash, deleted_count) == ("delete", None, 3)
    assert remaining_users == {TGT_USER}
