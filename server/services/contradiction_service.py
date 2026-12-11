"""Possible contradictions: pairs of memories in one project that may assert different values.

Mem0 never resolves conflicting memories; it blocks only exact-text duplicates. This read-only
queue lists pairs whose stored vectors are similar (cosine at least the threshold) while their
normalized texts differ, so an admin can review them and start a Rework run. Nothing is written
and no LLM is called.

The heuristic is deterministic and deliberately simple. A pair is flagged
``numeric_or_negation_diff`` when the two texts are worded alike (word overlap of at least
``MIN_WORD_OVERLAP``, numbers and negation words excluded) and either both carry numbers that differ
in at most ``MAX_NUMBER_DIFF`` values, or only one contains a negation word. Without the wording
check almost every pair in a developer corpus is flagged, because ids and PR numbers always differ.
Flagged pairs rank first, then pairs by similarity.

Only the event line (counts, ids and timings, never memory text) reaches the ``mem0.events``
logger.
"""

from __future__ import annotations

import json
import logging
import math
import re
import time
from collections.abc import Sequence
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from typing import Any

import numpy as np

from .admin_service import _content_hash
from .pg_conn import transaction, vector_table
from .pinned_memory import pinned_state
from .query_events import EVENTS_LOGGER_NAME
from .rework_service import ScopeRecord, _scope_filter, _unit_vector

DEFAULT_MIN_SIMILARITY: float = 0.82
MIN_SIMILARITY_FLOOR: float = 0.50
MIN_SIMILARITY_CEILING: float = 0.99
#: Newest memories of the project considered per call; older ones are not scanned (``truncated``).
SCAN_LIMIT: int = 2000
HEURISTIC_NUMERIC_OR_NEGATION: str = "numeric_or_negation_diff"
#: Jaccard overlap of the non-number, non-negation words a pair needs before it can be flagged.
MIN_WORD_OVERLAP: float = 0.5
#: Most numbers (both sides together) that may differ; more means two unrelated texts, not one changed value.
MAX_NUMBER_DIFF: int = 4

_NUMBER = re.compile(r"\d+(?:\.\d+)*")
_WORD = re.compile(r"[a-z0-9]+(?:['._\-][a-z0-9]+)*")
_ALPHA_WORD = re.compile(r"[a-z]+(?:['_\-][a-z]+)*")
#: Words that flip the meaning of a sentence. Matched as whole tokens after casefolding.
_NEGATION_WORDS: frozenset[str] = frozenset(
    {
        "not", "no", "never", "none", "nor", "neither", "without", "cannot", "can't", "cant",
        "don't", "dont", "doesn't", "doesnt", "didn't", "didnt", "isn't", "isnt", "aren't", "arent",
        "won't", "wont", "shouldn't", "shouldnt", "avoid", "disabled",
    }
)

_LOGGER = logging.getLogger(EVENTS_LOGGER_NAME)


@dataclass(frozen=True)
class _Features:
    """Per-record data the pair check needs, computed once per record."""

    digest: str | None
    numbers: frozenset[str]
    negated: bool
    words: frozenset[str]


@dataclass(frozen=True)
class ContradictionCandidate:
    """One pair: ``left`` is the older memory of the two, ``right`` the newer."""

    left: ScopeRecord
    right: ScopeRecord
    similarity: float
    heuristic: str | None


@dataclass(frozen=True)
class ContradictionScan:
    """Result of one scan: ``pair_total`` counts all qualifying pairs before the limit."""

    scanned: int
    truncated: bool
    pair_total: int
    flagged_total: int
    candidates: list[ContradictionCandidate]


def clamp_min_similarity(value: float) -> float:
    """Clamp to [0.5, 0.99]; a non-finite value (NaN, inf) falls back to the default."""
    if not math.isfinite(value):
        return DEFAULT_MIN_SIMILARITY
    return min(max(value, MIN_SIMILARITY_FLOOR), MIN_SIMILARITY_CEILING)


def _features(text: str) -> _Features:
    folded = text.casefold().replace("\u2019", "'")
    words = set(_WORD.findall(folded))
    return _Features(
        digest=_content_hash(text),
        numbers=frozenset(_NUMBER.findall(folded)),
        negated=not _NEGATION_WORDS.isdisjoint(words),
        words=frozenset(_ALPHA_WORD.findall(folded)) - _NEGATION_WORDS,
    )


def _heuristic_of(left: _Features, right: _Features) -> str | None:
    union = left.words | right.words
    if not union or len(left.words & right.words) / len(union) < MIN_WORD_OVERLAP:
        return None
    changed = len(left.numbers ^ right.numbers)
    numbers_differ = bool(left.numbers) and bool(right.numbers) and 0 < changed <= MAX_NUMBER_DIFF
    negation_differs = left.negated != right.negated
    return HEURISTIC_NUMERIC_OR_NEGATION if numbers_differ or negation_differs else None


def find_contradictions(
    records: Sequence[ScopeRecord],
    *,
    min_similarity: float,
    limit: int,
) -> ContradictionScan:
    """Return the similar, differently worded pairs of *records*, flagged pairs first.

    Records are compared by the cosine of their stored vectors, computed as one matrix product.
    Pairs whose normalized texts are identical are exact duplicates and are skipped.
    """
    ordered = sorted(records, key=lambda record: (record.created_at, record.memory_id))
    if len(ordered) < 2:
        return ContradictionScan(len(ordered), False, 0, 0, [])
    units = np.array([_unit_vector(record.vector) for record in ordered], dtype=np.float64)
    similarity = units @ units.T
    upper = np.triu(similarity >= min_similarity, k=1)
    rows, cols = np.nonzero(upper)
    features = [_features(record.text) for record in ordered]
    pairs: list[ContradictionCandidate] = []
    for left_index, right_index in zip(rows.tolist(), cols.tolist(), strict=True):
        left, right = features[left_index], features[right_index]
        if left.digest is not None and left.digest == right.digest:
            continue
        pairs.append(
            ContradictionCandidate(
                left=ordered[left_index],
                right=ordered[right_index],
                similarity=float(similarity[left_index, right_index]),
                heuristic=_heuristic_of(left, right),
            )
        )
    pairs.sort(key=lambda pair: (pair.heuristic is None, -pair.similarity))
    flagged_total = sum(1 for pair in pairs if pair.heuristic is not None)
    return ContradictionScan(
        scanned=len(ordered),
        truncated=False,
        pair_total=len(pairs),
        flagged_total=flagged_total,
        candidates=pairs[:limit],
    )


class ContradictionService:
    """Loads one project's newest vectors and returns the candidate pairs."""

    def scan(self, project_hash: str, *, min_similarity: float, limit: int) -> ContradictionScan:
        started = time.monotonic()
        records, truncated = self._load_project(project_hash)
        scan = replace(
            find_contradictions(records, min_similarity=min_similarity, limit=limit),
            truncated=truncated,
        )
        _emit(
            project_hash=project_hash,
            min_similarity=round(min_similarity, 2),
            scanned=scan.scanned,
            truncated=scan.truncated,
            pair_total=scan.pair_total,
            flagged_total=scan.flagged_total,
            returned=len(scan.candidates),
            ms=round((time.monotonic() - started) * 1000),
        )
        return scan

    def _load_project(self, project_hash: str) -> tuple[list[ScopeRecord], bool]:
        table = vector_table()
        where, params = _scope_filter({"project_hash": project_hash})
        with transaction() as conn, conn.cursor() as cur:
            cur.execute(
                f"SELECT id::text, vector::text, payload FROM {table} "
                f"WHERE vector IS NOT NULL AND {where} "
                "ORDER BY payload->>'created_at' DESC NULLS LAST, id::text DESC LIMIT %s",
                (*params, SCAN_LIMIT + 1),
            )
            rows = cur.fetchall()
        truncated = len(rows) > SCAN_LIMIT
        records: list[ScopeRecord] = []
        for memory_id, vector_text, payload in rows[:SCAN_LIMIT]:
            payload = dict(payload or {})
            text = payload.get("data")
            if not isinstance(text, str) or not text.strip():
                continue
            records.append(
                ScopeRecord(
                    memory_id=memory_id,
                    text=text,
                    vector=[float(x) for x in json.loads(vector_text)],
                    user_id=str(payload.get("user_id", "")),
                    pinned=pinned_state(payload),
                    created_at=str(payload.get("created_at", "")),
                )
            )
        return records, truncated


def pinned_pair(candidate: ContradictionCandidate) -> bool:
    """True when either memory of the pair is an approved pin (``pinned: true``)."""
    return candidate.left.pinned is True or candidate.right.pinned is True


def _emit(**fields: Any) -> None:
    """Write one ``{"event":"contradictions",...}`` line with counts only. Never raises."""
    try:
        event = {"event": "contradictions", "ts": datetime.now(timezone.utc).isoformat(), **fields}
        _LOGGER.info(json.dumps(event, separators=(",", ":"), default=str, allow_nan=False))
    except Exception:  # observability must never fail the operation
        pass
