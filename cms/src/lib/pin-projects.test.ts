import { describe, it, expect } from 'vitest'
import type { AdminMemorySummary } from './api/types.ts'
import { groupPins, injectionOrder, requestedAgeLabel } from './pin-projects.ts'

const HASH = 'c1c2c3c4c5c6c1c2c3c4c5c6'
const DAY = 86_400_000
const NOW = Date.parse('2026-12-10T12:00:00Z')

function memory(id: string, overrides: Partial<AdminMemorySummary> & { state?: true | 'pending' | null; daysAgo?: number; overview?: boolean } = {}): AdminMemorySummary {
  const { state = true, daysAgo = 1, overview = false, ...rest } = overrides
  return {
    memory_id: id,
    scope: 'user',
    scope_id: `alice:project:${HASH}`,
    content: id,
    metadata: { pinned: state, ...(overview ? { capture_kind: 'overview' } : {}) },
    popularity: { total_visits: 0, visit_ratio: 0 },
    freshness: { last_visited_at: null, never_visited: true, created_at: new Date(NOW - daysAgo * DAY).toISOString(), decay_half_life_days: null, ttl_expires_at: null },
    project: { hash: HASH, name: 'Alpha', source: 'alias' },
    ...rest,
  }
}

describe('groupPins', () => {
  it('groups by project hash, Global first, other projects by pending count then name', () => {
    const groups = groupPins([
      memory('pin-zeta', { project: { hash: 'd1d2d3d4d5d6d1d2d3d4d5d6', name: 'Zeta', source: 'alias' }, scope_id: 'alice:project:d1d2d3d4d5d6d1d2d3d4d5d6' }),
      memory('pend-alpha', { state: 'pending' }),
      memory('global', { scope_id: 'alice:global', project: undefined }),
      memory('pin-alpha'),
    ])

    expect(groups.map((group) => [group.kind, group.name])).toEqual([
      ['global', 'Global'],
      ['project', 'Alpha'],
      ['project', 'Zeta'],
    ])
    expect(groups[1].pending.map((item) => item.memory_id)).toEqual(['pend-alpha'])
    expect(groups[1].pinned.map((item) => item.memory_id)).toEqual(['pin-alpha'])
  })

  it('falls back to the scope id hash when there is no project field, and to Other when there is no hash', () => {
    const groups = groupPins([
      memory('scope-hash', { project: undefined, scope_id: `alice:project:${HASH}` }),
      memory('no-hash', { project: undefined, scope_id: 'alice' }),
    ])

    expect(groups.map((group) => [group.kind, group.name, group.hash])).toEqual([
      ['project', 'c1c2c3c4', HASH],
      ['other', 'Other', null],
    ])
  })

  it('sorts equal pending counts by name', () => {
    const groups = groupPins([
      memory('b', { project: { hash: 'd1d2d3d4d5d6d1d2d3d4d5d6', name: 'Beta', source: 'alias' } }),
      memory('a', { project: { hash: 'e1e2e3e4e5e6e1e2e3e4e5e6', name: 'Aardvark', source: 'alias' } }),
    ])
    expect(groups.map((group) => group.name)).toEqual(['Aardvark', 'Beta'])
  })

  it('leaves out memories that are neither pinned nor pending', () => {
    expect(groupPins([memory('plain', { state: null })])).toEqual([])
  })
})

describe('injectionOrder', () => {
  it('puts the overview first, then the newest created_at first', () => {
    const ordered = injectionOrder([
      memory('old', { daysAgo: 9 }),
      memory('new', { daysAgo: 1 }),
      memory('overview', { daysAgo: 40, overview: true }),
      memory('mid', { daysAgo: 4 }),
    ])
    expect(ordered.map((item) => item.memory_id)).toEqual(['overview', 'new', 'mid', 'old'])
  })
})

describe('requestedAgeLabel', () => {
  it('reads the age from created_at', () => {
    expect(requestedAgeLabel(new Date(NOW - 2 * DAY).toISOString(), NOW)).toBe('Requested 2 days ago')
    expect(requestedAgeLabel(new Date(NOW - DAY).toISOString(), NOW)).toBe('Requested 1 day ago')
    expect(requestedAgeLabel(new Date(NOW - 3_600_000).toISOString(), NOW)).toBe('Requested today')
    expect(requestedAgeLabel(null, NOW)).toBe('Requested date unknown')
  })
})
