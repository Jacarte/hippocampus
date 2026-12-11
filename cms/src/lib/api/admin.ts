import { getAdminToken } from '../admin-token.ts'
import { apiClient } from './client.ts'
import { dayBoundaryIso } from '../created-range.ts'
import type {
  AdminHealthResponse,
  ContradictionPage,
  AdminMemoryDetail,
  EntityCoverage,
  MemoryEntities,
  AdminMemoryFilters,
  AdminMemoryListResponse,
  AdminScopesResponse,
  CreatedRange,
  CopyMemoriesToProjectResponse,
  CopyAdminMemoryRequest,
  CopyAdminMemoryResponse,
  CreateAdminMemoryRequest,
  CreateAdminMemoryResponse,
  MergeManifest,
  MergeUndoRequest,
  MergeUndoResponse,
  MoveMemoriesResponse,
  PinDecision,
  ProjectDeletePreview,
  ProjectDeleteRequest,
  ProjectDeleteResponse,
  ProjectMergePreview,
  ProjectMergePreviewRequest,
  ProjectMergeRequest,
  ProjectMergeResponse,
  ProjectSummary,
  ProjectTransferRequest,
  ReworkProposalFilters,
  ReworkProposalPage,
  ReworkBulkAction,
  ReworkBulkStarted,
  ReworkProposalDeleteResponse,
  ReworkApplyResponse,
  ReworkProposalStatusResponse,
  ReworkRun,
  ReworkRunFilters,
  ReworkRunPage,
  ReworkRunRequest,
  ReworkRunStarted,
  SetPinnedRequest,
  TriageResponse,
  UpdateAdminMemoryRequest,
  VisitMemoryRequest,
  VisitMemoryResponse,
  WorklistSummary,
} from './types.ts'

function buildQueryString(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()

  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') {
      search.set(key, String(value))
    }
  }

  const query = search.toString()
  return query ? `?${query}` : ''
}

/** `X-Admin-Token` for a destructive call, read from sessionStorage at call time; undefined when none is stored. */
function adminTokenHeaders(): Record<string, string> | undefined {
  const token = getAdminToken()
  return token === null ? undefined : { 'X-Admin-Token': token }
}

export const adminApi = {
  getHealth(): Promise<AdminHealthResponse> {
    return apiClient.get('/admin/health')
  },
  listScopes(): Promise<AdminScopesResponse> {
    return apiClient.get('/admin/scopes')
  },
  /** Queue counts for the created window (local calendar days, inclusive); no window counts everything. */
  getWorklistSummary(filters: Pick<AdminMemoryFilters, 'createdFrom' | 'createdTo'> = {}): Promise<WorklistSummary> {
    const query = buildQueryString({
      created_from: filters.createdFrom ? dayBoundaryIso(filters.createdFrom, 'start') : undefined,
      created_to: filters.createdTo ? dayBoundaryIso(filters.createdTo, 'end') : undefined,
    })
    return apiClient.get(`/admin/worklist/summary${query}`)
  },
  /** The earliest and latest memory dates, to bound the date pickers. */
  getCreatedRange(): Promise<CreatedRange> {
    return apiClient.get('/admin/memories/created-range')
  },
  listProjects(): Promise<ProjectSummary[]> {
    return apiClient.get('/admin/projects')
  },
  setProjectAlias(hash: string, name: string): Promise<ProjectSummary> {
    return apiClient.put(`/admin/projects/${encodeURIComponent(hash)}`, { name })
  },
  clearProjectAlias(hash: string): Promise<void> {
    return apiClient.delete(`/admin/projects/${encodeURIComponent(hash)}`)
  },
  previewProjectMerge(payload: ProjectMergePreviewRequest): Promise<ProjectMergePreview> {
    return apiClient.post('/admin/projects/merge/preview', payload)
  },
  mergeProjects(payload: ProjectMergeRequest): Promise<ProjectMergeResponse> {
    return apiClient.post('/admin/projects/merge', payload, adminTokenHeaders())
  },
  /** Read-only: what deleting the project would remove, including its pinned memories. Needs no token. */
  previewProjectDelete(hash: string): Promise<ProjectDeletePreview> {
    return apiClient.post(`/admin/projects/${encodeURIComponent(hash)}/delete/preview`)
  },
  /** Deletes every memory of the project and records a manifest that Undo restores. `confirmName` is the exact project name. */
  deleteProject(hash: string, confirmName: string): Promise<ProjectDeleteResponse> {
    const payload: ProjectDeleteRequest = { confirm_name: confirmName }
    return apiClient.post(`/admin/projects/${encodeURIComponent(hash)}/delete`, payload, adminTokenHeaders())
  },
  listMerges(): Promise<MergeManifest[]> {
    return apiClient.get('/admin/merges')
  },
  /** Undoes all or nothing; with `skipConflicts` the rows that changed are left as they are and reported as skipped. */
  undoMerge(manifestId: string, skipConflicts = false): Promise<MergeUndoResponse> {
    const body: MergeUndoRequest | undefined = skipConflicts ? { skip_conflicts: true } : undefined
    return apiClient.post(`/admin/merges/${encodeURIComponent(manifestId)}/undo`, body, adminTokenHeaders())
  },
  moveMemoriesToProject(payload: ProjectTransferRequest): Promise<MoveMemoriesResponse> {
    return apiClient.post('/admin/memories/move', payload, adminTokenHeaders())
  },
  copyMemoriesToProject(payload: ProjectTransferRequest): Promise<CopyMemoriesToProjectResponse> {
    return apiClient.post('/admin/memories/copy-to-project', payload, adminTokenHeaders())
  },
  listMemories(filters: AdminMemoryFilters): Promise<AdminMemoryListResponse> {
    const query = buildQueryString({
      scope: filters.scope,
      scope_id: filters.scopeId,
      page: filters.page ?? 1,
      page_size: filters.pageSize ?? 20,
      query: filters.query,
      type: filters.type,
      project: filters.project,
      run_id: filters.runId,
      pinned: filters.pinned,
      visited: filters.visited,
      type_missing: filters.typeMissing ? 'true' : undefined,
      stale: filters.stale ? 'true' : undefined,
      duplicate: filters.duplicate ? 'true' : undefined,
      recent: filters.recent,
      created_from: filters.createdFrom ? dayBoundaryIso(filters.createdFrom, 'start') : undefined,
      created_to: filters.createdTo ? dayBoundaryIso(filters.createdTo, 'end') : undefined,
      sort: filters.sort,
      pinned_first: filters.pinnedFirst ? 'true' : undefined,
    })

    return apiClient.get(`/admin/memories${query}`)
  },
  getMemoryDetail(memoryId: string): Promise<AdminMemoryDetail> {
    return apiClient.get(`/admin/memories/${memoryId}`)
  },
  getMemoryEntities(memoryId: string): Promise<MemoryEntities> {
    return apiClient.get(`/admin/memories/${encodeURIComponent(memoryId)}/entities`)
  },
  getEntityCoverage(): Promise<EntityCoverage> {
    return apiClient.get('/admin/entities/coverage')
  },
  createMemory(payload: CreateAdminMemoryRequest): Promise<CreateAdminMemoryResponse> {
    return apiClient.post('/admin/memories', payload)
  },
  updateMemory(memoryId: string, payload: UpdateAdminMemoryRequest): Promise<AdminMemoryDetail> {
    return apiClient.put(`/admin/memories/${memoryId}`, payload)
  },
  copyMemory(memoryId: string, payload: CopyAdminMemoryRequest): Promise<CopyAdminMemoryResponse> {
    return apiClient.post(`/admin/memories/${memoryId}/copy`, payload)
  },
  setPinned(memoryId: string, decision: PinDecision): Promise<AdminMemoryDetail> {
    const payload: SetPinnedRequest = { decision }
    return apiClient.post(`/admin/memories/${memoryId}/pin`, payload, adminTokenHeaders())
  },
  /** Asks the model for a pin, delete or keep suggestion. Needs no token; the caller applies the suggestion through the usual endpoints. */
  triageMemory(memoryId: string): Promise<TriageResponse> {
    return apiClient.post(`/admin/memories/${encodeURIComponent(memoryId)}/triage`)
  },
  keepMemory(memoryId: string): Promise<AdminMemoryDetail> {
    return apiClient.post(`/admin/memories/${memoryId}/keep`)
  },
  /** Makes a memory rank as new again without changing its created date. Needs no token. */
  refreshMemory(memoryId: string): Promise<AdminMemoryDetail> {
    return apiClient.post(`/admin/memories/${memoryId}/refresh`)
  },
  recordVisit(memoryId: string, payload: VisitMemoryRequest): Promise<VisitMemoryResponse> {
    return apiClient.post(`/admin/memories/${memoryId}/visits`, payload)
  },
  deleteMemory(memoryId: string): Promise<void> {
    return apiClient.delete(`/admin/memories/${memoryId}`)
  },
  deleteEmptyMemories(): Promise<{ deleted_count: number; message: string }> {
    return apiClient.delete('/admin/memories/empty')
  },
  /** Possible contradictions in one project. Read-only and open: it needs no token and calls no model. */
  listContradictions(project: string): Promise<ContradictionPage> {
    return apiClient.get(`/admin/contradictions${buildQueryString({ project })}`)
  },
  startReworkRun(payload: ReworkRunRequest): Promise<ReworkRunStarted> {
    return apiClient.post('/admin/rework/runs', payload, adminTokenHeaders())
  },
  listReworkRuns(filters: ReworkRunFilters): Promise<ReworkRunPage> {
    const query = buildQueryString({ page: filters.page ?? 1, page_size: filters.pageSize ?? 20 })
    return apiClient.get(`/admin/rework/runs${query}`)
  },
  getReworkRun(runId: string): Promise<ReworkRun> {
    return apiClient.get(`/admin/rework/runs/${encodeURIComponent(runId)}`)
  },
  cancelReworkRun(runId: string): Promise<{ state: ReworkRun['state'] }> {
    return apiClient.post(`/admin/rework/runs/${encodeURIComponent(runId)}/cancel`, undefined, adminTokenHeaders())
  },
  /** Starts a bulk apply or reject over every pending proposal of the run; the server answers 202 with the bulk. */
  startReworkBulk(runId: string, action: ReworkBulkAction): Promise<ReworkBulkStarted> {
    return apiClient.post(`/admin/rework/runs/${encodeURIComponent(runId)}/bulk`, { action }, adminTokenHeaders())
  },
  cancelReworkBulk(runId: string): Promise<ReworkBulkStarted> {
    return apiClient.post(`/admin/rework/runs/${encodeURIComponent(runId)}/bulk/cancel`, undefined, adminTokenHeaders())
  },
  listReworkProposals(filters: ReworkProposalFilters): Promise<ReworkProposalPage> {
    const query = buildQueryString({
      status: filters.status,
      run_id: filters.runId,
      sort: filters.sort,
      page: filters.page ?? 1,
      page_size: filters.pageSize ?? 20,
    })
    return apiClient.get(`/admin/rework/proposals${query}`)
  },
  applyReworkProposal(proposalId: string, newText?: string): Promise<ReworkApplyResponse> {
    const body = newText === undefined ? {} : { new_text: newText }
    return apiClient.post(`/admin/rework/proposals/${encodeURIComponent(proposalId)}/apply`, body, adminTokenHeaders())
  },
  rejectReworkProposal(proposalId: string): Promise<ReworkProposalStatusResponse> {
    return apiClient.post(`/admin/rework/proposals/${encodeURIComponent(proposalId)}/reject`, undefined, adminTokenHeaders())
  },
  undoReworkProposal(proposalId: string): Promise<ReworkProposalStatusResponse> {
    return apiClient.post(`/admin/rework/proposals/${encodeURIComponent(proposalId)}/undo`, undefined, adminTokenHeaders())
  },
  reopenReworkProposal(proposalId: string): Promise<ReworkProposalStatusResponse> {
    return apiClient.post(`/admin/rework/proposals/${encodeURIComponent(proposalId)}/reopen`, undefined, adminTokenHeaders())
  },
  /** Deletes the chosen memories of a proposal; the proposal then shows as deleted until it is undone. */
  deleteReworkProposal(proposalId: string, memoryIds: string[]): Promise<ReworkProposalDeleteResponse> {
    return apiClient.post(`/admin/rework/proposals/${encodeURIComponent(proposalId)}/delete`, { memory_ids: memoryIds }, adminTokenHeaders())
  },
}
