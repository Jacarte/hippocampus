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

/** Creation windows accepted by `GET /admin/memories` as `recent`. */
export type RecentWindow = '24h'

/** Sort orders accepted by `GET /admin/memories`; the default is the store order. */
export type MemorySort = 'created_desc' | 'created_asc' | 'recency_asc'

export type AdminMemoryFilters = PaginationInput & {
  scope?: ScopeKind
  scopeId?: string
  query?: string
  type?: string
  project?: string
  pinned?: PinnedFilter
  /** Only memories with no `metadata.type`. */
  typeMissing?: boolean
  /** Only memories whose recency score is below the server's stale threshold. */
  stale?: boolean
  /** Only memories whose text repeats another memory's. */
  duplicate?: boolean
  /** Only memories created inside the window; the server uses the same window as the worklist's `recent_24h` count. */
  recent?: RecentWindow
  sort?: MemorySort
}

/** Where the server took the half-life from; `fallback` means no explicit value and no known type. */
export type HalfLifeSource = 'explicit' | 'type' | 'fallback'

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
  /** Optional: servers before the worklist change omit these fields. */
  recency_score?: number | null
  effective_half_life_days?: number | null
  half_life_source?: HalfLifeSource | null
}

/** Queue sizes from `GET /admin/worklist/summary`. */
export type WorklistSummary = {
  total: number
  pending: number
  untyped: number
  stale: number
  duplicates: number
  recent_24h: number
  recent_7d: number
}

export type AuditSummary = {
  impersonated_by?: string | null
  copied_from?: Record<string, unknown> | null
}

/** Where a project's display name came from: a user alias, the id, a legacy list, or nothing known. */
export type ProjectNameSource = 'alias' | 'derived' | 'legacy' | 'unknown'

/** A project as the server names it. `hash` is the stable id; `name` is what the CMS shows. */
export type ProjectRef = {
  hash: string
  name: string
  source: ProjectNameSource
}

/** One row of `GET /admin/projects`, most memories first. */
export type ProjectSummary = ProjectRef & {
  count: number
}

export type AdminMemorySummary = {
  memory_id: string
  scope: ScopeKind
  scope_id: string
  content: string
  metadata: Record<string, unknown> | null
  popularity?: PopularitySummary
  freshness?: FreshnessSummary
  /** Optional: servers before the project names change omit this field. */
  project?: ProjectRef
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
