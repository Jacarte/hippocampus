import { describe, expect, it } from 'vitest'
import type { AdminMemorySummary } from './api/types.ts'
import { groupRuns, memoryGroupOf } from './pinned-groups.ts'

function memory(id: string, pinned?: unknown): AdminMemorySummary {
  return {
    memory_id: id,
    scope: 'user',
    scope_id: 'alice',
    content: id,
    metadata: pinned === undefined ? {} : { pinned },
    popularity: null,
    freshness: null,
  } as unknown as AdminMemorySummary
}

function shape(runs: ReturnType<typeof groupRuns>) {
  return runs.map((run) => ({ header: run.header, ids: run.items.map((item) => item.memory_id) }))
}

describe('memoryGroupOf', () => {
  it('ranks approved pins, pending pins and everything else', () => {
    expect(memoryGroupOf(memory('a', true))).toBe('pinned')
    expect(memoryGroupOf(memory('b', 'pending'))).toBe('pending')
    expect(memoryGroupOf(memory('c'))).toBe('other')
    expect(memoryGroupOf(memory('d', false))).toBe('other')
  })
})

describe('groupRuns', () => {
  it('returns no runs for an empty page', () => {
    expect(groupRuns([], 2, undefined)).toEqual([])
  })

  it('renders one unheaded run when pinned_total is zero', () => {
    const items = [memory('a', 'pending'), memory('b')]
    expect(shape(groupRuns(items, 0, undefined))).toEqual([{ header: null, ids: ['a', 'b'] }])
  })

  it('heads pinned, pending and other runs on the first page with the pinned total and the pending count on the page', () => {
    const items = [memory('p1', true), memory('p2', true), memory('q1', 'pending'), memory('o1'), memory('o2')]
    expect(shape(groupRuns(items, 2, undefined))).toEqual([
      { header: 'Pinned (2)', ids: ['p1', 'p2'] },
      { header: 'Pending pins (1)', ids: ['q1'] },
      { header: 'Other memories', ids: ['o1', 'o2'] },
    ])
  })

  it('shows no pinned header on a page that continues the pinned group', () => {
    const items = [memory('p3', true), memory('o1')]
    expect(shape(groupRuns(items, 25, 'pinned'))).toEqual([
      { header: null, ids: ['p3'] },
      { header: 'Other memories', ids: ['o1'] },
    ])
  })

  it('heads the other group on a page that starts it, and not on one that continues it', () => {
    const items = [memory('o3'), memory('o4')]
    expect(shape(groupRuns(items, 3, 'other'))).toEqual([{ header: null, ids: ['o3', 'o4'] }])
    expect(shape(groupRuns(items, 3, 'pending'))).toEqual([{ header: 'Other memories', ids: ['o3', 'o4'] }])
  })

  it('heads the first run when the previous page is unknown', () => {
    expect(shape(groupRuns([memory('p1', true)], 1, undefined))).toEqual([{ header: 'Pinned (1)', ids: ['p1'] }])
  })
})
