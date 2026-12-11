import { describe, it, expect } from 'vitest'

import { computeDecayDisplay, decayAnchorMs, deriveHalfLifeDays, describeDecay, parseTimestampMs } from './decay.ts'
import type { FreshnessSummary } from './api/types.ts'

// Parity with server/services/retrieval_service.py (`_recency_score`, `_half_life_with_source`):
// the same curve, the same type map, the same neutral value, and naive timestamps read as UTC.
const NOW = Date.parse('2026-12-10T00:00:00Z')
const DAY_MS = 86_400_000

function freshnessCreatedDaysAgo(days: number, overrides: Partial<FreshnessSummary> = {}): FreshnessSummary {
  return {
    last_visited_at: null,
    never_visited: true,
    created_at: new Date(NOW - days * DAY_MS).toISOString(),
    decay_half_life_days: null,
    ttl_expires_at: null,
    ...overrides,
  }
}

describe('deriveHalfLifeDays', () => {
  it('maps each known type to the server default and everything else to 30', () => {
    expect(deriveHalfLifeDays('decision')).toBe(30)
    expect(deriveHalfLifeDays('stable-fact')).toBe(30)
    expect(deriveHalfLifeDays('procedure')).toBe(7)
    expect(deriveHalfLifeDays('problem-fix')).toBe(4)
    expect(deriveHalfLifeDays('')).toBe(30)
    expect(deriveHalfLifeDays('reference')).toBe(30)
  })

  it('does not read inherited object keys as types', () => {
    expect(deriveHalfLifeDays('constructor')).toBe(30)
    expect(deriveHalfLifeDays('__proto__')).toBe(30)
  })
})

describe('parseTimestampMs', () => {
  it('reads a timestamp with no zone as UTC, as the server does', () => {
    expect(parseTimestampMs('2026-12-09T00:00:00')).toBe(parseTimestampMs('2026-12-09T00:00:00Z'))
  })

  it('honours an explicit offset', () => {
    expect(parseTimestampMs('2026-12-09T02:00:00+02:00')).toBe(Date.parse('2026-12-09T00:00:00Z'))
  })

  it('accepts microsecond fractions written by the backend', () => {
    expect(parseTimestampMs('2026-12-09T00:00:00.123456Z')).toBe(Date.parse('2026-12-09T00:00:00.123Z'))
  })

  it('returns undefined for missing or malformed values', () => {
    expect(parseTimestampMs(null)).toBeUndefined()
    expect(parseTimestampMs(undefined)).toBeUndefined()
    expect(parseTimestampMs('')).toBeUndefined()
    expect(parseTimestampMs('not a date')).toBeUndefined()
  })
})

describe('computeDecayDisplay half-life resolution', () => {
  it('uses the type map for a procedure with no explicit half-life (server: 7 days)', () => {
    const decay = computeDecayDisplay(freshnessCreatedDaysAgo(7), 'procedure', NOW)
    expect(decay.halfLifeDays).toBe(7)
    expect(decay.halfLifeSource).toBe('type')
    expect(decay.recency).toBeCloseTo(0.5, 10)
  })

  it('uses the type map for a problem-fix (server: 4 days)', () => {
    const decay = computeDecayDisplay(freshnessCreatedDaysAgo(4), 'problem-fix', NOW)
    expect(decay.halfLifeDays).toBe(4)
    expect(decay.recency).toBeCloseTo(0.5, 10)
  })

  it('falls back to 30 days for an untyped memory and says so', () => {
    const decay = computeDecayDisplay(freshnessCreatedDaysAgo(30), undefined, NOW)
    expect(decay.halfLifeDays).toBe(30)
    expect(decay.halfLifeSource).toBe('fallback')
    expect(decay.recency).toBeCloseTo(0.5, 10)
  })

  it('honours a float explicit half-life', () => {
    const decay = computeDecayDisplay(freshnessCreatedDaysAgo(12.5, { decay_half_life_days: 12.5 }), 'procedure', NOW)
    expect(decay.halfLifeDays).toBe(12.5)
    expect(decay.halfLifeSource).toBe('explicit')
    expect(decay.recency).toBeCloseTo(0.5, 10)
  })

  it('ignores a non-positive explicit half-life and uses the type', () => {
    const decay = computeDecayDisplay(freshnessCreatedDaysAgo(7, { decay_half_life_days: 0 }), 'procedure', NOW)
    expect(decay.halfLifeDays).toBe(7)
    expect(decay.halfLifeSource).toBe('type')
  })

  it('prefers the server effective half-life and its reported source', () => {
    const decay = computeDecayDisplay(
      freshnessCreatedDaysAgo(14, { effective_half_life_days: 7, half_life_source: 'type' }),
      'stable-fact',
      NOW,
    )
    expect(decay.halfLifeDays).toBe(7)
    expect(decay.halfLifeSource).toBe('type')
    expect(decay.recency).toBeCloseTo(0.25, 10)
  })
})

describe('computeDecayDisplay recency', () => {
  it('uses the server recency_score when the server sends one', () => {
    const decay = computeDecayDisplay(freshnessCreatedDaysAgo(7, { recency_score: 0.031 }), 'procedure', NOW)
    expect(decay.recency).toBe(0.031)
  })

  it('quarters recency once ttl_expires_at has passed and reports it', () => {
    const decay = computeDecayDisplay(
      freshnessCreatedDaysAgo(0, { ttl_expires_at: new Date(NOW - DAY_MS).toISOString() }),
      'decision',
      NOW,
    )
    expect(decay.recency).toBeCloseTo(0.25, 10)
    expect(decay.ttlExpired).toBe(true)
  })

  it('does not quarter recency while ttl_expires_at is in the future', () => {
    const decay = computeDecayDisplay(
      freshnessCreatedDaysAgo(0, { ttl_expires_at: new Date(NOW + DAY_MS).toISOString() }),
      'decision',
      NOW,
    )
    expect(decay.recency).toBeCloseTo(1, 10)
    expect(decay.ttlExpired).toBe(false)
  })

  it('treats a missing created_at as neutral 0.5 with age 0, never NaN', () => {
    const decay = computeDecayDisplay(freshnessCreatedDaysAgo(3, { created_at: null }), 'decision', NOW)
    expect(decay.recency).toBe(0.5)
    expect(decay.ageDays).toBe(0)
    expect(decay.hasCreatedAt).toBe(false)
  })

  it('treats an unparseable created_at the same way', () => {
    const decay = computeDecayDisplay(freshnessCreatedDaysAgo(3, { created_at: 'yesterday-ish' }), 'decision', NOW)
    expect(decay.recency).toBe(0.5)
    expect(Number.isNaN(decay.ageDays)).toBe(false)
    expect(decay.hasCreatedAt).toBe(false)
  })

  it('handles a missing freshness block with the neutral value and the type half-life', () => {
    const decay = computeDecayDisplay(undefined, 'procedure', NOW)
    expect(decay.recency).toBe(0.5)
    expect(decay.halfLifeDays).toBe(7)
    expect(decay.neverVisited).toBe(true)
  })
})

describe('describeDecay', () => {
  it('spells out age, half-life with its source, and recency', () => {
    const decay = computeDecayDisplay(freshnessCreatedDaysAgo(7), 'procedure', NOW)
    expect(describeDecay(decay)).toBe('age 7.0 d · half-life 7 d (type) · recency 0.50')
  })

  it('names a passed TTL and an unknown age', () => {
    const expired = computeDecayDisplay(
      freshnessCreatedDaysAgo(0, { ttl_expires_at: new Date(NOW - DAY_MS).toISOString() }),
      'decision',
      NOW,
    )
    expect(describeDecay(expired)).toContain(' · TTL passed')

    const unknown = computeDecayDisplay(freshnessCreatedDaysAgo(0, { created_at: null }), undefined, NOW)
    expect(describeDecay(unknown)).toBe('age unknown · half-life 30 d (fallback) · recency 0.50')
  })
})

// Parity with `_decay_anchor` in server/services/retrieval_service.py: age counts from the later of
// created_at and refreshed_at, and a refresh more than 300 s ahead of the clock is ignored.
describe('refreshed_at decay anchor', () => {
  it('counts from the later refreshed_at, keeping created_at for the displayed age', () => {
    const freshness = freshnessCreatedDaysAgo(700, { refreshed_at: new Date(NOW - DAY_MS).toISOString(), refresh_count: 2 })
    const decay = computeDecayDisplay(freshness, 'procedure', NOW)
    expect(decay.recency).toBeCloseTo(0.5 ** (1 / 7), 6)
    expect(decay.ageDays).toBeCloseTo(700, 6)
    expect(decay.refreshedAgeDays).toBeCloseTo(1, 6)
    expect(decay.refreshCount).toBe(2)
    expect(describeDecay(decay)).toContain('refreshed 1.0 d ago (2×)')
  })

  it('ignores a refreshed_at older than created_at', () => {
    const freshness = freshnessCreatedDaysAgo(7, { refreshed_at: new Date(NOW - 30 * DAY_MS).toISOString() })
    expect(computeDecayDisplay(freshness, 'procedure', NOW).recency).toBeCloseTo(0.5, 6)
  })

  it('ignores a refreshed_at more than the clock-skew allowance in the future', () => {
    expect(decayAnchorMs(NOW - 7 * DAY_MS, NOW + 3600_000, NOW)).toBe(NOW - 7 * DAY_MS)
    expect(decayAnchorMs(NOW - 7 * DAY_MS, NOW + 60_000, NOW)).toBe(NOW + 60_000)
  })

  it('has no refresh text and a zero count when the memory was never refreshed', () => {
    const decay = computeDecayDisplay(freshnessCreatedDaysAgo(3), 'decision', NOW)
    expect(decay.refreshedAgeDays).toBeUndefined()
    expect(decay.refreshCount).toBe(0)
    expect(describeDecay(decay)).not.toContain('refreshed')
  })
})
