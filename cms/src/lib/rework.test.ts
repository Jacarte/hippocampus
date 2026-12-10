import { describe, it, expect } from 'vitest'
import type { ReworkBulk, ReworkRunCounts, ReworkRunScope } from './api/types.ts'
import {
  actionCountsText,
  bulkRunningText,
  bulkSummaryText,
  countForFilter,
  formatAge,
  isRunLive,
  memoryCountText,
  proposalCountsText,
  REWORK_PROPOSAL_SORT_LABEL,
  REWORK_PROPOSAL_SORTS,
  reviewedProposals,
  runTitle,
  totalProposals,
} from './rework.ts'

const COUNTS: ReworkRunCounts = { pending: 38, applied: 12, rejected: 3, deleted: 0, error: 0, undone: 0 }

describe('rework progress', () => {
  it('counts every proposal in the run and only applied and rejected ones as reviewed', () => {
    expect(totalProposals({ ...COUNTS, error: 2, undone: 1 })).toBe(56)
    expect(reviewedProposals(COUNTS)).toBe(15)
  })

  it('writes the counts with error, undone and deleted only when they are not zero', () => {
    expect(proposalCountsText(COUNTS)).toBe('38 pending · 12 applied · 3 rejected')
    expect(proposalCountsText({ ...COUNTS, error: 1, undone: 2 })).toBe('38 pending · 12 applied · 3 rejected · 1 error · 2 undone')
    expect(proposalCountsText({ ...COUNTS, deleted: 4 })).toBe('38 pending · 12 applied · 3 rejected · 4 deleted')
  })

  it('counts deleted proposals as reviewed and in the total', () => {
    expect(totalProposals({ ...COUNTS, deleted: 4 })).toBe(57)
    expect(reviewedProposals({ ...COUNTS, deleted: 4 })).toBe(19)
  })

  it('answers each filter with its own count, and All with the total', () => {
    expect(countForFilter(COUNTS, 'pending')).toBe(38)
    expect(countForFilter({ ...COUNTS, deleted: 4 }, 'deleted')).toBe(4)
    expect(countForFilter(COUNTS, 'error')).toBe(0)
    expect(countForFilter(COUNTS, 'all')).toBe(53)
  })

  it('names a count of memories with the right noun', () => {
    expect(memoryCountText(1)).toBe('1 memory')
    expect(memoryCountText(2)).toBe('2 memories')
    expect(memoryCountText(1200)).toBe('1,200 memories')
  })

  it('treats a queued, running or bulk-running run as live', () => {
    expect(isRunLive({ state: 'running', bulk: null })).toBe(true)
    expect(isRunLive({ state: 'queued', bulk: null })).toBe(true)
    expect(isRunLive({ state: 'done', bulk: { action: 'apply', state: 'running', total: 2, done: 0, failed: 0, failed_reasons: {}, pins_demoted: 0 } })).toBe(true)
    expect(isRunLive({ state: 'done', bulk: null })).toBe(false)
  })
})

describe('rework run labels', () => {
  const project: ReworkRunScope = { kind: 'project', project: { hash: 'h', name: 'hippocampus' }, memory_count: 40 }
  const selection: ReworkRunScope = { kind: 'selection', project: null, memory_count: 1200 }

  it('names a project run by its project and a selection run by its size', () => {
    expect(runTitle(project)).toBe('hippocampus')
    expect(runTitle(selection)).toBe('selection of 1,200')
  })

  it('reads an age in minutes, hours and days', () => {
    const now = Date.parse('2026-12-10T12:00:00Z')
    expect(formatAge('2026-12-10T11:59:40Z', now)).toBe('just now')
    expect(formatAge('2026-12-10T11:48:00Z', now)).toBe('12 min ago')
    expect(formatAge('2026-12-10T09:00:00Z', now)).toBe('3 h ago')
    expect(formatAge('2026-12-07T12:00:00Z', now)).toBe('3 d ago')
  })

  it('lists the counts per action with the last two joined by "and"', () => {
    const action = (value: 'UPDATE' | 'DROP' | 'MERGE') => ({ action: value })
    expect(actionCountsText([action('UPDATE'), action('MERGE'), action('MERGE'), action('DROP'), action('MERGE')])).toBe(
      '1 UPDATE, 3 MERGE and 1 DROP',
    )
    expect(actionCountsText([action('DROP'), action('DROP')])).toBe('2 DROP')
    expect(actionCountsText([])).toBe('')
  })
})

describe('rework bulk text', () => {
  const bulk = (patch: Partial<ReworkBulk>): ReworkBulk => ({ action: 'apply', state: 'done', total: 38, done: 38, failed: 2, failed_reasons: {}, pins_demoted: 0, ...patch })

  it('shows progress while running, with failures so far', () => {
    expect(bulkRunningText(bulk({ state: 'running', done: 12, failed: 1 }))).toBe('Applying 12 of 38 · 1 failed')
    expect(bulkRunningText(bulk({ action: 'reject', state: 'running', done: 3, failed: 0 }))).toBe('Rejecting 3 of 38')
  })

  it('summarises a finished bulk as applied and skipped counts', () => {
    expect(bulkSummaryText(bulk({}))).toBe('Applied 36, skipped 2.')
    expect(bulkSummaryText(bulk({ failed: 0 }))).toBe('Applied 38.')
    expect(bulkSummaryText(bulk({ action: 'reject', failed: 0 }))).toBe('Rejected 38.')
    expect(bulkSummaryText(bulk({ action: 'reopen', failed: 0 }))).toBe('Reopened 38.')
  })

  it('names a running reopen bulk by its progress verb', () => {
    expect(bulkRunningText(bulk({ action: 'reopen', state: 'running', done: 5, failed: 0 }))).toBe('Reopening 5 of 38')
  })

  it('says where a cancelled or stopped bulk got to', () => {
    expect(bulkSummaryText(bulk({ state: 'cancelled', done: 10, failed: 0 }))).toBe('Cancelled after 10 of 38. Applied 10.')
    expect(bulkSummaryText(bulk({ state: 'failed', done: 20, failed: 1 }))).toBe('Stopped after 20 of 38. Applied 19, skipped 1.')
  })

  it('adds how many approved pins a bulk apply returned to pending', () => {
    expect(bulkSummaryText(bulk({ failed: 0, pins_demoted: 1 }))).toBe('Applied 38. 1 approved pin returned to pending.')
    expect(bulkSummaryText(bulk({ pins_demoted: 3 }))).toBe('Applied 36, skipped 2. 3 approved pins returned to pending.')
    expect(bulkSummaryText(bulk({ state: 'cancelled', done: 10, failed: 0, pins_demoted: 2 }))).toBe(
      'Cancelled after 10 of 38. Applied 10. 2 approved pins returned to pending.',
    )
  })
})

describe('rework proposal sort', () => {
  it('offers exactly the sort values the server accepts, each with a label', () => {
    expect(REWORK_PROPOSAL_SORTS).toEqual(['confidence_desc', 'confidence_asc', 'action'])
    expect(REWORK_PROPOSAL_SORTS.map((sort) => REWORK_PROPOSAL_SORT_LABEL[sort])).toEqual([
      'Confidence, highest first',
      'Confidence, lowest first',
      'Action',
    ])
  })
})
