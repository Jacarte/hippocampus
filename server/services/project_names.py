"""Readable project names for the admin CMS.

Memories are scoped to ``user_id = "<user>:project:<hash>"``.  The hash is
either 24 hex chars, ``sha256(project_id)[:24]`` where ``project_id`` looks
like ``git:github.com/owner/repo``, or a 12-char legacy hash of a working
directory path whose ``project_id`` was never stored.

:func:`resolve_project` turns a hash into a display name.  Resolution order:

1. ``alias``: a name the CMS saved in the ``mem0_project_aliases`` table.
2. ``derived``: a name derived from a ``project_id`` seen in the corpus.
3. ``legacy``: the static name list in ``legacy_project_names.json``, which
   mirrors the decay dashboard's VALUES list.
4. ``unknown``: ``unknown <first 8 hash chars>``.
"""
from __future__ import annotations

import hashlib
import json
import os
from collections import Counter
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, NamedTuple, Protocol

from api_models import ProjectNameSource

#: Table holding CMS-saved project names; created on first use.
PROJECT_ALIAS_TABLE: str = "mem0_project_aliases"

_PROJECT_SCOPE_MARKER: str = ":project:"
_GIT_PREFIX: str = "git:github.com/"
_LEGACY_NAMES_PATH: Path = Path(__file__).with_name("legacy_project_names.json")

_CREATE_ALIAS_TABLE_SQL: str = f"""
CREATE TABLE IF NOT EXISTS {PROJECT_ALIAS_TABLE} (
    hash text PRIMARY KEY,
    name text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
)
"""


class ProjectName(NamedTuple):
    """A resolved display name and where it came from."""

    name: str
    source: ProjectNameSource


def project_hash_from_scope_id(scope_id: Any) -> str | None:
    """Return the segment after ``:project:`` in *scope_id*, or ``None``."""
    if not isinstance(scope_id, str):
        return None
    _, marker, tail = scope_id.partition(_PROJECT_SCOPE_MARKER)
    if not marker:
        return None
    return tail.strip() or None


def project_id_hash(project_id: str) -> str:
    """Return the 24-char hash a memory's ``project_id`` maps to."""
    return hashlib.sha256(project_id.encode("utf-8")).hexdigest()[:24]


def project_id_of_record(record: dict[str, Any]) -> str | None:
    """Return the non-blank ``project_id`` of a raw record, top-level first."""
    metadata = record.get("metadata")
    nested = metadata.get("project_id") if isinstance(metadata, dict) else None
    for candidate in (record.get("project_id"), nested):
        if isinstance(candidate, str) and candidate.strip():
            return candidate.strip()
    return None


def display_name_for_project_id(project_id: str) -> str:
    """Return the readable name for a ``project_id`` (prefix stripped)."""
    return project_id.removeprefix(_GIT_PREFIX)


def load_legacy_project_names() -> dict[str, str]:
    """Return the 12-char legacy hash to name map shipped with the server."""
    raw = json.loads(_LEGACY_NAMES_PATH.read_text(encoding="utf-8"))
    if not isinstance(raw, dict) or not all(
        isinstance(key, str) and isinstance(value, str) for key, value in raw.items()
    ):
        raise ValueError(f"{_LEGACY_NAMES_PATH.name} must map hash strings to names")
    return raw


class ProjectAliasStore(Protocol):
    """Persistence for CMS-saved project names, keyed by project hash."""

    def load(self) -> dict[str, str]:
        """Return every saved alias as ``hash -> name``."""

    def set(self, project_hash: str, name: str) -> None:
        """Create or replace the alias for *project_hash*."""

    def delete(self, project_hash: str) -> bool:
        """Remove the alias; return ``False`` when none existed."""


class InMemoryProjectAliasStore:
    """Dict-backed alias store for tests and single-process use."""

    def __init__(self, aliases: dict[str, str] | None = None) -> None:
        self._aliases: dict[str, str] = dict(aliases or {})

    def load(self) -> dict[str, str]:
        return dict(self._aliases)

    def set(self, project_hash: str, name: str) -> None:
        self._aliases[project_hash] = name

    def delete(self, project_hash: str) -> bool:
        return self._aliases.pop(project_hash, None) is not None


#: Runs one SQL statement with parameters and returns fetched rows (empty when none).
PostgresExecutor = Callable[[str, tuple[Any, ...]], list[tuple[Any, ...]]]


def _execute_postgres(sql: str, params: tuple[Any, ...]) -> list[tuple[Any, ...]]:
    """Run *sql* on the same database the admin fallback reads, then commit."""
    try:
        import psycopg2  # type: ignore[import-untyped]
    except ImportError:
        import psycopg as psycopg2  # type: ignore[import-untyped,no-redef]

    conn = psycopg2.connect(
        host=os.environ.get("POSTGRES_HOST", "localhost"),
        port=int(os.environ.get("POSTGRES_PORT", "5432")),
        dbname=os.environ.get("POSTGRES_DB", "postgres"),
        user=os.environ.get("POSTGRES_USER", "postgres"),
        password=os.environ.get("POSTGRES_PASSWORD"),
    )
    try:
        with conn.cursor() as cur:
            cur.execute(sql, params)
            rows = cur.fetchall() if cur.description is not None else []
        conn.commit()
        return rows
    finally:
        conn.close()


class PostgresProjectAliasStore:
    """Alias store backed by the ``mem0_project_aliases`` table.

    The table is created idempotently before the first statement of this
    store instance.  A failed statement leaves the flag unset, so the next
    call retries the ``CREATE TABLE``.
    """

    def __init__(self, execute: PostgresExecutor | None = None) -> None:
        self._execute: PostgresExecutor = execute or _execute_postgres
        self._table_ready = False

    def _run(self, sql: str, params: tuple[Any, ...] = ()) -> list[tuple[Any, ...]]:
        if not self._table_ready:
            self._execute(_CREATE_ALIAS_TABLE_SQL, ())
            self._table_ready = True
        return self._execute(sql, params)

    def load(self) -> dict[str, str]:
        rows = self._run(f"SELECT hash, name FROM {PROJECT_ALIAS_TABLE}")
        return {str(project_hash): str(name) for project_hash, name in rows}

    def set(self, project_hash: str, name: str) -> None:
        self._run(
            f"INSERT INTO {PROJECT_ALIAS_TABLE} (hash, name, updated_at) "
            "VALUES (%s, %s, now()) "
            "ON CONFLICT (hash) DO UPDATE SET name = EXCLUDED.name, "
            "updated_at = EXCLUDED.updated_at",
            (project_hash, name),
        )

    def delete(self, project_hash: str) -> bool:
        rows = self._run(
            f"DELETE FROM {PROJECT_ALIAS_TABLE} WHERE hash = %s RETURNING hash",
            (project_hash,),
        )
        return bool(rows)


@dataclass(frozen=True)
class ProjectDirectory:
    """Name lookup and memory counts for one snapshot of the corpus.

    Built once per request by :func:`build_project_directory`; it holds no
    references back to the store or to mem0.
    """

    aliases: dict[str, str] = field(default_factory=dict)
    derived: dict[str, str] = field(default_factory=dict)
    project_ids: dict[str, str] = field(default_factory=dict)
    legacy: dict[str, str] = field(default_factory=dict)
    counts: Counter[str] = field(default_factory=Counter)

    def resolve(self, project_hash: str) -> ProjectName:
        """Return the display name for *project_hash* and its source."""
        if project_hash in self.aliases:
            return ProjectName(self.aliases[project_hash], "alias")
        if project_hash in self.derived:
            return ProjectName(self.derived[project_hash], "derived")
        if project_hash in self.legacy:
            return ProjectName(self.legacy[project_hash], "legacy")
        return ProjectName(f"unknown {project_hash[:8]}", "unknown")

    def project_ref(self, scope_id: Any) -> dict[str, str] | None:
        """Return ``{hash, name, source}`` for a scope id, or ``None``."""
        project_hash = project_hash_from_scope_id(scope_id)
        if project_hash is None:
            return None
        resolved = self.resolve(project_hash)
        return {"hash": project_hash, "name": resolved.name, "source": resolved.source}

    def project_id(self, project_hash: str) -> str | None:
        """Return the git ``project_id`` seen in the corpus for *project_hash*, or ``None``."""
        return self.project_ids.get(project_hash)

    def listing(self) -> list[dict[str, Any]]:
        """Return ``{hash, name, source, count, project_id}`` per project, most memories first."""
        entries = []
        for project_hash, count in self.counts.items():
            resolved = self.resolve(project_hash)
            entries.append({
                "hash": project_hash,
                "name": resolved.name,
                "source": resolved.source,
                "count": count,
                "project_id": self.project_id(project_hash),
            })
        entries.sort(key=lambda entry: (-entry["count"], entry["hash"]))
        return entries

    def entry(self, project_hash: str) -> dict[str, Any]:
        """Return ``{hash, name, source, count, project_id}`` for one hash (count 0 if unseen)."""
        resolved = self.resolve(project_hash)
        return {
            "hash": project_hash,
            "name": resolved.name,
            "source": resolved.source,
            "count": self.counts.get(project_hash, 0),
            "project_id": self.project_id(project_hash),
        }


def build_project_directory(
    records: Iterable[Any],
    aliases: dict[str, str],
    legacy: dict[str, str] | None = None,
) -> ProjectDirectory:
    """Scan raw corpus records once for counts and corpus-derived names.

    Args:
        records: Raw records as mem0 or the PostgreSQL fallback returns them.
            Non-dict entries are skipped.
        aliases: Saved aliases, ``hash -> name``.
        legacy: Legacy name map; defaults to the shipped file.
    """
    derived: dict[str, str] = {}
    project_ids: dict[str, str] = {}
    counts: Counter[str] = Counter()
    for record in records:
        if not isinstance(record, dict):
            continue
        project_hash = project_hash_from_scope_id(record.get("user_id"))
        if project_hash is not None:
            counts[project_hash] += 1
        project_id = project_id_of_record(record)
        if project_id is not None:
            project_hash = project_id_hash(project_id)
            derived.setdefault(project_hash, display_name_for_project_id(project_id))
            project_ids.setdefault(project_hash, project_id)
    return ProjectDirectory(
        aliases=dict(aliases),
        derived=derived,
        project_ids=project_ids,
        legacy=load_legacy_project_names() if legacy is None else dict(legacy),
        counts=counts,
    )


__all__ = [
    "InMemoryProjectAliasStore",
    "PROJECT_ALIAS_TABLE",
    "PostgresProjectAliasStore",
    "ProjectAliasStore",
    "ProjectDirectory",
    "ProjectName",
    "ProjectNameSource",
    "build_project_directory",
    "display_name_for_project_id",
    "load_legacy_project_names",
    "project_hash_from_scope_id",
    "project_id_hash",
    "project_id_of_record",
]
