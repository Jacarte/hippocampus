import { ApiError, apiErrorDetail } from './api/client.ts'
import type { MergeConflict } from './api/types.ts'

/**
 * What a failed Undo shows: the text, and the rows the server refused to restore (empty unless 409 with conflicts).
 * `restorable` counts the rows a skip-undo would restore; `canSkipConflicts` says the server offers that retry.
 */
export type UndoFailure = {
  message: string
  conflicts: MergeConflict[]
  restorable: number | null
  canSkipConflicts: boolean
}

function plainFailure(message: string): UndoFailure {
  return { message, conflicts: [], restorable: null, canSkipConflicts: false }
}

/**
 * Maps a failed `POST /admin/merges/{id}/undo` to its own text. 401 is a rejected token, 503 means the
 * server has no token configured, 404 means the record is gone, and 409 is either "already undone" (a string
 * detail) or a refused undo with `detail.conflicts`. The server refuses the whole undo on any conflict and
 * changes nothing, so the text never says that some rows were undone.
 */
export function describeUndoFailure(err: unknown): UndoFailure {
  if (!(err instanceof ApiError)) return plainFailure('Could not undo. Try again.')
  if (err.status === 401) return plainFailure('Admin token rejected. Enter the correct admin token to undo.')
  if (err.status === 503) {
    return plainFailure(apiErrorDetail(err.payload) ?? 'Admin actions are disabled: set MEM0_ADMIN_TOKEN on the server.')
  }
  if (err.status === 404) return plainFailure('This record no longer exists on the server. Reload the history.')
  if (err.status === 409) return conflictFailure(err.payload)
  return plainFailure(apiErrorDetail(err.payload) ?? 'Could not undo. Try again.')
}

function conflictFailure(payload: unknown): UndoFailure {
  const detail: unknown = typeof payload === 'object' && payload !== null ? (payload as { detail?: unknown }).detail : undefined
  if (typeof detail === 'string') return plainFailure('This record was already undone.')
  if (typeof detail === 'object' && detail !== null && Array.isArray((detail as { conflicts?: unknown }).conflicts)) {
    const { conflicts: rawConflicts, restorable, can_skip_conflicts: canSkip } = detail as {
      conflicts: unknown
      restorable?: unknown
      can_skip_conflicts?: unknown
    }
    const conflicts = conflictList(rawConflicts)
    const count = conflicts.length
    return {
      message: `Undo refused: ${count} ${count === 1 ? 'row' : 'rows'} changed since this was recorded. Nothing was undone.`,
      conflicts,
      restorable: typeof restorable === 'number' ? restorable : null,
      canSkipConflicts: canSkip === true && typeof restorable === 'number',
    }
  }
  return plainFailure(apiErrorDetail(payload) ?? 'The record changed while undoing. Reload and try again.')
}

function conflictList(value: unknown): MergeConflict[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item: unknown) => {
    if (typeof item !== 'object' || item === null) return []
    const { id, reason } = item as { id?: unknown; reason?: unknown }
    return typeof id === 'string' && typeof reason === 'string' ? [{ id, reason }] : []
  })
}
