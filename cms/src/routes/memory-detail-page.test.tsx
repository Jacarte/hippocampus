import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import '@testing-library/jest-dom/vitest'

import { MemoryDetailPage } from './memory-detail-page.tsx'
import { MemorySaveToastProvider } from '../components/memory-save-toast.tsx'
import type { AdminMemoryDetail } from '../lib/api/types.ts'
import { ApiError } from '../lib/api/client.ts'
import type { ProjectRef } from '../lib/api/types.ts'

vi.mock('../lib/api/admin.ts', () => ({
  adminApi: {
    getEntityCoverage: vi.fn(() => Promise.resolve({ memories_total: 0, memories_with_entities: 0 })),
    getMemoryEntities: vi.fn(() => Promise.resolve({ memory_id: '', entities: [] })),
    listMemories: vi.fn(),
    getHealth: vi.fn(),
    listScopes: vi.fn(),
    listProjects: vi.fn(() => Promise.resolve([])),
    setProjectAlias: vi.fn(),
    clearProjectAlias: vi.fn(),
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
const deleteMemoryMock = vi.mocked(adminApi.deleteMemory)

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
    <MemoryRouter initialEntries={['/library/mem-42']}>
      <MemorySaveToastProvider>
        <Routes>
          <Route path="/library/:memoryId" element={<MemoryDetailPage />} />
          <Route path="/library" element={<p>Library list</p>} />
        </Routes>
      </MemorySaveToastProvider>
    </MemoryRouter>,
  )
}

describe('MemoryDetailPage editor form', () => {
  beforeEach(() => {
    getDetailMock.mockReset()
    updateMemoryMock.mockReset()
    deleteMemoryMock.mockReset()
    sessionStorage.clear()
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
  })

  it('labels every editor field and keeps Delete apart from Save and Cancel', async () => {
    getDetailMock.mockResolvedValue(detail({ type: 'decision', project_id: 'p1' }))
    renderDetail()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))

    const form = screen.getByRole('form', { name: 'Edit memory' })
    expect(within(form).getByLabelText('Content')).toBeInTheDocument()
    expect(within(form).getByLabelText('type')).toHaveValue('decision')
    expect(within(form).getByLabelText('project_id')).toHaveValue('p1')
    expect(within(form).getByRole('button', { name: 'Save' })).toHaveAttribute('type', 'submit')
    expect(within(form).getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
    expect(within(form).getByRole('button', { name: 'Delete memory' })).toBeInTheDocument()
  })

  it('shows a save failure inline with the editor still open', async () => {
    getDetailMock.mockResolvedValue(detail({ type: 'decision' }))
    updateMemoryMock.mockRejectedValue(new Error('conflict on save'))
    renderDetail()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('conflict on save')
    expect(screen.getByRole('form', { name: 'Edit memory' })).toBeInTheDocument()
  })

  it('deletes only after the confirm, then returns to the library', async () => {
    getDetailMock.mockResolvedValue(detail({ type: 'decision' }))
    deleteMemoryMock.mockResolvedValue(undefined)
    renderDetail()
    fireEvent.click(await screen.findByRole('button', { name: 'Delete memory' }))

    const dialog = await screen.findByRole('alertdialog', { name: 'Delete this memory?' })
    expect(deleteMemoryMock).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete memory' }))

    await waitFor(() => expect(deleteMemoryMock).toHaveBeenCalledWith('mem-42'))
    expect(await screen.findByText('Library list')).toBeInTheDocument()
  })
})

describe('MemoryDetailPage pin controls', () => {
  beforeEach(() => {
    getDetailMock.mockReset()
    setPinnedMock.mockReset()
    updateMemoryMock.mockReset()
    sessionStorage.clear()
    localStorage.clear()
    // Pin decisions need a stored token; without one the prompt opens and nothing is sent.
    sessionStorage.setItem('hippocampus.adminToken', 'stored')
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

  it('leaves pinned out of the save for a pending pin, and the server restores it', async () => {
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
    expect(payload?.metadata).toMatchObject({ type: 'decision' })
    expect(payload?.metadata).not.toHaveProperty('pinned')
  })

  it('leaves pinned out of the save for an approved pin too', async () => {
    getDetailMock.mockResolvedValue(detail({ type: 'decision', pinned: true }))
    updateMemoryMock.mockResolvedValue(detail({ type: 'decision', pinned: true }))

    renderDetail()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByLabelText('Content'), { target: { value: 'Use pnpm.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(updateMemoryMock).toHaveBeenCalledTimes(1)
    })
    expect(updateMemoryMock.mock.calls[0]?.[1].metadata).not.toHaveProperty('pinned')
  })

  it('keeps an explicit half-life of 3650 from Keep when the type is changed in the editor', async () => {
    getDetailMock.mockResolvedValue(detail({ type: 'decision', decay_half_life_days: 3650 }))
    updateMemoryMock.mockResolvedValue(detail({ type: 'procedure', decay_half_life_days: 3650 }))

    renderDetail()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByLabelText('type'), { target: { value: 'procedure' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(updateMemoryMock).toHaveBeenCalledTimes(1)
    })
    expect(updateMemoryMock.mock.calls[0]?.[1].metadata).toMatchObject({ type: 'procedure', decay_half_life_days: 3650 })
  })

  it('keeps an explicit half-life of 3650 when only the text is saved', async () => {
    getDetailMock.mockResolvedValue(detail({ type: 'decision', decay_half_life_days: 3650 }))
    updateMemoryMock.mockResolvedValue(detail({ type: 'decision', decay_half_life_days: 3650 }))

    renderDetail()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByLabelText('Content'), { target: { value: 'Use pnpm.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(updateMemoryMock).toHaveBeenCalledTimes(1)
    })
    expect(updateMemoryMock.mock.calls[0]?.[1].metadata).toMatchObject({ type: 'decision', decay_half_life_days: 3650 })
  })

  it('adds no half-life to an untyped memory saved without a type', async () => {
    getDetailMock.mockResolvedValue(detail({ project_id: 'p1' }))
    updateMemoryMock.mockResolvedValue(detail(null))

    renderDetail()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(updateMemoryMock).toHaveBeenCalledTimes(1))
    expect(updateMemoryMock.mock.calls[0]?.[1].metadata).toMatchObject({ project_id: 'p1' })
    expect(updateMemoryMock.mock.calls[0]?.[1].metadata).not.toHaveProperty('decay_half_life_days')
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

describe('MemoryDetailPage project names', () => {
  const HASH = 'a3f9c1d2e4b5a6f7c8d9e0f1'
  const setAliasMock = vi.mocked(adminApi.setProjectAlias)
  const clearAliasMock = vi.mocked(adminApi.clearProjectAlias)

  function withProject(project: ProjectRef | undefined, createdAt: string | null = '2024-03-15T10:00:00Z'): AdminMemoryDetail {
    const base = detail({ type: 'decision' })
    return {
      ...base,
      scope_id: `alice:project:${HASH}`,
      project,
      freshness: { ...base.freshness!, created_at: createdAt },
    }
  }

  beforeEach(() => {
    getDetailMock.mockReset()
    setAliasMock.mockReset()
    clearAliasMock.mockReset()
    sessionStorage.clear()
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
  })

  it('shows the project name in the header chip, with the hash only as its title, and no scope-id string', async () => {
    getDetailMock.mockResolvedValue(withProject({ hash: HASH, name: 'hippocampus', source: 'derived' }))
    renderDetail()

    const chip = await screen.findByText('hippocampus', { selector: '.project-tag' })
    expect(chip).toHaveAttribute('title', HASH)
    expect(screen.getByText('u:alice')).toBeInTheDocument()
    expect(screen.queryByText(/:project:/)).not.toBeInTheDocument()
  })

  it('renames the project inline and shows the new name in the open view', async () => {
    getDetailMock.mockResolvedValue(withProject({ hash: HASH, name: 'hippocampus', source: 'derived' }))
    setAliasMock.mockResolvedValue({ hash: HASH, name: 'Memory server', source: 'alias', count: 40, project_id: null })
    renderDetail()
    fireEvent.click(await screen.findByRole('button', { name: 'Rename' }))

    const form = screen.getByRole('form', { name: 'Rename project' })
    fireEvent.change(within(form).getByLabelText('Project name'), { target: { value: '  Memory server  ' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save name' }))

    await waitFor(() => expect(setAliasMock).toHaveBeenCalledWith(HASH, 'Memory server'))
    expect(await screen.findByText('Memory server', { selector: '.project-name' })).toBeInTheDocument()
    expect(screen.getByText('Memory server', { selector: '.project-tag' })).toHaveAttribute('title', HASH)
    expect(screen.queryByRole('form', { name: 'Rename project' })).not.toBeInTheDocument()
  })

  it('shows the server reason for a 422 rename and keeps the editor open', async () => {
    getDetailMock.mockResolvedValue(withProject({ hash: HASH, name: 'hippocampus', source: 'derived' }))
    setAliasMock.mockRejectedValue(new ApiError('Request failed', 422, { detail: [{ msg: 'name must be at most 80 characters' }] }))
    renderDetail()
    fireEvent.click(await screen.findByRole('button', { name: 'Rename' }))
    const form = screen.getByRole('form', { name: 'Rename project' })
    fireEvent.change(within(form).getByLabelText('Project name'), { target: { value: 'x'.repeat(90) } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save name' }))

    expect(await within(form).findByRole('alert')).toHaveTextContent('name must be at most 80 characters')
    expect(screen.getByRole('form', { name: 'Rename project' })).toBeInTheDocument()
  })

  it('shows the server reason for a 400 rename', async () => {
    getDetailMock.mockResolvedValue(withProject({ hash: HASH, name: 'hippocampus', source: 'derived' }))
    setAliasMock.mockRejectedValue(new ApiError('Request failed', 400, { detail: 'name is reserved' }))
    renderDetail()
    fireEvent.click(await screen.findByRole('button', { name: 'Rename' }))
    const form = screen.getByRole('form', { name: 'Rename project' })
    fireEvent.change(within(form).getByLabelText('Project name'), { target: { value: 'unknown' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save name' }))

    expect(await within(form).findByRole('alert')).toHaveTextContent('name is reserved')
  })

  it('offers Reset alias only for an alias, and reloads the derived name after it', async () => {
    getDetailMock
      .mockResolvedValueOnce(withProject({ hash: HASH, name: 'Memory server', source: 'alias' }))
      .mockResolvedValueOnce(withProject({ hash: HASH, name: 'hippocampus', source: 'derived' }))
    clearAliasMock.mockResolvedValue(undefined)
    renderDetail()
    fireEvent.click(await screen.findByRole('button', { name: 'Reset alias' }))

    await waitFor(() => expect(clearAliasMock).toHaveBeenCalledWith(HASH))
    expect(await screen.findByText('hippocampus', { selector: '.project-name' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reset alias' })).not.toBeInTheDocument()
  })

  it('does not offer Reset alias for a derived name', async () => {
    getDetailMock.mockResolvedValue(withProject({ hash: HASH, name: 'hippocampus', source: 'derived' }))
    renderDetail()

    await screen.findByRole('button', { name: 'Rename' })
    expect(screen.queryByRole('button', { name: 'Reset alias' })).not.toBeInTheDocument()
  })

  it('shows the short hash and no rename control when the server sends no project', async () => {
    getDetailMock.mockResolvedValue(withProject(undefined))
    renderDetail()

    expect(await screen.findByText('a3f9c1d2', { selector: '.project-tag' })).toHaveAttribute('title', HASH)
    expect(screen.getByText(/Names need a newer server/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Rename' })).not.toBeInTheDocument()
  })

  it('shows created_at and age in the Decay panel, and a dash when created_at is missing', async () => {
    getDetailMock.mockResolvedValueOnce(withProject({ hash: HASH, name: 'hippocampus', source: 'derived' }))
    const first = renderDetail()
    const createdRow = (await screen.findByText('created_at')).closest('.kv-row') as HTMLElement
    expect(createdRow).toHaveTextContent('15/03/2024')
    expect(createdRow).toHaveTextContent('2024-03-15T10:00:00Z')
    expect(screen.getByText(/age \d+\.\d d/)).toBeInTheDocument()
    first.unmount()

    getDetailMock.mockResolvedValueOnce(withProject({ hash: HASH, name: 'hippocampus', source: 'derived' }, null))
    renderDetail()
    const missingRow = (await screen.findByText('created_at')).closest('.kv-row') as HTMLElement
    expect(missingRow).toHaveTextContent('—')
    expect(screen.getByText('age (days)').closest('.kv-row')).toHaveTextContent('—')
  })
})

describe('MemoryDetailPage visit status', () => {
  beforeEach(() => {
    getDetailMock.mockReset()
    vi.mocked(adminApi.recordVisit).mockResolvedValue({
      memory_id: 'mem-42',
      total_visits: 4,
      last_visited_at: null,
      reason: 'detail_open',
    })
  })

  it('shows the visit status in the header beside the memory tags', async () => {
    getDetailMock.mockResolvedValueOnce(detail(null))
    renderDetail()

    const tag = await screen.findByText('Never visited')
    expect(tag.closest('.detail-meta')).not.toBeNull()
    expect(tag).toHaveClass('visit-tag', 'is-never')
    expect(adminApi.recordVisit).toHaveBeenCalledWith('mem-42', { reason: 'detail_open' })
  })
})

describe('MemoryDetailPage triage', () => {
  beforeEach(() => {
    getDetailMock.mockReset()
    vi.mocked(adminApi.recordVisit).mockResolvedValue({
      memory_id: 'mem-42',
      total_visits: 1,
      last_visited_at: null,
      reason: 'detail_open',
    })
  })

  afterEach(() => {
    sessionStorage.clear()
  })

  it('offers Triage in the header, beside Back to library', async () => {
    getDetailMock.mockResolvedValue(detail({ type: 'decision' }))

    renderDetail()

    const triage = await screen.findByRole('button', { name: 'Triage' })
    expect(triage.closest('.form-actions')).toContainElement(screen.getByRole('link', { name: 'Back to library' }))
  })
})
