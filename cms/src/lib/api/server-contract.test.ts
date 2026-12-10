/**
 * Contract with the server's response and query models (`server/api_models.py`, `server/api_models_merge.py`,
 * `server/api_models_rework.py`, `server/api_models_triage.py`, and the `Literal` query parameters of `server/server.py`
 * and `server/routes_rework.py`). Each fixture is typed with the CMS type it feeds, so a missing or extra field fails
 * `tsc`; the key lists pin the exact wire names, so a renamed field fails this test too. The value lists are the
 * exact `Literal` values the server accepts; `Record<..., true>` objects make `tsc` fail when a CMS union gains or
 * loses a value.
 */
import { describe, it, expect } from 'vitest'
import type {
  CopyMemoriesToProjectResponse,
  MemorySort,
  MoveMemoriesResponse,
  PinnedFilter,
  ProjectMergePreview,
  ProjectMergeResponse,
  ProjectSummary,
  MergeManifest,
  MergeUndoResponse,
  ReworkApplyResponse,
  ReworkBulkAction,
  ReworkProposalPage,
  ReworkProposalDeleteResponse,
  ReworkProposalStatus,
  ReworkProposalStatusResponse,
  ReworkRun,
  ReworkRunPage,
  ReworkRunStarted,
  TriageResponse,
  VisitedFilter,
} from './types.ts'
import { REWORK_PROPOSAL_SORTS } from '../rework.ts'

const HASH = 'abcdef0123456789abcdef01'
const MEMORY_ID = '6f1c2b3a-0000-4000-8000-00000000000a'

describe('server response contract', () => {
  it('GET /admin/projects entry carries project_id next to the name fields', () => {
    const entry: ProjectSummary = {
      hash: HASH,
      name: 'jacarte/hippocampus',
      source: 'derived',
      count: 2,
      project_id: 'git:github.com/jacarte/hippocampus',
    }

    expect(Object.keys(entry).sort()).toEqual(['count', 'hash', 'name', 'project_id', 'source'])
  })

  it('POST /admin/projects/merge/preview matches ProjectMergePreviewResponse', () => {
    const preview: ProjectMergePreview = {
      source: { hash: HASH, name: 'old', count: 3 },
      target: { hash: 'b'.repeat(24), name: 'hippocampus', project_id: null, count: 2 },
      to_move: 2,
      exact_duplicates: 1,
      duplicates: [{ keep_id: MEMORY_ID, drop_id: MEMORY_ID, text_preview: 'same text' }],
      pinned_in_source: 0,
      will_set_project_id: null,
    }

    expect(Object.keys(preview).sort()).toEqual(
      ['duplicates', 'exact_duplicates', 'pinned_in_source', 'source', 'target', 'to_move', 'will_set_project_id'].sort(),
    )
    expect(Object.keys(preview.source).sort()).toEqual(['count', 'hash', 'name'])
    expect(Object.keys(preview.target).sort()).toEqual(['count', 'hash', 'name', 'project_id'])
    expect(Object.keys(preview.duplicates[0]).sort()).toEqual(['drop_id', 'keep_id', 'text_preview'])
  })

  it('POST /admin/projects/merge matches ProjectMergeResponse', () => {
    const merged: ProjectMergeResponse = { manifest_id: MEMORY_ID, moved: 2, deleted_duplicates: 1, kept_pins: 0 }

    expect(Object.keys(merged).sort()).toEqual(['deleted_duplicates', 'kept_pins', 'manifest_id', 'moved'])
  })

  it('move and copy responses match MemoryMoveResponse and MemoryCopyResponse', () => {
    const move: MoveMemoriesResponse = {
      manifest_id: MEMORY_ID,
      moved: 1,
      skipped: [{ id: MEMORY_ID, reason: 'same_project' }],
    }
    const copy: CopyMemoriesToProjectResponse = { manifest_id: MEMORY_ID, copied: 1, skipped: [{ id: MEMORY_ID, reason: 'not_found' }] }

    expect(Object.keys(move).sort()).toEqual(['manifest_id', 'moved', 'skipped'])
    expect(Object.keys(copy).sort()).toEqual(['copied', 'manifest_id', 'skipped'])
    expect(Object.keys(move.skipped[0]).sort()).toEqual(['id', 'reason'])
  })

  it('GET /admin/merges entry matches MergeManifestSummary, with a nullable source and a state', () => {
    const manifest: MergeManifest = {
      id: MEMORY_ID,
      kind: 'move',
      created_at: '2026-12-10T10:00:00+00:00',
      source: null,
      target: { hash: HASH, name: 'hippocampus' },
      moved: 3,
      deleted: 0,
      state: 'undone',
    }

    expect(Object.keys(manifest).sort()).toEqual(['created_at', 'deleted', 'id', 'kind', 'moved', 'source', 'state', 'target'])
    expect(manifest.state).toBe('undone')
  })

  it('GET /admin/merges delete entry has a null target and a source, matching MergeManifestSummary', () => {
    // server/api_models_merge.py MergeManifestSummary: target is ProjectRef | None, set to None for kind "delete"
    const manifest: MergeManifest = {
      id: MEMORY_ID,
      kind: 'delete',
      created_at: '2026-12-10T10:00:00+00:00',
      source: { hash: HASH, name: 'hippocampus' },
      target: null,
      moved: 0,
      deleted: 4,
      state: 'active',
    }

    expect(manifest.target).toBeNull()
    expect(Object.keys(manifest).sort()).toEqual(['created_at', 'deleted', 'id', 'kind', 'moved', 'source', 'state', 'target'])
  })

  it('undo success and undo conflict detail match MergeUndoResponse and UndoConflict', () => {
    const undone: MergeUndoResponse = { restored: 2, reinserted: 1, conflicts: [] }
    const conflict: MergeUndoResponse['conflicts'][number] = { id: MEMORY_ID, reason: 'missing' }

    expect(Object.keys(undone).sort()).toEqual(['conflicts', 'reinserted', 'restored'])
    expect(Object.keys(conflict).sort()).toEqual(['id', 'reason'])
  })

  it('rework run status matches ReworkRunItem, with every proposal status counted and the bulk progress', () => {
    // server/api_models_rework.py ReworkRunItem, ReworkRunScope, ReworkProject, ReworkProposalCounts, ReworkBulk
    const run: ReworkRun = {
      id: MEMORY_ID,
      state: 'done',
      scope: { kind: 'selection', project: null, memory_count: 3 },
      created_at: '2026-12-10T10:00:00Z',
      finished_at: '2026-12-10T10:05:00Z',
      groups_total: 1,
      groups_done: 1,
      calls: 1,
      call_cap: 20,
      proposals: { pending: 0, applied: 0, rejected: 0, deleted: 0, error: 0, undone: 0 },
      bulk: { action: 'apply', state: 'done', total: 2, done: 2, failed: 1, failed_reasons: { not_pending: 1 }, pins_demoted: 1 },
    }

    expect(Object.keys(run).sort()).toEqual(
      ['bulk', 'call_cap', 'calls', 'created_at', 'finished_at', 'groups_done', 'groups_total', 'id', 'proposals', 'scope', 'state'].sort(),
    )
    expect(Object.keys(run.scope).sort()).toEqual(['kind', 'memory_count', 'project'])
    expect(Object.keys(run.proposals).sort()).toEqual(['applied', 'deleted', 'error', 'pending', 'rejected', 'undone'])
    expect(Object.keys(run.bulk ?? {}).sort()).toEqual(['action', 'done', 'failed', 'failed_reasons', 'pins_demoted', 'state', 'total'])
  })

  it('rework run list page matches ReworkRunPage', () => {
    // server/api_models_rework.py ReworkRunPage
    const page: ReworkRunPage = { items: [], total_items: 0, page: 1, page_size: 20 }

    expect(Object.keys(page).sort()).toEqual(['items', 'page', 'page_size', 'total_items'])
  })

  it('run start and cancel responses match ReworkRunCreateResponse and ReworkRunCancelResponse', () => {
    // server/api_models_rework.py ReworkRunCreateResponse, ReworkRunCancelResponse
    const started: ReworkRunStarted = { run_id: MEMORY_ID }
    const cancelled: { state: ReworkRun['state'] } = { state: 'cancelled' }

    expect(Object.keys(started)).toEqual(['run_id'])
    expect(Object.keys(cancelled)).toEqual(['state'])
  })

  it('proposal page matches ReworkProposalPage, with nullable confidence, project and pin state', () => {
    // server/api_models_rework.py ReworkProposalPage, ReworkProposalItem, ReworkProposalMemory, ReworkProject
    const page: ReworkProposalPage = {
      items: [
        {
          id: MEMORY_ID,
          run_id: MEMORY_ID,
          action: 'UPDATE',
          reason: 'same fact',
          confidence: null,
          items: [{ memory_id: MEMORY_ID, text: 'old', project: null, pinned: null }],
          new_text: 'new',
          status: 'undone',
        },
      ],
      page: 1,
      page_size: 50,
      total_items: 1,
      counts: { pending: 0, applied: 0, rejected: 0, deleted: 0, error: 0, undone: 1 },
    }

    expect(Object.keys(page).sort()).toEqual(['counts', 'items', 'page', 'page_size', 'total_items'])
    expect(Object.keys(page.items[0]).sort()).toEqual(
      ['action', 'confidence', 'id', 'items', 'new_text', 'reason', 'run_id', 'status'],
    )
    expect(Object.keys(page.items[0].items[0]).sort()).toEqual(['memory_id', 'pinned', 'project', 'text'])
  })

  it('apply response matches ReworkProposalStatusResponse plus pin_demoted, and reject, reopen and undo match ReworkProposalStatusResponse', () => {
    // server/api_models_rework.py ReworkProposalStatusResponse (reject, reopen, undo) and ReworkProposalApplyResponse (apply)
    const applied: ReworkApplyResponse = { status: 'applied', pin_demoted: true }
    const undone: ReworkProposalStatusResponse = { status: 'undone' }
    const reopened: ReworkProposalStatusResponse = { status: 'pending' }

    expect(Object.keys(applied).sort()).toEqual(['pin_demoted', 'status'])
    expect(Object.keys(undone)).toEqual(['status'])
    expect(Object.keys(reopened)).toEqual(['status'])
  })

  it('delete response matches ReworkProposalDeleteResponse', () => {
    const deleted: ReworkProposalDeleteResponse = { status: 'deleted', deleted: 2 }

    expect(Object.keys(deleted).sort()).toEqual(['deleted', 'status'])
  })

  it('POST /admin/memories/{id}/triage matches TriageResponse', () => {
    const triage: TriageResponse = {
      memory_id: MEMORY_ID,
      action: 'pin',
      confidence: 0.91,
      reason: 'Stated as the build tool for every session.',
      similar: [{ memory_id: MEMORY_ID, text_preview: 'Uses Vite 6', project: { hash: HASH, name: 'hippocampus' }, similarity: 0.87 }],
      pinned: null,
      project: null,
    }

    expect(Object.keys(triage).sort()).toEqual(['action', 'confidence', 'memory_id', 'pinned', 'project', 'reason', 'similar'])
    expect(Object.keys(triage.similar[0]).sort()).toEqual(['memory_id', 'project', 'similarity', 'text_preview'])
  })

  it('query value lists match the Literal values the server accepts', () => {
    // server/routes_rework.py list_proposals: status Literal, sort Literal
    const proposalStatusFilter = ['pending', 'applied', 'rejected', 'undone', 'error', 'deleted']
    const proposalSortFilter = ['created', 'confidence_desc', 'confidence_asc', 'action']
    // server/api_models_rework.py ReworkBulkRequest.action
    const bulkActions = ['apply', 'reject', 'reopen']
    // server/server.py GET /admin/memories: visited and pinned Literal, sort from server/api_models.py AdminMemorySort
    const visitedFilter = ['visited', 'never']
    const pinnedFilter = ['true', 'pending']
    const memorySort = ['created_desc', 'created_asc', 'recency_asc']

    const cmsProposalStatuses: Record<ReworkProposalStatus, true> = {
      pending: true,
      applied: true,
      rejected: true,
      deleted: true,
      undone: true,
      error: true,
    }
    const cmsBulkActions: Record<ReworkBulkAction, true> = { apply: true, reject: true, reopen: true }
    const cmsVisited: Record<VisitedFilter, true> = { visited: true, never: true }
    const cmsPinned: Record<PinnedFilter, true> = { true: true, pending: true }
    const cmsMemorySort: Record<MemorySort, true> = { created_desc: true, created_asc: true, recency_asc: true }

    expect(Object.keys(cmsProposalStatuses).sort()).toEqual([...proposalStatusFilter].sort())
    expect(Object.keys(cmsBulkActions).sort()).toEqual([...bulkActions].sort())
    expect(Object.keys(cmsVisited).sort()).toEqual([...visitedFilter].sort())
    expect(Object.keys(cmsPinned).sort()).toEqual([...pinnedFilter].sort())
    expect(Object.keys(cmsMemorySort).sort()).toEqual([...memorySort].sort())

    // The CMS sends a subset of the server's proposal sorts: the list the control offers, which is defined once in lib/rework.ts.
    expect([...REWORK_PROPOSAL_SORTS]).toEqual(['confidence_desc', 'confidence_asc', 'action'])
    expect(proposalSortFilter).toEqual(expect.arrayContaining([...REWORK_PROPOSAL_SORTS]))
  })
})
