import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'

import { AgeStrip } from './age-strip.tsx'
import { computeDecayDisplay } from '../lib/decay.ts'
import type { FreshnessSummary } from '../lib/api/types.ts'

const NOW = Date.parse('2026-12-10T00:00:00Z')
const DAY_MS = 86_400_000

function freshness(overrides: Partial<FreshnessSummary>): FreshnessSummary {
  return {
    last_visited_at: null,
    never_visited: true,
    created_at: new Date(NOW).toISOString(),
    decay_half_life_days: null,
    ttl_expires_at: null,
    ...overrides,
  }
}

describe('AgeStrip', () => {
  it('shows a fresh memory at full recency with its text equivalent', () => {
    const decay = computeDecayDisplay(freshness({}), 'decision', NOW)
    render(<AgeStrip decay={decay} />)

    const strip = screen.getByRole('img', { name: 'age 0.0 d · half-life 30 d (type) · recency 1.00' })
    expect(strip).toHaveAttribute('title', 'age 0.0 d · half-life 30 d (type) · recency 1.00')
    expect(strip).not.toHaveClass('is-expired')
    expect(strip.style.getPropertyValue('--strata-age')).toBe('1')
  })

  it('shows a compacted procedure at its type half-life (7 days: recency 0.50 after 7 days)', () => {
    const decay = computeDecayDisplay(freshness({ created_at: new Date(NOW - 7 * DAY_MS).toISOString() }), 'procedure', NOW)
    render(<AgeStrip decay={decay} />)

    const strip = screen.getByRole('img')
    expect(strip).toHaveAccessibleName('age 7.0 d · half-life 7 d (type) · recency 0.50')
    expect(strip.style.getPropertyValue('--strata-age')).toBe('0.5')
  })

  it('hatches a memory whose TTL has passed and says so in words', () => {
    const decay = computeDecayDisplay(
      freshness({ created_at: new Date(NOW - 2 * DAY_MS).toISOString(), ttl_expires_at: new Date(NOW - DAY_MS).toISOString() }),
      'decision',
      NOW,
    )
    render(<AgeStrip decay={decay} />)

    const strip = screen.getByRole('img')
    expect(strip).toHaveClass('is-expired')
    expect(strip).toHaveAccessibleName(/ · TTL passed$/)
  })

  it('names an unknown age instead of showing a made-up one', () => {
    const decay = computeDecayDisplay(freshness({ created_at: null }), undefined, NOW)
    render(<AgeStrip decay={decay} />)

    expect(screen.getByRole('img')).toHaveAccessibleName('age unknown · half-life 30 d (fallback) · recency 0.50')
  })
})
