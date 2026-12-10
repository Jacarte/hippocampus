"""Shared raw-Postgres helper for admin operations that must run in one transaction.

The vector table and the admin tables live in the same database the admin fallback reads.
Connection settings come from the ``POSTGRES_*`` environment variables only; tests point
``MEM0_TEST_PG_DSN`` at a throwaway container and never at the live stack.
"""

from __future__ import annotations

import os
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any


def _connect() -> Any:
    dsn = os.environ.get("MEM0_TEST_PG_DSN")
    try:
        import psycopg2  # type: ignore[import-untyped]

        if dsn:
            return psycopg2.connect(dsn)
        return psycopg2.connect(
            host=os.environ.get("POSTGRES_HOST", "localhost"),
            port=int(os.environ.get("POSTGRES_PORT", "5432")),
            dbname=os.environ.get("POSTGRES_DB", "postgres"),
            user=os.environ.get("POSTGRES_USER", "postgres"),
            password=os.environ.get("POSTGRES_PASSWORD"),
        )
    except ImportError:
        import psycopg  # type: ignore[import-untyped]

        if dsn:
            return psycopg.connect(dsn)
        return psycopg.connect(
            host=os.environ.get("POSTGRES_HOST", "localhost"),
            port=int(os.environ.get("POSTGRES_PORT", "5432")),
            dbname=os.environ.get("POSTGRES_DB", "postgres"),
            user=os.environ.get("POSTGRES_USER", "postgres"),
            password=os.environ.get("POSTGRES_PASSWORD"),
        )


@contextmanager
def transaction() -> Iterator[Any]:
    """Yield a connection; commit on success, roll back on any error, always close."""
    conn = _connect()
    try:
        yield conn
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
    finally:
        conn.close()


def vector_table() -> str:
    """Name of the mem0 vector table (``POSTGRES_COLLECTION``, default ``mem0_memories``)."""
    name = os.environ.get("POSTGRES_COLLECTION", "mem0_memories")
    if not name.replace("_", "").isalnum():
        raise ValueError("POSTGRES_COLLECTION must be alphanumeric/underscore")
    return name
