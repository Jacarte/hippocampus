import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import '@testing-library/jest-dom/vitest'

import { MemoryDetailPage } from './memory-detail-page.tsx'
import type { AdminMemoryDetail } from '../lib/api/types.ts'
import { ApiError } from '../lib/api/client.ts'

vi.mock('../lib/api/admin.ts', () => ({
  adminApi: {
    listMemories: vi.fn(),
    getHealth: vi.fn(),
    listScopes: vi.fn(),
    getMemoryDetail: vi.fn(),
    createMemory: vi.fn(),
    updateMemory: vi.fn(),
    copyMemory: vi.fn(),
    setPinned: vi.fn(),
    recordVisit: vi.fn(),
    deleteMemory: vi.fn(),
    deleteEmptyMemories: vi.fn(),
  },
}))

import { adminApi } from '../lib/api/admin.ts'

const getDetailMock = vi.mocked(adminApi.getMemoryDetail)
const setPinnedMock = vi.mocked(adminApi.setPinned)
const updateMemoryMock = vi.mocked(adminApi.updateMemory)

function detail(metadata: Record<string, unknown> | null): AdminMemoryDetail {
  return {
    memory_id: 'mem-42',
    scope: 'user',
    scope_id: 'alice',
    content: 'Use pnpm for new projects.',
    metadata,
    popularity: { total_visits: 3, visit_ratio: 0.1 },
    freshness: {
      last_visited_at: null,
      never_visited: true,
      created_at: '2024-03-15T10:00:00Z',
      decay_half_life_days: 30,
      ttl_expires_at: null,
    },
  }
}

function renderDetail() {
  return render(
    <MemoryRouter initialEntries={['/memories/mem-42']}>
      <Routes>
        <Route path="/memories/:memoryId" element={<MemoryDetailPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('MemoryDetailPage pin controls', () => {
  beforeEach(() => {
    getDetailMock.mockReset()
    setPinnedMock.mockReset()
    updateMemoryMock.mockReset()
    sessionStorage.clear()
    localStorage.clear()
    vi.mocked(adminApi.recordVisit).mockResolvedValue({
      memory_id: 'mem-42',
      total_visits: 4,
      last_visited_at: null,
      reason: 'detail_open',
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    sessionStorage.clear()
    localStorage.clear()
  })

  it('offers Approve and Reject for a pending pin and sends the decision', async () => {
    getDetailMock.mockResolvedValue(detail({ type: 'decision', pinned: 'pending' }))
    setPinnedMock.mockResolvedValue(detail({ type: 'decision', pinned: true }))

    renderDetail()
    expect(await screen.findByText('Pending approval')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => {
      expect(setPinnedMock).toHaveBeenCalledWith('mem-42', 'approve')
    })
    expect(await screen.findByText('Pinned')).toBeInTheDocument()
  })

  it('offers Unpin for an approved pin', async () => {
    getDetailMock.mockResolvedValue(detail({ type: 'decision', pinned: true }))
    setPinnedMock.mockResolvedValue(detail({ type: 'decision' }))

    renderDetail()
    fireEvent.click(await screen.findByRole('button', { name: 'Unpin' }))

    await waitFor(() => {
      expect(setPinnedMock).toHaveBeenCalledWith('mem-42', 'unpin')
    })
    expect(await screen.findByText('Not pinned')).toBeInTheDocument()
  })

  it('offers Pin (approve) for a memory that is not pinned', async () => {
    getDetailMock.mockResolvedValue(detail({ type: 'decision' }))
    setPinnedMock.mockResolvedValue(detail({ type: 'decision', pinned: true }))

    renderDetail()
    fireEvent.click(await screen.findByRole('button', { name: 'Pin' }))

    await waitFor(() => {
      expect(setPinnedMock).toHaveBeenCalledWith('mem-42', 'approve')
    })
  })

  it('keeps the existing pinned value when the metadata editor saves', async () => {
    getDetailMock.mockResolvedValue(detail({ type: 'decision', pinned: 'pending' }))
    updateMemoryMock.mockResolvedValue(detail({ type: 'decision', pinned: 'pending' }))

    renderDetail()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))

    // The editor lists only editable fields; `pinned` has no input of its own.
    expect(screen.queryByDisplayValue('pending')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(updateMemoryMock).toHaveBeenCalledTimes(1)
    })
    const payload = updateMemoryMock.mock.calls[0]?.[1]
    expect(payload?.metadata).toMatchObject({ type: 'decision', pinned: 'pending' })
  })

  it('never sends pinned: true from the editor for a memory that is not pinned', async () => {
    getDetailMock.mockResolvedValue(detail({ type: 'decision' }))
    updateMemoryMock.mockResolvedValue(detail({ type: 'decision' }))

    renderDetail()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(updateMemoryMock).toHaveBeenCalledTimes(1)
    })
    const metadata = updateMemoryMock.mock.calls[0]?.[1].metadata
    expect(metadata).not.toHaveProperty('pinned')
  })

  it('prompts for the admin token on 401 and does not keep the rejected token', async () => {
    getDetailMock.mockResolvedValue(detail({ type: 'decision', pinned: 'pending' }))
    sessionStorage.setItem('hippocampus.adminToken', 'wrong')
    setPinnedMock.mockRejectedValue(new ApiError('Request failed', 401, null))

    renderDetail()
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }))

    expect(await screen.findByText(/Admin token rejected/)).toBeInTheDocument()
    expect(sessionStorage.getItem('hippocampus.adminToken')).toBeNull()
    expect(screen.getByLabelText('Admin token')).toBeInTheDocument()
  })

  it('shows the not-configured message on 503', async () => {
    getDetailMock.mockResolvedValue(detail({ type: 'decision' }))
    sessionStorage.setItem('hippocampus.adminToken', 'fine')
    setPinnedMock.mockRejectedValue(new ApiError('Request failed', 503, null))

    renderDetail()
    fireEvent.click(await screen.findByRole('button', { name: 'Pin' }))

    expect(await screen.findByText('pin approval disabled: set MEM0_ADMIN_TOKEN')).toBeInTheDocument()
  })
})
