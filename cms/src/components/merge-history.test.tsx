import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'

import { MergeHistory } from './merge-history.tsx'
import type { MergeManifest } from '../lib/api/types.ts'
import { ApiError } from '../lib/api/client.ts'

vi.mock('../lib/api/admin.ts', () => ({
  adminApi: {
    listMerges: vi.fn(),
    undoMerge: vi.fn(),
  },
}))

import { adminApi } from '../lib/api/admin.ts'

const TOKEN_KEY = 'hippocampus.adminToken'
const MANIFEST_ID = '6f1c2b3a-0000-4000-8000-0000000000aa'

const MERGE: MergeManifest = {
  id: MANIFEST_ID,
  kind: 'merge',
  created_at: '2026-12-10T10:00:00Z',
  source: { hash: 'h-old', name: 'old-name' },
  target: { hash: 'h-hippo', name: 'hippocampus' },
  moved: 5,
  deleted: 1,
  state: 'active',
}

const CONFLICTS = [
  { id: 'a1b2c3d4-0000-4000-8000-000000000001', reason: 'changed_since_operation' },
  { id: 'a1b2c3d4-0000-4000-8000-000000000002', reason: 'missing' },
]

/** The 409 the server sends for a refused undo that can be retried with `skip_conflicts`. */
function refusedUndo(canSkip: boolean): ApiError {
  return new ApiError('Request failed', 409, {
    detail: {
      code: 'undo_conflict',
      message: '2 row(s) changed since this operation',
      conflicts: CONFLICTS,
      restorable: 4,
      can_skip_conflicts: canSkip,
      retryable: false,
    },
  })
}

function renderHistory() {
  return render(<MergeHistory refreshKey={0} onUndone={vi.fn()} />)
}

describe('MergeHistory undo', () => {
  beforeEach(() => {
    vi.mocked(adminApi.listMerges).mockResolvedValue([MERGE])
  })

  afterEach(() => {
    sessionStorage.clear()
    vi.clearAllMocks()
  })

  it('sends the all-or-nothing undo after confirm and shows the counts', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    vi.mocked(adminApi.undoMerge).mockResolvedValue({ restored: 5, reinserted: 1, conflicts: [] })
    renderHistory()

    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Undo' }))

    await waitFor(() => expect(adminApi.undoMerge).toHaveBeenCalledWith(MANIFEST_ID, false))
    expect(await screen.findByText('Undone: restored 5, reinserted 1.')).toBeInTheDocument()
  })

  it('asks for the token before any undo and sends nothing when none is stored', async () => {
    renderHistory()

    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))

    expect(screen.getByLabelText('Admin token')).toBeInTheDocument()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(adminApi.undoMerge).not.toHaveBeenCalled()
  })

  it('keeps the conflict list on a refused undo and offers the partial undo with both counts', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    vi.mocked(adminApi.undoMerge).mockRejectedValue(refusedUndo(true))
    renderHistory()

    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Undo' }))

    expect(await screen.findByText('Undo refused: 2 rows changed since this was recorded. Nothing was undone.')).toBeInTheDocument()
    expect(screen.getByRole('list', { name: 'Undo conflicts' })).toHaveTextContent('changed_since_operation')
    expect(screen.getByRole('button', { name: 'Undo the other 4 rows (skip the 2 that changed)' })).toBeInTheDocument()
  })

  it('confirms the partial undo, sends skip_conflicts and reports the skipped rows', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    vi.mocked(adminApi.undoMerge).mockRejectedValueOnce(refusedUndo(true)).mockResolvedValueOnce({
      restored: 4,
      reinserted: 0,
      conflicts: CONFLICTS,
      skipped: 2,
    })
    renderHistory()

    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Undo' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Undo the other 4 rows (skip the 2 that changed)' }))

    const dialog = screen.getByRole('alertdialog')
    expect(within(dialog).getByText('Undo the other 4 rows?')).toBeInTheDocument()
    expect(within(dialog).getByText(/2 rows that changed since this was recorded stay as they are/)).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Undo 4 rows' }))

    await waitFor(() => expect(adminApi.undoMerge).toHaveBeenLastCalledWith(MANIFEST_ID, true))
    expect(await screen.findByText('Undone: restored 4, reinserted 0, skipped 2 that changed.')).toBeInTheDocument()
  })

  it('does not offer the partial undo when the server does not allow it', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    vi.mocked(adminApi.undoMerge).mockRejectedValue(refusedUndo(false))
    renderHistory()

    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Undo' }))

    expect(await screen.findByRole('list', { name: 'Undo conflicts' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Undo the other/ })).not.toBeInTheDocument()
  })

  it('asks for the token again when the partial undo is rejected', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    vi.mocked(adminApi.undoMerge)
      .mockRejectedValueOnce(refusedUndo(true))
      .mockRejectedValueOnce(new ApiError('Request failed', 401, { detail: 'invalid admin token' }))
    renderHistory()

    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Undo' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Undo the other 4 rows (skip the 2 that changed)' }))
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Undo 4 rows' }))

    expect(await screen.findByLabelText('Admin token')).toBeInTheDocument()
    expect(sessionStorage.getItem(TOKEN_KEY)).toBeNull()
  })
})

const PROJECT_DELETE: MergeManifest = {
  id: 'mf-del',
  kind: 'delete',
  created_at: '2026-12-10T11:00:00Z',
  source: { hash: 'a3f9c1d2e4b5a6f7c8d9e0f1', name: 'hippocampus' },
  target: { hash: 'a3f9c1d2e4b5a6f7c8d9e0f1', name: 'hippocampus' },
  moved: 0,
  deleted: 3,
  state: 'active',
}

describe('MergeHistory project delete rows', () => {
  beforeEach(() => {
    vi.mocked(adminApi.listMerges).mockResolvedValue([PROJECT_DELETE])
  })

  afterEach(() => {
    sessionStorage.clear()
    vi.clearAllMocks()
  })

  it('lists a delete as the deleted project with its memory count', async () => {
    renderHistory()

    const history = await screen.findByRole('list', { name: 'Recorded merges' })
    expect(within(history).getByText('Delete')).toBeInTheDocument()
    expect(within(history).getByText('Deleted hippocampus')).toBeInTheDocument()
    expect(history).toHaveTextContent('3 memories deleted')
    expect(history).not.toHaveTextContent('→')
  })

  it('asks to restore the memories before it undoes a delete', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    vi.mocked(adminApi.undoMerge).mockResolvedValue({ restored: 0, reinserted: 3, conflicts: [] })
    renderHistory()

    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    const dialog = screen.getByRole('alertdialog')
    expect(within(dialog).getByRole('heading', { name: 'Restore 3 memories?' })).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restore' }))

    await waitFor(() => expect(adminApi.undoMerge).toHaveBeenCalledWith('mf-del', false))
    expect(await screen.findByText('Undone: restored 0, reinserted 3.')).toBeInTheDocument()
  })
})
