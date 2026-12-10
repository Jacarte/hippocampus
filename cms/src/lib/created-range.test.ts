import { describe, it, expect, vi, afterEach } from 'vitest'

import {
  createdWindowFromSearch,
  dayBoundaryIso,
  formatCreatedSummary,
  isCalendarDay,
  isInvertedWindow,
  localDayOf,
  localDayOfTimestamp,
  presetWindow,
} from './created-range.ts'

/** Pins the local zone's offset for `Date#getTimezoneOffset`, so boundary strings do not depend on the machine. */
function fixOffset(minutesEast: number) {
  vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(-minutesEast)
}

describe('calendar days', () => {
  it('accepts only real YYYY-MM-DD days', () => {
    expect(isCalendarDay('2026-12-10')).toBe(true)
    expect(isCalendarDay('2026-02-29')).toBe(false)
    expect(isCalendarDay('2026-13-01')).toBe(false)
    expect(isCalendarDay('2026-12-10T00:00:00Z')).toBe(false)
    expect(isCalendarDay('')).toBe(false)
  })

  it('reads a server timestamp as the local day, and keeps a bare day as it is', () => {
    const noon = new Date(2026, 11, 3, 12, 0, 0)
    expect(localDayOfTimestamp(noon.toISOString())).toBe('2026-12-03')
    expect(localDayOfTimestamp('2026-11-20')).toBe('2026-11-20')
  })

  it('reports an inverted pair only when both ends are set and From is after To', () => {
    expect(isInvertedWindow({ from: '2026-12-10', to: '2026-12-01' })).toBe(true)
    expect(isInvertedWindow({ from: '2026-12-01', to: '2026-12-01' })).toBe(false)
    expect(isInvertedWindow({ from: '2026-12-10', to: '' })).toBe(false)
  })
})

describe('createdWindowFromSearch', () => {
  it('reads from and to as calendar days', () => {
    expect(createdWindowFromSearch(new URLSearchParams('from=2026-12-01&to=2026-12-10'))).toEqual({
      from: '2026-12-01',
      to: '2026-12-10',
    })
  })

  it('keeps one valid end open and ignores an invalid one', () => {
    expect(createdWindowFromSearch(new URLSearchParams('from=2026-12-01&to=yesterday'))).toEqual({ from: '2026-12-01', to: '' })
    expect(createdWindowFromSearch(new URLSearchParams('from=2026-02-30'))).toEqual({ from: '', to: '' })
  })

  it('ignores an inverted pair as a whole', () => {
    expect(createdWindowFromSearch(new URLSearchParams('from=2026-12-10&to=2026-12-01'))).toEqual({ from: '', to: '' })
  })

  it('reads nothing when the parameters are missing', () => {
    expect(createdWindowFromSearch(new URLSearchParams(''))).toEqual({ from: '', to: '' })
  })
})

describe('presetWindow', () => {
  // A fixed local afternoon, so the presets count from 10 Dec 2026 whatever the machine's zone.
  const NOW = new Date(2026, 11, 10, 15, 30)

  it('sets both ends to the local day for Today', () => {
    expect(presetWindow('today', NOW)).toEqual({ from: '2026-12-10', to: '2026-12-10' })
  })

  it('counts Last 7 days as today and the six days before it', () => {
    expect(presetWindow('last7', NOW)).toEqual({ from: '2026-12-04', to: '2026-12-10' })
  })

  it('counts Last 30 days as today and the 29 days before it', () => {
    expect(presetWindow('last30', NOW)).toEqual({ from: '2026-11-11', to: '2026-12-10' })
  })

  it('runs This month from the first day to today', () => {
    expect(presetWindow('thisMonth', NOW)).toEqual({ from: '2026-12-01', to: '2026-12-10' })
  })

  it('opens both ends for All time', () => {
    expect(presetWindow('allTime', NOW)).toEqual({ from: '', to: '' })
  })

  it('crosses a month and a year boundary', () => {
    expect(presetWindow('last7', new Date(2027, 0, 3))).toEqual({ from: '2026-12-28', to: '2027-01-03' })
    expect(localDayOf(new Date(2027, 0, 3))).toBe('2027-01-03')
  })
})

describe('dayBoundaryIso', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('starts a day at local midnight and ends it at the last microsecond, with the local offset', () => {
    fixOffset(60)

    expect(dayBoundaryIso('2026-12-01', 'start')).toBe('2026-12-01T00:00:00+01:00')
    expect(dayBoundaryIso('2026-12-10', 'end')).toBe('2026-12-10T23:59:59.999999+01:00')
  })

  it('writes a negative offset for a zone west of UTC', () => {
    fixOffset(-300)

    expect(dayBoundaryIso('2026-12-01', 'start')).toBe('2026-12-01T00:00:00-05:00')
    expect(dayBoundaryIso('2026-12-10', 'end')).toBe('2026-12-10T23:59:59.999999-05:00')
  })

  it('writes +00:00 for UTC', () => {
    fixOffset(0)

    expect(dayBoundaryIso('2026-06-15', 'start')).toBe('2026-06-15T00:00:00+00:00')
  })

  it('rejects text that is not a calendar day', () => {
    expect(() => dayBoundaryIso('2026-02-31', 'start')).toThrow(RangeError)
  })
})

describe('formatCreatedSummary', () => {
  it('writes a range within one year with the year once', () => {
    expect(formatCreatedSummary({ from: '2026-12-01', to: '2026-12-10' })).toBe('1 Dec – 10 Dec 2026')
  })

  it('writes the year on both ends when the range crosses a year', () => {
    expect(formatCreatedSummary({ from: '2026-12-28', to: '2027-01-03' })).toBe('28 Dec 2026 – 3 Jan 2027')
  })

  it('names one day once, and an open end as from or until', () => {
    expect(formatCreatedSummary({ from: '2026-12-10', to: '2026-12-10' })).toBe('10 Dec 2026')
    expect(formatCreatedSummary({ from: '2026-12-01', to: '' })).toBe('from 1 Dec 2026')
    expect(formatCreatedSummary({ from: '', to: '2026-12-10' })).toBe('until 10 Dec 2026')
  })
})
