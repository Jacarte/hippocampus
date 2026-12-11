from __future__ import annotations

import logging
import os
import re
from collections import Counter
from collections.abc import Sequence
from datetime import datetime, timezone
from typing import Any, Literal

from .tracing import (
    current_request_id,
    stage_timer,
    trace_backend_error,
    trace_retrieval_diagnostics,
)
from .metrics import (
    retrieval_candidates_count,
    retrieval_degradations_total,
    retrieval_duration_seconds,
)

DECAY_ENABLED_ENV_VAR = "MEM0_RETRIEVAL_DECAY_ENABLED"
DECAY_WEIGHT_ENV_VAR = "MEM0_RETRIEVAL_DECAY_WEIGHT"
DEFAULT_DECAY_WEIGHT = 0.05


def get_decay_settings_from_env() -> tuple[bool, float]:
    """Read the ``/retrieve`` recency-decay ranking settings from the environment.

    Decay ranking is opt-in: with ``MEM0_RETRIEVAL_DECAY_ENABLED`` unset the
    returned flag is ``False`` and ``/retrieve`` ranking is byte-for-byte
    identical to the non-decay behavior.

    Returns:
        A 2-tuple ``(decay_enabled, decay_weight)``.  ``decay_weight`` falls
        back to :data:`DEFAULT_DECAY_WEIGHT` when
        ``MEM0_RETRIEVAL_DECAY_WEIGHT`` is absent, unparseable as a float, or
        negative; invalid values are logged and ignored rather than raising,
        so a malformed deployment env cannot break startup.
    """
    decay_enabled = os.environ.get(DECAY_ENABLED_ENV_VAR, "false").lower() in {
        "1",
        "true",
        "yes",
    }

    decay_weight = DEFAULT_DECAY_WEIGHT
    raw_weight = os.environ.get(DECAY_WEIGHT_ENV_VAR)
    if raw_weight is not None:
        try:
            parsed_weight = float(raw_weight)
        except ValueError:
            logging.warning(
                "Failed to parse %s as a float: %s; using default %s.",
                DECAY_WEIGHT_ENV_VAR,
                raw_weight,
                DEFAULT_DECAY_WEIGHT,
            )
        else:
            if parsed_weight < 0:
                logging.warning(
                    "%s must be >= 0; ignoring %s and using default %s.",
                    DECAY_WEIGHT_ENV_VAR,
                    raw_weight,
                    DEFAULT_DECAY_WEIGHT,
                )
            else:
                decay_weight = parsed_weight

    return decay_enabled, decay_weight


#: mem0 semantic score cut-off for normal retrieval.
DEFAULT_SEMANTIC_THRESHOLD: float = 0.1
#: Pinned fetches use a generic query, so every pinned memory must reach rerank.
PINNED_SEMANTIC_THRESHOLD: float = 0.0
PINNED_PURPOSE: str = "pinned"


class RetrievalService:
    _RETRIEVE_CONTROL_FILTER_KEYS: frozenset[str] = frozenset({"include_cold_context"})
    # Eligibility is enforced locally because older records can lack these
    # metadata fields. Expand a full backend page when excluded records would
    # otherwise consume the requested result slots, but keep work bounded.
    _MAX_ELIGIBILITY_CANDIDATES = 200

    # mem0 2.0.0 identifier keys that must live INSIDE the ``filters`` dict —
    # passing them as top-level ``get_all``/``search`` kwargs raises ValueError
    # via ``_reject_top_level_entity_params`` in mem0.memory.main.
    _MEM0_ENTITY_ID_KEYS: frozenset[str] = frozenset(
        {"user_id", "agent_id", "run_id"}
    )

    def __init__(
        self,
        *,
        lexical_candidate_limit: int = 20,
        semantic_candidate_limit: int = 20,
        rerank_shortlist_limit: int = 12,
        default_result_limit: int = 6,
        reciprocal_rank_k: int = 60,
        reranker: "HeuristicReranker | None" = None,
        decay_enabled: bool = False,
        decay_weight: float = DEFAULT_DECAY_WEIGHT,
    ) -> None:
        self._lexical_candidate_limit = lexical_candidate_limit
        self._semantic_candidate_limit = semantic_candidate_limit
        self._rerank_shortlist_limit = rerank_shortlist_limit
        self._default_result_limit = default_result_limit
        self._reciprocal_rank_k = reciprocal_rank_k
        self._reranker = reranker or HeuristicReranker(
            decay_enabled=decay_enabled,
            decay_weight=decay_weight,
        )

    @property
    def _decay_ranking_enabled(self) -> bool:
        """Whether the active reranker applies a recency-decay ranking term.

        Read from the reranker rather than from a separate field so an
        injected custom reranker cannot make the advertised ``decay``
        capability lie about the ranking actually in effect.
        """
        return bool(getattr(self._reranker, "decay_enabled", False))

    @staticmethod
    def _split_identifier_filters(
        params: dict[str, Any] | None,
    ) -> tuple[dict[str, Any], dict[str, Any] | None]:
        """Split a flat parameter dict into ``(identifier_filters, extra_filters)``.

        mem0 2.0.0 requires ``user_id``/``agent_id``/``run_id`` to live INSIDE the
        ``filters`` dict passed to ``get_all``/``search``; it rejects them as
        top-level kwargs.  This helper separates those entity-id keys from any
        caller-supplied metadata ``filters`` so we can re-merge them inside a
        single ``filters`` kwarg at the mem0 call site.

        Args:
            params: A flat dict that may contain any mix of entity-id keys
                (``user_id``/``agent_id``/``run_id``) and a ``filters`` key whose
                value is itself a dict of metadata filters.  ``None`` is treated
                as an empty dict.

        Returns:
            A 2-tuple ``(identifier_filters, extra_filters)`` where
            ``identifier_filters`` contains only the three entity-id keys with
            non-``None`` values, and ``extra_filters`` is the original metadata
            ``filters`` payload (or ``None`` when absent).
        """
        source = dict(params or {})
        extra_filters = source.pop("filters", None)
        identifier_filters = {
            key: value
            for key, value in source.items()
            if key in RetrievalService._MEM0_ENTITY_ID_KEYS and value is not None
        }
        return identifier_filters, extra_filters

    @classmethod
    def build_mem0_get_all_kwargs(
        cls,
        *,
        identifier_params: dict[str, Any] | None,
        top_k: int = 20,
    ) -> dict[str, Any]:
        """Build the explicit ``get_all`` kwargs for mem0 2.0.0.

        The verified mem0 2.0.0 signature is
        ``get_all(self, *, filters: Optional[Dict[str, Any]] = None, top_k: int = 20, **kwargs)``
        and it rejects top-level ``user_id``/``agent_id``/``run_id`` as
        top-level kwargs.  This helper centralises the translation from the
        server's flat identifier inputs into the documented 2.0.0 shape so
        callers don't have to remember the rule.

        Args:
            identifier_params: A flat dict of entity-id values
                (``user_id``/``agent_id``/``run_id``) — typically produced by
                :meth:`_identifier_params` or the equivalent on
                :class:`MemoryService`.  Extra keys (e.g. a stray ``filters``)
                are tolerated and ignored.
            top_k: Maximum number of memories to return.  Defaults to the
                mem0 2.0.0 default (``20``) so behaviour matches what callers
                saw with the old 1.0.3 implicit defaults.

        Returns:
            A kwargs dict containing ``filters`` (the merged entity-id dict;
            an empty dict when no identifier was supplied so the mem0
            ``ValueError`` for "filters must contain at least one of user_id,
            agent_id, run_id" is surfaced by the SDK rather than masked) and
            ``top_k``.  Always explicit — never relies on mem0 defaulting.
        """
        identifier_filters, _ = cls._split_identifier_filters(identifier_params)
        return {
            "filters": dict(identifier_filters),
            "top_k": top_k,
        }

    @classmethod
    def build_mem0_search_kwargs(
        cls,
        *,
        identifier_params: dict[str, Any] | None,
        filters: dict[str, Any] | None = None,
        top_k: int = 20,
        threshold: float = DEFAULT_SEMANTIC_THRESHOLD,
        rerank: bool = False,
    ) -> dict[str, Any]:
        """Build the explicit ``search`` kwargs for mem0 2.0.0.

        The verified mem0 2.0.0 signature is
        ``search(self, query: str, *, top_k: int = 20, filters: Optional[Dict[str, Any]] = None, threshold: float = 0.1, rerank: bool = False, **kwargs)``
        and it rejects top-level ``user_id``/``agent_id``/``run_id``.  This
        helper merges the server's identifier inputs with any caller-supplied
        metadata ``filters`` and forwards them inside a single ``filters`` kwarg
        alongside the explicit ``top_k``/``threshold``/``rerank`` defaults.

        Args:
            identifier_params: A flat dict of entity-id values
                (``user_id``/``agent_id``/``run_id``) — typically produced by
                :meth:`_identifier_params` or the equivalent on
                :class:`MemoryService`.  A stray ``filters`` key inside this
                dict is ignored (use the ``filters`` parameter for metadata
                filters instead).
            filters: Caller-supplied metadata filters (preserved untouched
                except that entity-id keys are stripped so we never pass
                them at the top level).
            top_k: Maximum number of results to return.  Defaults to the
                mem0 2.0.0 default (``20``).
            threshold: Minimum similarity score.  Defaults to the mem0 2.0.0
                default (``0.1``).
            rerank: Whether to apply the configured mem0 reranker.  Defaults
                to the mem0 2.0.0 default (``False``) so the backend
                continues to own reranking for ``/retrieve`` and stays
                out of the ``/search`` path.

        Returns:
            A kwargs dict containing ``top_k``, ``filters`` (entity ids merged
            with caller-supplied metadata filters), ``threshold``, and
            ``rerank``.  All four are always explicit — never relies on
            mem0 defaulting.
        """
        identifier_filters, _ = cls._split_identifier_filters(identifier_params)
        sanitized_extra_filters = {
            key: value
            for key, value in (filters or {}).items()
            if key not in cls._MEM0_ENTITY_ID_KEYS
        }
        merged_filters: dict[str, Any] = dict(identifier_filters)
        merged_filters.update(sanitized_extra_filters)
        return {
            "top_k": top_k,
            "filters": merged_filters,
            "threshold": threshold,
            "rerank": rerank,
        }

    def search(
        self,
        memory_instance: Any,
        *,
        query: str,
        limit: int | None = None,
        user_id: str | None = None,
        run_id: str | None = None,
        agent_id: str | None = None,
        filters: dict[str, Any] | None = None,
    ) -> Any:
        self._include_cold_context(filters)
        params = self._search_params(
            user_id=user_id,
            run_id=run_id,
            agent_id=agent_id,
            filters=filters,
        )
        identifier_params, search_metadata_filters = self._split_identifier_filters(
            params
        )
        # ``top_k`` is the mem0 2.0.0 rename of the legacy ``limit`` kwarg; keep
        # the existing default of 20 (the verified mem0 2.0.0 default) when the
        # caller did not pin a value, so behaviour matches what callers saw
        # with mem0 1.0.3.
        semantic_top_k = limit if limit is not None else 20
        with stage_timer() as total_elapsed_ms:
            semantic_response, semantic_latency_ms, semantic_degraded = (
                self._semantic_search(
                    memory_instance,
                    query=query,
                    identifier_params=identifier_params,
                    filters=search_metadata_filters,
                    top_k=semantic_top_k,
                )
            )
            lexical_count, lexical_latency_ms, lexical_degraded = (
                self._lexical_diagnostics(
                    memory_instance,
                    query=query,
                    user_id=user_id,
                    run_id=run_id,
                    agent_id=agent_id,
                    filters=filters,
                )
            )

        semantic_count = self._result_count(semantic_response)
        diagnostics = self._build_retrieval_diagnostics(
            lexical_count=lexical_count,
            semantic_count=semantic_count,
            lexical_latency_ms=lexical_latency_ms,
            semantic_latency_ms=semantic_latency_ms,
            lexical_degraded=lexical_degraded,
            semantic_degraded=semantic_degraded,
            total_latency_ms=total_elapsed_ms(),
        )
        trace_retrieval_diagnostics(
            "retrieval.search",
            diagnostics=diagnostics,
        )
        retrieval_duration_seconds.labels(stage="lexical").observe(lexical_latency_ms / 1000.0)
        retrieval_duration_seconds.labels(stage="semantic").observe(semantic_latency_ms / 1000.0)
        retrieval_duration_seconds.labels(stage="total").observe(total_elapsed_ms() / 1000.0)
        retrieval_candidates_count.labels(stage="lexical").observe(lexical_count)
        retrieval_candidates_count.labels(stage="semantic").observe(semantic_count)
        if lexical_degraded:
            retrieval_degradations_total.labels(stage="lexical", reason="unavailable").inc()
        if semantic_degraded:
            retrieval_degradations_total.labels(stage="semantic", reason="unavailable").inc()
        return self._attach_trace(
            semantic_response,
            diagnostics=diagnostics,
            params=params,
            query=query,
        )

    def lexical_search(
        self,
        memory_instance: Any,
        *,
        query: str,
        user_id: str | None = None,
        run_id: str | None = None,
        agent_id: str | None = None,
        filters: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        results, lexical_latency_ms = self._lexical_results(
            memory_instance,
            query=query,
            user_id=user_id,
            run_id=run_id,
            agent_id=agent_id,
            filters=filters,
        )
        diagnostics = self._build_retrieval_diagnostics(
            lexical_count=len(results),
            semantic_count=0,
            lexical_latency_ms=lexical_latency_ms,
            semantic_latency_ms=0.0,
            lexical_degraded=False,
            semantic_degraded=False,
            total_latency_ms=lexical_latency_ms,
        )
        trace_retrieval_diagnostics("retrieval.lexical_search", diagnostics=diagnostics)
        retrieval_duration_seconds.labels(stage="lexical").observe(lexical_latency_ms / 1000.0)
        retrieval_duration_seconds.labels(stage="total").observe(lexical_latency_ms / 1000.0)
        retrieval_candidates_count.labels(stage="lexical").observe(len(results))
        return {
            "query": query,
            "params": self._search_params(
                user_id=user_id,
                run_id=run_id,
                agent_id=agent_id,
                filters=filters,
            ),
            "results": results,
            "trace": {
                "request_id": current_request_id(),
                "retrieval": diagnostics,
            },
        }

    def retrieve(
        self,
        memory_instance: Any,
        *,
        query: str,
        scopes: Sequence[str],
        user_id: str | None = None,
        run_id: str | None = None,
        agent_id: str | None = None,
        limit: int | None = None,
        filters: dict[str, Any] | None = None,
        purpose: str | None = None,
    ) -> dict[str, Any]:
        normalized_limit = limit or self._default_result_limit
        requested_scopes = [
            scope for scope in scopes if isinstance(scope, str) and scope
        ]
        if not requested_scopes:
            raise ValueError("At least one retrieval scope is required.")
        self._include_cold_context(filters)
        is_pinned_fetch = purpose == PINNED_PURPOSE
        semantic_threshold = (
            PINNED_SEMANTIC_THRESHOLD if is_pinned_fetch else DEFAULT_SEMANTIC_THRESHOLD
        )

        identifier_params = self._identifier_params(
            user_id=user_id,
            run_id=run_id,
            agent_id=agent_id,
        )
        # Keep controls until each stage has applied eligibility. The stages
        # strip them before matching metadata or calling mem0.
        combined_filters = self._combine_filters(filters, requested_scopes)

        with stage_timer() as total_elapsed_ms:
            lexical_results, lexical_latency_ms, lexical_reason = (
                self._safe_lexical_results(
                    memory_instance,
                    query=query,
                    identifier_params=identifier_params,
                    filters=combined_filters,
                )
            )
            semantic_results, semantic_latency_ms, semantic_reason = (
                self._safe_semantic_results(
                    memory_instance,
                    query=query,
                    identifier_params=identifier_params,
                    filters=combined_filters,
                    threshold=semantic_threshold,
                )
            )

            if lexical_reason is not None and semantic_reason is not None:
                raise RuntimeError(
                    "Unable to retrieve memories because lexical and semantic stages both failed."
                )

            rerank_applied = False
            rerank_latency_ms = 0.0
            rerank_reason: str | None = None

            if lexical_reason is None and semantic_reason is None:
                fused_candidates = self._fuse_candidates(
                    query=query,
                    lexical_results=lexical_results,
                    semantic_results=semantic_results,
                )
                try:
                    fused_candidates, rerank_latency_ms = self._rerank_candidates(
                        query=query,
                        fused_candidates=fused_candidates,
                    )
                    rerank_applied = True
                except Exception as exc:
                    trace_backend_error("retrieval.rerank_stage", exc)
                    rerank_reason = "rerank_unavailable"
            elif lexical_reason is None:
                fused_candidates = self._fallback_candidates(
                    stage="lexical",
                    candidates=lexical_results,
                )
            else:
                fused_candidates = self._fallback_candidates(
                    stage="semantic",
                    candidates=semantic_results,
                )

        total_ms = total_elapsed_ms()
        if not is_pinned_fetch:
            # Pinned fetches are housekeeping, not user recall: keep retrieval metrics clean.
            retrieval_duration_seconds.labels(stage="lexical").observe(lexical_latency_ms / 1000.0)
            retrieval_duration_seconds.labels(stage="semantic").observe(semantic_latency_ms / 1000.0)
            if rerank_applied:
                retrieval_duration_seconds.labels(stage="rerank").observe(rerank_latency_ms / 1000.0)
            retrieval_duration_seconds.labels(stage="total").observe(total_ms / 1000.0)
            retrieval_candidates_count.labels(stage="lexical").observe(len(lexical_results))
            retrieval_candidates_count.labels(stage="semantic").observe(len(semantic_results))
            if lexical_reason is None and semantic_reason is None:
                retrieval_candidates_count.labels(stage="rerank").observe(len(fused_candidates))
            if lexical_reason is not None:
                retrieval_degradations_total.labels(stage="lexical", reason=lexical_reason).inc()
            if semantic_reason is not None:
                retrieval_degradations_total.labels(stage="semantic", reason=semantic_reason).inc()
            if rerank_reason is not None:
                retrieval_degradations_total.labels(stage="rerank", reason=rerank_reason).inc()

        reasons = [
            reason
            for reason in (lexical_reason, semantic_reason, rerank_reason)
            if reason is not None
        ]
        if (lexical_reason is not None) ^ (semantic_reason is not None):
            reasons.append("rerank_skipped")

        backend_capabilities = {
            "lexical": lexical_reason is None,
            "semantic": semantic_reason is None,
            "rerank": rerank_applied,
            "anchors": True,
            # Decay only reaches ranking through the rerank stage, so a
            # skipped or failed rerank means no decay was applied either.
            "decay": self._decay_ranking_enabled and rerank_applied,
        }
        degraded = bool(reasons)
        results = self._finalize_candidates(
            fused_candidates[:normalized_limit],
            reranked=rerank_applied,
        )
        diagnostics = {
            "lexical_count": len(lexical_results),
            "semantic_count": len(semantic_results),
            "rerank_count": len(fused_candidates) if rerank_applied else 0,
            "result_count": len(results),
            "rerank_applied": rerank_applied,
            "backend_capabilities": backend_capabilities,
            "degraded": {
                "lexical": lexical_reason is not None,
                "semantic": semantic_reason is not None,
                "rerank": rerank_reason is not None,
            },
            "degradation_reasons": reasons,
            "latency_ms": {
                "lexical": lexical_latency_ms,
                "semantic": semantic_latency_ms,
                "rerank": rerank_latency_ms,
                "total": total_ms,
            },
        }
        trace_retrieval_diagnostics(
            "retrieval.retrieve",
            diagnostics=diagnostics,
        )
        request_id = current_request_id()
        return {
            "request_id": request_id,
            "query": query,
            "results": results,
            "backend_capabilities": backend_capabilities,
            "degraded": degraded,
            "degradation_reasons": reasons,
            "trace": {
                "request_id": request_id,
                "retrieval": diagnostics,
            },
        }

    def _lexical_results(
        self,
        memory_instance: Any,
        *,
        query: str,
        user_id: str | None,
        run_id: str | None,
        agent_id: str | None,
        filters: dict[str, Any] | None,
    ) -> tuple[list[dict[str, Any]], float]:
        with stage_timer() as lexical_elapsed_ms:
            identifier_params = self._identifier_params(
                user_id=user_id,
                run_id=run_id,
                agent_id=agent_id,
            )
            results = self._collect_lexical_results(
                memory_instance,
                query=query,
                identifier_params=identifier_params,
                filters=filters,
            )
        return results, lexical_elapsed_ms()

    def _collect_lexical_results(
        self,
        memory_instance: Any,
        *,
        query: str,
        identifier_params: dict[str, Any],
        filters: dict[str, Any] | None,
    ) -> list[dict[str, Any]]:
        include_cold_context = self._include_cold_context(filters)
        metadata_filters = self._strip_retrieve_control_filters(filters)
        candidate_limit = max(20, self._lexical_candidate_limit)
        max_candidates = max(candidate_limit, self._MAX_ELIGIBILITY_CANDIDATES)
        while True:
            records = self._coerce_records(
                memory_instance.get_all(
                    **self.build_mem0_get_all_kwargs(
                        identifier_params=identifier_params,
                        top_k=candidate_limit,
                    )
                )
            )
            eligible = [
                record
                for record in records
                if self._eligible_for_recall(
                    record, include_cold_context=include_cold_context
                )
                and (
                    metadata_filters is None
                    or self._matches_filters(record, metadata_filters)
                )
            ]
            if (
                len(eligible) >= self._lexical_candidate_limit
                or len(records) < candidate_limit
                or len(eligible) == len(records)
                or candidate_limit >= max_candidates
            ):
                return self._lexical_candidates(query=query, records=eligible)
            candidate_limit = min(candidate_limit * 2, max_candidates)

    @staticmethod
    def _search_params(
        *,
        user_id: str | None,
        run_id: str | None,
        agent_id: str | None,
        filters: dict[str, Any] | None,
    ) -> dict[str, Any]:
        return {
            key: value
            for key, value in {
                "user_id": user_id,
                "run_id": run_id,
                "agent_id": agent_id,
                "filters": filters,
            }.items()
            if value is not None
        }

    @staticmethod
    def _identifier_params(
        *,
        user_id: str | None,
        run_id: str | None,
        agent_id: str | None,
    ) -> dict[str, Any]:
        return {
            key: value
            for key, value in {
                "user_id": user_id,
                "run_id": run_id,
                "agent_id": agent_id,
            }.items()
            if value is not None
        }

    def _annotate_response(self, response: Any, *, stage: str, strategy: str) -> Any:
        if isinstance(response, dict):
            annotated_response = dict(response)
            results = annotated_response.get("results")
            if isinstance(results, list):
                annotated_response["results"] = [
                    self._annotate_candidate(
                        candidate,
                        stage=stage,
                        strategy=strategy,
                    )
                    for candidate in results
                ]
            return annotated_response

        if isinstance(response, list):
            return [
                self._annotate_candidate(candidate, stage=stage, strategy=strategy)
                for candidate in response
            ]

        return response

    def _attach_trace(
        self,
        response: Any,
        *,
        diagnostics: dict[str, Any],
        params: dict[str, Any],
        query: str,
    ) -> dict[str, Any]:
        annotated_response = self._annotate_response(
            response,
            stage="semantic",
            strategy="semantic",
        )
        if isinstance(annotated_response, dict):
            response_payload = dict(annotated_response)
            # Always surface the *server's* caller-side ``params`` view in the
            # response.  The mem0 2.0.0 backend returns ``{"results": [...]}``
            # without a ``params`` field, but legacy test fakes (and any
            # future backend that happens to echo ``params``) must not be
            # allowed to leak 2.0.0 kwargs (e.g. ``top_k``/``threshold``/
            # ``rerank``) into the public response payload.
            response_payload["query"] = query
            response_payload["params"] = params
            response_payload["trace"] = {
                "request_id": current_request_id(),
                "retrieval": diagnostics,
            }
            return response_payload

        results = (
            annotated_response
            if isinstance(annotated_response, list)
            else [annotated_response]
        )
        return {
            "query": query,
            "params": params,
            "results": results,
            "trace": {
                "request_id": current_request_id(),
                "retrieval": diagnostics,
            },
        }

    def _semantic_search(
        self,
        memory_instance: Any,
        *,
        query: str,
        identifier_params: dict[str, Any],
        filters: dict[str, Any] | None,
        top_k: int = 20,
        threshold: float = DEFAULT_SEMANTIC_THRESHOLD,
    ) -> tuple[Any, float, bool]:
        """Run semantic search with shared eligibility before result limiting.

        Translates the server-side ``identifier_params`` + metadata
        ``filters`` into the explicit mem0 2.0.0 kwargs (see
        :meth:`build_mem0_search_kwargs`) so the SDK's
        ``_reject_top_level_entity_params`` guard does not raise on
        top-level ``user_id``/``agent_id``/``run_id``.

        Args:
            memory_instance: The mem0 ``Memory`` instance returned by
                :func:`server.services.runtime.initialize_memory`.
            query: Natural-language query forwarded to ``memory.search``.
            identifier_params: Entity-id dict (``user_id``/``agent_id``/
                ``run_id``) merged into the ``filters`` kwarg of the
                mem0 call.
            filters: Caller-supplied metadata filters; entity-id keys are
                stripped so the mem0 2.0.0 top-level-entity guard does
                not fire.
            top_k: Maximum number of results.  Defaults to the mem0 2.0.0
                default (``20``).
            threshold: Minimum mem0 similarity score.  Pinned fetches pass
                ``0.0``.

        Returns:
            A 3-tuple ``(response, semantic_elapsed_ms, semantic_degraded)``
            where ``semantic_degraded`` is always ``False`` on success
            (exceptions are propagated to the caller and recorded via
            :func:`trace_backend_error`).
        """
        include_cold_context = self._include_cold_context(filters)
        metadata_filters = self._strip_retrieve_control_filters(filters)
        candidate_limit = top_k
        max_candidates = max(top_k, self._MAX_ELIGIBILITY_CANDIDATES)
        with stage_timer() as semantic_elapsed_ms:
            try:
                while True:
                    mem0_kwargs = self.build_mem0_search_kwargs(
                        identifier_params=identifier_params,
                        filters=metadata_filters,
                        top_k=candidate_limit,
                        threshold=threshold,
                    )
                    response = memory_instance.search(query=query, **mem0_kwargs)
                    records = self._coerce_records(response)
                    eligible = [
                        record
                        for record in records
                        if self._eligible_for_recall(
                            record, include_cold_context=include_cold_context
                        )
                    ]
                    if (
                        len(eligible) >= top_k
                        or len(records) < candidate_limit
                        or len(eligible) == len(records)
                        or candidate_limit >= max_candidates
                    ):
                        if isinstance(response, dict) and isinstance(
                            response.get("results"), list
                        ):
                            response = {**response, "results": eligible[:top_k]}
                        elif isinstance(response, list):
                            response = eligible[:top_k]
                        return response, semantic_elapsed_ms(), False
                    candidate_limit = min(candidate_limit * 2, max_candidates)
            except Exception as exc:
                trace_backend_error("retrieval.semantic_stage", exc)
                raise

    def _lexical_diagnostics(
        self,
        memory_instance: Any,
        *,
        query: str,
        user_id: str | None,
        run_id: str | None,
        agent_id: str | None,
        filters: dict[str, Any] | None,
    ) -> tuple[int, float, bool]:
        try:
            results, lexical_latency_ms = self._lexical_results(
                memory_instance,
                query=query,
                user_id=user_id,
                run_id=run_id,
                agent_id=agent_id,
                filters=filters,
            )
        except Exception as exc:
            trace_backend_error("retrieval.lexical_stage", exc)
            return 0, 0.0, True

        return len(results), lexical_latency_ms, False

    @staticmethod
    def _build_retrieval_diagnostics(
        *,
        lexical_count: int,
        semantic_count: int,
        lexical_latency_ms: float,
        semantic_latency_ms: float,
        lexical_degraded: bool,
        semantic_degraded: bool,
        total_latency_ms: float,
    ) -> dict[str, Any]:
        return {
            "lexical_count": lexical_count,
            "semantic_count": semantic_count,
            "rerank_applied": False,
            "degraded": {
                "lexical": lexical_degraded,
                "semantic": semantic_degraded,
                "rerank": False,
            },
            "latency_ms": {
                "lexical": lexical_latency_ms,
                "semantic": semantic_latency_ms,
                "rerank": 0.0,
                "total": total_latency_ms,
            },
        }

    @staticmethod
    def _result_count(response: Any) -> int:
        if isinstance(response, dict):
            results = response.get("results")
            return len(results) if isinstance(results, list) else 0
        if isinstance(response, list):
            return len(response)
        return 0

    def _lexical_candidates(
        self,
        *,
        query: str,
        records: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        query_tokens = self._tokenize(query)
        if not query_tokens:
            return []

        scored_records: list[tuple[int, str, dict[str, Any]]] = []
        for record in records:
            score = self._lexical_score(query, query_tokens, record)
            if score <= 0:
                continue

            record_id = str(record.get("id", ""))
            scored_records.append(
                (
                    score,
                    record_id,
                    self._annotate_candidate(
                        record,
                        stage="lexical",
                        strategy="keyword",
                        score=score,
                    ),
                )
            )

        scored_records.sort(key=lambda item: (-item[0], item[1]))
        return [
            candidate
            for _, _, candidate in scored_records[: self._lexical_candidate_limit]
        ]

    def _lexical_score(
        self,
        query: str,
        query_tokens: list[str],
        record: dict[str, Any],
    ) -> int:
        corpus = self._record_corpus(record)
        if not corpus:
            return 0

        token_counts = Counter(self._tokenize(corpus))
        score = sum(token_counts.get(token, 0) for token in query_tokens)
        if query.strip() and query.casefold() in corpus.casefold():
            score += len(query_tokens)
        return score

    def _record_corpus(self, record: dict[str, Any]) -> str:
        fragments: list[str] = []
        self._collect_text_fragments(record.get("memory"), fragments)
        self._collect_text_fragments(record.get("messages"), fragments)
        self._collect_text_fragments(record.get("metadata"), fragments)
        return " ".join(fragment for fragment in fragments if fragment)

    def _collect_text_fragments(self, value: Any, fragments: list[str]) -> None:
        if value is None:
            return
        if isinstance(value, str):
            fragments.append(value)
            return
        if isinstance(value, (int, float, bool)):
            fragments.append(str(value))
            return
        if isinstance(value, dict):
            for key, nested_value in value.items():
                fragments.append(str(key))
                self._collect_text_fragments(nested_value, fragments)
            return
        if isinstance(value, list):
            for item in value:
                self._collect_text_fragments(item, fragments)

    def _annotate_candidate(
        self,
        candidate: Any,
        *,
        stage: str,
        strategy: str,
        score: float | None = None,
    ) -> Any:
        if not isinstance(candidate, dict):
            return candidate

        annotated = dict(candidate)
        retrieval_metadata: dict[str, Any] = {
            "stage": stage,
            "source": "memory_store",
            "strategy": strategy,
        }
        if score is not None:
            retrieval_metadata["score"] = score
        annotated["_retrieval"] = retrieval_metadata
        return annotated

    def _coerce_records(self, payload: Any) -> list[dict[str, Any]]:
        if isinstance(payload, dict):
            results = payload.get("results")
            if isinstance(results, list):
                return self._coerce_records(results)
            return []

        if not isinstance(payload, list):
            return []

        records: list[dict[str, Any]] = []
        for item in payload:
            if not isinstance(item, dict):
                continue

            nested_items = item.get("items")
            if isinstance(nested_items, list):
                records.extend(
                    nested_item
                    for nested_item in nested_items
                    if isinstance(nested_item, dict)
                )
                continue

            records.append(item)
        return records

    def _matches_filters(self, record: dict[str, Any], filters: dict[str, Any]) -> bool:
        return all(
            self._matches_filter_value(record, key, expected_value)
            for key, expected_value in filters.items()
        )

    def _matches_filter_value(
        self,
        record: dict[str, Any],
        key: str,
        expected_value: Any,
    ) -> bool:
        values_to_check = [record.get(key)]
        metadata = record.get("metadata")
        if isinstance(metadata, dict):
            values_to_check.append(metadata.get(key))
        return any(
            self._values_match(value, expected_value) for value in values_to_check
        )

    def _values_match(self, value: Any, expected_value: Any) -> bool:
        if isinstance(expected_value, list):
            if isinstance(value, list):
                return any(
                    self._values_match(item, item_expected)
                    for item in value
                    for item_expected in expected_value
                )
            return any(self._values_match(value, item) for item in expected_value)
        if isinstance(value, list):
            return any(self._values_match(item, expected_value) for item in value)
        if isinstance(expected_value, dict):
            return isinstance(value, dict) and all(
                self._values_match(value.get(key), nested_expected)
                for key, nested_expected in expected_value.items()
            )
        return value == expected_value

    def _safe_lexical_results(
        self,
        memory_instance: Any,
        *,
        query: str,
        identifier_params: dict[str, Any],
        filters: dict[str, Any] | None,
    ) -> tuple[list[dict[str, Any]], float, str | None]:
        with stage_timer() as lexical_elapsed_ms:
            try:
                results = self._collect_lexical_results(
                    memory_instance,
                    query=query,
                    identifier_params=identifier_params,
                    filters=filters,
                )
            except Exception as exc:
                trace_backend_error("retrieval.lexical_stage", exc)
                return [], lexical_elapsed_ms(), "lexical_unavailable"
        return results, lexical_elapsed_ms(), None

    def _safe_semantic_results(
        self,
        memory_instance: Any,
        *,
        query: str,
        identifier_params: dict[str, Any],
        filters: dict[str, Any] | None,
        threshold: float = DEFAULT_SEMANTIC_THRESHOLD,
    ) -> tuple[list[dict[str, Any]], float, str | None]:
        """Run semantic search and return annotated candidates, swallowing failures.

        Mirrors :meth:`_semantic_search` but never raises; on failure it
        returns an empty result list plus the ``"semantic_unavailable"``
        reason so the caller can degrade gracefully.  The mem0 2.0.0 call
        shape is built via :meth:`build_mem0_search_kwargs` for the same
        reasons described on :meth:`_semantic_search`.

        Args:
            memory_instance: The mem0 ``Memory`` instance.
            query: Natural-language query forwarded to ``memory.search``.
            identifier_params: Entity-id dict (``user_id``/``agent_id``/
                ``run_id``) merged into the ``filters`` kwarg of the
                mem0 call.
            filters: Caller-supplied metadata filters; entity-id keys are
                stripped so the mem0 2.0.0 top-level-entity guard does
                not fire.
            threshold: Minimum mem0 similarity score; pinned fetches pass ``0.0``.

        Returns:
            A 3-tuple ``(semantic_results, semantic_elapsed_ms, reason)``
            where ``reason`` is ``None`` on success and
            ``"semantic_unavailable"`` when the underlying search raised.
        """
        with stage_timer() as semantic_elapsed_ms:
            try:
                response, _, _ = self._semantic_search(
                    memory_instance,
                    query=query,
                    identifier_params=identifier_params,
                    filters=filters,
                    top_k=self._semantic_candidate_limit,
                    threshold=threshold,
                )
            except Exception as exc:
                trace_backend_error("retrieval.semantic_stage", exc)
                return [], semantic_elapsed_ms(), "semantic_unavailable"

            records = self._coerce_records(response)
            metadata_filters = self._strip_retrieve_control_filters(filters)
            if metadata_filters is not None:
                records = [
                    record
                    for record in records
                    if self._matches_filters(record, metadata_filters)
                ]
            semantic_results = [
                self._annotate_candidate(
                    candidate,
                    stage="semantic",
                    strategy="semantic",
                    score=self._semantic_score(candidate),
                )
                for candidate in records[: self._semantic_candidate_limit]
            ]
        return semantic_results, semantic_elapsed_ms(), None

    def _combine_filters(
        self,
        filters: dict[str, Any] | None,
        scopes: Sequence[str],
    ) -> dict[str, Any] | None:
        combined_filters = dict(filters or {})
        if "scope" not in combined_filters:
            combined_filters["scope"] = list(scopes) if len(scopes) > 1 else scopes[0]
        elif combined_filters["scope"] is None:
            # Explicit ``scope: null`` opts out of scope filtering. Dropping the
            # key (instead of forwarding None to mem0) keeps the semantic stage
            # working for memories that carry no ``scope`` metadata.
            del combined_filters["scope"]
        return combined_filters or None

    def _strip_retrieve_control_filters(
        self,
        filters: dict[str, Any] | None,
    ) -> dict[str, Any] | None:
        sanitized_filters = {
            key: value
            for key, value in (filters or {}).items()
            if key not in self._RETRIEVE_CONTROL_FILTER_KEYS
        }
        return sanitized_filters or None

    @staticmethod
    def _include_cold_context(filters: dict[str, Any] | None) -> bool:
        value = (filters or {}).get("include_cold_context", False)
        if not isinstance(value, bool):
            raise ValueError("include_cold_context must be a boolean.")
        return value

    @staticmethod
    def _eligible_for_recall(
        record: dict[str, Any], *, include_cold_context: bool
    ) -> bool:
        """Keep legacy memories eligible while respecting explicit exclusions.

        Archive reads are deliberate: ``include_cold_context=true`` admits
        archive records even when their archive writer set ``inject=false``.
        It never admits noise or a non-archive memory marked non-injectable.
        Both flat and nested metadata are checked conservatively so a flat
        value cannot override an exclusion stored in metadata.
        """
        metadata = record.get("metadata")
        sources = [record, metadata] if isinstance(metadata, dict) else [record]
        if any(source.get("type") == "noise" for source in sources):
            return False
        is_archive = any(
            source.get("cold_context") is True
            or source.get("type") == "compaction-archive"
            or source.get("tier") in ("cold", "archive")
            for source in sources
        )
        if is_archive:
            return include_cold_context
        return not any(source.get("inject") is False for source in sources)

    def _semantic_score(self, candidate: dict[str, Any]) -> float | None:
        raw_score = candidate.get("score")
        if isinstance(raw_score, (int, float)):
            return round(float(raw_score), 6)
        retrieval_metadata = candidate.get("_retrieval")
        if isinstance(retrieval_metadata, dict):
            nested_score = retrieval_metadata.get("score")
            if isinstance(nested_score, (int, float)):
                return round(float(nested_score), 6)
        return None

    def _fuse_candidates(
        self,
        *,
        query: str,
        lexical_results: list[dict[str, Any]],
        semantic_results: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        candidate_map: dict[str, dict[str, Any]] = {}

        for rank, candidate in enumerate(lexical_results, start=1):
            candidate_id = self._candidate_key(candidate, rank, "lexical")
            entry = candidate_map.setdefault(
                candidate_id,
                self._new_candidate_entry(candidate_id=candidate_id),
            )
            entry["id"] = candidate.get("id", candidate_id)
            entry["lexical"] = candidate
            entry["lexical_rank"] = rank
            entry["lexical_score"] = self._coerce_numeric(
                candidate.get("_retrieval", {}).get("score")
                if isinstance(candidate.get("_retrieval"), dict)
                else None
            )
            entry["record"] = self._merge_records(entry.get("record"), candidate)

        for rank, candidate in enumerate(semantic_results, start=1):
            candidate_id = self._candidate_key(candidate, rank, "semantic")
            entry = candidate_map.setdefault(
                candidate_id,
                self._new_candidate_entry(candidate_id=candidate_id),
            )
            entry["id"] = candidate.get("id", candidate_id)
            entry["semantic"] = candidate
            entry["semantic_rank"] = rank
            entry["semantic_score"] = self._semantic_score(candidate)
            entry["record"] = self._merge_records(entry.get("record"), candidate)

        for entry in candidate_map.values():
            lexical_rank = entry["lexical_rank"]
            semantic_rank = entry["semantic_rank"]
            fused_score = 0.0
            if lexical_rank is not None:
                fused_score += 1.0 / (self._reciprocal_rank_k + lexical_rank)
            if semantic_rank is not None:
                fused_score += 1.0 / (self._reciprocal_rank_k + semantic_rank)
            entry["fused_score"] = round(fused_score, 6)

        sorted_entries = sorted(candidate_map.values(), key=self._fusion_sort_key)
        return [
            self._entry_to_result(entry=entry, strategy="fusion")
            for entry in sorted_entries
        ]

    def _rerank_candidates(
        self,
        *,
        query: str,
        fused_candidates: list[dict[str, Any]],
    ) -> tuple[list[dict[str, Any]], float]:
        with stage_timer() as rerank_elapsed_ms:
            shortlist = fused_candidates[: self._rerank_shortlist_limit]
            reranked_shortlist = self._reranker.rerank(
                query=query, candidates=shortlist
            )
            reranked_results = (
                reranked_shortlist + fused_candidates[self._rerank_shortlist_limit :]
            )
        return reranked_results, rerank_elapsed_ms()

    def _fallback_candidates(
        self,
        *,
        stage: str,
        candidates: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        fallback_results: list[dict[str, Any]] = []
        for position, candidate in enumerate(candidates, start=1):
            matched_by = [stage]
            stage_score = (
                self._semantic_score(candidate)
                if stage == "semantic"
                else self._coerce_numeric(
                    candidate.get("_retrieval", {}).get("score")
                    if isinstance(candidate.get("_retrieval"), dict)
                    else None
                )
            )
            fallback_results.append(
                self._build_result_payload(
                    base_record=candidate,
                    matched_by=matched_by,
                    lexical_score=stage_score if stage == "lexical" else None,
                    semantic_score=stage_score if stage == "semantic" else None,
                    score=stage_score,
                    strategy="keyword" if stage == "lexical" else "semantic",
                    reranked=False,
                    rank_position=position,
                )
            )
        return fallback_results

    def _finalize_candidates(
        self,
        candidates: list[dict[str, Any]],
        *,
        reranked: bool,
    ) -> list[dict[str, Any]]:
        finalized: list[dict[str, Any]] = []
        for position, candidate in enumerate(candidates, start=1):
            finalized_candidate = dict(candidate)
            retrieval_metadata = dict(finalized_candidate.get("retrieval", {}))
            retrieval_metadata["reranked"] = reranked
            retrieval_metadata["rank_position"] = position
            finalized_candidate["retrieval"] = retrieval_metadata

            source_metadata = dict(finalized_candidate.get("_retrieval", {}))
            source_metadata["reranked"] = reranked
            source_metadata["rank_position"] = position
            finalized_candidate["_retrieval"] = source_metadata
            finalized.append(finalized_candidate)
        return finalized

    def _entry_to_result(
        self,
        *,
        entry: dict[str, Any],
        strategy: str,
    ) -> dict[str, Any]:
        matched_by = self._matched_by(entry)
        return self._build_result_payload(
            base_record=entry["record"],
            matched_by=matched_by,
            lexical_score=entry["lexical_score"],
            semantic_score=entry["semantic_score"],
            score=entry["fused_score"],
            strategy=strategy,
            reranked=False,
            rank_position=0,
        )

    def _build_result_payload(
        self,
        *,
        base_record: dict[str, Any],
        matched_by: list[str],
        lexical_score: float | None,
        semantic_score: float | None,
        score: float | None,
        strategy: str,
        reranked: bool,
        rank_position: int,
    ) -> dict[str, Any]:
        result = dict(base_record)
        if score is not None:
            result["score"] = round(float(score), 6)

        retrieval = {
            "matched_by": matched_by,
            "lexical_score": lexical_score,
            "semantic_score": semantic_score,
            "reranked": reranked,
            "rank_position": rank_position,
        }
        result["retrieval"] = retrieval
        result["_retrieval"] = {
            "stage": matched_by[0] if len(matched_by) == 1 else "hybrid",
            "source": "memory_store",
            "strategy": strategy,
            "matched_by": matched_by,
            "lexical_score": lexical_score,
            "semantic_score": semantic_score,
            "score": result.get("score"),
            "reranked": reranked,
            "rank_position": rank_position,
        }
        return result

    @staticmethod
    def _new_candidate_entry(*, candidate_id: str) -> dict[str, Any]:
        return {
            "id": candidate_id,
            "record": {},
            "lexical": None,
            "semantic": None,
            "lexical_rank": None,
            "semantic_rank": None,
            "lexical_score": None,
            "semantic_score": None,
            "fused_score": 0.0,
        }

    @staticmethod
    def _candidate_key(candidate: dict[str, Any], rank: int, stage: str) -> str:
        candidate_id = candidate.get("id")
        if isinstance(candidate_id, str) and candidate_id:
            return candidate_id
        return f"{stage}-{rank}"

    @staticmethod
    def _merge_records(
        existing_record: dict[str, Any] | None,
        incoming_record: dict[str, Any],
    ) -> dict[str, Any]:
        merged_record = dict(existing_record or {})
        for key, value in incoming_record.items():
            if key == "_retrieval":
                continue
            if value is None and key in merged_record:
                continue
            merged_record[key] = value
        return merged_record

    @staticmethod
    def _coerce_numeric(value: Any) -> float | None:
        if isinstance(value, (int, float)):
            return round(float(value), 6)
        return None

    @staticmethod
    def _matched_by(entry: dict[str, Any]) -> list[str]:
        matches: list[str] = []
        if entry.get("lexical") is not None:
            matches.append("lexical")
        if entry.get("semantic") is not None:
            matches.append("semantic")
        return matches

    def _fusion_sort_key(self, entry: dict[str, Any]) -> tuple[Any, ...]:
        matched_by = self._matched_by(entry)
        semantic_rank = entry.get("semantic_rank")
        lexical_rank = entry.get("lexical_rank")
        recency = self._recency_value(entry.get("record", {}))
        return (
            -float(entry.get("fused_score", 0.0)),
            -int(len(matched_by) == 2),
            semantic_rank if semantic_rank is not None else float("inf"),
            lexical_rank if lexical_rank is not None else float("inf"),
            -recency,
            str(entry.get("id", "")),
        )

    @staticmethod
    def _recency_value(record: dict[str, Any]) -> float:
        for key in ("updated_at", "created_at"):
            value = record.get(key)
            if isinstance(value, str) and value:
                try:
                    return datetime.fromisoformat(
                        value.replace("Z", "+00:00")
                    ).timestamp()
                except ValueError:
                    continue
        return 0.0

    @staticmethod
    def _tokenize(text: str) -> list[str]:
        return re.findall(r"[a-z0-9_-]+", text.casefold())


class HeuristicReranker:
    """Rank ``/retrieve`` candidates by lexical overlap, type, and optional decay."""

    # Fallback half-lives in days, keyed by memory type.  Mirrors
    # ``deriveHalfLifeDays`` in ``cms/src/lib/decay.ts`` so backend-applied
    # decay and CMS-displayed decay use the same curve for a given memory.
    _DEFAULT_HALF_LIFE_DAYS: dict[str, float] = {
        "decision": 30.0,
        "stable-fact": 30.0,
        "procedure": 7.0,
        "problem-fix": 4.0,
    }
    _FALLBACK_HALF_LIFE_DAYS = 30.0
    # Recency used when a candidate has no parseable ``created_at``: neutral,
    # so an undated memory is neither promoted nor buried.
    _NEUTRAL_RECENCY = 0.5
    _EXPIRED_TTL_PENALTY = 0.25
    _SECONDS_PER_DAY = 86400.0
    # A ``refreshed_at`` further ahead of the clock than this is ignored, so a
    # bad timestamp cannot keep a memory fresh indefinitely.
    _REFRESH_CLOCK_SKEW_SECONDS = 300.0

    def __init__(
        self,
        *,
        decay_enabled: bool = False,
        decay_weight: float = DEFAULT_DECAY_WEIGHT,
    ) -> None:
        self.decay_enabled = decay_enabled
        self.decay_weight = decay_weight

    def rerank(
        self,
        *,
        query: str,
        candidates: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        query_tokens = RetrievalService._tokenize(query)
        scored_candidates: list[tuple[float, int, dict[str, Any]]] = []
        now_timestamp = datetime.now(timezone.utc).timestamp()

        for index, candidate in enumerate(candidates, start=1):
            corpus = self._candidate_corpus(candidate)
            corpus_tokens = set(RetrievalService._tokenize(corpus))
            overlap = len([token for token in query_tokens if token in corpus_tokens])
            phrase_bonus = (
                0.02 if query.strip() and query.casefold() in corpus.casefold() else 0.0
            )
            type_bonus = self._type_bonus(candidate)
            base_score = float(candidate.get("score", 0.0) or 0.0)
            decay_bonus = (
                self._decay_bonus(candidate, now_timestamp=now_timestamp)
                if self.decay_enabled
                else 0.0
            )
            heuristic_score = round(
                base_score
                + (overlap * 0.005)
                + phrase_bonus
                + type_bonus
                + decay_bonus,
                6,
            )
            reranked_candidate = dict(candidate)
            reranked_candidate["score"] = heuristic_score
            scored_candidates.append((heuristic_score, index, reranked_candidate))

        scored_candidates.sort(key=lambda item: (-item[0], item[1]))
        return [candidate for _, _, candidate in scored_candidates]

    @staticmethod
    def _candidate_corpus(candidate: dict[str, Any]) -> str:
        fragments: list[str] = []
        for key in ("memory", "content", "messages", "metadata"):
            value = candidate.get(key)
            if isinstance(value, str):
                fragments.append(value)
            elif isinstance(value, list):
                fragments.extend(str(item) for item in value)
            elif isinstance(value, dict):
                fragments.extend(str(item) for item in value.values())
        return " ".join(fragment for fragment in fragments if fragment)

    @staticmethod
    def _type_bonus(candidate: dict[str, Any]) -> float:
        metadata = candidate.get("metadata")
        memory_type = None
        if isinstance(metadata, dict):
            memory_type = metadata.get("type") or metadata.get("memory_type")
        if memory_type == "decision":
            return 0.01
        if memory_type == "stable-fact":
            return 0.005
        return 0.0

    def _decay_bonus(
        self,
        candidate: dict[str, Any],
        *,
        now_timestamp: float,
    ) -> float:
        """Return the weighted recency term added to a candidate's score.

        Additive rather than multiplicative: the sibling bonuses are small
        (0.005-0.02) next to ``base_score``, so scaling the total by a recency
        factor would make age the dominant sort key instead of a tunable
        signal.  ``decay_weight`` therefore bounds decay's maximum influence.
        """
        recency = self._recency_score(candidate, now_timestamp=now_timestamp)
        return recency * self.decay_weight

    def _recency_score(
        self,
        candidate: dict[str, Any],
        *,
        now_timestamp: float,
    ) -> float:
        """Return the 0..1 recency score for a candidate.

        Implements the ``cms/src/lib/decay.ts`` formula:
        ``0.5 ** (age_days / half_life_days)``, quartered when
        ``ttl_expires_at`` is in the past, and neutral when the memory carries
        no parseable timestamp.  Age is measured from the later of ``created_at``
        and ``metadata.refreshed_at`` (see :meth:`_decay_anchor`) -- never
        ``updated_at`` -- so that editing a memory does not reset its decay curve.
        """
        metadata = candidate.get("metadata")
        metadata = metadata if isinstance(metadata, dict) else {}

        anchor_timestamp = self._decay_anchor(
            self._created_timestamp(candidate, metadata), metadata, now_timestamp
        )
        if anchor_timestamp is None:
            return self._NEUTRAL_RECENCY

        half_life_days = self._half_life_days(metadata)
        age_days = max(0.0, (now_timestamp - anchor_timestamp) / self._SECONDS_PER_DAY)
        recency = 0.5 ** (age_days / half_life_days)

        ttl_timestamp = self._parse_timestamp(metadata.get("ttl_expires_at"))
        if ttl_timestamp is not None and now_timestamp > ttl_timestamp:
            recency *= self._EXPIRED_TTL_PENALTY

        return recency

    @classmethod
    def _decay_anchor(
        cls,
        created_timestamp: float | None,
        metadata: dict[str, Any],
        now_timestamp: float,
    ) -> float | None:
        """Return the epoch seconds that decay age is counted from.

        The later of ``created_at`` and ``metadata.refreshed_at``: a refresh
        makes a memory rank as new again without moving its created date.  A
        ``refreshed_at`` that is unparseable or more than the clock-skew allowance
        in the future is ignored, and ``None`` means no usable timestamp.
        """
        refreshed_timestamp = cls._parse_timestamp(metadata.get("refreshed_at"))
        if (
            refreshed_timestamp is not None
            and refreshed_timestamp > now_timestamp + cls._REFRESH_CLOCK_SKEW_SECONDS
        ):
            refreshed_timestamp = None
        candidates = [
            timestamp
            for timestamp in (created_timestamp, refreshed_timestamp)
            if timestamp is not None
        ]
        return max(candidates) if candidates else None

    @classmethod
    def _created_timestamp(
        cls,
        candidate: dict[str, Any],
        metadata: dict[str, Any],
    ) -> float | None:
        """Return the ``created_at`` epoch seconds, preferring the top level.

        Top-level-then-metadata lookup matches how
        ``QueryService._coerce_memory_datetime`` resolves record timestamps.
        """
        for source in (candidate, metadata):
            timestamp = cls._parse_timestamp(source.get("created_at"))
            if timestamp is not None:
                return timestamp
        return None

    @classmethod
    def _half_life_days(cls, metadata: dict[str, Any]) -> float:
        """Return the half-life in days for a memory's metadata."""
        half_life_days, _ = cls._half_life_with_source(metadata)
        return half_life_days

    @classmethod
    def _half_life_with_source(
        cls, metadata: dict[str, Any]
    ) -> tuple[float, Literal["explicit", "type", "fallback"]]:
        """Return the half-life in days and where it came from.

        An explicit positive ``decay_half_life_days`` wins; otherwise the value
        is derived from the memory type, and unknown or missing types use the
        fallback.  Non-numeric and non-positive values are ignored because a
        zero or negative half-life has no meaningful curve.
        """
        explicit_half_life = metadata.get("decay_half_life_days")
        if (
            isinstance(explicit_half_life, (int, float))
            and not isinstance(explicit_half_life, bool)
            and explicit_half_life > 0
        ):
            return float(explicit_half_life), "explicit"

        memory_type = metadata.get("type") or metadata.get("memory_type")
        if isinstance(memory_type, str) and memory_type in cls._DEFAULT_HALF_LIFE_DAYS:
            return cls._DEFAULT_HALF_LIFE_DAYS[memory_type], "type"
        return cls._FALLBACK_HALF_LIFE_DAYS, "fallback"

    @staticmethod
    def _parse_timestamp(value: Any) -> float | None:
        """Return epoch seconds for an ISO-8601 string, or ``None`` if unusable.

        Malformed timestamps yield ``None`` instead of raising so that one bad
        record cannot fail the whole rerank stage.  Naive timestamps are read as
        UTC, matching how the backend writes them.
        """
        if not isinstance(value, str) or not value:
            return None
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.timestamp()
