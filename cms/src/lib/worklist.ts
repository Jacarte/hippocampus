import type { AdminMemoryFilters, WorklistSummary } from './api/types.ts'

export type WorklistQueue = 'pending' | 'untyped' | 'stale' | 'duplicates' | 'recent'

export type WorklistQueueDefinition = {
  label: string
  summaryKey: keyof WorklistSummary
  description: string
  emptyText: string
  listFilters: Pick<AdminMemoryFilters, 'pinned' | 'typeMissing' | 'stale' | 'duplicate' | 'recent' | 'sort'>
}

/** Queues in summary-row order. Each maps to one `GET /admin/memories` filter set. */
export const WORKLIST_QUEUES: Record<WorklistQueue, WorklistQueueDefinition> = {
  pending: {
    label: 'Pending pins',
    summaryKey: 'pending',
    description: 'Memories an agent asked to pin. Approve to recall them in every session; reject to drop the request.',
    emptyText: 'No pending pins. Agent pin requests appear here.',
    listFilters: { pinned: 'pending' },
  },
  untyped: {
    label: 'Untyped',
    summaryKey: 'untyped',
    description: 'Memories with no type, so their decay falls back to the default half-life. Set a type to fix it.',
    emptyText: 'No untyped memories. The corpus is typed.',
    listFilters: { typeMissing: true },
  },
  stale: {
    label: 'Stale',
    summaryKey: 'stale',
    description: 'Recency below 0.05, so retrieval has largely stopped surfacing them. Keep what still applies; delete the rest.',
    emptyText: 'No stale memories. Nothing is below the recency threshold.',
    listFilters: { stale: true, sort: 'recency_asc' },
  },
  duplicates: {
    label: 'Duplicates',
    summaryKey: 'duplicates',
    description: 'Memories whose text repeats another memory. Delete the copies you do not need.',
    emptyText: 'No duplicates. Every memory text is unique.',
    listFilters: { duplicate: true },
  },
  recent: {
    label: 'Recent 24h',
    summaryKey: 'recent_24h',
    description: 'Memories created in the last 24 hours, newest first, across every scope.',
    emptyText: 'No memories yet. New memories appear here as agents write them.',
    listFilters: { recent: '24h', sort: 'created_desc' },
  },
}

export const WORKLIST_QUEUE_ORDER: readonly WorklistQueue[] = ['pending', 'untyped', 'stale', 'duplicates', 'recent']

/** Queue shown first when the Worklist opens. */
export const DEFAULT_WORKLIST_QUEUE: WorklistQueue = 'untyped'
