import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import '@testing-library/jest-dom/vitest'

import { PendingPinsPage } from './pending-pins-page.tsx'
import type { AdminMemorySummary } from '../lib/api/types.ts'
import { ApiError } from '../lib/api/client.ts'

vi.mock('../lib/api/admin.ts', () => ({
  adminApi: {
    listMemories: vi.fn(),
    getHealth: vi.fn(),
    listScopes: vi.fn(),
    listProjects: vi.fn(() => Promise.resolve([])),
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

const listMemoriesMock = vi.mocked(adminApi.listMemories)
const setPinnedMock = vi.mocked(adminApi.setPinned)

function pendingMemory(id: string, content: string): AdminMemorySummary {
  return {
    memory_id: id,
    scope: 'user',
    scope_id: 'alice',
    content,
    metadata: { type: 'decision', pinned: 'pending' },
    popularity: { total_visits: 0, visit_ratio: 0 },
  }
}

function renderPage() {
  return render(
    <MemoryRouter>
      <PendingPinsPage />
    </MemoryRouter>,
  )
}

describe('PendingPinsPage', () => {
  beforeEach(() => {
    listMemoriesMock.mockReset()
    setPinnedMock.mockReset()
    sessionStorage.clear()
    localStorage.clear()
    sessionStorage.setItem('hippocampus.adminToken', 'stored')
  })

  afterEach(() => {
    vi.restoreAllMocks()
    sessionStorage.clear()
    localStorage.clear()
  })

  it('queries only pending memories and shows the count', async () => {
    listMemoriesMock.mockResolvedValue({
      items: [pendingMemory('p1', 'First pending.'), pendingMemory('p2', 'Second pending.')],
      page: 1,
      page_size: 100,
      total_items: 2,
      total_pages: 1,
    })

    renderPage()

    expect(await screen.findByText('First pending.')).toBeInTheDocument()
    expect(screen.getByText('Second pending.')).toBeInTheDocument()
    expect(screen.getByText('2 pending')).toBeInTheDocument()
    expect(listMemoriesMock.mock.calls[0]?.[0]).toMatchObject({ pinned: 'pending' })
  })

  it('approves a pending memory and reloads the queue', async () => {
    listMemoriesMock
      .mockResolvedValueOnce({
        items: [pendingMemory('p1', 'Approve me.')],
        page: 1,
        page_size: 100,
        total_items: 1,
        total_pages: 1,
      })
      .mockResolvedValueOnce({ items: [], page: 1, page_size: 100, total_items: 0, total_pages: 1 })
    setPinnedMock.mockResolvedValue({ ...pendingMemory('p1', 'Approve me.'), metadata: { pinned: true } })

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }))

    await waitFor(() => {
      expect(setPinnedMock).toHaveBeenCalledWith('p1', 'approve')
    })
    expect(await screen.findByText('No pending pins')).toBeInTheDocument()
    expect(listMemoriesMock).toHaveBeenCalledTimes(2)
  })

  it('rejects a pending memory and reloads the queue', async () => {
    listMemoriesMock
      .mockResolvedValueOnce({
        items: [pendingMemory('p9', 'Reject me.')],
        page: 1,
        page_size: 100,
        total_items: 1,
        total_pages: 1,
      })
      .mockResolvedValueOnce({ items: [], page: 1, page_size: 100, total_items: 0, total_pages: 1 })
    setPinnedMock.mockResolvedValue({ ...pendingMemory('p9', 'Reject me.'), metadata: { pinned: null } })

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }))

    await waitFor(() => {
      expect(setPinnedMock).toHaveBeenCalledWith('p9', 'reject')
    })
    expect(await screen.findByText('No pending pins')).toBeInTheDocument()
  })

  it('shows the error and keeps the memory listed when an action fails', async () => {
    listMemoriesMock.mockResolvedValue({
      items: [pendingMemory('p1', 'Still pending.')],
      page: 1,
      page_size: 100,
      total_items: 1,
      total_pages: 1,
    })
    setPinnedMock.mockRejectedValue(new Error('backend exploded'))

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }))

    expect(await screen.findByText('backend exploded')).toBeInTheDocument()
    expect(screen.getByText('Still pending.')).toBeInTheDocument()
    expect(listMemoriesMock).toHaveBeenCalledTimes(1)
  })

  it('asks for the token on the first pin decision when none is stored, and saves it to sessionStorage only', async () => {
    sessionStorage.clear()
    listMemoriesMock.mockResolvedValue({
      items: [pendingMemory('p1', 'Needs a token.')],
      page: 1,
      page_size: 100,
      total_items: 1,
      total_pages: 1,
    })

    renderPage()
    expect(screen.queryByLabelText('Admin token')).not.toBeInTheDocument()

    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }))
    expect(setPinnedMock).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText('Admin token'), { target: { value: '  s3cret  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save token' }))

    expect(sessionStorage.getItem('hippocampus.adminToken')).toBe('s3cret')
    expect(localStorage.length).toBe(0)
    expect(screen.getByText('Admin token set for this session.')).toBeInTheDocument()
  })

  it('clears a stored token, and the next pin decision asks for it again', async () => {
    sessionStorage.setItem('hippocampus.adminToken', 'kept-for-now')
    listMemoriesMock.mockResolvedValue({
      items: [pendingMemory('p1', 'Clear me.')],
      page: 1,
      page_size: 100,
      total_items: 1,
      total_pages: 1,
    })

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Clear token' }))

    expect(sessionStorage.getItem('hippocampus.adminToken')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(await screen.findByLabelText('Admin token')).toBeInTheDocument()
    expect(setPinnedMock).not.toHaveBeenCalled()
  })

  it('on 401 shows the rejected-token message, drops the token, and prompts again', async () => {
    sessionStorage.setItem('hippocampus.adminToken', 'wrong')
    listMemoriesMock.mockResolvedValue({
      items: [pendingMemory('p1', 'Wrong token.')],
      page: 1,
      page_size: 100,
      total_items: 1,
      total_pages: 1,
    })
    setPinnedMock.mockRejectedValue(new ApiError('Request failed for /admin/memories/p1/pin', 401, null))

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }))

    expect(await screen.findByText(/Admin token rejected/)).toBeInTheDocument()
    expect(sessionStorage.getItem('hippocampus.adminToken')).toBeNull()
    expect(screen.getByLabelText('Admin token')).toBeInTheDocument()
  })

  it('shows the not-configured message on 503 and keeps the token', async () => {
    sessionStorage.setItem('hippocampus.adminToken', 'fine')
    listMemoriesMock.mockResolvedValue({
      items: [pendingMemory('p1', 'Server has no token.')],
      page: 1,
      page_size: 100,
      total_items: 1,
      total_pages: 1,
    })
    setPinnedMock.mockRejectedValue(new ApiError('Request failed', 503, null))

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }))

    expect(await screen.findByText('pin approval disabled: set MEM0_ADMIN_TOKEN')).toBeInTheDocument()
    expect(sessionStorage.getItem('hippocampus.adminToken')).toBe('fine')
  })
})
