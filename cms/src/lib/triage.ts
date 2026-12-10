import { ApiError } from './api/client.ts'
import type { TriageAction, TriageResponse } from './api/types.ts'

/** Longest wait for a triage answer; the model call can be slow, so the button gives up after this. */
export const TRIAGE_TIMEOUT_MS = 60_000

/** Chip text for each suggested action. */
export const TRIAGE_CHIP: Record<TriageAction, string> = { pin: 'PIN', delete: 'DELETE', keep: 'KEEP' }

/** The button shown to the user when the model is not waiting for a decision. */
export class TriageTimeoutError extends Error {
  constructor() {
    super(`The model did not answer within ${TRIAGE_TIMEOUT_MS / 1000} s. Try again.`)
    this.name = 'TriageTimeoutError'
  }
}

/**
 * The action the dialog offers first. A pin suggestion for a memory that is already pinned has nothing left to do,
 * so it reads as keep.
 */
export function effectiveTriageAction(response: TriageResponse): TriageAction {
  return response.action === 'pin' && response.pinned === true ? 'keep' : response.action
}

/** Rejects with `TriageTimeoutError` when the request has not settled within `ms`; the request itself is not cancelled. */
export function withTriageTimeout<T>(request: Promise<T>, ms: number = TRIAGE_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TriageTimeoutError()), ms)
  })
  return Promise.race([request, timeout]).finally(() => clearTimeout(timer))
}

/** User-facing text for a failed triage request: what failed and what to do next. */
export function describeTriageError(err: unknown): string {
  if (err instanceof TriageTimeoutError) return err.message
  if (err instanceof ApiError) {
    if (err.status === 404) return 'This memory was not found. It may have been deleted.'
    if (err.status === 429) {
      return err.retryAfterSeconds === undefined
        ? 'Too many triage requests. Retry later.'
        : `Too many triage requests, retry in ${err.retryAfterSeconds} s`
    }
    if (err.status === 502) return 'The model answered in an unexpected format. Try again.'
    if (err.status === 503) return 'The model is unavailable.'
  }
  return 'Triage failed. Try again.'
}
