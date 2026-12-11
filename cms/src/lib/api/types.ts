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

/** `visited` list filter accepted by `GET /admin/memories`; omit it for both. */
export type VisitedFilter = 'visited' | 'never'

/** Decision accepted by `POST /admin/memories/{memory_id}/pin`. */
export type PinDecision = 'approve' | 'reject' | 'unpin'

/** What the model proposes for one memory; the CMS applies it only after the user confirms. */
export type TriageAction = 'pin' | 'delete' | 'keep'

/** One memory the model found similar to the triaged one, as evidence for the suggestion. */
export type TriageSimilarMemory = {
  memory_id: string
  text_preview: string
  project: { hash: string; name: string } | null
  /** 0 to 1. */
  similarity: number
}

/** `POST /admin/memories/{memory_id}/triage`: a proposal only, nothing is changed by the call. */
export type TriageResponse = {
  memory_id: string
  action: TriageAction
  /** 0 to 1. */
  confidence: number
  reason: string
  similar: TriageSimilarMemory[]
  /** `true` when already pinned, `'pending'` when awaiting approval, `null` when neither. */
  pinned: PinState | null
  project: { hash: string; name: string } | null
}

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
  /** Only memories opened, edited or copied in the CMS (`visited`), or never (`never`). */
  visited?: VisitedFilter
  /** Only memories written in this pi session (`run_id`, the session id). */
  runId?: string
  /** Only memories with no `metadata.type`. */
  typeMissing?: boolean
  /** Only memories whose recency score is below the server's stale threshold. */
  stale?: boolean
  /** Only memories whose text repeats another memory's. */
  duplicate?: boolean
  /** Only memories created inside the window; the server uses the same window as the worklist's `recent_24h` count. */
  recent?: RecentWindow
  /** First local calendar day kept (`YYYY-MM-DD`, inclusive); the CMS sends it as the start of that day. */
  createdFrom?: string
  /** Last local calendar day kept (`YYYY-MM-DD`, inclusive); the CMS sends it as the end of that day. */
  createdTo?: string
  sort?: MemorySort
  /** Approved pins first, then pending pins, then the rest, before paging; `sort` still orders within each rank. */
  pinnedFirst?: boolean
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
  /** Set by `POST /admin/memories/{id}/refresh`; null when never refreshed. Recency counts from the later of `created_at` and this. */
  refreshed_at?: string | null
  /** Times the memory was refreshed; 0 when never. Optional: older servers omit it. */
  refresh_count?: number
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

/** `GET /admin/memories/created-range`: the earliest and latest `created_at`, or nulls when there are no memories. */
export type CreatedRange = {
  earliest: string | null
  latest: string | null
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

/** One row of `GET /admin/projects`, most memories first. `project_id` is the git id, or null when the corpus has none. */
export type ProjectSummary = ProjectRef & {
  count: number
  project_id: string | null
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
  /** The pi session the memory was written in; null or absent when unknown. */
  run_id?: string | null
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
  /** Approved pins matching the filters across all pages; absent from servers without `pinned_first`. */
  pinned_total?: number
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

/** Body of `POST /admin/memories/move` and `POST /admin/memories/copy-to-project`. */
export type ProjectTransferRequest = {
  memory_ids: string[]
  target_hash: string
}

/** A memory a move or copy left out, with the server's reason (for example `same_project`). */
export type SkippedMemory = {
  id: string
  reason: string
}

export type MoveMemoriesResponse = {
  manifest_id: string
  moved: number
  skipped: SkippedMemory[]
}

export type CopyMemoriesToProjectResponse = {
  manifest_id: string
  copied: number
  skipped: SkippedMemory[]
}

export type ProjectMergePreviewRequest = {
  source_hash: string
  target_hash: string
}

/** A project in a merge preview: the target also carries the git id the merged rows will get. */
export type MergeProjectSide = {
  hash: string
  name: string
  count: number
}

export type MergeTargetSide = MergeProjectSide & {
  project_id: string | null
}

/** One exact duplicate a merge removes: `drop_id` is deleted and `keep_id` stays. */
export type MergeDuplicate = {
  keep_id: string
  drop_id: string
  text_preview: string
}

export type ProjectMergePreview = {
  source: MergeProjectSide
  target: MergeTargetSide
  to_move: number
  exact_duplicates: number
  duplicates: MergeDuplicate[]
  pinned_in_source: number
  will_set_project_id: string | null
}

/** Body of `POST /admin/projects/merge`. `confirm_name` must equal the target's exact name. */
export type ProjectMergeRequest = ProjectMergePreviewRequest & {
  confirm_name: string
}

export type ProjectMergeResponse = {
  manifest_id: string
  moved: number
  deleted_duplicates: number
  kept_pins: number
}

/** A project named in a manifest. Moves and copies from several projects have no single source, so `source` can be null. */
export type MergeManifestProject = {
  hash: string
  name: string
}

/** One row of `GET /admin/merges`, newest first: a merge, move or copy the server recorded for undo. */
export type MergeManifest = {
  id: string
  kind: MergeManifestKind
  created_at: string
  source: MergeManifestProject | null
  /** Null for a delete manifest, which has no target project. */
  target: MergeManifestProject | null
  /** Rows re-scoped by a merge or move, or copies created by a copy. */
  moved: number
  /** Exact duplicates a merge deleted; 0 for a move or copy. */
  deleted: number
  state: MergeManifestState
}

export type MergeManifestKind = 'merge' | 'move' | 'copy' | 'delete'

/** `undone` manifests cannot be undone again. */
export type MergeManifestState = 'active' | 'undone'

/** A row an undo could not restore; the server changed nothing when it lists any. */
export type MergeConflict = {
  id: string
  reason: string
}

/** Body of a successful `POST /admin/merges/{id}/undo`. The server sends `conflicts: []` here; conflicts come back as a 409. */
export type MergeUndoResponse = {
  restored: number
  reinserted: number
  conflicts: MergeConflict[]
  /** Set only for an undo sent with `skip_conflicts`: the rows left as they were. */
  skipped?: number
}

/** Body of `POST /admin/merges/{id}/undo`; omit the body for the all-or-nothing undo. */
export type MergeUndoRequest = {
  skip_conflicts: true
}

/** `POST /admin/projects/{hash}/delete/preview`: what a project delete would remove. Read-only. */
export type ProjectDeletePreview = {
  project: MergeProjectSide
  /** Memories the delete removes. */
  memories: number
  pinned: number
  pending_pins: number
  sample: ProjectDeleteSample[]
}

/** One memory shown in the delete preview. */
export type ProjectDeleteSample = {
  id: string
  text_preview: string
}

/** Body of `POST /admin/projects/{hash}/delete`. `confirm_name` must equal the project's exact name. */
export type ProjectDeleteRequest = {
  confirm_name: string
}

/** Response of `POST /admin/projects/{hash}/delete`: the manifest to undo from, and the memories removed. */
export type ProjectDeleteResponse = {
  manifest_id: string
  deleted: number
}

/** One side of a possible-contradiction pair. `created_at` is ISO; `pinned` is `true` for an approved pin. */
export type ContradictionMemory = {
  memory_id: string
  content: string
  created_at: string | null
  pinned: PinState | null
}

/** Two similar memories whose texts differ. `heuristic` flags a numbers or negation difference; `pinned` is set when either side is an approved pin. */
export type ContradictionPair = {
  similarity: number
  heuristic: 'numeric_or_negation_diff' | null
  pinned: boolean
  left: ContradictionMemory
  right: ContradictionMemory
}

export type ContradictionPage = {
  project: { hash: string; name: string }
  min_similarity: number
  scanned: number
  truncated: boolean
  pair_total: number
  flagged_total: number
  items: ContradictionPair[]
}

/** Rework scope: one project hash, or an explicit list of memory ids. */
export type ReworkRunRequest = { project_hash: string } | { memory_ids: string[] }

export type ReworkRunState = 'queued' | 'running' | 'done' | 'cancelled' | 'failed'

export type ReworkProposalStatus = 'pending' | 'applied' | 'rejected' | 'deleted' | 'undone' | 'error'

export type ReworkRunCounts = Record<ReworkProposalStatus, number>

/** The project a run reworks; null for a selection of memories. */
export type ReworkRunScope = {
  kind: ReworkRunScopeKind
  project: { hash: string; name: string } | null
  memory_count: number
}

export type ReworkRunScopeKind = 'project' | 'selection'

/**
 * A bulk apply or reject over every pending proposal of a run. `done` counts processed proposals, `failed` the skipped ones;
 * `failed_reasons` counts the skipped ones by reason. `pins_demoted` counts approved pins a bulk apply returned to pending
 * because their text changed.
 */
export type ReworkBulk = {
  action: ReworkBulkAction
  state: ReworkBulkState
  total: number
  done: number
  failed: number
  failed_reasons: Record<string, number>
  pins_demoted: number
}

export type ReworkBulkAction = 'apply' | 'reject' | 'reopen'

export type ReworkBulkState = 'running' | 'done' | 'cancelled' | 'failed'

/** One rework run, as `GET /admin/rework/runs/{id}` and each item of `GET /admin/rework/runs` return it. */
export type ReworkRun = {
  id: string
  state: ReworkRunState
  scope: ReworkRunScope
  created_at: string
  finished_at: string | null
  groups_total: number
  groups_done: number
  calls: number
  call_cap: number
  proposals: ReworkRunCounts
  bulk: ReworkBulk | null
}

export type ReworkRunPage = {
  items: ReworkRun[]
  total_items: number
  page: number
  page_size: number
}

/** Body of `POST /admin/rework/runs/{id}/bulk`, and of the cancel call, which answers with the bulk it stopped. */
export type ReworkBulkStarted = {
  bulk: ReworkBulk
}

export type ReworkRunStarted = {
  run_id: string
}

export type ReworkAction = 'KEEP' | 'UPDATE' | 'DROP' | 'MERGE'

export type ReworkProposalItem = {
  memory_id: string
  text: string
  project: { hash: string; name: string } | null
  /** Live pin state; absent on servers that predate it, null for unpinned or deleted memories. */
  pinned?: PinState | null
}

export type ReworkProposal = {
  id: string
  run_id: string
  action: ReworkAction
  reason: string
  /** Null when the model gave no confidence. */
  confidence: number | null
  items: ReworkProposalItem[]
  new_text: string | null
  status: ReworkProposalStatus
}

/** `counts` are the run's proposals by status, whatever the status filter is, so filter tabs can show their totals. */
export type ReworkProposalPage = {
  items: ReworkProposal[]
  page: number
  page_size: number
  total_items: number
  counts: ReworkRunCounts
}

/** Sort values of `GET /admin/rework/proposals`; `confidence_desc` lists the most confident first, `action` groups by KEEP, UPDATE, DROP, MERGE. Omitted: the server's order. */
export type ReworkProposalSort = 'confidence_desc' | 'confidence_asc' | 'action'

export type ReworkProposalFilters = {
  status?: ReworkProposalStatus
  runId?: string
  sort?: ReworkProposalSort
  page?: number
  pageSize?: number
}

export type ReworkRunFilters = {
  page?: number
  pageSize?: number
}

/** Body of the reject, reopen and undo routes: the status the proposal moved to. */
export type ReworkProposalStatusResponse = {
  status: Exclude<ReworkProposalStatus, 'error'>
}

/** Body of the apply route: the new status, and `pin_demoted` when the applied text changed an approved pin, which went back to pending. */
export type ReworkApplyResponse = {
  status: 'applied'
  pin_demoted: boolean
}

/** Body of `POST /admin/rework/proposals/{id}/delete`: the memories removed and the proposal's new status. */
export type ReworkProposalDeleteResponse = {
  status: 'deleted'
  deleted: number
}

/** One entity linked to a memory by mem0's entity extraction; other memories sharing it are capped by the server. */
export type EntityLink = {
  name: string
  type: string | null
  shared_memory_ids: string[]
  shared_memory_total: number
}

/** `GET /admin/memories/{id}/entities`. */
export type MemoryEntities = {
  memory_id: string
  entities: EntityLink[]
}

/** `GET /admin/entities/coverage`: memories with at least one entity row, out of all memories. */
export type EntityCoverage = {
  memories_total: number
  memories_with_entities: number
}
