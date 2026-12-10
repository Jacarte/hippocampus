import { ApiError } from './api/client.ts'
import type { PinState } from './api/types.ts'

/** Reads the pin state from memory metadata; `null` when the memory is not pinned or pending. */
export function readPinState(metadata: Record<string, unknown> | null | undefined): PinState | null {
  const value = metadata?.pinned
  if (value === true || value === 'pending') return value
  return null
}

/** User-facing text for a failed pin decision; 401 and 503 come from the server's admin-token check. */
export function describePinError(err: unknown): string {
  if (err instanceof ApiError && err.status === 401) {
    return 'Admin token rejected. Enter the correct admin token to approve or reject pins.'
  }
  if (err instanceof ApiError && err.status === 503) {
    return 'pin approval disabled: set MEM0_ADMIN_TOKEN'
  }
  return err instanceof Error ? err.message : 'Failed to update pin'
}

/** True when the server rejected the stored admin token; the stored token should then be cleared. */
export function isAdminTokenRejected(err: unknown): boolean {
  return err instanceof ApiError && err.status === 401
}
