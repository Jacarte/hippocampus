import { getAdminToken } from '../admin-token.ts'
import { apiClient } from './client.ts'
import type {
  AdminHealthResponse,
  AdminMemoryDetail,
  AdminMemoryFilters,
  AdminMemoryListResponse,
  AdminScopesResponse,
  ProjectSummary,
  WorklistSummary,
  CopyAdminMemoryRequest,
  CopyAdminMemoryResponse,
  CreateAdminMemoryRequest,
  CreateAdminMemoryResponse,
  PinDecision,
  SetPinnedRequest,
  UpdateAdminMemoryRequest,
  VisitMemoryRequest,
  VisitMemoryResponse,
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

export const adminApi = {
  getHealth(): Promise<AdminHealthResponse> {
    return apiClient.get('/admin/health')
  },
  listScopes(): Promise<AdminScopesResponse> {
    return apiClient.get('/admin/scopes')
  },
  getWorklistSummary(): Promise<WorklistSummary> {
    return apiClient.get('/admin/worklist/summary')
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
  listMemories(filters: AdminMemoryFilters): Promise<AdminMemoryListResponse> {
    const query = buildQueryString({
      scope: filters.scope,
      scope_id: filters.scopeId,
      page: filters.page ?? 1,
      page_size: filters.pageSize ?? 20,
      query: filters.query,
      type: filters.type,
      project: filters.project,
      pinned: filters.pinned,
      type_missing: filters.typeMissing ? 'true' : undefined,
      stale: filters.stale ? 'true' : undefined,
      duplicate: filters.duplicate ? 'true' : undefined,
      recent: filters.recent,
      sort: filters.sort,
    })

    return apiClient.get(`/admin/memories${query}`)
  },
  getMemoryDetail(memoryId: string): Promise<AdminMemoryDetail> {
    return apiClient.get(`/admin/memories/${memoryId}`)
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
    const token = getAdminToken()
    return apiClient.post(
      `/admin/memories/${memoryId}/pin`,
      payload,
      token === null ? undefined : { 'X-Admin-Token': token },
    )
  },
  keepMemory(memoryId: string): Promise<AdminMemoryDetail> {
    return apiClient.post(`/admin/memories/${memoryId}/keep`)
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
}
