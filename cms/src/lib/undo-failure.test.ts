import { describe, it, expect } from 'vitest'
import { describeUndoFailure } from './undo-failure.ts'
import { ApiError } from './api/client.ts'

describe('describeUndoFailure', () => {
  it('tells a rejected token apart from a server with no token configured', () => {
    expect(describeUndoFailure(new ApiError('Request failed', 401, { detail: 'invalid admin token' }))).toEqual({
      message: 'Admin token rejected. Enter the correct admin token to undo.',
      conflicts: [],
      restorable: null,
      canSkipConflicts: false,
    })
    expect(describeUndoFailure(new ApiError('Request failed', 503, { detail: 'pin approval disabled: set MEM0_ADMIN_TOKEN' }))).toEqual({
      message: 'pin approval disabled: set MEM0_ADMIN_TOKEN',
      conflicts: [],
      restorable: null,
      canSkipConflicts: false,
    })
    expect(describeUndoFailure(new ApiError('Request failed', 503, null)).message).toBe(
      'Admin actions are disabled: set MEM0_ADMIN_TOKEN on the server.',
    )
  })

  it('says the record is gone on a 404', () => {
    expect(describeUndoFailure(new ApiError('Request failed', 404, { detail: 'no merge manifest' })).message).toBe(
      'This record no longer exists on the server. Reload the history.',
    )
  })

  it('says the record was already undone on a 409 with a string detail', () => {
    expect(describeUndoFailure(new ApiError('Request failed', 409, { detail: 'merge manifest is already undone' }))).toEqual({
      message: 'This record was already undone.',
      conflicts: [],
      restorable: null,
      canSkipConflicts: false,
    })
  })

  it('lists every conflict on a 409 undo_conflict and says nothing was undone', () => {
    const err = new ApiError('Request failed', 409, {
      detail: {
        code: 'undo_conflict',
        message: '2 row(s) changed since this operation',
        conflicts: [
          { id: 'a1b2c3d4-0000-4000-8000-000000000001', reason: 'changed_since_operation' },
          { id: 'a1b2c3d4-0000-4000-8000-000000000002', reason: 'missing' },
        ],
        retryable: false,
      },
    })

    const failure = describeUndoFailure(err)

    expect(failure.message).toBe('Undo refused: 2 rows changed since this was recorded. Nothing was undone.')
    expect(failure.conflicts).toEqual([
      { id: 'a1b2c3d4-0000-4000-8000-000000000001', reason: 'changed_since_operation' },
      { id: 'a1b2c3d4-0000-4000-8000-000000000002', reason: 'missing' },
    ])
  })

  it('keeps the restorable count and offers the partial undo only when the server says so', () => {
    const detail = {
      code: 'undo_conflict',
      conflicts: [{ id: 'x', reason: 'missing' }],
      restorable: 4,
      can_skip_conflicts: true,
    }

    expect(describeUndoFailure(new ApiError('Request failed', 409, { detail }))).toEqual({
      message: 'Undo refused: 1 row changed since this was recorded. Nothing was undone.',
      conflicts: [{ id: 'x', reason: 'missing' }],
      restorable: 4,
      canSkipConflicts: true,
    })
    expect(describeUndoFailure(new ApiError('Request failed', 409, { detail: { ...detail, can_skip_conflicts: false } })).canSkipConflicts).toBe(
      false,
    )
    expect(describeUndoFailure(new ApiError('Request failed', 409, { detail: { ...detail, restorable: undefined } })).canSkipConflicts).toBe(
      false,
    )
  })

  it('drops conflict entries that are not id and reason strings', () => {
    const err = new ApiError('Request failed', 409, {
      detail: { code: 'undo_conflict', conflicts: [{ id: 'x', reason: 'missing' }, { id: 3 }, null] },
    })

    expect(describeUndoFailure(err).conflicts).toEqual([{ id: 'x', reason: 'missing' }])
    expect(describeUndoFailure(err).message).toBe('Undo refused: 1 row changed since this was recorded. Nothing was undone.')
  })

  it('uses a fallback for anything that is not an API error', () => {
    expect(describeUndoFailure(new Error('network down'))).toEqual({
      message: 'Could not undo. Try again.',
      conflicts: [],
      restorable: null,
      canSkipConflicts: false,
    })
  })
})
