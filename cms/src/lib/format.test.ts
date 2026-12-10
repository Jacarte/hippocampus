import { describe, it, expect } from 'vitest'

import { formatRelativeAge } from './format.ts'

const NOW = Date.parse('2026-12-20T12:00:00Z')
const SECOND = 1_000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

function ageAgo(ms: number): string {
  return new Date(NOW - ms).toISOString()
}

describe('formatRelativeAge', () => {
  it('reads the elapsed time in the compact units s, m, h, d, w, mo and y', () => {
    expect(formatRelativeAge(ageAgo(42 * SECOND), NOW)).toBe('42s ago')
    expect(formatRelativeAge(ageAgo(5 * MINUTE), NOW)).toBe('5m ago')
    expect(formatRelativeAge(ageAgo(3 * HOUR), NOW)).toBe('3h ago')
    expect(formatRelativeAge(ageAgo(3 * DAY), NOW)).toBe('3d ago')
    expect(formatRelativeAge(ageAgo(15 * DAY), NOW)).toBe('2w ago')
    expect(formatRelativeAge(ageAgo(90 * DAY), NOW)).toBe('3mo ago')
    expect(formatRelativeAge(ageAgo(800 * DAY), NOW)).toBe('2y ago')
  })

  it('reads a visit under a second old, or in the future, as just now', () => {
    expect(formatRelativeAge(ageAgo(0), NOW)).toBe('just now')
    expect(formatRelativeAge(new Date(NOW + HOUR).toISOString(), NOW)).toBe('just now')
  })

  it('reads an unparseable timestamp as just now rather than showing NaN', () => {
    expect(formatRelativeAge('not a date', NOW)).toBe('just now')
  })
})
