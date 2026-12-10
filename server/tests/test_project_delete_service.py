"""Unit tests for deleting a whole project and undoing it, using the in-memory repository.

Uses the fake from ``test_project_merge_service``.  Covers the preview counts,
the confirm_name guard, the scope guards, the snapshot taken for undo, the
alias, the rollback on failure and the event line.
"""

from __future__ import annotations

import json
from typing import Any

import pytest

from services.project_merge_service import (
    ManifestRecord,
    ProjectMergeError,
    ProjectMergeService,
    ProjectNotFoundError,
    ProjectScopeError,
    UndoConflictError,
)
from services.project_names import InMemoryProjectAliasStore
from test_project_merge_service import (
    NAMES,
    SRC,
    SRC_PID,
    SRC_USER,
    TGT,
    TGT_USER,
    _FakeRepository,
    _FakeUnitOfWork,
    _row,
)

SRC_VECTOR = "[0.9,0.8,0.7]"
TGT_VECTOR = "[0.4,0.5,0.6]"
LONG_TEXT = "x" * 200


def delete_corpus() -> _FakeRepository:
    return _FakeRepository([
        _row("s-pin", SRC_USER, "pinned source", "2026-01-01T00:00:00+00:00",
             project_id=SRC_PID, pinned=True, vector=SRC_VECTOR),
        _row("s-pending", SRC_USER, "pending source", "2026-01-02T00:00:00+00:00",
             pinned="pending", vector=SRC_VECTOR),
        _row("s-plain", SRC_USER, "plain source", "2026-01-03T00:00:00+00:00", vector=SRC_VECTOR),
        _row("s-dup", SRC_USER, "Shared  Text", "2026-01-04T00:00:00+00:00", vector=SRC_VECTOR),
        _row("t-dup", TGT_USER, "shared text", "2026-01-05T00:00:00+00:00", vector=TGT_VECTOR),
        _row("t-other", TGT_USER, "target memory", "2026-01-06T00:00:00+00:00", vector=TGT_VECTOR),
        _row("g-global", "default-user:global", "global memory", "2026-01-07T00:00:00+00:00",
             vector=TGT_VECTOR),
    ])


def _service(
    repo: _FakeRepository,
    aliases: InMemoryProjectAliasStore | None = None,
    invalidations: list[int] | None = None,
) -> ProjectMergeService:
    calls = invalidations if invalidations is not None else []
    return ProjectMergeService(
        repo, aliases or InMemoryProjectAliasStore({SRC: "old-source-alias"}),
        lambda: calls.append(1),
    )


def _project_ids(repo: _FakeRepository) -> set[str]:
    return set(repo.rows)


def test_preview_delete_counts_approved_and_pending_pins() -> None:
    repo = delete_corpus()

    preview = _service(repo).preview_delete(SRC, NAMES)

    assert preview == {
        "project": {"hash": SRC, "name": "source-repo", "count": 4},
        "memories": 4,
        "pinned": 1,
        "pending_pins": 1,
        "sample": [
            {"id": "s-pin", "text_preview": "pinned source"},
            {"id": "s-pending", "text_preview": "pending source"},
            {"id": "s-plain", "text_preview": "plain source"},
            {"id": "s-dup", "text_preview": "Shared  Text"},
        ],
    }
    assert _project_ids(repo) == _project_ids(delete_corpus())


def test_preview_delete_caps_the_sample_at_five_and_cuts_text_to_80_chars() -> None:
    repo = _FakeRepository([
        _row(f"s-{index}", SRC_USER, LONG_TEXT, f"2026-01-0{index + 1}T00:00:00+00:00")
        for index in range(6)
    ])

    preview = _service(repo).preview_delete(SRC, NAMES)

    assert preview["memories"] == 6
    assert len(preview["sample"]) == 5
    assert all(len(item["text_preview"]) == 80 for item in preview["sample"])


def test_preview_delete_of_a_hash_with_no_rows_is_not_found() -> None:
    repo = delete_corpus()

    with pytest.raises(ProjectNotFoundError):
        _service(repo).preview_delete("9" * 24, {**NAMES, "9" * 24: "ghost"})
    with pytest.raises(ProjectNotFoundError):
        _service(repo).delete_project("9" * 24, "ghost", {**NAMES, "9" * 24: "ghost"})


def test_delete_requires_the_exact_project_name_and_changes_nothing() -> None:
    repo = delete_corpus()
    before = dict(repo.rows)

    for wrong in ("Source-Repo", "source-repo ", "target-repo", ""):
        with pytest.raises(ProjectMergeError, match="confirm_name must equal the project name exactly"):
            _service(repo).delete_project(SRC, wrong, NAMES)

    assert repo.rows == before
    assert repo.manifests == {}


def test_delete_removes_only_the_project_rows_and_leaves_neighbours_alone() -> None:
    repo = delete_corpus()
    neighbours_before = {key: value for key, value in repo.rows.items() if key.startswith(("t-", "g-"))}

    result = _service(repo).delete_project(SRC, "source-repo", NAMES)

    assert result == {"manifest_id": result["manifest_id"], "deleted": 4}
    assert {key for key in repo.rows if key.startswith("s-")} == set()
    assert {key: value for key, value in repo.rows.items() if key.startswith(("t-", "g-"))} == neighbours_before


def test_delete_manifest_snapshots_payload_and_vector_and_removes_the_alias() -> None:
    repo = delete_corpus()
    aliases = InMemoryProjectAliasStore({SRC: "old-source-alias"})

    result = _service(repo, aliases).delete_project(SRC, "source-repo", NAMES)

    manifest = repo.manifests[result["manifest_id"]]
    assert manifest.kind == "delete"
    assert (manifest.target_hash, manifest.target_name) == (None, None)
    assert manifest.source_hash == SRC
    assert manifest.source_alias == "old-source-alias"
    assert manifest.moved == []
    snapshot = {entry["id"]: entry for entry in manifest.deleted}
    assert set(snapshot) == {"s-pin", "s-pending", "s-plain", "s-dup"}
    assert snapshot["s-pin"]["vector"] == SRC_VECTOR
    assert snapshot["s-pin"]["payload"]["pinned"] is True
    assert snapshot["s-pin"]["user_id"] == SRC_USER
    assert aliases.load() == {}


def test_undo_of_delete_reinserts_rows_with_vectors_and_restores_the_alias() -> None:
    repo = delete_corpus()
    aliases = InMemoryProjectAliasStore({SRC: "old-source-alias"})
    original = dict(repo.rows)
    service = _service(repo, aliases)
    result = service.delete_project(SRC, "source-repo", NAMES)

    undone = service.undo(result["manifest_id"])

    assert undone == {"restored": 0, "reinserted": 4, "conflicts": []}
    assert repo.rows == original
    assert aliases.load() == {SRC: "old-source-alias"}


def test_undo_conflicts_when_a_deleted_id_was_created_again_and_changes_nothing() -> None:
    repo = delete_corpus()
    aliases = InMemoryProjectAliasStore({SRC: "old-source-alias"})
    service = _service(repo, aliases)
    result = service.delete_project(SRC, "source-repo", NAMES)
    repo.rows["s-plain"] = {"payload": {"data": "recreated", "user_id": TGT_USER}, "vector": TGT_VECTOR}
    before = dict(repo.rows)

    with pytest.raises(UndoConflictError) as raised:
        service.undo(result["manifest_id"])

    assert raised.value.conflicts == [{"id": "s-plain", "reason": "changed_since_operation"}]
    assert raised.value.restorable == 3
    assert repo.rows == before
    assert aliases.load() == {}


def test_partial_undo_of_delete_skips_the_recreated_id_and_restores_the_rest() -> None:
    repo = delete_corpus()
    aliases = InMemoryProjectAliasStore({SRC: "old-source-alias"})
    service = _service(repo, aliases)
    result = service.delete_project(SRC, "source-repo", NAMES)
    repo.rows["s-plain"] = {"payload": {"data": "recreated", "user_id": TGT_USER}, "vector": TGT_VECTOR}

    undone = service.undo(result["manifest_id"], skip_conflicts=True)

    assert undone == {
        "restored": 0, "reinserted": 3,
        "conflicts": [{"id": "s-plain", "reason": "changed_since_operation"}], "skipped": 1,
    }
    assert repo.rows["s-plain"]["payload"]["data"] == "recreated"
    assert repo.rows["s-pin"]["payload"]["user_id"] == SRC_USER
    assert aliases.load() == {SRC: "old-source-alias"}


def test_delete_failure_mid_transaction_rolls_back_rows_alias_and_manifest(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    repo = delete_corpus()
    before = dict(repo.rows)
    aliases = InMemoryProjectAliasStore({SRC: "old-source-alias"})

    def failing_manifest(self: _FakeUnitOfWork, record: ManifestRecord) -> None:
        raise RuntimeError("injected failure")

    monkeypatch.setattr(_FakeUnitOfWork, "insert_manifest", failing_manifest)

    with pytest.raises(RuntimeError, match="injected failure"):
        _service(repo, aliases).delete_project(SRC, "source-repo", NAMES)

    assert repo.rows == before
    assert repo.manifests == {}
    assert aliases.load() == {SRC: "old-source-alias"}


def test_delete_refuses_a_row_whose_scope_is_not_that_project_and_deletes_nothing() -> None:
    repo = _FakeRepository([
        _row("s-ok", SRC_USER, "fine", "2026-01-01T00:00:00+00:00"),
        _row("s-odd", f"default-user:project:{SRC}:project:{SRC}", "odd", "2026-01-02T00:00:00+00:00"),
    ])
    before = dict(repo.rows)

    with pytest.raises(ProjectScopeError):
        _service(repo).delete_project(SRC, "source-repo", NAMES)

    assert repo.rows == before
    assert repo.manifests == {}


def test_global_scope_memories_are_never_deleted_with_a_project() -> None:
    repo = _FakeRepository([
        _row("g-1", "default-user:global", "global pin", "2026-01-01T00:00:00+00:00", pinned=True),
        _row("s-1", SRC_USER, "project memory", "2026-01-02T00:00:00+00:00"),
    ])

    _service(repo).delete_project(SRC, "source-repo", NAMES)

    assert set(repo.rows) == {"g-1"}


def test_delete_drops_the_directory_cache_and_emits_one_counts_only_event(
    capsys: pytest.CaptureFixture[str],
) -> None:
    repo = delete_corpus()
    invalidations: list[int] = []

    result = _service(repo, invalidations=invalidations).delete_project(SRC, "source-repo", NAMES)

    assert invalidations == [1]
    lines = [line for line in capsys.readouterr().out.splitlines() if '"event":"project_merge"' in line]
    assert len(lines) == 1
    event = json.loads(lines[0])
    assert event["action"] == "delete"
    assert event["manifest_id"] == result["manifest_id"]
    assert event["deleted"] == 4
    assert event["pinned"] == 1
    for text in ("pinned source", "shared", "plain source"):
        assert text not in lines[0].lower()


def test_list_manifests_shows_the_delete_with_its_deleted_count() -> None:
    repo = delete_corpus()
    service = _service(repo)
    result = service.delete_project(SRC, "source-repo", NAMES)

    listing = service.list_manifests()

    assert listing[0]["id"] == result["manifest_id"]
    assert listing[0]["kind"] == "delete"
    assert listing[0]["moved"] == 0
    assert listing[0]["deleted"] == 4
    assert listing[0]["target"] is None
    assert listing[0]["source"] == {"hash": SRC, "name": "source-repo"}


def test_undo_of_delete_without_an_alias_restores_no_alias() -> None:
    repo = delete_corpus()
    aliases = InMemoryProjectAliasStore()
    service = _service(repo, aliases)
    result = service.delete_project(SRC, "source-repo", NAMES)

    undone: dict[str, Any] = service.undo(result["manifest_id"])

    assert undone["reinserted"] == 4
    assert aliases.load() == {}
