"""Unit tests for project merge, move, copy and undo, using an in-memory repository.

The fake repository applies the same guards as the Postgres unit of work.  A
transaction works on a copy of the state and commits only when the block
exits cleanly, so a failure mid-way leaves no partial write.
"""

from __future__ import annotations

import json
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import replace
from datetime import datetime, timezone
from typing import Any

import pytest

from services.project_merge_service import (
    DeletedRow,
    ManifestAlreadyUndoneError,
    ManifestNotFoundError,
    ManifestRecord,
    ManifestSummary,
    ProjectMergeError,
    ProjectMergeService,
    ProjectNotFoundError,
    ScopeRow,
    UndoConflictError,
)
from services.project_names import InMemoryProjectAliasStore

SRC = "1" * 24
TGT = "2" * 24
NAMES = {SRC: "source-repo", TGT: "target-repo"}
SRC_USER = f"default-user:project:{SRC}"
TGT_USER = f"default-user:project:{TGT}"
TGT_PID = "git:github.com/acme/target"
SRC_PID = "git:github.com/acme/source"
VECTOR_TEXT = "[0.1,0.2,0.3]"


def _row(
    memory_id: str,
    user_id: str,
    text: str,
    created: str,
    *,
    project_id: str | None = None,
    pinned: Any = None,
    vector: str = VECTOR_TEXT,
) -> tuple[str, dict[str, Any], str]:
    payload: dict[str, Any] = {
        "data": text,
        "user_id": user_id,
        "created_at": created,
        "updated_at": created,
    }
    if project_id is not None:
        payload["project_id"] = project_id
    if pinned is not None:
        payload["pinned"] = pinned
    return memory_id, payload, vector


class _FakeUnitOfWork:
    def __init__(self, repo: _FakeRepository, rows: dict[str, dict[str, Any]],
                 manifests: dict[str, ManifestRecord]) -> None:
        self._repo = repo
        self.rows = rows
        self.manifests = manifests

    def _scope(self, project_hash: str) -> list[ScopeRow]:
        return [
            ScopeRow(memory_id, deepcopy(row["payload"]))
            for memory_id, row in sorted(self.rows.items())
            if str(row["payload"].get("user_id", "")).endswith(f":project:{project_hash}")
        ]

    def scope_rows(self, project_hash: str, *, lock: bool = False) -> list[ScopeRow]:
        return self._scope(project_hash)

    def rows_by_ids(self, memory_ids: Any) -> dict[str, ScopeRow]:
        return {
            memory_id: ScopeRow(memory_id, deepcopy(self.rows[memory_id]["payload"]))
            for memory_id in memory_ids
            if memory_id in self.rows
        }

    def current_user_id(self, memory_id: str) -> str | None:
        row = self.rows.get(memory_id)
        return None if row is None else row["payload"].get("user_id")

    def move_scope(self, memory_id: str, expected_user_id: str, user_id: str,
                   project_id: str | None) -> bool:
        self._repo.calls["move_scope"] = self._repo.calls.get("move_scope", 0) + 1
        if self._repo.fail_move_on_call == self._repo.calls["move_scope"]:
            raise RuntimeError("injected failure mid-transaction")
        row = self.rows.get(memory_id)
        if row is None or row["payload"].get("user_id") != expected_user_id:
            return False
        row["payload"]["user_id"] = user_id
        if project_id is not None:
            row["payload"]["project_id"] = project_id
        return True

    def restore_scope(self, memory_id: str, expected_user_id: str, expected_project_id: str | None,
                      user_id: str, project_id: str | None) -> bool:
        self._repo.calls["restore_scope"] = self._repo.calls.get("restore_scope", 0) + 1
        if self._repo.fail_restore_on_call == self._repo.calls["restore_scope"]:
            raise RuntimeError("injected failure mid-undo")
        row = self.rows.get(memory_id)
        if row is None or row["payload"].get("user_id") != expected_user_id:
            return False
        if row["payload"].get("project_id") != expected_project_id:
            return False
        row["payload"]["user_id"] = user_id
        if project_id is None:
            row["payload"].pop("project_id", None)
        else:
            row["payload"]["project_id"] = project_id
        return True

    def delete_row(self, memory_id: str, expected_user_id: str) -> DeletedRow | None:
        row = self.rows.get(memory_id)
        if row is None or row["payload"].get("user_id") != expected_user_id:
            return None
        del self.rows[memory_id]
        return DeletedRow(id=memory_id, payload=deepcopy(row["payload"]), vector=row["vector"])

    def delete_scope_rows(self, project_hash: str) -> list[DeletedRow]:
        removed = [
            DeletedRow(id=memory_id, payload=deepcopy(row["payload"]), vector=row["vector"])
            for memory_id, row in sorted(self.rows.items())
            if str(row["payload"].get("user_id", "")).endswith(f":project:{project_hash}")
        ]
        for gone in removed:
            del self.rows[gone.id]
        return removed

    def insert_row(self, memory_id: str, vector: str, payload: dict[str, Any]) -> bool:
        if memory_id in self.rows:
            return False
        self.rows[memory_id] = {"payload": deepcopy(payload), "vector": vector}
        return True

    def insert_copy(self, new_id: str, source_id: str, expected_user_id: str,
                    payload: dict[str, Any]) -> bool:
        source = self.rows.get(source_id)
        if source is None or source["payload"].get("user_id") != expected_user_id:
            return False
        self.rows[new_id] = {"payload": deepcopy(payload), "vector": source["vector"]}
        return True

    def insert_manifest(self, record: ManifestRecord) -> None:
        self.manifests[record.id] = record

    def lock_manifest(self, manifest_id: str) -> ManifestRecord | None:
        return self.manifests.get(manifest_id)

    def set_manifest_state(self, manifest_id: str, state: str) -> None:
        self.manifests[manifest_id] = replace(self.manifests[manifest_id], state=state)

    def list_manifests(self, limit: int) -> list[ManifestSummary]:
        ordered = sorted(self.manifests.values(), key=lambda item: item.created_at, reverse=True)
        return [
            ManifestSummary(
                id=item.id, kind=item.kind, created_at=item.created_at,
                source_hash=item.source_hash, source_name=item.source_name,
                target_hash=item.target_hash, target_name=item.target_name,
                moved=len(item.moved), deleted=len(item.deleted), state=item.state,
            )
            for item in ordered[:limit]
        ]


class _FakeRepository:
    """Rows are ``memory_id -> {"payload", "vector"}``; manifests by id."""

    def __init__(self, rows: list[tuple[str, dict[str, Any], str]]) -> None:
        self.rows: dict[str, dict[str, Any]] = {
            memory_id: {"payload": payload, "vector": vector}
            for memory_id, payload, vector in rows
        }
        self.manifests: dict[str, ManifestRecord] = {}
        self.calls: dict[str, int] = {}
        self.fail_move_on_call: int | None = None
        self.fail_restore_on_call: int | None = None

    @contextmanager
    def transaction(self) -> Iterator[_FakeUnitOfWork]:
        unit = _FakeUnitOfWork(self, deepcopy(self.rows), deepcopy(self.manifests))
        yield unit
        self.rows = unit.rows
        self.manifests = unit.manifests

    def payload(self, memory_id: str) -> dict[str, Any]:
        return self.rows[memory_id]["payload"]


def _service(repo: _FakeRepository, aliases: InMemoryProjectAliasStore | None = None,
             invalidations: list[int] | None = None) -> ProjectMergeService:
    calls = invalidations if invalidations is not None else []
    return ProjectMergeService(
        repo, aliases or InMemoryProjectAliasStore({SRC: "old-source-alias"}),
        lambda: calls.append(1),
    )


def _corpus() -> _FakeRepository:
    return _FakeRepository([
        # Source-only rows: move.
        _row("s-old", SRC_USER, "alpha", "2026-01-01T00:00:00+00:00",
             project_id=SRC_PID, pinned=True),
        _row("s-plain", SRC_USER, "beta", "2026-02-01T00:00:00+00:00"),
        # Duplicate: source copy is newer than the target copy, so the target row is kept.
        _row("s-dup-new", SRC_USER, "Gamma  text", "2026-03-01T00:00:00+00:00",
             project_id=SRC_PID),
        _row("t-dup-old", TGT_USER, "gamma text", "2026-01-15T00:00:00+00:00",
             project_id=TGT_PID),
        # Target-only rows.
        _row("t-other", TGT_USER, "delta", "2026-01-10T00:00:00+00:00", project_id=TGT_PID),
        _row("t-legacy", f"default-user:project:{TGT[:12]}", "eps", "2026-01-11T00:00:00+00:00"),
    ])


def test_preview_reports_counts_duplicates_pins_and_target_project_id() -> None:
    repo = _corpus()

    preview = _service(repo).preview(SRC, TGT, NAMES)

    assert preview["source"] == {"hash": SRC, "name": "source-repo", "count": 3}
    assert preview["target"] == {
        "hash": TGT, "name": "target-repo", "project_id": TGT_PID, "count": 2,
    }
    assert preview["to_move"] == 2
    assert preview["exact_duplicates"] == 1
    assert preview["duplicates"] == [{
        "keep_id": "t-dup-old", "drop_id": "s-dup-new", "text_preview": "Gamma  text",
    }]
    assert preview["pinned_in_source"] == 1
    assert preview["will_set_project_id"] == TGT_PID
    assert repo.payload("s-old")["user_id"] == SRC_USER


def test_preview_rejects_unknown_project() -> None:
    with pytest.raises(ProjectNotFoundError):
        _service(_corpus()).preview(SRC, "9" * 24, NAMES)


def test_merge_moves_guarded_rows_and_keeps_vectors_created_at_and_pins() -> None:
    repo = _FakeRepository([
        _row("s-pin", SRC_USER, "pinned one", "2026-01-01T00:00:00+00:00",
             project_id=SRC_PID, pinned=True, vector="[0.9,0.8]"),
        _row("s-plain", SRC_USER, "plain", "2026-02-01T00:00:00+00:00", vector="[0.5]"),
        _row("t-base", TGT_USER, "base", "2026-01-01T00:00:00+00:00", project_id=TGT_PID),
    ])
    before_vectors = {key: value["vector"] for key, value in repo.rows.items()}

    result = _service(repo).merge(SRC, TGT, "target-repo", NAMES)

    assert result["moved"] == 2
    assert result["deleted_duplicates"] == 0
    assert result["kept_pins"] == 0
    assert repo.payload("s-pin")["user_id"] == TGT_USER
    assert repo.payload("s-pin")["project_id"] == TGT_PID
    assert repo.payload("s-pin")["pinned"] is True
    assert repo.payload("s-pin")["created_at"] == "2026-01-01T00:00:00+00:00"
    assert repo.payload("s-plain")["user_id"] == TGT_USER
    assert repo.payload("s-plain")["project_id"] == TGT_PID
    assert {key: value["vector"] for key, value in repo.rows.items()} == before_vectors


def test_merge_without_target_project_id_keeps_row_project_id() -> None:
    repo = _FakeRepository([
        _row("s-1", SRC_USER, "one", "2026-01-01T00:00:00+00:00", project_id=SRC_PID),
        _row("t-legacy", TGT_USER, "two", "2026-01-01T00:00:00+00:00"),
    ])

    result = _service(repo).merge(SRC, TGT, "target-repo", NAMES)

    assert result["moved"] == 1
    assert repo.payload("s-1")["user_id"] == TGT_USER
    assert repo.payload("s-1")["project_id"] == SRC_PID


def test_duplicate_keeps_older_row_and_deletes_newer() -> None:
    repo = _corpus()

    result = _service(repo).merge(SRC, TGT, "target-repo", NAMES)

    assert result["deleted_duplicates"] == 1
    assert "s-dup-new" not in repo.rows
    assert repo.payload("t-dup-old")["user_id"] == TGT_USER
    assert result["kept_pins"] == 0


def test_approved_pin_wins_over_older_copy_on_the_target_side() -> None:
    repo = _FakeRepository([
        _row("s-new", SRC_USER, "same text", "2026-05-01T00:00:00+00:00"),
        _row("t-old-pinned", TGT_USER, "same text", "2026-01-01T00:00:00+00:00",
             pinned=True),
    ])

    result = _service(repo).merge(SRC, TGT, "target-repo", NAMES)

    assert "s-new" not in repo.rows
    assert repo.payload("t-old-pinned")["pinned"] is True
    assert result["kept_pins"] == 1


def test_approved_pin_wins_over_older_copy_on_the_source_side() -> None:
    repo = _FakeRepository([
        _row("s-old-pinned", SRC_USER, "same text", "2026-01-01T00:00:00+00:00",
             pinned=True),
        _row("t-new", TGT_USER, "same text", "2026-05-01T00:00:00+00:00"),
    ])

    result = _service(repo).merge(SRC, TGT, "target-repo", NAMES)

    assert "t-new" not in repo.rows
    assert repo.payload("s-old-pinned")["user_id"] == TGT_USER
    assert result["kept_pins"] == 1


def test_approved_pin_wins_even_when_the_pinned_copy_is_newer() -> None:
    repo = _FakeRepository([
        _row("s-new-pinned", SRC_USER, "same text", "2026-09-01T00:00:00+00:00", pinned=True),
        _row("t-old", TGT_USER, "same text", "2026-01-01T00:00:00+00:00"),
    ])

    result = _service(repo).merge(SRC, TGT, "target-repo", NAMES)

    assert result["kept_pins"] == 1
    assert result["deleted_duplicates"] == 1
    assert "t-old" not in repo.rows
    assert repo.payload("s-new-pinned")["user_id"] == TGT_USER
    assert repo.payload("s-new-pinned")["pinned"] is True


def test_preview_counts_only_approved_boolean_pins_in_source() -> None:
    repo = _FakeRepository([
        _row("s-approved", SRC_USER, "one", "2026-01-01T00:00:00+00:00", pinned=True),
        _row("s-pending", SRC_USER, "two", "2026-01-02T00:00:00+00:00", pinned="pending"),
        _row("s-string-true", SRC_USER, "three", "2026-01-03T00:00:00+00:00", pinned="true"),
        _row("t-base", TGT_USER, "base", "2026-01-01T00:00:00+00:00"),
    ])

    preview = _service(repo).preview(SRC, TGT, NAMES)

    assert preview["pinned_in_source"] == 1


def test_undo_restores_the_approved_pin_of_a_deleted_duplicate() -> None:
    repo = _FakeRepository([
        _row("s-new", SRC_USER, "same text", "2026-05-01T00:00:00+00:00"),
        _row("t-old-pinned", TGT_USER, "same text", "2026-01-01T00:00:00+00:00", pinned=True),
    ])
    service = _service(repo)
    merged = service.merge(SRC, TGT, "target-repo", NAMES)
    assert "s-new" not in repo.rows

    undone = service.undo(merged["manifest_id"])

    assert undone["reinserted"] == 1
    assert repo.payload("s-new")["user_id"] == SRC_USER
    assert "pinned" not in repo.payload("s-new")
    assert repo.payload("t-old-pinned")["user_id"] == TGT_USER
    assert repo.payload("t-old-pinned")["pinned"] is True


def test_pending_pin_is_treated_as_unpinned() -> None:
    repo = _FakeRepository([
        _row("s-old-pending", SRC_USER, "same", "2026-01-01T00:00:00+00:00", pinned="pending"),
        _row("t-new", TGT_USER, "same", "2026-05-01T00:00:00+00:00"),
    ])

    result = _service(repo).merge(SRC, TGT, "target-repo", NAMES)

    assert "s-old-pending" in repo.rows
    assert "t-new" not in repo.rows
    assert result["kept_pins"] == 0


def test_merge_requires_exact_confirm_name() -> None:
    repo = _corpus()
    before = deepcopy(repo.rows)

    with pytest.raises(ProjectMergeError):
        _service(repo).merge(SRC, TGT, "Target-Repo", NAMES)

    assert repo.rows == before
    assert repo.manifests == {}


def test_merge_rejects_same_source_and_target() -> None:
    with pytest.raises(ProjectMergeError):
        _service(_corpus()).merge(SRC, SRC, "source-repo", NAMES)


def test_merge_removes_source_alias_and_invalidates_directory() -> None:
    repo = _corpus()
    aliases = InMemoryProjectAliasStore({SRC: "old-source-alias"})
    invalidations: list[int] = []

    _service(repo, aliases, invalidations).merge(SRC, TGT, "target-repo", NAMES)

    assert aliases.load() == {}
    assert invalidations == [1]


def test_undo_restores_moved_rows_and_reinserts_deleted_duplicates_with_vector() -> None:
    repo = _corpus()
    before_rows = deepcopy(repo.rows)
    service = _service(repo)
    merged = service.merge(SRC, TGT, "target-repo", NAMES)

    undone = service.undo(merged["manifest_id"])

    assert undone == {"restored": 2, "reinserted": 1, "conflicts": []}
    assert repo.rows == before_rows
    assert repo.manifests[merged["manifest_id"]].state == "undone"


def test_undo_restores_source_alias_after_merge() -> None:
    repo = _corpus()
    aliases = InMemoryProjectAliasStore({SRC: "old-source-alias"})
    service = _service(repo, aliases)
    merged = service.merge(SRC, TGT, "target-repo", NAMES)

    service.undo(merged["manifest_id"])

    assert aliases.load() == {SRC: "old-source-alias"}


def test_undo_refuses_when_a_row_changed_since_and_changes_nothing() -> None:
    repo = _corpus()
    service = _service(repo)
    merged = service.merge(SRC, TGT, "target-repo", NAMES)
    repo.payload("s-plain")["user_id"] = "default-user:project:" + "3" * 24
    state_before_undo = deepcopy(repo.rows)

    with pytest.raises(UndoConflictError) as raised:
        service.undo(merged["manifest_id"])

    assert raised.value.conflicts == [
        {"id": "s-plain", "reason": "changed_since_operation"},
    ]
    assert repo.rows == state_before_undo
    assert repo.manifests[merged["manifest_id"]].state == "active"


def test_undo_twice_is_already_undone_and_unknown_is_not_found() -> None:
    repo = _corpus()
    service = _service(repo)
    merged = service.merge(SRC, TGT, "target-repo", NAMES)
    service.undo(merged["manifest_id"])

    with pytest.raises(ManifestAlreadyUndoneError):
        service.undo(merged["manifest_id"])
    with pytest.raises(ManifestNotFoundError):
        service.undo(str(uuid.uuid4()))


def test_failure_mid_transaction_rolls_back_every_write() -> None:
    repo = _corpus()
    before_rows = deepcopy(repo.rows)
    aliases = InMemoryProjectAliasStore({SRC: "old-source-alias"})
    repo.fail_move_on_call = 2

    with pytest.raises(RuntimeError, match="injected failure"):
        _service(repo, aliases).merge(SRC, TGT, "target-repo", NAMES)

    assert repo.rows == before_rows
    assert repo.manifests == {}
    assert aliases.load() == {SRC: "old-source-alias"}


def test_move_relocates_chosen_rows_and_skips_same_project_and_missing() -> None:
    repo = _corpus()
    original_created = repo.payload("s-plain")["created_at"]

    result = _service(repo).move(
        ["s-plain", "t-other", str(uuid.uuid4())], TGT, NAMES,
    )

    assert result["moved"] == 1
    assert result["skipped"][0] == {"id": "t-other", "reason": "same_project"}
    assert result["skipped"][1]["reason"] == "not_found"
    assert repo.payload("s-plain")["user_id"] == TGT_USER
    assert repo.payload("s-plain")["project_id"] == TGT_PID
    assert repo.payload("s-plain")["created_at"] == original_created


def test_move_then_undo_puts_the_row_back_in_its_old_project() -> None:
    repo = _corpus()
    service = _service(repo)
    result = service.move(["s-plain"], TGT, NAMES)

    service.undo(result["manifest_id"])

    assert repo.payload("s-plain")["user_id"] == SRC_USER
    assert "project_id" not in repo.payload("s-plain")


def test_copy_inserts_new_rows_with_the_source_vector_and_no_pin() -> None:
    repo = _FakeRepository([
        _row("s-pin", SRC_USER, "copy me", "2026-01-01T00:00:00+00:00",
             project_id=SRC_PID, pinned=True, vector="[0.4,0.4]"),
        _row("t-base", TGT_USER, "base", "2026-01-01T00:00:00+00:00", project_id=TGT_PID),
    ])

    result = _service(repo).copy_to_project(["s-pin", "s-pin"], TGT, NAMES)

    assert result["copied"] == 1
    assert result["skipped"] == []
    copy_ids = [key for key in repo.rows if key not in ("s-pin", "t-base")]
    assert len(copy_ids) == 1
    copy = repo.rows[copy_ids[0]]
    assert copy["vector"] == "[0.4,0.4]"
    assert copy["payload"]["user_id"] == TGT_USER
    assert copy["payload"]["project_id"] == TGT_PID
    assert "pinned" not in copy["payload"]
    assert copy["payload"]["copied_from"] == {
        "source_memory_id": "s-pin", "source_scope": "user", "source_scope_id": SRC_USER,
    }
    assert copy["payload"]["impersonated_by"] == "admin"
    assert repo.payload("s-pin")["user_id"] == SRC_USER
    assert repo.payload("s-pin")["pinned"] is True


def test_undo_of_copy_removes_the_copies() -> None:
    repo = _FakeRepository([_row("s-1", SRC_USER, "x", "2026-01-01T00:00:00+00:00")])
    service = _service(repo)
    result = service.copy_to_project(["s-1"], TGT, NAMES)

    undone = service.undo(result["manifest_id"])

    assert undone["restored"] == 1
    assert list(repo.rows) == ["s-1"]


def _copy_of_s1(repo: _FakeRepository) -> tuple[ProjectMergeService, str, str]:
    service = _service(repo)
    result = service.copy_to_project(["s-1"], TGT, NAMES)
    copy_id = result["manifest_id"]
    created = repo.manifests[copy_id].moved[0]
    return service, copy_id, created["id"]


def test_undo_of_copy_keeps_an_edited_copy_and_reports_it_changed() -> None:
    repo = _FakeRepository([_row("s-1", SRC_USER, "x", "2026-01-01T00:00:00+00:00")])
    service, manifest_id, copy_id = _copy_of_s1(repo)
    repo.payload(copy_id)["data"] = "edited by hand"
    state_before_undo = deepcopy(repo.rows)

    with pytest.raises(UndoConflictError) as raised:
        service.undo(manifest_id)

    assert raised.value.conflicts == [{"id": copy_id, "reason": "changed_since_operation"}]
    assert repo.rows == state_before_undo
    assert repo.manifests[manifest_id].state == "active"


def test_undo_of_copy_keeps_a_copy_that_was_pinned_since() -> None:
    repo = _FakeRepository([_row("s-1", SRC_USER, "x", "2026-01-01T00:00:00+00:00")])
    service, manifest_id, copy_id = _copy_of_s1(repo)
    repo.payload(copy_id)["pinned"] = "pending"

    result = service.undo(manifest_id, skip_conflicts=True)

    assert result["conflicts"] == [{"id": copy_id, "reason": "changed_since_operation"}]
    assert result["restored"] == 0
    assert copy_id in repo.rows


def test_undo_of_copy_removes_an_unchanged_copy_and_matches_the_snapshot() -> None:
    repo = _FakeRepository([_row("s-1", SRC_USER, "x", "2026-01-01T00:00:00+00:00")])
    service, manifest_id, copy_id = _copy_of_s1(repo)
    entry = repo.manifests[manifest_id].moved[0]
    assert entry["content_hash"] is not None
    assert entry["pinned"] is None

    result = service.undo(manifest_id)

    assert result == {"restored": 1, "reinserted": 0, "conflicts": []}
    assert copy_id not in repo.rows


def test_undo_of_a_copy_manifest_without_snapshot_keeps_the_copy() -> None:
    repo = _FakeRepository([_row("s-1", SRC_USER, "x", "2026-01-01T00:00:00+00:00")])
    service, manifest_id, copy_id = _copy_of_s1(repo)
    manifest = repo.manifests[manifest_id]
    legacy = [{key: value for key, value in entry.items() if key not in ("content_hash", "pinned")}
              for entry in manifest.moved]
    repo.manifests[manifest_id] = replace(manifest, moved=legacy)

    result = service.undo(manifest_id, skip_conflicts=True)

    assert result["conflicts"] == [{"id": copy_id, "reason": "changed_since_operation"}]
    assert copy_id in repo.rows


def test_copy_skips_same_project() -> None:
    repo = _corpus()

    result = _service(repo).copy_to_project(["t-other"], TGT, NAMES)

    assert result == {
        "manifest_id": result["manifest_id"],
        "copied": 0,
        "skipped": [{"id": "t-other", "reason": "same_project"}],
    }


def test_list_manifests_is_newest_first_with_counts() -> None:
    repo = _corpus()
    service = _service(repo)
    first = service.merge(SRC, TGT, "target-repo", NAMES)
    second = service.move([], TGT, NAMES)

    listing = service.list_manifests()

    assert [item["id"] for item in listing] == [second["manifest_id"], first["manifest_id"]]
    merge_entry = listing[1]
    assert merge_entry["kind"] == "merge"
    assert merge_entry["moved"] == 2
    assert merge_entry["deleted"] == 1
    assert merge_entry["source"] == {"hash": SRC, "name": "source-repo"}
    assert merge_entry["target"] == {"hash": TGT, "name": "target-repo"}
    assert merge_entry["state"] == "active"


def test_each_write_emits_one_event_line_without_memory_text(
    capsys: pytest.CaptureFixture[str],
) -> None:
    repo = _corpus()
    service = _service(repo)

    merged = service.merge(SRC, TGT, "target-repo", NAMES)
    service.undo(merged["manifest_id"])

    lines = [line for line in capsys.readouterr().out.splitlines() if '"event":"project_merge"' in line]
    assert len(lines) == 2
    events = [json.loads(line) for line in lines]
    assert [event["action"] for event in events] == ["merge", "undo"]
    assert events[0]["moved"] == 2
    assert events[0]["deleted"] == 1
    for line in lines:
        assert "alpha" not in line
        assert "gamma" not in line.lower()


def test_manifest_timestamps_are_timezone_aware() -> None:
    repo = _corpus()
    result = _service(repo).merge(SRC, TGT, "target-repo", NAMES)
    created_at = repo.manifests[result["manifest_id"]].created_at
    assert created_at.tzinfo is not None
    assert created_at <= datetime.now(timezone.utc)


class _BrokenAliasStore(InMemoryProjectAliasStore):
    def delete(self, project_hash: str) -> bool:
        raise ConnectionError("alias table unavailable")


def test_merge_still_succeeds_when_alias_removal_fails() -> None:
    repo = _corpus()

    result = _service(repo, _BrokenAliasStore({SRC: "old-source-alias"})).merge(
        SRC, TGT, "target-repo", NAMES
    )

    assert result["moved"] == 2
    assert repo.manifests[result["manifest_id"]].state == "active"


THIRD = "3" * 24
ALL_NAMES = {SRC: "source-repo", TGT: "target-repo", THIRD: "third-repo"}


def test_undo_conflict_reports_how_many_rows_would_restore() -> None:
    repo = _corpus()
    service = _service(repo)
    merged = service.merge(SRC, TGT, "target-repo", NAMES)
    repo.payload("s-plain")["user_id"] = "default-user:project:" + THIRD

    with pytest.raises(UndoConflictError) as raised:
        service.undo(merged["manifest_id"])

    assert raised.value.restorable == 2
    assert raised.value.conflicts == [{"id": "s-plain", "reason": "changed_since_operation"}]


def test_partial_undo_skips_a_missing_row_and_restores_the_rest() -> None:
    repo = _corpus()
    service = _service(repo)
    merged = service.merge(SRC, TGT, "target-repo", NAMES)
    del repo.rows["s-plain"]

    result = service.undo(merged["manifest_id"], skip_conflicts=True)

    assert result == {
        "restored": 1, "reinserted": 1,
        "conflicts": [{"id": "s-plain", "reason": "missing"}], "skipped": 1,
    }
    assert repo.payload("s-old")["user_id"] == SRC_USER
    assert repo.payload("s-dup-new")["user_id"] == SRC_USER
    assert repo.manifests[merged["manifest_id"]].state == "undone"


def test_partial_undo_skips_a_changed_row_and_leaves_it_as_it_is() -> None:
    repo = _corpus()
    service = _service(repo)
    merged = service.merge(SRC, TGT, "target-repo", NAMES)
    repo.payload("s-plain")["user_id"] = "default-user:project:" + THIRD

    result = service.undo(merged["manifest_id"], skip_conflicts=True)

    assert result["conflicts"] == [{"id": "s-plain", "reason": "changed_since_operation"}]
    assert result["skipped"] == 1
    assert result["restored"] == 1
    assert repo.payload("s-plain")["user_id"] == "default-user:project:" + THIRD
    assert repo.payload("s-old")["user_id"] == SRC_USER


def test_partial_undo_keeps_the_approved_pin_of_a_restored_row() -> None:
    repo = _corpus()
    service = _service(repo)
    merged = service.merge(SRC, TGT, "target-repo", NAMES)

    result = service.undo(merged["manifest_id"], skip_conflicts=True)

    assert result["conflicts"] == []
    assert repo.payload("s-old")["user_id"] == SRC_USER
    assert repo.payload("s-old")["pinned"] is True
    assert repo.payload("s-old")["project_id"] == SRC_PID


def test_partial_undo_skips_a_row_moved_again_by_a_later_merge() -> None:
    repo = _corpus()
    service = _service(repo)
    first = service.merge(SRC, TGT, "target-repo", NAMES)
    service.merge(TGT, THIRD, "third-repo", ALL_NAMES)

    result = service.undo(first["manifest_id"], skip_conflicts=True)

    assert result["restored"] == 0
    assert result["reinserted"] == 1
    assert sorted(item["id"] for item in result["conflicts"]) == ["s-old", "s-plain"]
    assert all(item["reason"] == "changed_since_operation" for item in result["conflicts"])
    assert repo.payload("s-plain")["user_id"] == "default-user:project:" + THIRD


def test_partial_undo_does_not_reinsert_a_duplicate_whose_id_is_taken() -> None:
    repo = _corpus()
    service = _service(repo)
    merged = service.merge(SRC, TGT, "target-repo", NAMES)
    repo.rows["s-dup-new"] = {"payload": _row("x", TGT_USER, "gamma text",
                                              "2026-04-01T00:00:00+00:00")[1],
                              "vector": VECTOR_TEXT}

    result = service.undo(merged["manifest_id"], skip_conflicts=True)

    assert result["reinserted"] == 0
    assert result["conflicts"] == [{"id": "s-dup-new", "reason": "changed_since_operation"}]
    assert repo.payload("s-dup-new")["user_id"] == TGT_USER


def test_partial_undo_failure_mid_transaction_rolls_back_and_keeps_the_alias() -> None:
    repo = _corpus()
    aliases = InMemoryProjectAliasStore({SRC: "old-source-alias"})
    service = _service(repo, aliases)
    merged = service.merge(SRC, TGT, "target-repo", NAMES)
    before_rows = deepcopy(repo.rows)
    del repo.rows["s-plain"]
    before_rows.pop("s-plain")
    repo.fail_restore_on_call = 2

    with pytest.raises(RuntimeError, match="injected failure"):
        service.undo(merged["manifest_id"], skip_conflicts=True)

    assert repo.rows == before_rows
    assert repo.manifests[merged["manifest_id"]].state == "active"
    assert aliases.load() == {}


def test_partial_undo_twice_is_already_undone() -> None:
    repo = _corpus()
    service = _service(repo)
    merged = service.merge(SRC, TGT, "target-repo", NAMES)
    service.undo(merged["manifest_id"], skip_conflicts=True)

    with pytest.raises(ManifestAlreadyUndoneError):
        service.undo(merged["manifest_id"], skip_conflicts=True)


def test_default_undo_is_unchanged_when_nothing_conflicts() -> None:
    repo = _corpus()
    service = _service(repo)
    merged = service.merge(SRC, TGT, "target-repo", NAMES)

    assert service.undo(merged["manifest_id"]) == {"restored": 2, "reinserted": 1, "conflicts": []}
