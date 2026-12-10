import { describe, it, expect } from 'vitest'

import { DEFAULT_WORKLIST_QUEUE, WORKLIST_QUEUES, WORKLIST_QUEUE_ORDER } from './worklist.ts'

describe('worklist queues', () => {
  it('lists the queues in summary-row order and opens on untyped', () => {
    expect(WORKLIST_QUEUE_ORDER).toEqual(['pending', 'untyped', 'stale', 'duplicates', 'recent'])
    expect(DEFAULT_WORKLIST_QUEUE).toBe('untyped')
  })

  it('maps each queue to its list filter', () => {
    expect(WORKLIST_QUEUES.pending.listFilters).toEqual({ pinned: 'pending' })
    expect(WORKLIST_QUEUES.untyped.listFilters).toEqual({ typeMissing: true })
    expect(WORKLIST_QUEUES.stale.listFilters).toEqual({ stale: true, sort: 'recency_asc' })
    expect(WORKLIST_QUEUES.duplicates.listFilters).toEqual({ duplicate: true })
    expect(WORKLIST_QUEUES.recent.listFilters).toEqual({ recent: '24h', sort: 'created_desc' })
  })

  it('reads the recent count from the recent_24h summary field', () => {
    expect(WORKLIST_QUEUES.recent.summaryKey).toBe('recent_24h')
    expect(WORKLIST_QUEUES.recent.label).toBe('Recent 24h')
  })

  it('lists the recent queue with the same 24h window its count uses', () => {
    expect(WORKLIST_QUEUES.recent.listFilters.recent).toBe('24h')
  })

  it('gives every queue an empty state that says what the empty result means', () => {
    expect(WORKLIST_QUEUES.untyped.emptyText).toBe('No untyped memories. The corpus is typed.')
    for (const queue of WORKLIST_QUEUE_ORDER) {
      expect(WORKLIST_QUEUES[queue].emptyText.length).toBeGreaterThan(10)
    }
  })
})
