import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import '@testing-library/jest-dom/vitest'

import { WorklistPage } from './worklist-page.tsx'
import type { AdminMemorySummary, WorklistSummary } from '../lib/api/types.ts'
import { ApiError } from '../lib/api/client.ts'

vi.mock('../lib/api/admin.ts', () => ({
  adminApi: {
    listMemories: vi.fn(),
    getWorklistSummary: vi.fn(),
    getCreatedRange: vi.fn(),
    getHealth: vi.fn(),
    listScopes: vi.fn(),
    listProjects: vi.fn(() => Promise.resolve([])),
    getMemoryDetail: vi.fn(),
    createMemory: vi.fn(),
    updateMemory: vi.fn(),
    copyMemory: vi.fn(),
    setPinned: vi.fn(),
    keepMemory: vi.fn(),
    refreshMemory: vi.fn(),
    recordVisit: vi.fn(),
    deleteMemory: vi.fn(),
    deleteEmptyMemories: vi.fn(),
  },
}))

import { adminApi } from '../lib/api/admin.ts'

const listMemoriesMock = vi.mocked(adminApi.listMemories)
const summaryMock = vi.mocked(adminApi.getWorklistSummary)
const updateMemoryMock = vi.mocked(adminApi.updateMemory)
const setPinnedMock = vi.mocked(adminApi.setPinned)
const keepMock = vi.mocked(adminApi.keepMemory)
const refreshMock = vi.mocked(adminApi.refreshMemory)
const deleteMock = vi.mocked(adminApi.deleteMemory)

const SUMMARY: WorklistSummary = {
  total: 5389,
  pending: 2,
  untyped: 380,
  stale: 812,
  duplicates: 14,
  recent_24h: 37,
  recent_7d: 210,
}

const DAY_MS = 86_400_000

function memory(overrides: Partial<AdminMemorySummary> & { memory_id: string }): AdminMemorySummary {
  return {
    scope: 'user',
    scope_id: 'alice',
    content: `Content of ${overrides.memory_id}.`,
    metadata: null,
    popularity: { total_visits: 0, visit_ratio: 0 },
    freshness: {
      last_visited_at: null,
      never_visited: true,
      created_at: new Date(Date.now() - 2 * DAY_MS).toISOString(),
      decay_half_life_days: null,
      ttl_expires_at: null,
    },
    ...overrides,
  }
}

function listResponse(items: AdminMemorySummary[], totalItems = items.length) {
  return { items, page: 1, page_size: 50, total_items: totalItems, total_pages: 1 }
}

function rowOf(memoryId: string): HTMLElement {
  return screen.getByRole('checkbox', { name: `Select memory ${memoryId}` }).closest('li') as HTMLElement
}

/**
 * jsdom has no layout, so every element measures 0 by 0. Report the clamped text as overflowing
 * (scrollHeight above clientHeight) or as fitting, which is what the row's show-more toggle reads.
 */
function stubTextOverflow(overflowing: boolean) {
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => (overflowing ? 200 : 60) })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 60 })
}

function renderPage() {
  return render(
    <MemoryRouter>
      <WorklistPage />
    </MemoryRouter>,
  )
}

describe('WorklistPage', () => {
  beforeEach(() => {
    listMemoriesMock.mockReset()
    summaryMock.mockReset()
    updateMemoryMock.mockReset()
    setPinnedMock.mockReset()
    keepMock.mockReset()
    deleteMock.mockReset()
    summaryMock.mockResolvedValue(SUMMARY)
    sessionStorage.clear()
    localStorage.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight')
    Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight')
    sessionStorage.clear()
    localStorage.clear()
  })

  describe('queue summary and queue filters', () => {
    beforeEach(() => {
      listMemoriesMock.mockResolvedValue(listResponse([]))
    })

    it('shows the five queue counts from the summary and opens on untyped', async () => {
      renderPage()

      expect(await screen.findByRole('button', { name: /^Pending pins/ })).toHaveTextContent('2')
      expect(screen.getByRole('button', { name: /^Untyped/ })).toHaveTextContent('380')
      expect(screen.getByRole('button', { name: /^Stale/ })).toHaveTextContent('812')
      expect(screen.getByRole('button', { name: /^Duplicates/ })).toHaveTextContent('14')
      expect(screen.getByRole('button', { name: /^Recent 24h/ })).toHaveTextContent('37')
      expect(screen.getByRole('button', { name: /^Untyped/ })).toHaveAttribute('aria-pressed', 'true')
      expect(listMemoriesMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ typeMissing: true, page: 1, pageSize: 50 }),
      )
    })

    it('lists Recent 24h with the server window, so the list total matches the tab count', async () => {
      listMemoriesMock.mockResolvedValue(listResponse([memory({ memory_id: 'r1', content: 'Recent one.' })], 37))
      renderPage()

      fireEvent.click(await screen.findByRole('button', { name: /^Recent 24h/ }))

      await waitFor(() =>
        expect(listMemoriesMock).toHaveBeenLastCalledWith(expect.objectContaining({ recent: '24h', sort: 'created_desc', page: 1 })),
      )
      expect(await screen.findByText('37 in queue')).toBeInTheDocument()
      expect(listMemoriesMock).not.toHaveBeenLastCalledWith(expect.objectContaining({ typeMissing: true }))
    })

    it('loads each queue with its own filter', async () => {
      renderPage()
      await screen.findByRole('button', { name: /^Untyped/ })

      fireEvent.click(screen.getByRole('button', { name: /^Pending pins/ }))
      await waitFor(() => expect(listMemoriesMock).toHaveBeenLastCalledWith(expect.objectContaining({ pinned: 'pending' })))

      fireEvent.click(screen.getByRole('button', { name: /^Stale/ }))
      await waitFor(() =>
        expect(listMemoriesMock).toHaveBeenLastCalledWith(
          expect.objectContaining({ stale: true, sort: 'recency_asc' }),
        ),
      )

      fireEvent.click(screen.getByRole('button', { name: /^Duplicates/ }))
      await waitFor(() => expect(listMemoriesMock).toHaveBeenLastCalledWith(expect.objectContaining({ duplicate: true })))

      fireEvent.click(screen.getByRole('button', { name: /^Recent 24h/ }))
      await waitFor(() =>
        expect(listMemoriesMock).toHaveBeenLastCalledWith(expect.objectContaining({ sort: 'created_desc' })),
      )
      expect(screen.getByRole('button', { name: /^Recent 24h/ })).toHaveAttribute('aria-pressed', 'true')
    })

    it('shows the untyped empty state in real copy', async () => {
      renderPage()
      expect(await screen.findByText('No untyped memories. The corpus is typed.')).toBeInTheDocument()
    })

    it('reports a failed list load and retries it', async () => {
      listMemoriesMock.mockRejectedValueOnce(new Error('backend down')).mockResolvedValueOnce(listResponse([memory({ memory_id: 'm1', metadata: { type: 'decision' } })]))
      renderPage()

      const alert = await screen.findByRole('alert')
      expect(alert).toHaveTextContent('Could not load untyped: backend down')

      fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
      expect(await screen.findByText('Content of m1.')).toBeInTheDocument()
    })

    it('says the counts are unavailable when the summary fails and still lists the queue', async () => {
      summaryMock.mockRejectedValue(new Error('summary offline'))
      listMemoriesMock.mockResolvedValue(listResponse([memory({ memory_id: 'm1', metadata: { type: 'decision' } })]))

      renderPage()

      expect(await screen.findByText('Counts unavailable: summary offline')).toBeInTheDocument()
      expect(await screen.findByText('Content of m1.')).toBeInTheDocument()
    })
  })

  describe('rows', () => {
    it('clamps long text to three lines and expands it in place without summarising it', async () => {
      stubTextOverflow(true)
      const longText = `${'A long recalled memory sentence that keeps going. '.repeat(6)}END.`
      listMemoriesMock.mockResolvedValue(listResponse([memory({ memory_id: 'm-long', content: longText, metadata: { type: 'decision' } })]))
      renderPage()

      const text = await screen.findByText(longText)
      expect(text).toHaveClass('is-clamped')
      const toggle = screen.getByRole('button', { name: 'Show more' })
      expect(toggle).toHaveAttribute('aria-expanded', 'false')

      fireEvent.click(toggle)

      expect(screen.getByRole('button', { name: 'Show less' })).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByText(longText)).not.toHaveClass('is-clamped')
    })

    it('offers no expand control for long text that already fits its three lines', async () => {
      stubTextOverflow(false)
      const longText = `${'A long recalled memory sentence that keeps going. '.repeat(6)}END.`
      listMemoriesMock.mockResolvedValue(listResponse([memory({ memory_id: 'm-fits', content: longText, metadata: { type: 'decision' } })]))
      renderPage()

      expect(await screen.findByText(longText)).toHaveClass('is-clamped')
      expect(screen.queryByRole('button', { name: /Show (more|less)/ })).not.toBeInTheDocument()
    })

    it('offers no expand control for a short memory', async () => {
      listMemoriesMock.mockResolvedValue(listResponse([memory({ memory_id: 'm-short', content: 'Short.', metadata: { type: 'decision' } })]))
      renderPage()

      expect(await screen.findByText('Short.')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Show (more|less)/ })).not.toBeInTheDocument()
    })

    it('shows the age strip with its text equivalent for each row', async () => {
      listMemoriesMock.mockResolvedValue(
        listResponse([
          memory({
            memory_id: 'm-age',
            metadata: { type: 'procedure' },
            freshness: {
              last_visited_at: null,
              never_visited: true,
              created_at: new Date(Date.now() - 7 * DAY_MS).toISOString(),
              decay_half_life_days: null,
              ttl_expires_at: null,
            },
          }),
        ]),
      )
      renderPage()

      const strip = await within(await screen.findByRole('listitem')).findByRole('img')
      expect(strip).toHaveAccessibleName('age 7.0 d · half-life 7 d (type) · recency 0.50')
    })

    it('uses the server recency score in the age strip when present', async () => {
      listMemoriesMock.mockResolvedValue(
        listResponse([
          memory({
            memory_id: 'm-served',
            metadata: { type: 'decision' },
            freshness: {
              last_visited_at: null,
              never_visited: true,
              created_at: new Date(Date.now() - 2 * DAY_MS).toISOString(),
              decay_half_life_days: null,
              ttl_expires_at: null,
              recency_score: 0.031,
            },
          }),
        ]),
      )
      renderPage()

      const strip = await within(await screen.findByRole('listitem')).findByRole('img')
      expect(strip).toHaveAccessibleName(/recency 0\.03$/)
    })

    it('sends a type change without pinned, so the server keeps a pending pin as it is', async () => {
      listMemoriesMock.mockResolvedValue(
        listResponse([memory({ memory_id: 'm1', content: 'Pending one.', metadata: { type: 'decision', pinned: 'pending', project_id: 'p1' } })]),
      )
      updateMemoryMock.mockResolvedValue({} as never)
      renderPage()

      await screen.findByText('Pending one.')
      fireEvent.change(screen.getByRole('combobox', { name: 'Type for memory m1' }), { target: { value: 'procedure' } })

      await waitFor(() => expect(updateMemoryMock).toHaveBeenCalledTimes(1))
      const [id, payload] = updateMemoryMock.mock.calls[0] ?? []
      expect(id).toBe('m1')
      expect(payload?.messages).toEqual([{ role: 'user', content: 'Pending one.' }])
      expect(payload?.metadata).toEqual({
        type: 'procedure',
        project_id: 'p1',
        decay_half_life_days: 7,
      })
      expect(payload?.metadata).not.toHaveProperty('pinned')
    })

    it('sends a type change without pinned for an approved pin too', async () => {
      listMemoriesMock.mockResolvedValue(
        listResponse([memory({ memory_id: 'm3', content: 'Approved one.', metadata: { type: 'decision', pinned: true } })]),
      )
      updateMemoryMock.mockResolvedValue({} as never)
      renderPage()

      await screen.findByText('Approved one.')
      fireEvent.change(screen.getByRole('combobox', { name: 'Type for memory m3' }), { target: { value: 'procedure' } })

      await waitFor(() => expect(updateMemoryMock).toHaveBeenCalledTimes(1))
      expect(updateMemoryMock.mock.calls[0]?.[1].metadata).not.toHaveProperty('pinned')
    })

    it('keeps an explicit half-life set by Keep when the row type changes', async () => {
      listMemoriesMock.mockResolvedValue(
        listResponse([memory({ memory_id: 'm4', content: 'Kept one.', metadata: { type: 'decision', decay_half_life_days: 3650 } })]),
      )
      updateMemoryMock.mockResolvedValue({} as never)
      renderPage()

      await screen.findByText('Kept one.')
      fireEvent.change(screen.getByRole('combobox', { name: 'Type for memory m4' }), { target: { value: 'procedure' } })

      await waitFor(() => expect(updateMemoryMock).toHaveBeenCalledTimes(1))
      expect(updateMemoryMock.mock.calls[0]?.[1].metadata).toMatchObject({ type: 'procedure', decay_half_life_days: 3650 })
    })

    it('keeps an explicit half-life set by Keep when the bulk type change runs', async () => {
      listMemoriesMock.mockResolvedValue(
        listResponse([
          memory({ memory_id: 'm5', content: 'Kept bulk.', metadata: { type: 'decision', decay_half_life_days: 3650 } }),
          memory({ memory_id: 'm6', content: 'Default bulk.', metadata: { type: 'decision', decay_half_life_days: 30 } }),
        ]),
      )
      updateMemoryMock.mockResolvedValue({} as never)
      renderPage()

      await screen.findByText('Kept bulk.')
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory m5' }))
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory m6' }))
      fireEvent.change(screen.getByRole('combobox', { name: 'Set type for selected memories' }), { target: { value: 'procedure' } })
      const dialog = await screen.findByRole('alertdialog', { name: 'Set type to procedure on 2 memories?' })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Set type on 2' }))

      await waitFor(() => expect(updateMemoryMock).toHaveBeenCalledTimes(2))
      expect(updateMemoryMock.mock.calls[0]?.[1].metadata).toMatchObject({ type: 'procedure', decay_half_life_days: 3650 })
      expect(updateMemoryMock.mock.calls[1]?.[1].metadata).toMatchObject({ type: 'procedure', decay_half_life_days: 7 })
    })

    it('links each row to its memory in the library, for editing', async () => {
      listMemoriesMock.mockResolvedValue(listResponse([memory({ memory_id: 'm7', content: 'Linked one.' })]))
      renderPage()

      await screen.findByText('Linked one.')
      expect(within(rowOf('m7')).getByRole('link', { name: 'Edit' })).toHaveAttribute('href', '/library/m7')
    })

    it('never adds pinned: true when setting the type of an unpinned memory', async () => {
      listMemoriesMock.mockResolvedValue(listResponse([memory({ memory_id: 'm2', metadata: null })]))
      updateMemoryMock.mockResolvedValue({} as never)
      renderPage()

      await screen.findByText('Content of m2.')
      fireEvent.change(screen.getByRole('combobox', { name: 'Type for memory m2' }), { target: { value: 'decision' } })

      await waitFor(() => expect(updateMemoryMock).toHaveBeenCalledTimes(1))
      const metadata = updateMemoryMock.mock.calls[0]?.[1].metadata
      expect(metadata).not.toHaveProperty('pinned')
      expect(metadata).toMatchObject({ type: 'decision', decay_half_life_days: 30 })
    })

    it('refreshes a memory from its row and reloads the queue', async () => {
      listMemoriesMock.mockResolvedValue(listResponse([memory({ memory_id: 'm5', metadata: { type: 'decision' } })]))
      refreshMock.mockResolvedValue({} as never)
      renderPage()

      await screen.findByText('Content of m5.')
      const refresh = within(rowOf('m5')).getByRole('button', { name: 'Refresh' })
      expect(refresh).toHaveAttribute('title', 'Makes this memory rank as new again; keeps the original created date. Use Keep to stop decay entirely.')
      fireEvent.click(refresh)

      await waitFor(() => expect(refreshMock).toHaveBeenCalledWith('m5'))
      await waitFor(() => expect(listMemoriesMock).toHaveBeenCalledTimes(2))
      expect(summaryMock).toHaveBeenCalledTimes(2)
    })

    it('keeps a memory and reloads the queue and summary', async () => {
      listMemoriesMock.mockResolvedValue(listResponse([memory({ memory_id: 'm3', metadata: { type: 'decision' } })]))
      keepMock.mockResolvedValue({} as never)
      renderPage()

      await screen.findByText('Content of m3.')
      fireEvent.click(within(rowOf('m3')).getByRole('button', { name: 'Keep' }))

      await waitFor(() => expect(keepMock).toHaveBeenCalledWith('m3'))
      await waitFor(() => expect(listMemoriesMock).toHaveBeenCalledTimes(2))
      expect(summaryMock).toHaveBeenCalledTimes(2)
    })

    it('asks for the admin token before a pin when none is stored, and sends nothing until it is saved', async () => {
      listMemoriesMock.mockResolvedValue(listResponse([memory({ memory_id: 'm4', metadata: { type: 'decision' } })]))
      setPinnedMock.mockResolvedValue({} as never)
      renderPage()

      await screen.findByText('Content of m4.')
      expect(screen.queryByRole('form', { name: 'Admin token controls' })).not.toBeInTheDocument()

      fireEvent.click(within(rowOf('m4')).getByRole('button', { name: 'Pin' }))
      expect(await screen.findByRole('form', { name: 'Admin token controls' })).toBeInTheDocument()
      expect(setPinnedMock).not.toHaveBeenCalled()

      fireEvent.change(screen.getByLabelText('Admin token'), { target: { value: ' s3cret ' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save token' }))
      expect(sessionStorage.getItem('hippocampus.adminToken')).toBe('s3cret')
      expect(screen.queryByRole('form', { name: 'Admin token controls' })).not.toBeInTheDocument()
    })

    it('moves focus to the token input when the prompt opens, and scrolls it into view', async () => {
      const scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView')
      listMemoriesMock.mockResolvedValue(listResponse([memory({ memory_id: 'm8', metadata: { type: 'decision' } })]))
      renderPage()

      await screen.findByText('Content of m8.')
      fireEvent.click(within(rowOf('m8')).getByRole('button', { name: 'Pin' }))

      const input = await screen.findByLabelText('Admin token')
      await waitFor(() => expect(input).toHaveFocus())
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
    })

    it('clears a stored admin token from the worklist, so the next pin asks again', async () => {
      sessionStorage.setItem('hippocampus.adminToken', 's3cret')
      listMemoriesMock.mockResolvedValue(listResponse([memory({ memory_id: 'm9', metadata: { type: 'decision' } })]))
      renderPage()

      await screen.findByText('Content of m9.')
      fireEvent.click(await screen.findByRole('button', { name: 'Clear token' }))

      expect(sessionStorage.getItem('hippocampus.adminToken')).toBeNull()
      expect(screen.queryByRole('button', { name: 'Clear token' })).not.toBeInTheDocument()
    })

    it('approves and rejects pending pins and unpins approved ones', async () => {
      sessionStorage.setItem('hippocampus.adminToken', 'stored')
      listMemoriesMock.mockResolvedValue(
        listResponse([
          memory({ memory_id: 'p-pend', metadata: { type: 'decision', pinned: 'pending' } }),
          memory({ memory_id: 'p-on', metadata: { type: 'decision', pinned: true } }),
        ]),
      )
      setPinnedMock.mockResolvedValue({} as never)
      renderPage()

      await screen.findByText('Content of p-pend.')
      fireEvent.click(within(rowOf('p-pend')).getByRole('button', { name: 'Reject pin' }))
      await waitFor(() => expect(setPinnedMock).toHaveBeenLastCalledWith('p-pend', 'reject'))

      fireEvent.click(within(rowOf('p-on')).getByRole('button', { name: 'Unpin' }))
      await waitFor(() => expect(setPinnedMock).toHaveBeenLastCalledWith('p-on', 'unpin'))
    })

    it('drops a rejected admin token on a pin 401 and says so', async () => {
      sessionStorage.setItem('hippocampus.adminToken', 'wrong')
      listMemoriesMock.mockResolvedValue(listResponse([memory({ memory_id: 'm5', metadata: { type: 'decision' } })]))
      setPinnedMock.mockRejectedValue(new ApiError('Request failed', 401, null))
      renderPage()

      await screen.findByText('Content of m5.')
      fireEvent.click(within(rowOf('m5')).getByRole('button', { name: 'Pin' }))

      expect(await screen.findByText(/Admin token rejected/)).toBeInTheDocument()
      expect(sessionStorage.getItem('hippocampus.adminToken')).toBeNull()
      expect(screen.getByLabelText('Admin token')).toBeInTheDocument()
    })
  })

  describe('pin controls and bulk pin', () => {
    beforeEach(() => {
      sessionStorage.setItem('hippocampus.adminToken', 'stored')
    })

    it('labels the row pin action by state: Pin, Unpin, or Approve pin and Reject pin while pending', async () => {
      listMemoriesMock.mockResolvedValue(
        listResponse([
          memory({ memory_id: 'pl-none', metadata: { type: 'decision' } }),
          memory({ memory_id: 'pl-on', metadata: { type: 'decision', pinned: true } }),
          memory({ memory_id: 'pl-pend', metadata: { type: 'decision', pinned: 'pending' } }),
        ]),
      )
      renderPage()
      await screen.findByText('Content of pl-none.')

      expect(within(rowOf('pl-none')).getByRole('button', { name: 'Pin' })).toBeInTheDocument()
      expect(within(rowOf('pl-on')).getByRole('button', { name: 'Unpin' })).toBeInTheDocument()
      expect(within(rowOf('pl-on')).getByText('pinned')).toBeInTheDocument()
      expect(within(rowOf('pl-pend')).getByRole('button', { name: 'Approve pin' })).toBeInTheDocument()
      expect(within(rowOf('pl-pend')).getByRole('button', { name: 'Reject pin' })).toBeInTheDocument()
      expect(within(rowOf('pl-pend')).queryByRole('button', { name: 'Pin' })).not.toBeInTheDocument()
    })

    it('approves a pending pin from its row, says so, and reloads the queue and summary', async () => {
      listMemoriesMock.mockResolvedValue(listResponse([memory({ memory_id: 'pr-1', metadata: { type: 'decision', pinned: 'pending' } })]))
      setPinnedMock.mockResolvedValue({} as never)
      renderPage()
      await screen.findByText('Content of pr-1.')

      fireEvent.click(within(rowOf('pr-1')).getByRole('button', { name: 'Approve pin' }))

      await waitFor(() => expect(setPinnedMock).toHaveBeenCalledWith('pr-1', 'approve'))
      expect(await screen.findByText('Pinned memory pr-1.')).toBeInTheDocument()
      await waitFor(() => expect(listMemoriesMock).toHaveBeenCalledTimes(2))
      expect(summaryMock).toHaveBeenCalledTimes(2)
    })

    it('resumes the row Pin once the admin token is saved', async () => {
      sessionStorage.clear()
      listMemoriesMock.mockResolvedValue(listResponse([memory({ memory_id: 'pr-2', metadata: { type: 'decision' } })]))
      setPinnedMock.mockResolvedValue({} as never)
      renderPage()
      await screen.findByText('Content of pr-2.')

      fireEvent.click(within(rowOf('pr-2')).getByRole('button', { name: 'Pin' }))
      expect(setPinnedMock).not.toHaveBeenCalled()

      fireEvent.change(await screen.findByLabelText('Admin token'), { target: { value: 's3cret' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save token' }))

      await waitFor(() => expect(setPinnedMock).toHaveBeenCalledWith('pr-2', 'approve'))
      expect(sessionStorage.getItem('hippocampus.adminToken')).toBe('s3cret')
    })

    it('pins the selection behind a neutral confirm and skips memories already pinned', async () => {
      listMemoriesMock.mockResolvedValue(
        listResponse([
          memory({ memory_id: 'bp-1', metadata: { type: 'decision' } }),
          memory({ memory_id: 'bp-2', metadata: { type: 'decision', pinned: true } }),
          memory({ memory_id: 'bp-3', metadata: { type: 'decision', pinned: 'pending' } }),
        ]),
      )
      setPinnedMock.mockResolvedValue({} as never)
      renderPage()
      await screen.findByText('Content of bp-1.')

      fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory bp-1' }))
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory bp-2' }))
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory bp-3' }))
      fireEvent.click(screen.getByRole('button', { name: 'Pin 3' }))

      const dialog = await screen.findByRole('alertdialog', { name: 'Pin 2 memories?' })
      expect(within(dialog).getByText(/Pinned memories are injected into every session\./)).toBeInTheDocument()
      expect(within(dialog).getByText(/1 already pinned memory is skipped\./)).toBeInTheDocument()
      fireEvent.click(within(dialog).getByRole('button', { name: 'Pin 2' }))

      await waitFor(() => expect(setPinnedMock).toHaveBeenCalledTimes(2))
      expect(setPinnedMock).toHaveBeenNthCalledWith(1, 'bp-1', 'approve')
      expect(setPinnedMock).toHaveBeenNthCalledWith(2, 'bp-3', 'approve')
      expect(await screen.findByText('Pinned 2 of 2 memories. 1 already pinned, skipped.')).toBeInTheDocument()
    })

    it('reports a failed bulk pin per memory and keeps it selected', async () => {
      listMemoriesMock.mockResolvedValue(
        listResponse([memory({ memory_id: 'bf-1', metadata: { type: 'decision' } }), memory({ memory_id: 'bf-2', metadata: { type: 'decision' } })]),
      )
      setPinnedMock.mockResolvedValueOnce({} as never).mockRejectedValueOnce(new Error('row is locked'))
      renderPage()
      await screen.findByText('Content of bf-1.')

      fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory bf-1' }))
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory bf-2' }))
      fireEvent.click(screen.getByRole('button', { name: 'Pin 2' }))
      fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Pin 2 memories?' })).getByRole('button', { name: 'Pin 2' }))

      expect(await screen.findByText('Pinned 1 of 2 memories. 1 failed; they stay selected.')).toBeInTheDocument()
      expect(screen.getByText('row is locked')).toBeInTheDocument()
      expect(screen.getByText('1 selected')).toBeInTheDocument()
    })

    it('offers Unpin when every selected memory is already pinned', async () => {
      listMemoriesMock.mockResolvedValue(
        listResponse([
          memory({ memory_id: 'bu-1', metadata: { type: 'decision', pinned: true } }),
          memory({ memory_id: 'bu-2', metadata: { type: 'decision', pinned: true } }),
        ]),
      )
      setPinnedMock.mockResolvedValue({} as never)
      renderPage()
      await screen.findByText('Content of bu-1.')

      fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory bu-1' }))
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory bu-2' }))
      expect(screen.queryByRole('button', { name: 'Pin 2' })).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Unpin 2' }))
      fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Unpin 2 memories?' })).getByRole('button', { name: 'Unpin 2' }))

      await waitFor(() => expect(setPinnedMock).toHaveBeenCalledTimes(2))
      expect(setPinnedMock).toHaveBeenNthCalledWith(1, 'bu-1', 'unpin')
      expect(setPinnedMock).toHaveBeenNthCalledWith(2, 'bu-2', 'unpin')
    })

    it('asks for the admin token before a bulk pin and opens the confirm once it is saved', async () => {
      sessionStorage.clear()
      listMemoriesMock.mockResolvedValue(listResponse([memory({ memory_id: 'bt-1', metadata: { type: 'decision' } })]))
      renderPage()
      await screen.findByText('Content of bt-1.')

      fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory bt-1' }))
      fireEvent.click(screen.getByRole('button', { name: 'Pin 1' }))
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()

      fireEvent.change(await screen.findByLabelText('Admin token'), { target: { value: 's3cret' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save token' }))

      expect(await screen.findByRole('alertdialog', { name: 'Pin 1 memory?' })).toBeInTheDocument()
      expect(setPinnedMock).not.toHaveBeenCalled()
    })
  })

  describe('delete and bulk confirm flows', () => {
    beforeEach(() => {
      listMemoriesMock.mockResolvedValue(
        listResponse([
          memory({ memory_id: 'm1', metadata: { type: 'decision' } }),
          memory({ memory_id: 'm2', metadata: { type: 'decision' } }),
        ]),
      )
    })

    it('asks before deleting one memory and deletes nothing on cancel', async () => {
      renderPage()
      await screen.findByText('Content of m1.')

      fireEvent.click(within(rowOf('m1')).getByRole('button', { name: 'Delete' }))
      const dialog = await screen.findByRole('alertdialog', { name: 'Delete this memory?' })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))

      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
      expect(deleteMock).not.toHaveBeenCalled()
    })

    it('deletes one memory only after the confirm button', async () => {
      deleteMock.mockResolvedValue(undefined)
      renderPage()
      await screen.findByText('Content of m1.')

      fireEvent.click(within(rowOf('m1')).getByRole('button', { name: 'Delete' }))
      const dialog = await screen.findByRole('alertdialog')
      fireEvent.click(within(dialog).getByRole('button', { name: 'Delete memory' }))

      await waitFor(() => expect(deleteMock).toHaveBeenCalledWith('m1'))
    })

    it('shows the selection count in the bulk bar and in the bulk confirm', async () => {
      deleteMock.mockResolvedValue(undefined)
      renderPage()
      await screen.findByText('Content of m1.')

      fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory m1' }))
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory m2' }))
      expect(screen.getByText('2 selected')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Delete 2' }))
      const dialog = await screen.findByRole('alertdialog', { name: 'Delete 2 memories?' })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Delete 2' }))

      await waitFor(() => expect(deleteMock).toHaveBeenCalledTimes(2))
      expect(deleteMock).toHaveBeenNthCalledWith(1, 'm1')
      expect(deleteMock).toHaveBeenNthCalledWith(2, 'm2')
      expect(await screen.findByText('Deleted 2 of 2 memories.')).toBeInTheDocument()
    })

    it('selects every memory on the page with one checkbox', async () => {
      renderPage()
      await screen.findByText('Content of m1.')

      fireEvent.click(screen.getByRole('checkbox', { name: 'Select every memory on this page' }))

      expect(screen.getByText('2 selected')).toBeInTheDocument()
      expect(screen.getByRole('checkbox', { name: 'Select memory m1' })).toBeChecked()
    })

    it('sets the type on the selection after a confirm and reports a per-row failure', async () => {
      updateMemoryMock.mockResolvedValueOnce({} as never).mockRejectedValueOnce(new Error('conflict'))
      renderPage()
      await screen.findByText('Content of m1.')

      fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory m1' }))
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory m2' }))
      fireEvent.change(screen.getByRole('combobox', { name: 'Set type for selected memories' }), {
        target: { value: 'procedure' },
      })

      const dialog = await screen.findByRole('alertdialog', { name: 'Set type to procedure on 2 memories?' })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Set type on 2' }))

      expect(await screen.findByText('Set type to procedure on 1 of 2 memories. 1 failed; they stay selected.')).toBeInTheDocument()
      expect(screen.getByText('conflict')).toBeInTheDocument()
      expect(screen.getByText('1 selected')).toBeInTheDocument()
      expect(updateMemoryMock).toHaveBeenCalledTimes(2)
    })
  })
})

describe('WorklistPage project filter', () => {
  const PROJECTS = [{ hash: 'hash-hippo', name: 'hippocampus', source: 'alias' as const, count: 12, project_id: null }]

  beforeEach(() => {
    listMemoriesMock.mockReset()
    summaryMock.mockReset()
    summaryMock.mockResolvedValue(SUMMARY)
    listMemoriesMock.mockResolvedValue(listResponse([]))
    vi.mocked(adminApi.listProjects).mockResolvedValue(PROJECTS)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('lists the queue without a project parameter until a project is chosen', async () => {
    renderPage()
    await screen.findByText('No untyped memories. The corpus is typed.')

    expect(listMemoriesMock.mock.calls[0]?.[0]).not.toHaveProperty('project')
  })

  it('scopes the queue to the chosen project by its hash and says the counts are not scoped', async () => {
    renderPage()
    const input = await screen.findByLabelText('Project')
    await waitFor(() => expect(adminApi.listProjects).toHaveBeenCalled())

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'hippocampus (12)' } })

    await waitFor(() => expect(listMemoriesMock).toHaveBeenLastCalledWith(expect.objectContaining({ project: 'hash-hippo', typeMissing: true })))
    expect(screen.getByText('Queue counts above cover every project.')).toBeInTheDocument()
  })
})

describe('WorklistPage triage', () => {
  beforeEach(() => {
    listMemoriesMock.mockReset()
    summaryMock.mockReset()
    summaryMock.mockResolvedValue(SUMMARY)
    sessionStorage.clear()
  })

  it('offers Triage on each queue row, next to Keep and Delete', async () => {
    listMemoriesMock.mockResolvedValue(listResponse([memory({ memory_id: 'm1' }), memory({ memory_id: 'm2' })]))

    renderPage()

    expect(await screen.findAllByRole('button', { name: 'Triage' })).toHaveLength(2)
    expect(within(rowOf('m1')).getByRole('button', { name: 'Keep' })).toBeInTheDocument()
  })
})

describe('WorklistPage created window', () => {
  beforeEach(() => {
    listMemoriesMock.mockReset()
    summaryMock.mockReset()
    summaryMock.mockResolvedValue(SUMMARY)
    listMemoriesMock.mockResolvedValue(listResponse([]))
    vi.mocked(adminApi.getCreatedRange).mockResolvedValue({ earliest: null, latest: null })
    vi.mocked(adminApi.listProjects).mockResolvedValue([])
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function chooseCreatedDays(from: string, to: string) {
    fireEvent.change(screen.getByLabelText('Created from'), { target: { value: from } })
    fireEvent.change(screen.getByLabelText('Created to'), { target: { value: to } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply dates' }))
  }

  it('requests the queue counts and the queue list for the same created window, from page 1', async () => {
    renderPage()
    await screen.findByRole('button', { name: /^Untyped/ })
    expect(summaryMock).toHaveBeenLastCalledWith({ createdFrom: '', createdTo: '' })

    chooseCreatedDays('2026-12-01', '2026-12-10')

    await waitFor(() => expect(summaryMock).toHaveBeenLastCalledWith({ createdFrom: '2026-12-01', createdTo: '2026-12-10' }))
    await waitFor(() =>
      expect(listMemoriesMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ typeMissing: true, createdFrom: '2026-12-01', createdTo: '2026-12-10', page: 1 }),
      ),
    )
  })

  it('drops the window from the counts and the list when the chip is cleared', async () => {
    renderPage()
    await screen.findByRole('button', { name: /^Untyped/ })
    chooseCreatedDays('2026-12-01', '2026-12-10')
    await waitFor(() => expect(summaryMock).toHaveBeenLastCalledWith({ createdFrom: '2026-12-01', createdTo: '2026-12-10' }))

    fireEvent.click(screen.getByRole('button', { name: 'Clear created dates' }))

    await waitFor(() => expect(summaryMock).toHaveBeenLastCalledWith({ createdFrom: '', createdTo: '' }))
    await waitFor(() => expect(listMemoriesMock).toHaveBeenLastCalledWith(expect.not.objectContaining({ createdFrom: expect.anything() })))
  })
})

describe('WorklistPage pinned first', () => {
  const PROJECTS = [{ hash: 'hash-hippo', name: 'hippocampus', source: 'alias' as const, count: 12, project_id: null }]

  function groupHeadings(): string[] {
    return screen.queryAllByRole('heading', { level: 3 }).map((heading) => heading.textContent ?? '')
  }

  beforeEach(() => {
    listMemoriesMock.mockReset()
    summaryMock.mockReset()
    setPinnedMock.mockReset()
    sessionStorage.clear()
    summaryMock.mockResolvedValue(SUMMARY)
    listMemoriesMock.mockResolvedValue(listResponse([]))
    vi.mocked(adminApi.listProjects).mockResolvedValue(PROJECTS)
  })

  afterEach(() => {
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('asks every queue for pinned_first', async () => {
    renderPage()
    await screen.findByRole('button', { name: /^Untyped/ })
    await waitFor(() => expect(listMemoriesMock).toHaveBeenLastCalledWith(expect.objectContaining({ pinnedFirst: true })))

    for (const name of [/^Pending pins/, /^Stale/, /^Duplicates/, /^Recent 24h/, /^Untyped/]) {
      fireEvent.click(screen.getByRole('button', { name }))
      await waitFor(() => expect(listMemoriesMock).toHaveBeenLastCalledWith(expect.objectContaining({ pinnedFirst: true })))
    }
  })

  it('keeps pinned_first with the project filter, so the pinned group follows the project', async () => {
    renderPage()
    const input = await screen.findByLabelText('Project')
    await waitFor(() => expect(adminApi.listProjects).toHaveBeenCalled())

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'hippocampus (12)' } })

    await waitFor(() =>
      expect(listMemoriesMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ pinnedFirst: true, project: 'hash-hippo', typeMissing: true, page: 1 }),
      ),
    )
  })

  it('explains that pinned memories matching the queue and filters come first, and heads the pinned group', async () => {
    listMemoriesMock.mockResolvedValue({
      ...listResponse([
        memory({ memory_id: 'wp-1', content: 'Pinned in queue.', metadata: { type: 'decision', pinned: true } }),
        memory({ memory_id: 'wp-2', content: 'Plain in queue.', metadata: null }),
      ]),
      pinned_total: 1,
    })
    renderPage()

    expect(await screen.findByText('Pinned in queue.')).toBeInTheDocument()
    expect(screen.getByText('Pinned memories that match the current queue and filters are listed first.')).toBeInTheDocument()
    expect(groupHeadings()).toEqual(['Pinned (1)', 'Other memories'])
  })

  it('moves a row into the pinned group after its Pin reloads the queue', async () => {
    sessionStorage.setItem('hippocampus.adminToken', 'stored')
    listMemoriesMock
      .mockResolvedValueOnce({ ...listResponse([memory({ memory_id: 'wm-1', content: 'Queue row.', metadata: null })]), pinned_total: 0 })
      .mockResolvedValueOnce({
        ...listResponse([memory({ memory_id: 'wm-1', content: 'Queue row.', metadata: { pinned: true } })]),
        pinned_total: 1,
      })
    setPinnedMock.mockResolvedValue({} as never)
    renderPage()
    await screen.findByText('Queue row.')
    expect(groupHeadings()).toEqual([])

    fireEvent.click(within(rowOf('wm-1')).getByRole('button', { name: 'Pin' }))

    await waitFor(() => expect(setPinnedMock).toHaveBeenCalledWith('wm-1', 'approve'))
    await waitFor(() => expect(groupHeadings()).toEqual(['Pinned (1)']))
  })
})
