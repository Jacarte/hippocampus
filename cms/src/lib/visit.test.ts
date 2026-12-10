import { describe, it, expect } from 'vitest'

import { RECENT_VISIT_DAYS, visitedFilterFromParam, visitStatusOf } from './visit.ts'
import type { FreshnessSummary, PopularitySummary } from './api/types.ts'

const NOW = Date.parse('2026-12-20T12:00:00Z')
const DAY = 86_400_000

function freshness(overrides: Partial<FreshnessSummary> = {}): FreshnessSummary {
  return {
    last_visited_at: null,
    never_visited: true,
    created_at: '2026-11-01T10:00:00Z',
    decay_half_life_days: null,
    ttl_expires_at: null,
    ...overrides,
  }
}

function visitedAgo(ms: number): string {
  return new Date(NOW - ms).toISOString()
}

describe('RECENT_VISIT_DAYS', () => {
  it('is seven days', () => {
    expect(RECENT_VISIT_DAYS).toBe(7)
  })
})

describe('visitStatusOf', () => {
  it('marks a visit within the recent window as recent, with the relative text', () => {
    const status = visitStatusOf(freshness({ last_visited_at: visitedAgo(3 * DAY), never_visited: false }), undefined, NOW)
    expect(status).toMatchObject({ tone: 'recent', label: 'Visited 3d ago' })
  })

  it('treats a visit exactly at the window edge as recent and one past it as older', () => {
    const atEdge = visitStatusOf(freshness({ last_visited_at: visitedAgo(RECENT_VISIT_DAYS * DAY), never_visited: false }), undefined, NOW)
    const pastEdge = visitStatusOf(
      freshness({ last_visited_at: visitedAgo(RECENT_VISIT_DAYS * DAY + 1000), never_visited: false }),
      undefined,
      NOW,
    )
    expect(atEdge?.tone).toBe('recent')
    expect(pastEdge?.tone).toBe('older')
  })

  it('gives relative text for several ages', () => {
    const at = (ms: number) => visitStatusOf(freshness({ last_visited_at: visitedAgo(ms), never_visited: false }), undefined, NOW)
    expect(at(2 * 60 * 60_000)?.label).toBe('Visited 2h ago')
    expect(at(20 * DAY)?.label).toBe('Visited 2w ago')
    expect(at(120 * DAY)?.label).toBe('Visited 4mo ago')
    expect(at(400 * DAY)?.label).toBe('Visited 1y ago')
  })

  it('reads a visit older than the window as older, muted', () => {
    const status = visitStatusOf(freshness({ last_visited_at: visitedAgo(30 * DAY), never_visited: false }), undefined, NOW)
    expect(status).toMatchObject({ tone: 'older', label: 'Visited 1mo ago' })
  })

  it('reads never_visited as Never visited, with the same wording in label and title', () => {
    expect(visitStatusOf(freshness({ never_visited: true }), undefined, NOW)).toEqual({
      tone: 'never',
      label: 'Never visited',
      title: 'Never visited',
    })
  })

  it('reads a null last_visited_at as never visited even when the flag is absent', () => {
    const status = visitStatusOf({ ...freshness(), never_visited: undefined as unknown as boolean }, undefined, NOW)
    expect(status).toMatchObject({ tone: 'never', label: 'Never visited' })
  })

  it('puts the total visit count and the exact last visit time in the title', () => {
    const at = new Date('2026-12-10T12:00:00Z').toISOString()
    const popularity: PopularitySummary = { total_visits: 3, visit_ratio: 0.2 }
    const status = visitStatusOf(freshness({ last_visited_at: at, never_visited: false }), popularity, NOW)

    expect(status?.title).toMatch(/^3 visits · last 10 Dec 2026 \d{2}:\d{2}$/)
  })

  it('uses the singular for one visit and leaves the count out when popularity is missing', () => {
    const at = new Date('2026-12-10T12:00:00Z').toISOString()
    const one = visitStatusOf(freshness({ last_visited_at: at, never_visited: false }), { total_visits: 1, visit_ratio: 0 }, NOW)
    const noCount = visitStatusOf(freshness({ last_visited_at: at, never_visited: false }), undefined, NOW)

    expect(one?.title).toMatch(/^1 visit · last /)
    expect(noCount?.title).toMatch(/^last 10 Dec 2026 /)
  })

  it('renders nothing when the server sent no freshness (an older server)', () => {
    expect(visitStatusOf(undefined, undefined, NOW)).toBeNull()
  })

  it('renders nothing when freshness carries neither visit field', () => {
    const partial = { created_at: null, decay_half_life_days: null, ttl_expires_at: null } as unknown as FreshnessSummary
    expect(visitStatusOf(partial, undefined, NOW)).toBeNull()
  })

  it('renders nothing for an unparseable visit timestamp', () => {
    expect(visitStatusOf(freshness({ last_visited_at: 'yesterday', never_visited: false }), undefined, NOW)).toBeNull()
  })
})

describe('visitedFilterFromParam', () => {
  it.each([
    ['visited', 'visited'],
    ['never', 'never'],
  ])('reads ?visited=%s', (value, expected) => {
    expect(visitedFilterFromParam(value)).toBe(expected)
  })

  it.each([
    ['a missing parameter', null],
    ['an empty value', ''],
    ['an unknown value', 'both'],
    ['a different case', 'Visited'],
  ])('treats %s as both', (_label, value) => {
    expect(visitedFilterFromParam(value)).toBeUndefined()
  })
})
