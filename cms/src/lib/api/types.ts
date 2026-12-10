export type ScopeKind = 'user' | 'agent' | 'run'

export type ScopeSelection = {
  scope: ScopeKind
  scopeId: string
}

export type MemoryRole = 'user' | 'assistant'

export type MemoryMessage = {
  role: MemoryRole
  content: string
}

export type MemoryVisitReason = 'detail_open' | 'edit_save' | 'copy_source'

export type PaginationInput = {
  page?: number
  pageSize?: number
}

/** Pin metadata written by the backend: `true` once approved, `'pending'` while awaiting approval. */
export type PinState = true | 'pending'

/** `pinned` list filter accepted by `GET /admin/memories`. */
export type PinnedFilter = 'true' | 'pending'

/** Decision accepted by `POST /admin/memories/{memory_id}/pin`. */
export type PinDecision = 'approve' | 'reject' | 'unpin'

export type AdminMemoryFilters = PaginationInput & {
  scope?: ScopeKind
  scopeId?: string
  query?: string
  type?: string
  project?: string
  pinned?: PinnedFilter
}

export type PopularitySummary = {
  total_visits: number
  visit_ratio: number
}

export type FreshnessSummary = {
  last_visited_at: string | null
  never_visited: boolean
  created_at: string | null
  decay_half_life_days: number | null
  ttl_expires_at: string | null
}

export type AuditSummary = {
  impersonated_by?: string | null
  copied_from?: Record<string, unknown> | null
}

export type AdminMemorySummary = {
  memory_id: string
  scope: ScopeKind
  scope_id: string
  content: string
  metadata: Record<string, unknown> | null
  popularity?: PopularitySummary
  freshness?: FreshnessSummary
}

export type AdminMemoryDetail = AdminMemorySummary & {
  audit?: AuditSummary
}

export type AdminMemoryListResponse = {
  items: AdminMemorySummary[]
  page: number
  page_size: number
  total_items: number
  total_pages: number
}

export type CreateAdminMemoryRequest = {
  scope: ScopeKind
  scope_id: string
  messages: MemoryMessage[]
  metadata?: Record<string, unknown>
}

export type CreateAdminMemoryResponse = {
  memory_id: string
  scope: ScopeKind
  scope_id: string
  messages: MemoryMessage[]
  metadata: Record<string, unknown>
  impersonated_by: string
}

export type UpdateAdminMemoryRequest = {
  messages: MemoryMessage[]
  metadata?: Record<string, unknown>
}

export type CopyAdminMemoryRequest = {
  target_scope: ScopeKind
  target_scope_id: string
}

export type SetPinnedRequest = {
  decision: PinDecision
}

export type VisitMemoryRequest = {
  reason: MemoryVisitReason
}

export type CopyAdminMemoryResponse = {
  source_memory_id: string
  target_memory_id: string
  target_scope: ScopeKind
  target_scope_id: string
  copied_from: Record<string, unknown>
  impersonated_by: string
}

export type VisitMemoryResponse = {
  memory_id: string
  total_visits: number
  last_visited_at: string | null
  reason: MemoryVisitReason
}

export type AdminScopesResponse = {
  users: string[]
  agents: string[]
  runs: string[]
  projects: string[]
}

export type AdminHealthResponse = Record<string, unknown>

/**
 * Requests the backend's normalized, memory-only `/query` contract.
 *
 * The CMS leaves `corpora` unset, so the backend's `all` compatibility alias
 * resolves to `memory_store`. File-corpus selectors and filters are unsupported.
 * Unlike `ReadOnlySearchRequest` and `ReadOnlyRetrieveRequest`, this request
 * does not expose entity filters or retrieval scopes.
 */
export type ReadOnlyQueryRequest = {
  /** Non-empty memory query text. */
  query: string
  /** Maximum number of score-qualified hits; the backend accepts 1 through 50. */
  limit?: number
}

export type ReadOnlySearchRequest = {
  query: string
  user_id?: string
  agent_id?: string
  run_id?: string
  filters?: Record<string, unknown>
}

export type ReadOnlyRetrieveRequest = {
  query: string
  user_id?: string
  agent_id?: string
  run_id?: string
  limit?: number
}
