"""Real-Postgres tests for project merge, move, copy and undo.

Skipped unless ``MEM0_TEST_PG_DSN`` points at a throwaway database (for
example the pgvector container on port 55432).  Each test creates its own
vector and manifest tables with unique names and drops them afterwards.
Never point this at the live stack.
"""

from __future__ import annotations

import os
import sys
import uuid
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

psycopg = pytest.importorskip("psycopg")
from psycopg.types.json import Jsonb  # noqa: E402

from services.project_merge_service import (  # noqa: E402
    PostgresMergeRepository,
    PostgresUnitOfWork,
    ProjectMergeService,
    UndoConflictError,
)
from services.project_names import InMemoryProjectAliasStore  # noqa: E402

DSN = os.environ.get("MEM0_TEST_PG_DSN")
pytestmark = pytest.mark.skipif(not DSN, reason="MEM0_TEST_PG_DSN not set")

SRC = "1" * 24
TGT = "2" * 24
NAMES = {SRC: "source-repo", TGT: "target-repo"}
SRC_USER = f"default-user:project:{SRC}"
TGT_USER = f"default-user:project:{TGT}"
TGT_PID = "git:github.com/acme/target"
SRC_PID = "git:github.com/acme/source"


def _vector(seed: int) -> str:
    return "[" + ",".join(f"{((seed + index) % 10) / 10:.1f}" for index in range(1024)) + "]"


@dataclass(frozen=True)
class PgTables:
    rows: str
    manifests: str


@pytest.fixture
def tables(monkeypatch: pytest.MonkeyPatch) -> Iterator[PgTables]:
    suffix = uuid.uuid4().hex[:12]
    names = PgTables(rows=f"merge_test_rows_{suffix}", manifests=f"merge_test_manifests_{suffix}")
    monkeypatch.setenv("POSTGRES_COLLECTION", names.rows)
    with psycopg.connect(DSN, autocommit=True) as connection:
        connection.execute(
            f"CREATE TABLE {names.rows} (id uuid PRIMARY KEY, vector vector(1024), payload jsonb)"
        )
    yield names
    with psycopg.connect(DSN, autocommit=True) as connection:
        connection.execute(f"DROP TABLE IF EXISTS {names.rows}")
        connection.execute(f"DROP TABLE IF EXISTS {names.manifests}")


def _insert(tables: PgTables, memory_id: str, payload: dict[str, Any], seed: int) -> None:
    with psycopg.connect(DSN, autocommit=True) as connection:
        connection.execute(
            f"INSERT INTO {tables.rows} (id, vector, payload) VALUES (%s::uuid, %s::vector, %s::jsonb)",
            (memory_id, _vector(seed), Jsonb(payload)),
        )


def _snapshot(tables: PgTables) -> dict[str, tuple[Any, str, dict[str, Any]]]:
    with psycopg.connect(DSN, autocommit=True) as connection:
        rows = connection.execute(
            f"SELECT id::text, vector::text, payload FROM {tables.rows}"
        ).fetchall()
    return {row_id: (row_id, vector, payload) for row_id, vector, payload in rows}


def _payload(tables: PgTables, memory_id: str) -> dict[str, Any]:
    with psycopg.connect(DSN, autocommit=True) as connection:
        row = connection.execute(
            f"SELECT payload FROM {tables.rows} WHERE id = %s::uuid", (memory_id,)
        ).fetchone()
    assert row is not None
    return row[0]


def _manifest_count(tables: PgTables) -> int:
    """Rows in the manifest table; 0 when a rolled-back transaction never created it."""
    with psycopg.connect(DSN, autocommit=True) as connection:
        exists = connection.execute("SELECT to_regclass(%s)", (tables.manifests,)).fetchone()[0]
        if exists is None:
            return 0
        return connection.execute(f"SELECT count(*) FROM {tables.manifests}").fetchone()[0]


def _service(tables: PgTables, aliases: InMemoryProjectAliasStore) -> ProjectMergeService:
    repository = PostgresMergeRepository(table=tables.rows, manifest_table=tables.manifests)
    return ProjectMergeService(repository, aliases, lambda: None)


def _seed(tables: PgTables) -> dict[str, str]:
    """Source has a pin, a plain row and a duplicate; target has the duplicate's twin."""
    ids = {name: str(uuid.uuid5(uuid.NAMESPACE_URL, name)) for name in (
        "s-pin", "s-plain", "s-dup", "t-dup", "t-other",
    )}
    _insert(tables, ids["s-pin"], {
        "data": "pinned source memory", "user_id": SRC_USER, "project_id": SRC_PID,
        "created_at": "2026-01-01T00:00:00+00:00", "pinned": True,
    }, seed=1)
    _insert(tables, ids["s-plain"], {
        "data": "plain source memory", "user_id": SRC_USER,
        "created_at": "2026-02-01T00:00:00+00:00",
    }, seed=2)
    _insert(tables, ids["s-dup"], {
        "data": "Shared  Text", "user_id": SRC_USER, "project_id": SRC_PID,
        "created_at": "2026-03-01T00:00:00+00:00",
    }, seed=3)
    _insert(tables, ids["t-dup"], {
        "data": "shared text", "user_id": TGT_USER, "project_id": TGT_PID,
        "created_at": "2026-01-15T00:00:00+00:00",
    }, seed=4)
    _insert(tables, ids["t-other"], {
        "data": "target memory", "user_id": TGT_USER, "project_id": TGT_PID,
        "created_at": "2026-01-10T00:00:00+00:00",
    }, seed=5)
    return ids


def test_pg_preview_counts_match_the_planner(tables: PgTables) -> None:
    _seed(tables)
    service = _service(tables, InMemoryProjectAliasStore())

    preview = service.preview(SRC, TGT, NAMES)

    assert preview["source"]["count"] == 3
    assert preview["target"]["count"] == 2
    assert preview["to_move"] == 2
    assert preview["exact_duplicates"] == 1
    assert preview["pinned_in_source"] == 1
    assert preview["will_set_project_id"] == TGT_PID


def test_pg_merge_rescopes_in_place_and_keeps_vectors_created_at_and_pins(tables: PgTables) -> None:
    ids = _seed(tables)
    before = _snapshot(tables)
    aliases = InMemoryProjectAliasStore({SRC: "old-source-alias"})

    result = _service(tables, aliases).merge(SRC, TGT, "target-repo", NAMES)

    assert result == {
        "manifest_id": result["manifest_id"], "moved": 2, "deleted_duplicates": 1, "kept_pins": 0,
    }
    after = _snapshot(tables)
    assert ids["s-dup"] not in after
    for memory_id in (ids["s-pin"], ids["s-plain"]):
        assert after[memory_id][1] == before[memory_id][1], "vector must be untouched"
        assert after[memory_id][2]["created_at"] == before[memory_id][2]["created_at"]
        assert after[memory_id][2]["user_id"] == TGT_USER
        assert after[memory_id][2]["project_id"] == TGT_PID
    assert after[ids["s-pin"]][2]["pinned"] is True
    assert after[ids["t-dup"]][1:] == before[ids["t-dup"]][1:]
    assert aliases.load() == {}
    assert _manifest_count(tables) == 1


def test_pg_merge_keeps_approved_pin_when_the_pinned_copy_is_newer(tables: PgTables) -> None:
    ids = _seed(tables)
    with psycopg.connect(DSN, autocommit=True) as connection:
        connection.execute(
            f"UPDATE {tables.rows} SET payload = jsonb_set(payload, '{{pinned}}', 'true') "
            "WHERE id = %s::uuid",
            (ids["t-dup"],),
        )
        connection.execute(
            f"UPDATE {tables.rows} SET payload = jsonb_set(payload, '{{created_at}}', '\"2026-09-01T00:00:00+00:00\"') "
            "WHERE id = %s::uuid",
            (ids["t-dup"],),
        )

    result = _service(tables, InMemoryProjectAliasStore()).merge(SRC, TGT, "target-repo", NAMES)

    assert result["kept_pins"] == 1
    after = _snapshot(tables)
    assert ids["s-dup"] not in after
    assert after[ids["t-dup"]][2]["pinned"] is True


def test_pg_undo_restores_rows_and_reinserts_the_duplicate_with_its_vector(tables: PgTables) -> None:
    _seed(tables)
    before = _snapshot(tables)
    service = _service(tables, InMemoryProjectAliasStore({SRC: "old-source-alias"}))
    merged = service.merge(SRC, TGT, "target-repo", NAMES)

    undone = service.undo(merged["manifest_id"])

    assert undone == {"restored": 2, "reinserted": 1, "conflicts": []}
    assert _snapshot(tables) == before


def test_pg_undo_conflict_changes_nothing(tables: PgTables) -> None:
    ids = _seed(tables)
    service = _service(tables, InMemoryProjectAliasStore())
    merged = service.merge(SRC, TGT, "target-repo", NAMES)
    with psycopg.connect(DSN, autocommit=True) as connection:
        connection.execute(
            f"UPDATE {tables.rows} SET payload = jsonb_set(payload, '{{user_id}}', "
            "'\"default-user:project:3333333333333333333333333\"') WHERE id = %s::uuid",
            (ids["s-plain"],),
        )
    before = _snapshot(tables)

    with pytest.raises(UndoConflictError) as raised:
        service.undo(merged["manifest_id"])

    assert raised.value.conflicts == [{"id": ids["s-plain"], "reason": "changed_since_operation"}]
    assert _snapshot(tables) == before
    assert _payload(tables, ids["s-pin"])["user_id"] == TGT_USER


def test_pg_failure_mid_transaction_rolls_back_every_write(
    tables: PgTables, monkeypatch: pytest.MonkeyPatch
) -> None:
    _seed(tables)
    before = _snapshot(tables)
    original = PostgresUnitOfWork.move_scope
    calls = {"count": 0}

    def failing_move(self: PostgresUnitOfWork, *args: Any, **kwargs: Any) -> bool:
        calls["count"] += 1
        if calls["count"] == 2:
            raise RuntimeError("injected failure")
        return original(self, *args, **kwargs)

    monkeypatch.setattr(PostgresUnitOfWork, "move_scope", failing_move)
    aliases = InMemoryProjectAliasStore({SRC: "old-source-alias"})

    with pytest.raises(RuntimeError, match="injected failure"):
        _service(tables, aliases).merge(SRC, TGT, "target-repo", NAMES)

    assert _snapshot(tables) == before
    assert _manifest_count(tables) == 0
    assert aliases.load() == {SRC: "old-source-alias"}


def test_pg_move_rescopes_chosen_rows_and_skips_same_project(tables: PgTables) -> None:
    ids = _seed(tables)
    service = _service(tables, InMemoryProjectAliasStore())

    result = service.move([ids["s-plain"], ids["t-other"]], TGT, NAMES)

    assert result["moved"] == 1
    assert result["skipped"] == [{"id": ids["t-other"], "reason": "same_project"}]
    moved = _payload(tables, ids["s-plain"])
    assert moved["user_id"] == TGT_USER
    assert moved["project_id"] == TGT_PID
    assert moved["created_at"] == "2026-02-01T00:00:00+00:00"


def test_pg_copy_inserts_a_row_with_the_same_vector_and_no_pin(tables: PgTables) -> None:
    ids = _seed(tables)
    before = _snapshot(tables)
    service = _service(tables, InMemoryProjectAliasStore())

    result = service.copy_to_project([ids["s-pin"]], TGT, NAMES)

    assert result["copied"] == 1
    after = _snapshot(tables)
    new_ids = set(after) - set(before)
    assert len(new_ids) == 1
    new_id = new_ids.pop()
    assert after[new_id][1] == before[ids["s-pin"]][1]
    payload = after[new_id][2]
    assert payload["user_id"] == TGT_USER
    assert "pinned" not in payload
    assert payload["copied_from"]["source_memory_id"] == ids["s-pin"]
    assert after[ids["s-pin"]] == before[ids["s-pin"]]


def test_pg_undo_of_copy_removes_the_copy(tables: PgTables) -> None:
    ids = _seed(tables)
    before = _snapshot(tables)
    service = _service(tables, InMemoryProjectAliasStore())
    result = service.copy_to_project([ids["s-plain"]], TGT, NAMES)

    service.undo(result["manifest_id"])

    assert _snapshot(tables) == before


def test_pg_manifests_are_listed_newest_first(tables: PgTables) -> None:
    _seed(tables)
    service = _service(tables, InMemoryProjectAliasStore())
    first = service.merge(SRC, TGT, "target-repo", NAMES)
    second = service.move([], TGT, NAMES)

    listing = service.list_manifests()

    assert [entry["id"] for entry in listing] == [second["manifest_id"], first["manifest_id"]]
    assert listing[1]["moved"] == 2
    assert listing[1]["deleted"] == 1
    assert listing[1]["state"] == "active"


def test_ensure_merge_schema_adds_count_columns_idempotently(monkeypatch: pytest.MonkeyPatch) -> None:
    from services.project_merge_service import ensure_merge_schema

    manifest = f"merge_schema_test_{uuid.uuid4().hex[:12]}"
    monkeypatch.setenv("POSTGRES_COLLECTION", f"merge_schema_rows_{manifest[-12:]}")
    try:
        ensure_merge_schema(manifest)
        ensure_merge_schema(manifest)
        with psycopg.connect(DSN, autocommit=True) as connection:
            columns = dict(connection.execute(
                "SELECT column_name, is_generated FROM information_schema.columns WHERE table_name = %s",
                (manifest,),
            ).fetchall())
            assert columns["moved_count"] == "ALWAYS"
            assert columns["deleted_count"] == "ALWAYS"
            connection.execute(
                f"INSERT INTO {manifest} (id, kind, target_hash, target_name, moved, deleted) "
                "VALUES (%s::uuid, 'merge', %s, 'target', %s, %s)",
                (str(uuid.uuid4()), TGT, Jsonb([{"id": "a"}, {"id": "b"}]), Jsonb([{"id": "c"}])),
            )
            counts = connection.execute(f"SELECT moved_count, deleted_count FROM {manifest}").fetchone()
            assert counts == (2, 1)
    finally:
        with psycopg.connect(DSN, autocommit=True) as connection:
            connection.execute(f"DROP TABLE IF EXISTS {manifest}")


def test_pg_partial_undo_restores_the_pinned_row_and_skips_the_missing_one(tables: PgTables) -> None:
    ids = _seed(tables)
    service = _service(tables, InMemoryProjectAliasStore({SRC: "old-source-alias"}))
    merged = service.merge(SRC, TGT, "target-repo", NAMES)
    with psycopg.connect(DSN, autocommit=True) as connection:
        connection.execute(f"DELETE FROM {tables.rows} WHERE id = %s::uuid", (ids["s-plain"],))

    undone = service.undo(merged["manifest_id"], skip_conflicts=True)

    assert undone == {
        "restored": 1, "reinserted": 1,
        "conflicts": [{"id": ids["s-plain"], "reason": "missing"}], "skipped": 1,
    }
    restored = _payload(tables, ids["s-pin"])
    assert restored["user_id"] == SRC_USER
    assert restored["project_id"] == SRC_PID
    assert restored["pinned"] is True
    assert _payload(tables, ids["s-dup"])["user_id"] == SRC_USER
    assert _manifest_count(tables) == 1


def test_pg_partial_undo_failure_mid_transaction_changes_nothing(
    tables: PgTables, monkeypatch: pytest.MonkeyPatch
) -> None:
    ids = _seed(tables)
    service = _service(tables, InMemoryProjectAliasStore())
    merged = service.merge(SRC, TGT, "target-repo", NAMES)
    before = _snapshot(tables)
    original = PostgresUnitOfWork.restore_scope
    calls = {"count": 0}

    def failing_restore(self: PostgresUnitOfWork, *args: Any, **kwargs: Any) -> bool:
        calls["count"] += 1
        if calls["count"] == 2:
            raise RuntimeError("injected failure")
        return original(self, *args, **kwargs)

    monkeypatch.setattr(PostgresUnitOfWork, "restore_scope", failing_restore)

    with pytest.raises(RuntimeError, match="injected failure"):
        service.undo(merged["manifest_id"], skip_conflicts=True)

    assert _snapshot(tables) == before
    assert _payload(tables, ids["s-plain"])["user_id"] == TGT_USER
    assert _payload(tables, ids["s-pin"])["user_id"] == TGT_USER
