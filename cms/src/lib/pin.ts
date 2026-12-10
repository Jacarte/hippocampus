import { adminApi } from './api/admin.ts'
import { ApiError } from './api/client.ts'
import { runPerMemory, type BatchResult } from './batch.ts'
import { shortMemoryId } from './format.ts'
import type { AdminMemorySummary, PinDecision, PinState } from './api/types.ts'

/** Decisions a bulk action sends: approve pins memories, unpin clears them. */
export type BulkPinDecision = Extract<PinDecision, 'approve' | 'unpin'>

export type BulkPinPlan = {
  decision: BulkPinDecision
  memoryIds: string[]
  /** Selected memories already pinned and therefore left out of an approve. */
  skippedCount: number
}

/** Reads the pin state from memory metadata; `null` when the memory is not pinned or pending. */
export function readPinState(metadata: Record<string, unknown> | null | undefined): PinState | null {
  const value = metadata?.pinned
  if (value === true || value === 'pending') return value
  return null
}

function memoryNoun(count: number): string {
  return count === 1 ? 'memory' : 'memories'
}

/**
 * Plan for a bulk pin over the selected memories: approve every one that is not pinned yet and count the pinned
 * ones as skipped. When every selected memory is already pinned, the plan unpins them instead.
 */
export function planBulkPin(selected: AdminMemorySummary[]): BulkPinPlan {
  const pinned = selected.filter((memory) => readPinState(memory.metadata) === true)
  if (selected.length > 0 && pinned.length === selected.length) {
    return { decision: 'unpin', memoryIds: pinned.map((memory) => memory.memory_id), skippedCount: 0 }
  }
  const unpinned = selected.filter((memory) => readPinState(memory.metadata) !== true)
  return { decision: 'approve', memoryIds: unpinned.map((memory) => memory.memory_id), skippedCount: pinned.length }
}

/** Confirm title, body and button for a bulk pin or unpin. Pinning is reversible, so the tone is neutral. */
export function bulkPinCopy(plan: BulkPinPlan): { title: string; body: string; label: string } {
  const count = plan.memoryIds.length
  const noun = memoryNoun(count)
  if (plan.decision === 'unpin') {
    return {
      title: `Unpin ${count} ${noun}?`,
      body: 'Unpinned memories are no longer injected into sessions.',
      label: `Unpin ${count}`,
    }
  }
  const skipped =
    plan.skippedCount > 0 ? ` ${plan.skippedCount} already pinned ${plan.skippedCount === 1 ? 'memory is' : 'memories are'} skipped.` : ''
  return {
    title: `Pin ${count} ${noun}?`,
    body: `Pinned memories are injected into every session.${skipped}`,
    label: `Pin ${count}`,
  }
}

/**
 * Runs one pin decision per id, one request at a time. `tokenRejected` is true when the server refused the
 * admin token, so the caller can drop it.
 */
export async function runPinDecisions(
  memoryIds: string[],
  decision: BulkPinDecision,
  onProgress?: (done: number, total: number) => void,
): Promise<{ result: BatchResult; tokenRejected: boolean }> {
  let tokenRejected = false
  const result = await runPerMemory(
    memoryIds,
    async (memoryId) => {
      try {
        await adminApi.setPinned(memoryId, decision)
      } catch (err) {
        if (isAdminTokenRejected(err)) tokenRejected = true
        throw err
      }
    },
    onProgress,
  )
  return { result, tokenRejected }
}

/** Summary after a bulk pin: what changed, how many pinned memories were skipped, and what failed. */
export function bulkPinNotice(decision: BulkPinDecision, total: number, skippedCount: number, result: BatchResult): string {
  const done = result.succeeded.length
  const failed = result.failed.length
  const verb = decision === 'approve' ? 'Pinned' : 'Unpinned'
  const parts = [`${verb} ${done} of ${total} ${memoryNoun(total)}.`]
  if (skippedCount > 0) parts.push(`${skippedCount} already pinned, skipped.`)
  if (failed > 0) parts.push(`${failed} failed; they stay selected.`)
  return parts.join(' ')
}

/** Status line after one row's pin decision succeeded. */
export function pinDecisionDoneText(decision: PinDecision, memoryId: string): string {
  const short = shortMemoryId(memoryId)
  if (decision === 'approve') return `Pinned memory ${short}.`
  if (decision === 'reject') return `Rejected pin for memory ${short}.`
  return `Unpinned memory ${short}.`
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
