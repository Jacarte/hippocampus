import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes } from 'react-router-dom'

import { ReworkPage } from './rework-page.tsx'
import { RUN_POLL_MS } from '../lib/rework.ts'
import type { ReworkRun, ReworkRunPage } from '../lib/api/types.ts'

vi.mock('../lib/api/admin.ts', () => ({
  adminApi: {
    listReworkRuns: vi.fn(),
  },
}))

import { adminApi } from '../lib/api/admin.ts'

const PROJECT_RUN: ReworkRun = {
  id: 'run-project-1',
  state: 'done',
  scope: { kind: 'project', project: { hash: 'hash-hippo', name: 'hippocampus' }, memory_count: 40 },
  created_at: new Date().toISOString(),
  finished_at: new Date().toISOString(),
  groups_total: 4,
  groups_done: 4,
  calls: 4,
  call_cap: 100,
  proposals: { pending: 38, applied: 12, rejected: 3, deleted: 0, error: 0, undone: 0 },
  bulk: null,
}

const SELECTION_RUN: ReworkRun = {
  id: 'run-selection-2',
  state: 'running',
  scope: { kind: 'selection', project: null, memory_count: 12 },
  created_at: new Date().toISOString(),
  finished_at: null,
  groups_total: 10,
  groups_done: 4,
  calls: 4,
  call_cap: 100,
  proposals: { pending: 1, applied: 0, rejected: 0, deleted: 0, error: 0, undone: 0 },
  bulk: { action: 'apply', state: 'running', total: 5, done: 2, failed: 1, failed_reasons: {}, pins_demoted: 0 },
}

function pageOf(items: ReworkRun[]): ReworkRunPage {
  return { items, total_items: items.length, page: 1, page_size: 20 }
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/rework']}>
      <Routes>
        <Route path="/rework" element={<ReworkPage />} />
        <Route path="/rework/:runId" element={<p>run page</p>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('ReworkPage runs list', () => {
  beforeEach(() => {
    vi.mocked(adminApi.listReworkRuns).mockResolvedValue(pageOf([PROJECT_RUN]))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it('shows one row per run with its name, state, counts and a link to its page', async () => {
    vi.mocked(adminApi.listReworkRuns).mockResolvedValue(pageOf([PROJECT_RUN, SELECTION_RUN]))
    renderPage()

    const projectRow = (await screen.findByRole('link', { name: 'hippocampus' })).closest('li') as HTMLElement
    expect(projectRow).toHaveTextContent('Done')
    expect(projectRow).toHaveTextContent('38 pending · 12 applied · 3 rejected')
    expect(within(projectRow).getByRole('img')).toHaveAttribute('aria-label', '38 pending · 12 applied · 3 rejected')
    expect(screen.getByRole('link', { name: 'hippocampus' })).toHaveAttribute('href', '/rework/run-project-1')

    const selectionRow = screen.getByRole('link', { name: 'selection of 12' }).closest('li') as HTMLElement
    expect(selectionRow).toHaveTextContent('Running')
    expect(selectionRow).toHaveTextContent('Groups 4 of 10')
    expect(selectionRow).toHaveTextContent('Applying 2 of 5 · 1 failed')
    expect(screen.getByRole('link', { name: 'selection of 12' })).toHaveAttribute('href', '/rework/run-selection-2')
    expect(screen.getByText('Showing 1–2 of 2')).toBeInTheDocument()
  })

  it('explains how to start a run when there are none', async () => {
    vi.mocked(adminApi.listReworkRuns).mockResolvedValue(pageOf([]))
    renderPage()

    expect(await screen.findByText(/No rework runs yet/)).toHaveTextContent('Rework')
    expect(screen.queryByRole('list', { name: 'Rework runs' })).not.toBeInTheDocument()
  })

  it('reads the list again while a run is live, then stops once every run is finished', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.mocked(adminApi.listReworkRuns).mockResolvedValueOnce(pageOf([SELECTION_RUN])).mockResolvedValueOnce(pageOf([PROJECT_RUN]))
    renderPage()

    expect(await screen.findByText('Running')).toBeInTheDocument()
    expect(adminApi.listReworkRuns).toHaveBeenCalledTimes(1)

    await act(async () => {
      vi.advanceTimersByTime(RUN_POLL_MS)
    })
    expect(await screen.findByText('Done')).toBeInTheDocument()
    expect(adminApi.listReworkRuns).toHaveBeenCalledTimes(2)

    await act(async () => {
      vi.advanceTimersByTime(RUN_POLL_MS * 3)
    })
    expect(adminApi.listReworkRuns).toHaveBeenCalledTimes(2)
  })

  it('shows the load error with a retry', async () => {
    vi.mocked(adminApi.listReworkRuns).mockRejectedValueOnce(new Error('server unreachable'))
    renderPage()

    expect(await screen.findByText('Could not load rework runs: server unreachable')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })
})
