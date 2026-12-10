from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import pytest
from pydantic import ValidationError

from api_models import (
    AdminMemoryCopyRequest,
    AdminMemoryCopyResponse,
    AdminMemoryCreateRequest,
    AdminMemoryCreateResponse,
    AdminMemoryDeleteResponse,
    AdminMemoryDetailResponse,
    AdminMemoryListItem,
    AdminMemoryListResponse,
    AdminMemoryPinRequest,
    AdminMemoryUpdateRequest,
    AdminMemoryVisitRequest,
    AdminMemoryVisitResponse,
    AdminPopularityInfo,
    AdminFreshnessInfo,
    AdminAuditInfo,
    CopiedFromInfo,
    CapabilitiesResponse,
    MemoryHit,
    RetrieveRequest,
    SearchRequest,
    UnifiedQueryRequest,
    UnifiedQueryResponse,
)


REMOVED_INDEX_MODELS = {
    "IndexSyncRequest",
    "IndexSyncResponse",
    "WatchStartRequest",
    "WatchStopRequest",
    "IndexStatusResponse",
    "IndexResetRequest",
    "IndexResetResponse",
    "AdminIndexRootInfo",
    "AdminIndexJobInfo",
    "AdminIndexFileInfo",
    "AdminIndexLimits",
    "AdminIndexVisibilityInputs",
    "AdminIndexOverviewResponse",
}


def test_search_request_promotes_nested_user_id_from_filters():
    """Platform-SDK style nested scope must reach the top-level field.

    Regression: the nested id used to be stripped as an unknown metadata key,
    leaving no identifier and triggering mem0's "filters must contain at least
    one of: user_id, agent_id, run_id" 400.
    """
    req = SearchRequest(query="q", filters={"user_id": "javcab"})
    assert req.user_id == "javcab"
    assert req.filters is None


def test_search_request_promotes_all_entity_ids_and_keeps_metadata():
    req = SearchRequest(
        query="q",
        filters={
            "user_id": "u1",
            "agent_id": "a1",
            "run_id": "r1",
            "source": "chat",
        },
    )
    assert (req.user_id, req.agent_id, req.run_id) == ("u1", "a1", "r1")
    assert req.filters == {"source": "chat"}


def test_search_request_explicit_top_level_wins_over_nested():
    req = SearchRequest(query="q", user_id="explicit", filters={"user_id": "nested"})
    assert req.user_id == "explicit"
    assert req.filters is None


def test_search_request_leaves_pure_metadata_filters_untouched():
    req = SearchRequest(query="q", user_id="u1", filters={"source": "chat"})
    assert req.user_id == "u1"
    assert req.filters == {"source": "chat"}


def test_search_request_ignores_non_string_and_empty_nested_ids():
    req = SearchRequest(query="q", filters={"user_id": "", "agent_id": 123})
    assert req.user_id is None
    assert req.agent_id is None
    assert req.filters is None


def test_retrieve_request_promotes_nested_user_id_from_filters():
    req = RetrieveRequest(
        query="q", scopes=["user"], filters={"user_id": "javcab", "source": "chat"}
    )
    assert req.user_id == "javcab"
    assert req.filters == {"source": "chat"}


def test_retrieve_request_purpose_accepts_pinned_only() -> None:
    req = RetrieveRequest(query="q", scopes=["project"], purpose="pinned")
    assert req.purpose == "pinned"
    assert RetrieveRequest(query="q", scopes=["project"]).purpose is None
    with pytest.raises(ValidationError):
        RetrieveRequest(query="q", scopes=["project"], purpose="search")


def test_retrieve_request_purpose_is_not_forwarded_into_filters() -> None:
    req = RetrieveRequest(
        query="q", scopes=["project"], filters={"pinned": True}, purpose="pinned"
    )
    assert req.filters == {"pinned": True}


def test_admin_memory_pin_request_accepts_only_known_decisions() -> None:
    for decision in ("approve", "reject", "unpin"):
        assert AdminMemoryPinRequest(decision=decision).decision == decision
    with pytest.raises(ValidationError):
        AdminMemoryPinRequest(decision="pending")


def test_admin_list_and_detail_carry_pin_state() -> None:
    item = AdminMemoryListItem(
        memory_id="m1",
        scope="user",
        scope_id="alice",
        content="x",
        popularity=AdminPopularityInfo(),
        freshness=AdminFreshnessInfo(),
        pinned=True,
    )
    assert item.pinned is True
    assert AdminMemoryListItem(
        memory_id="m1", scope="user", scope_id="alice", content="x",
        popularity=AdminPopularityInfo(), freshness=AdminFreshnessInfo(),
    ).pinned is None
    with pytest.raises(ValidationError):
        AdminMemoryDetailResponse(
            memory_id="m1", scope="user", scope_id="alice", content="x",
            popularity=AdminPopularityInfo(), freshness=AdminFreshnessInfo(),
            audit=AdminAuditInfo(), pinned=False,
        )


def test_memory_hit_valid():
    hit = MemoryHit(
        memory_id="abc123",
        content="some memory",
        score=0.8,
        datetime="2026-05-21T11:00:00Z",
    )
    assert hit.corpus == "memory_store"
    assert hit.datetime == "2026-05-21T11:00:00Z"
    assert hit.metadata is None


def test_unified_query_request_defaults():
    req = UnifiedQueryRequest(query="test")
    assert req.limit == 10
    assert req.corpora == ["all"]


@pytest.mark.parametrize("corpus", ["memory_store", "all"])
def test_unified_query_request_accepts_memory_only_corpora(corpus: str):
    assert UnifiedQueryRequest(query="test", corpora=[corpus]).corpora == [corpus]


def test_unified_query_request_rejects_removed_file_corpus():
    with pytest.raises(ValidationError):
        UnifiedQueryRequest(query="test", corpora=["file_corpus"])


def test_removed_file_query_models_and_fields_are_absent():
    import api_models

    assert not hasattr(api_models, "FileHit")
    assert set(UnifiedQueryRequest.model_fields).isdisjoint(
        {"path_filter", "language_filter", "scope_filter", "min_score_files"}
    )
    assert UnifiedQueryResponse.model_fields["hits"].annotation == list[MemoryHit]


def test_unified_query_request_empty_string_raises():
    with pytest.raises(ValidationError):
        UnifiedQueryRequest(query="")


def test_unified_query_request_limit_bounds():
    with pytest.raises(ValidationError):
        UnifiedQueryRequest(query="x", limit=0)
    with pytest.raises(ValidationError):
        UnifiedQueryRequest(query="x", limit=51)


def test_unified_query_response_valid():
    resp = UnifiedQueryResponse(
        hits=[],
        total=0,
        corpora_queried=["memory_store"],
    )
    assert resp.available_hits_by_corpus == {}
    assert resp.degraded is False
    assert resp.degradation_reasons == []


def test_removed_index_models_are_absent_from_source_exports_and_openapi():
    import api_models
    from server import create_app

    source = Path(api_models.__file__).read_text()
    schemas = create_app(startup_enabled=False).openapi()["components"]["schemas"]

    assert all(
        f"class {name}(" not in source for name in REMOVED_INDEX_MODELS
    )
    assert all(not hasattr(api_models, name) for name in REMOVED_INDEX_MODELS)
    assert REMOVED_INDEX_MODELS.isdisjoint(schemas)


def test_capabilities_response_valid():
    resp = CapabilitiesResponse(memory_store={"enabled": True})
    assert resp.memory_store["enabled"] is True
    assert set(resp.model_dump()) == {"memory_store"}


# ---------------------------------------------------------------------------
# Admin model contract tests
# ---------------------------------------------------------------------------


def test_admin_popularity_info_defaults():
    pop = AdminPopularityInfo()
    assert pop.total_visits == 0
    assert pop.visit_ratio == 0.0


def test_admin_popularity_info_valid():
    pop = AdminPopularityInfo(total_visits=5, visit_ratio=0.5)
    assert pop.total_visits == 5
    assert pop.visit_ratio == 0.5


def test_admin_popularity_info_bounds():
    with pytest.raises(ValidationError):
        AdminPopularityInfo(total_visits=-1)
    with pytest.raises(ValidationError):
        AdminPopularityInfo(visit_ratio=-0.1)
    with pytest.raises(ValidationError):
        AdminPopularityInfo(visit_ratio=1.1)


def test_admin_freshness_info_defaults():
    f = AdminFreshnessInfo()
    assert f.last_visited_at is None
    assert f.never_visited is True
    assert f.created_at is None
    assert f.decay_half_life_days is None
    assert f.ttl_expires_at is None


def test_admin_freshness_info_visited():
    f = AdminFreshnessInfo(
        last_visited_at="2026-06-10T12:00:00Z",
        never_visited=False,
        created_at="2026-01-01T00:00:00Z",
        decay_half_life_days=30,
    )
    assert f.last_visited_at == "2026-06-10T12:00:00Z"
    assert f.never_visited is False
    assert f.decay_half_life_days == 30


def test_admin_freshness_info_negative_half_life_raises():
    with pytest.raises(ValidationError):
        AdminFreshnessInfo(decay_half_life_days=0)


def test_admin_audit_info_defaults():
    a = AdminAuditInfo()
    assert a.impersonated_by is None
    assert a.copied_from is None


def test_admin_audit_info_admin_action():
    a = AdminAuditInfo(
        impersonated_by="admin",
        copied_from={
            "source_memory_id": "mem-source-1",
            "source_scope": "user",
            "source_scope_id": "source-user",
        },
    )
    assert a.impersonated_by == "admin"
    assert a.copied_from is not None
    assert a.copied_from.source_memory_id == "mem-source-1"
    assert a.copied_from.source_scope == "user"
    assert a.copied_from.source_scope_id == "source-user"


def test_admin_memory_list_item_valid():
    item = AdminMemoryListItem(
        memory_id="mem-1",
        scope="user",
        scope_id="test-user",
        content="remember this",
        metadata={"type": "decision"},
        popularity=AdminPopularityInfo(total_visits=3, visit_ratio=0.6),
        freshness=AdminFreshnessInfo(
            last_visited_at="2026-06-10T12:00:00Z",
            never_visited=False,
            created_at="2026-01-01T00:00:00Z",
            decay_half_life_days=30,
        ),
    )
    assert item.memory_id == "mem-1"
    assert item.scope == "user"
    assert item.popularity.total_visits == 3
    assert item.freshness.never_visited is False


def test_admin_memory_list_response_valid():
    resp = AdminMemoryListResponse(
        items=[],
        page=1,
        page_size=20,
        total_items=0,
        total_pages=0,
    )
    assert resp.page == 1
    assert resp.total_items == 0


def test_admin_memory_list_response_page_bounds():
    with pytest.raises(ValidationError):
        AdminMemoryListResponse(
            items=[], page=0, page_size=20, total_items=0, total_pages=0
        )


def test_admin_memory_create_request_valid():
    req = AdminMemoryCreateRequest(
        scope="user",
        scope_id="test-user",
        messages=[{"role": "user", "content": "hello"}],
        metadata={"source": "admin"},
    )
    assert req.scope == "user"
    assert req.messages[0].role == "user"
    assert req.metadata == {"source": "admin"}


def test_admin_memory_create_request_invalid_scope():
    with pytest.raises(ValidationError):
        AdminMemoryCreateRequest(
            scope="invalid",
            scope_id="test-user",
            messages=[{"role": "user", "content": "hello"}],
        )


def test_admin_memory_create_request_empty_messages_raises():
    with pytest.raises(ValidationError):
        AdminMemoryCreateRequest(
            scope="user",
            scope_id="test-user",
            messages=[],
        )


def test_admin_memory_create_request_invalid_message_role_raises():
    with pytest.raises(ValidationError):
        AdminMemoryCreateRequest(
            scope="user",
            scope_id="test-user",
            messages=[{"role": "system", "content": "invalid"}],
        )


def test_admin_memory_update_request_invalid_message_role_raises():
    with pytest.raises(ValidationError):
        AdminMemoryUpdateRequest(
            messages=[{"role": "system", "content": "invalid"}],
            metadata={},
        )


def test_admin_memory_create_response_valid():
    resp = AdminMemoryCreateResponse(
        memory_id="mem-new",
        scope="user",
        scope_id="test-user",
        messages=[{"role": "user", "content": "hello"}],
        metadata={"source": "admin"},
    )
    assert resp.impersonated_by == "admin"


def test_admin_memory_detail_response_valid():
    resp = AdminMemoryDetailResponse(
        memory_id="mem-1",
        scope="agent",
        scope_id="agent-42",
        content="agent memory content",
        metadata={"type": "stable-fact"},
        popularity=AdminPopularityInfo(total_visits=1, visit_ratio=0.1),
        freshness=AdminFreshnessInfo(),
        audit=AdminAuditInfo(impersonated_by="admin"),
    )
    assert resp.memory_id == "mem-1"
    assert resp.scope == "agent"
    assert resp.audit.impersonated_by == "admin"
    assert resp.freshness.never_visited is True


def test_admin_memory_update_request_valid():
    req = AdminMemoryUpdateRequest(
        messages=[{"role": "assistant", "content": "updated"}],
        metadata={"source": "admin-edit"},
    )
    assert req.messages[0].role == "assistant"


def test_admin_memory_update_request_empty_messages_raises():
    with pytest.raises(ValidationError):
        AdminMemoryUpdateRequest(messages=[], metadata={})


def test_admin_memory_delete_response_valid():
    resp = AdminMemoryDeleteResponse(memory_id="mem-1")
    assert resp.memory_id == "mem-1"
    assert resp.deleted is True


def test_admin_copied_from_info_valid():
    info = CopiedFromInfo(
        source_memory_id="mem-src",
        source_scope="user",
        source_scope_id="source-user",
    )
    assert info.source_memory_id == "mem-src"
    assert info.source_scope == "user"
    assert info.source_scope_id == "source-user"


def test_admin_copied_from_info_invalid_scope_raises():
    with pytest.raises(ValidationError):
        CopiedFromInfo(
            source_memory_id="mem-src",
            source_scope="invalid",
            source_scope_id="x",
        )


def test_admin_memory_copy_request_valid():
    req = AdminMemoryCopyRequest(target_scope="user", target_scope_id="target-user")
    assert req.target_scope == "user"
    assert req.target_scope_id == "target-user"


def test_admin_memory_copy_request_invalid_scope_raises():
    with pytest.raises(ValidationError):
        AdminMemoryCopyRequest(target_scope="invalid", target_scope_id="x")


def test_admin_memory_copy_response_valid():
    resp = AdminMemoryCopyResponse(
        source_memory_id="mem-src",
        target_memory_id="mem-tgt",
        target_scope="user",
        target_scope_id="target-user",
        copied_from={
            "source_memory_id": "mem-src",
            "source_scope": "user",
            "source_scope_id": "source-user",
        },
    )
    assert resp.impersonated_by == "admin"
    assert resp.source_memory_id == "mem-src"
    assert resp.copied_from.source_memory_id == "mem-src"
    assert resp.copied_from.source_scope == "user"
    assert resp.copied_from.source_scope_id == "source-user"


def test_admin_memory_visit_request_valid():
    req = AdminMemoryVisitRequest(reason="detail_open")
    assert req.reason == "detail_open"


def test_admin_memory_visit_request_invalid_reason_raises():
    with pytest.raises(ValidationError):
        AdminMemoryVisitRequest(reason="invalid_reason")


def test_admin_memory_visit_response_valid():
    resp = AdminMemoryVisitResponse(
        memory_id="mem-1",
        total_visits=5,
        last_visited_at="2026-06-10T12:00:00Z",
        reason="detail_open",
    )
    assert resp.total_visits == 5
    assert resp.reason == "detail_open"
