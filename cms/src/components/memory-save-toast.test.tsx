import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter, Route, Routes, useParams } from 'react-router-dom'
import { AppShell } from './app-shell.tsx'
import { AddMemoryPanel } from './add-memory-panel.tsx'
import { MemoryDetailPage } from '../routes/memory-detail-page.tsx'
import type { AdminMemoryDetail, CreateAdminMemoryResponse } from '../lib/api/types.ts'

vi.mock('./who-am-i.tsx', () => ({ WhoAmI: () => null }))
vi.mock('../lib/api/admin.ts', () => ({
  adminApi: {
    getEntityCoverage: vi.fn(() => Promise.resolve({ memories_total: 0, memories_with_entities: 0 })),
    getMemoryEntities: vi.fn(() => Promise.resolve({ memory_id: '', entities: [] })),
    getHealth: vi.fn(() => Promise.resolve({})),
    listProjects: vi.fn(() => Promise.resolve([])),
    createMemory: vi.fn(),
    updateMemory: vi.fn(),
    getMemoryDetail: vi.fn(),
    recordVisit: vi.fn(() => Promise.resolve({})),
  },
}))
import { adminApi } from '../lib/api/admin.ts'

const created: CreateAdminMemoryResponse = {
  memory_id: 'created-123', scope: 'user', scope_id: 'alice',
  messages: [{ role: 'user', content: 'A new memory' }], metadata: {}, impersonated_by: 'admin',
}
const saved: AdminMemoryDetail = {
  memory_id: 'saved-456', scope: 'user', scope_id: 'alice', content: 'Updated memory', metadata: {},
}

function Destination() {
  return <h1>Detail {useParams().memoryId}</h1>
}

function renderShell(edit = false) {
  return render(
    <MemoryRouter initialEntries={[edit ? '/edit/original-id' : '/add']}>
      <Routes>
        <Route element={<AppShell />}>
          <Route path="add" element={<AddMemoryPanel scope="user" scopeId="alice" />} />
          <Route path="edit/:memoryId" element={<MemoryDetailPage />} />
          <Route path="library/:memoryId" element={<Destination />} />
          <Route path="library" element={<h1>Library destination</h1>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  )
}

async function createMemory() {
  fireEvent.change(screen.getByLabelText('Text'), { target: { value: 'A new memory' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add memory' })) })
}

function savedLink() {
  return within(screen.getByRole('status')).getByRole('link', { name: 'View memory' })
}

describe('Memory save toast in the persistent shell', () => {
  beforeEach(() => {
    vi.mocked(adminApi.createMemory).mockReset().mockResolvedValue(created)
    vi.mocked(adminApi.updateMemory).mockReset().mockResolvedValue(saved)
    vi.mocked(adminApi.getMemoryDetail).mockResolvedValue({ ...saved, memory_id: 'original-id' })
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('links to the created response id and survives link navigation for exactly 5000ms', async () => {
    vi.useFakeTimers()
    renderShell()
    await createMemory()
    expect(screen.getByRole('status')).toHaveTextContent('Memory saved.')
    expect(savedLink()).toHaveAttribute('href', '/library/created-123')
    fireEvent.click(savedLink())
    expect(screen.getByRole('heading', { name: 'Detail created-123' })).toBeInTheDocument()
    act(() => vi.advanceTimersByTime(4999))
    expect(savedLink()).toBeInTheDocument()
    act(() => vi.advanceTimersByTime(1))
    expect(screen.queryByRole('link', { name: 'View memory' })).not.toBeInTheDocument()
  })

  it('restarts the timer even when a repeated save returns the same id', async () => {
    vi.useFakeTimers()
    renderShell()
    await createMemory()
    act(() => vi.advanceTimersByTime(4000))
    await createMemory()
    act(() => vi.advanceTimersByTime(4999))
    expect(savedLink()).toBeInTheDocument()
    act(() => vi.advanceTimersByTime(1))
    expect(screen.queryByRole('link', { name: 'View memory' })).not.toBeInTheDocument()
  })

  it('supports dismissing the toast and cleans up its timeout on unmount', async () => {
    vi.useFakeTimers()
    const view = renderShell()
    await createMemory()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }))
    expect(screen.queryByRole('link', { name: 'View memory' })).not.toBeInTheDocument()
    expect(vi.getTimerCount()).toBe(0)
    await createMemory()
    view.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not announce success before create resolves', async () => {
    let resolve!: (value: CreateAdminMemoryResponse) => void
    vi.mocked(adminApi.createMemory).mockReturnValue(new Promise((done) => { resolve = done }))
    renderShell()
    await createMemory()
    expect(screen.queryByRole('link', { name: 'View memory' })).not.toBeInTheDocument()
    await act(async () => resolve(created))
    expect(savedLink()).toHaveAttribute('href', '/library/created-123')
  })

  it('keeps create errors without a success toast', async () => {
    vi.mocked(adminApi.createMemory).mockRejectedValue(new Error('offline'))
    renderShell()
    await createMemory()
    expect(screen.getByRole('alert')).toHaveTextContent('Failed to create memory.')
    expect(screen.queryByRole('link', { name: 'View memory' })).not.toBeInTheDocument()
  })

  it('links an editor save to the saved response id, persisting across unrelated navigation', async () => {
    renderShell(true)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
    expect(adminApi.updateMemory).toHaveBeenCalledWith('original-id', expect.any(Object))
    expect(savedLink()).toHaveAttribute('href', '/library/saved-456')
    fireEvent.click(screen.getByRole('link', { name: 'Back to library' }))
    expect(screen.getByRole('heading', { name: 'Library destination' })).toBeInTheDocument()
    fireEvent.click(savedLink())
    expect(screen.getByRole('heading', { name: 'Detail saved-456' })).toBeInTheDocument()
  })

  it('keeps editor errors without a success toast', async () => {
    vi.mocked(adminApi.updateMemory).mockRejectedValue(new Error('save conflict'))
    renderShell(true)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
    expect(screen.getByRole('alert')).toHaveTextContent('save conflict')
    expect(screen.getByRole('form', { name: 'Edit memory' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'View memory' })).not.toBeInTheDocument()
  })
})
