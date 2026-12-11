"""Read-only views of the mem0 entity-linking table (``<collection>_entities``).

mem0 2.0.7 writes one row per extracted entity: ``payload.data`` is the entity text,
``payload.entity_type`` its type, and ``payload.linked_memory_ids`` the memories it occurs in.
Memories written before entity linking have no rows; there is no backfill yet, so coverage
is low on older corpora. Nothing here writes.
"""

from __future__ import annotations

from typing import Any

from .pg_conn import transaction, vector_table

SHARED_MEMORY_LIMIT = 10


def entity_table() -> str:
    """Name of the entity table: the vector collection name plus ``_entities``, as mem0 names it."""
    return f"{vector_table()}_entities"


def _table_exists(cur: Any, table: str) -> bool:
    cur.execute("SELECT to_regclass(%s) IS NOT NULL", (table,))
    row = cur.fetchone()
    return bool(row and row[0])


def memory_entities(memory_id: str) -> list[dict[str, Any]]:
    """Return the entities linked to *memory_id*, merged by (name, type).

    Each entry has ``name``, ``type``, ``shared_memory_ids`` (other memories with the same
    entity, at most :data:`SHARED_MEMORY_LIMIT`, sorted) and ``shared_memory_total``.
    Returns an empty list when the entity table does not exist.
    """
    table = entity_table()
    with transaction() as conn, conn.cursor() as cur:
        if not _table_exists(cur, table):
            return []
        cur.execute(
            f"SELECT payload->>'data', payload->>'entity_type', payload->'linked_memory_ids' "
            f"FROM {table} WHERE payload->'linked_memory_ids' @> jsonb_build_array(%s::text)",
            (memory_id,),
        )
        rows = cur.fetchall()

    merged: dict[tuple[str, str], set[str]] = {}
    for name, entity_type, linked in rows:
        if not isinstance(name, str) or not name.strip():
            continue
        key = (name.strip(), entity_type if isinstance(entity_type, str) else "")
        others = merged.setdefault(key, set())
        if isinstance(linked, list):
            others.update(
                str(other) for other in linked if isinstance(other, str) and other != memory_id
            )

    entities = []
    for (name, entity_type), others in sorted(merged.items()):
        shared = sorted(others)
        entities.append(
            {
                "name": name,
                "type": entity_type or None,
                "shared_memory_ids": shared[:SHARED_MEMORY_LIMIT],
                "shared_memory_total": len(shared),
            }
        )
    return entities


def entity_coverage() -> dict[str, int]:
    """Return ``memories_total`` and ``memories_with_entities`` over the whole vector table."""
    table = entity_table()
    vectors = vector_table()
    with transaction() as conn, conn.cursor() as cur:
        cur.execute(f"SELECT count(*) FROM {vectors}")
        memories_total = int(cur.fetchone()[0])
        if not _table_exists(cur, table):
            return {"memories_total": memories_total, "memories_with_entities": 0}
        cur.execute(
            f"SELECT count(*) FROM {vectors} m WHERE EXISTS ("
            f"SELECT 1 FROM {table} e "
            f"WHERE e.payload->'linked_memory_ids' @> jsonb_build_array(m.id::text))"
        )
        memories_with_entities = int(cur.fetchone()[0])
    return {"memories_total": memories_total, "memories_with_entities": memories_with_entities}
