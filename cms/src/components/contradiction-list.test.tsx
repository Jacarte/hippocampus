import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import '@testing-library/jest-dom/vitest'

import { ContradictionList } from './contradiction-list.tsx'
import { adminApi } from '../lib/api/admin.ts'
import type { ContradictionPage } from '../lib/api/types.ts'

vi.mock('../lib/api/admin.ts', () => ({
  adminApi: {
    listContradictions: vi.fn(),
    startReworkRun: vi.fn(),
  },
}))

const TOKEN_KEY = 'hippocampus.adminToken'

function page(overrides: Partial<ContradictionPage> = {}): ContradictionPage {
  return {
    project: { hash: 'abcdef012345', name: 'hippocampus' },
    min_similarity: 0.8,
    scanned: 4,
    truncated: false,
    pair_total: 1,
    flagged_total: 1,
    items: [
      {
        similarity: 0.91,
        heuristic: 'numeric_or_negation_diff',
        pinned: true,
        left: { memory_id: 'mem-old', content: 'Postgres runs on port 15442', created_at: '2026-01-01T00:00:00Z', pinned: true },
        right: { memory_id: 'mem-new', content: 'Postgres runs on port 5432', created_at: '2026-02-01T00:00:00Z', pinned: null },
      },
    ],
    ...overrides,
  }
}

function renderList() {
  return render(
    <MemoryRouter initialEntries={['/contradictions']}>
      <Routes>
        <Route path="/contradictions" element={<ContradictionList project="abcdef012345" />} />
        <Route path="/rework/:runId" element={<p>Run page</p>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('ContradictionList', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.sessionStorage.clear()
    window.localStorage.clear()
  })

  it('shows the empty state when the project has no pairs', async () => {
    vi.mocked(adminApi.listContradictions).mockResolvedValue(page({ items: [], pair_total: 0, flagged_total: 0 }))
    renderList()
    expect(await screen.findByText(/No possible contradictions in this project/)).toBeInTheDocument()
  })

  it('lists both memories of a pair side by side with similarity, flag and pin', async () => {
    vi.mocked(adminApi.listContradictions).mockResolvedValue(page())
    renderList()

    expect(await screen.findByText('Postgres runs on port 15442')).toBeInTheDocument()
    expect(screen.getByText('Postgres runs on port 5432')).toBeInTheDocument()
    expect(screen.getByText('91% similar')).toBeInTheDocument()
    expect(screen.getByText('Numbers or negation differ')).toBeInTheDocument()
    expect(screen.getByText('Includes a pinned memory')).toBeInTheDocument()
    expect(adminApi.listContradictions).toHaveBeenCalledWith('abcdef012345')
  })

  it('starts a Rework run over the two ids only after a token is stored, then opens it', async () => {
    window.sessionStorage.setItem(TOKEN_KEY, 'token-1')
    vi.mocked(adminApi.listContradictions).mockResolvedValue(page())
    vi.mocked(adminApi.startReworkRun).mockResolvedValue({ run_id: 'run-9' })
    renderList()

    fireEvent.click(await screen.findByRole('button', { name: 'Review in Rework' }))

    await waitFor(() => expect(screen.getByText('Run page')).toBeInTheDocument())
    expect(adminApi.startReworkRun).toHaveBeenCalledWith({ memory_ids: ['mem-old', 'mem-new'] })
  })

  it('does not start a run when no token is stored; the prompt opens instead', async () => {
    vi.mocked(adminApi.listContradictions).mockResolvedValue(page())
    renderList()

    fireEvent.click(await screen.findByRole('button', { name: 'Review in Rework' }))

    expect(adminApi.startReworkRun).not.toHaveBeenCalled()
  })
})
