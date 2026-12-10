import { describe, it, expect, vi, afterEach } from 'vitest'
import { ApiError } from './api/client.ts'
import type { TriageResponse } from './api/types.ts'
import { TRIAGE_TIMEOUT_MS, TriageTimeoutError, describeTriageError, effectiveTriageAction, withTriageTimeout } from './triage.ts'

function response(overrides: Partial<TriageResponse>): TriageResponse {
  return {
    memory_id: 'mem-1',
    action: 'pin',
    confidence: 0.5,
    reason: '',
    similar: [],
    pinned: null,
    project: null,
    ...overrides,
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('effectiveTriageAction', () => {
  it('keeps the suggested action when the memory is not pinned', () => {
    expect(effectiveTriageAction(response({ action: 'pin', pinned: null }))).toBe('pin')
    expect(effectiveTriageAction(response({ action: 'pin', pinned: 'pending' }))).toBe('pin')
    expect(effectiveTriageAction(response({ action: 'delete' }))).toBe('delete')
  })

  it('reads a pin suggestion for an approved pin as keep', () => {
    expect(effectiveTriageAction(response({ action: 'pin', pinned: true }))).toBe('keep')
  })
})

describe('describeTriageError', () => {
  it('names the retry wait when the server sent Retry-After', () => {
    expect(describeTriageError(new ApiError('Request failed', 429, null, 12))).toBe('Too many triage requests, retry in 12 s')
  })

  it('maps the model failures to plain recovery copy', () => {
    expect(describeTriageError(new ApiError('Request failed', 502, null))).toBe('The model answered in an unexpected format. Try again.')
    expect(describeTriageError(new ApiError('Request failed', 503, null))).toBe('The model is unavailable.')
  })

  it('uses the generic message for anything else, including network failures', () => {
    expect(describeTriageError(new TypeError('Failed to fetch'))).toBe('Triage failed. Try again.')
  })

  it('explains the timeout', () => {
    expect(describeTriageError(new TriageTimeoutError())).toBe('The model did not answer within 60 s. Try again.')
  })
})

describe('withTriageTimeout', () => {
  it('resolves with the answer when it arrives in time', async () => {
    await expect(withTriageTimeout(Promise.resolve('answer'), 1000)).resolves.toBe('answer')
  })

  it('rejects with a timeout after the limit, which is 60 seconds by default', async () => {
    vi.useFakeTimers()
    const pending = withTriageTimeout(new Promise(() => {}))
    const settled = pending.catch((err: unknown) => err)

    await vi.advanceTimersByTimeAsync(TRIAGE_TIMEOUT_MS - 1)
    let done = false
    void settled.then(() => (done = true))
    await Promise.resolve()
    expect(done).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    expect(await settled).toBeInstanceOf(TriageTimeoutError)
  })
})
