import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import '@testing-library/jest-dom/vitest'

import { PendingPinsPage } from './pending-pins-page.tsx'
import type { AdminMemorySummary, PinnedFilter } from '../lib/api/types.ts'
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
    triageMemory: vi.fn(),
  },
}))

import { adminApi } from '../lib/api/admin.ts'

const listMemoriesMock = vi.mocked(adminApi.listMemories)
const setPinnedMock = vi.mocked(adminApi.setPinned)

const HASH_ALPHA = 'a1b2c3d4e5f6a1b2c3d4e5f6'
const HASH_BETA = 'b1b2c3d4e5f6b1b2c3d4e5f6'
const DAY = 86_400_000

type PinOptions = {
  state: true | 'pending'
  project?: { hash: string; name: string } | null
  scopeId?: string
  createdDaysAgo?: number
  overview?: boolean
}

/** A pinned or pending memory. A project memory carries `project`; `project: null` leaves it without one. */
function pinMemory(id: string, content: string, options: PinOptions): AdminMemorySummary {
  const project = options.project === undefined ? { hash: HASH_ALPHA, name: 'Alpha', source: 'alias' as const } : options.project
  return {
    memory_id: id,
    scope: 'user',
    scope_id: options.scopeId ?? (project ? `alice:project:${project.hash}` : 'alice'),
    content,
    metadata: {
      type: 'decision',
      pinned: options.state,
      ...(options.overview ? { capture_kind: 'overview' } : {}),
    },
    popularity: { total_visits: 0, visit_ratio: 0 },
    freshness: {
      last_visited_at: null,
      never_visited: true,
      created_at: new Date(Date.now() - (options.createdDaysAgo ?? 1) * DAY).toISOString(),
      decay_half_life_days: null,
      ttl_expires_at: null,
    },
    project: project ? { ...project, source: 'alias' } : undefined,
  }
}

/** Serves `pinned=true` and `pinned=pending` from the given lists, paged the way the server does. */
function mockQueues({ pinned = [], pending = [] }: { pinned?: AdminMemorySummary[]; pending?: AdminMemorySummary[] }) {
  listMemoriesMock.mockImplementation(async (filters) => {
    const items = filters.pinned === ('true' satisfies PinnedFilter) ? pinned : pending
    const page = filters.page ?? 1
    const pageSize = filters.pageSize ?? 100
    return {
      items: items.slice((page - 1) * pageSize, page * pageSize),
      page,
      page_size: pageSize,
      total_items: items.length,
      total_pages: Math.max(1, Math.ceil(items.length / pageSize)),
    }
  })
}

function renderPage() {
  return render(
    <MemoryRouter>
      <PendingPinsPage />
    </MemoryRouter>,
  )
}

/** The section for one project, found by its heading. */
function sectionFor(name: string): HTMLElement {
  return screen.getByRole('heading', { name }).closest('section') as HTMLElement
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

  it('loads approved and pending pins at page size 100 and shows the summary', async () => {
    mockQueues({
      pinned: [pinMemory('a1', 'Alpha approved.', { state: true })],
      pending: [pinMemory('a2', 'Alpha waiting.', { state: 'pending' })],
    })

    renderPage()

    expect(await screen.findByText('Alpha approved.')).toBeInTheDocument()
    expect(screen.getByText('Alpha waiting.')).toBeInTheDocument()
    expect(screen.getByText('1 pinned · 1 pending review · 1 project')).toBeInTheDocument()
    const filters = listMemoriesMock.mock.calls.map((call) => call[0])
    expect(filters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ pinned: 'true', pageSize: 100 }),
        expect.objectContaining({ pinned: 'pending', pageSize: 100 }),
      ]),
    )
  })

  it('groups pins by project, puts Global first, then sorts by pending count and name', async () => {
    mockQueues({
      pinned: [
        pinMemory('g1', 'Global pin.', { state: true, project: null, scopeId: 'alice:global' }),
        pinMemory('z1', 'Zeta pin.', { state: true, project: { hash: HASH_BETA, name: 'Zeta' } }),
        pinMemory('o1', 'Orphan pin.', { state: true, project: null, scopeId: 'alice' }),
      ],
      pending: [
        pinMemory('a1', 'Alpha request one.', { state: 'pending' }),
        pinMemory('a2', 'Alpha request two.', { state: 'pending' }),
      ],
    })

    renderPage()
    await screen.findByText('Global pin.')

    const headings = screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent)
    expect(headings).toEqual(['Global', 'Alpha', 'Other', 'Zeta'])
    expect(within(sectionFor('Global')).getByText('Global pin.')).toBeInTheDocument()
    expect(within(sectionFor('Alpha')).getByText('Alpha request one.')).toBeInTheDocument()
    expect(within(sectionFor('Other')).getByText('Orphan pin.')).toBeInTheDocument()
    expect(within(sectionFor('Alpha')).getByRole('link', { name: 'Alpha' })).toHaveAttribute('href', `/library?project=${HASH_ALPHA}`)
  })

  it('shows a project with only pending requests, and a project with only pins', async () => {
    mockQueues({
      pinned: [pinMemory('z1', 'Zeta pin.', { state: true, project: { hash: HASH_BETA, name: 'Zeta' } })],
      pending: [pinMemory('a1', 'Alpha request.', { state: 'pending' })],
    })

    renderPage()
    await screen.findByText('Alpha request.')

    expect(within(sectionFor('Alpha')).getByText('Nothing pinned here yet.')).toBeInTheDocument()
    expect(within(sectionFor('Zeta')).getByText('Nothing waiting for review.')).toBeInTheDocument()
  })

  it('marks the overview first and the newest after it, and flags pins beyond the five slots', async () => {
    const pins = [
      pinMemory('n1', 'Newest pin.', { state: true, createdDaysAgo: 1 }),
      pinMemory('n2', 'Second pin.', { state: true, createdDaysAgo: 2 }),
      pinMemory('n3', 'Third pin.', { state: true, createdDaysAgo: 3 }),
      pinMemory('n4', 'Fourth pin.', { state: true, createdDaysAgo: 4 }),
      pinMemory('n5', 'Fifth pin.', { state: true, createdDaysAgo: 5 }),
      pinMemory('ov', 'Project overview.', { state: true, createdDaysAgo: 30, overview: true }),
    ]
    mockQueues({ pinned: pins })

    renderPage()
    await screen.findByText('Project overview.')

    const section = sectionFor('Alpha')
    expect(within(section).getByText('Injected 5 of 5 slots')).toBeInTheDocument()
    expect(within(section).getByText('1 pin is over the 5-slot limit and not injected. The oldest pins go first; unpin one to make room.')).toBeInTheDocument()

    const pinnedList = within(section).getByRole('list', { name: 'Pinned: Alpha' })
    const rows = within(pinnedList).getAllByRole('listitem')
    expect(rows.map((row) => row.querySelector('.memory-row-text')?.textContent)).toEqual([
      'Project overview.',
      'Newest pin.',
      'Second pin.',
      'Third pin.',
      'Fourth pin.',
      'Fifth pin.',
    ])
    expect(within(rows[0]).getByText('overview')).toBeInTheDocument()
    expect(within(rows[0]).queryByText('Not injected (over the 5-slot limit)')).not.toBeInTheDocument()
    expect(within(rows[5]).getByText('Not injected (over the 5-slot limit)')).toBeInTheDocument()
    expect(within(rows[4]).queryByText('Not injected (over the 5-slot limit)')).not.toBeInTheDocument()
  })

  it('shows the slot count without a warning under the limit', async () => {
    mockQueues({
      pinned: [pinMemory('n1', 'Only pin.', { state: true }), pinMemory('n2', 'Another pin.', { state: true })],
    })

    renderPage()
    await screen.findByText('Only pin.')

    expect(within(sectionFor('Alpha')).getByText('Injected 2 of 5 slots')).toBeInTheDocument()
    expect(screen.queryByText(/over the 5-slot limit and not injected/)).not.toBeInTheDocument()
  })

  it('"Needs review" hides projects without pending requests and keeps the toggle pressed', async () => {
    mockQueues({
      pinned: [pinMemory('z1', 'Zeta pin.', { state: true, project: { hash: HASH_BETA, name: 'Zeta' } })],
      pending: [pinMemory('a1', 'Alpha request.', { state: 'pending' })],
    })

    renderPage()
    await screen.findByText('Alpha request.')
    const toggle = screen.getByRole('button', { name: 'Needs review' })
    expect(toggle).toHaveAttribute('aria-pressed', 'false')

    fireEvent.click(toggle)

    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByText('Zeta pin.')).not.toBeInTheDocument()
    expect(screen.getByText('Alpha request.')).toBeInTheDocument()
    expect(screen.getByText('1 pinned · 1 pending review · 2 projects')).toBeInTheDocument()
  })

  it('"Needs review" with nothing pending says so', async () => {
    mockQueues({ pinned: [pinMemory('z1', 'Zeta pin.', { state: true })] })

    renderPage()
    await screen.findByText('Zeta pin.')
    fireEvent.click(screen.getByRole('button', { name: 'Needs review' }))

    expect(screen.getByText('No project has pending pins.')).toBeInTheDocument()
    expect(screen.queryByText('Zeta pin.')).not.toBeInTheDocument()
  })

  it('the project select shows one project and "All projects" restores the list', async () => {
    mockQueues({
      pinned: [
        pinMemory('a1', 'Alpha pin.', { state: true }),
        pinMemory('z1', 'Zeta pin.', { state: true, project: { hash: HASH_BETA, name: 'Zeta' } }),
      ],
    })

    renderPage()
    await screen.findByText('Alpha pin.')
    const select = screen.getByLabelText('Project')

    fireEvent.change(select, { target: { value: `project:${HASH_BETA}` } })

    expect(screen.queryByText('Alpha pin.')).not.toBeInTheDocument()
    expect(screen.getByText('Zeta pin.')).toBeInTheDocument()

    fireEvent.change(select, { target: { value: '' } })
    expect(screen.getByText('Alpha pin.')).toBeInTheDocument()
  })

  it('approves a pending request and reloads without losing the Needs review filter', async () => {
    mockQueues({ pending: [pinMemory('p1', 'Approve me.', { state: 'pending' })] })
    renderPage()
    await screen.findByText('Approve me.')
    fireEvent.click(screen.getByRole('button', { name: 'Needs review' }))

    setPinnedMock.mockResolvedValue(pinMemory('p1', 'Approve me.', { state: true }))
    mockQueues({ pinned: [pinMemory('p1', 'Approve me.', { state: true })] })
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))

    await waitFor(() => {
      expect(setPinnedMock).toHaveBeenCalledWith('p1', 'approve')
    })
    expect(await screen.findByText('No project has pending pins.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Needs review' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('1 pinned · 0 pending review · 1 project')).toBeInTheDocument()
  })

  it('rejects a pending request', async () => {
    mockQueues({ pending: [pinMemory('p9', 'Reject me.', { state: 'pending' })] })
    setPinnedMock.mockResolvedValue(pinMemory('p9', 'Reject me.', { state: 'pending' }))

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }))

    await waitFor(() => {
      expect(setPinnedMock).toHaveBeenCalledWith('p9', 'reject')
    })
    await waitFor(() => {
      expect(listMemoriesMock.mock.calls.length).toBeGreaterThanOrEqual(4)
    })
  })

  it('unpins an approved pin and reloads the pinned list', async () => {
    mockQueues({ pinned: [pinMemory('u1', 'Unpin me.', { state: true })] })
    setPinnedMock.mockResolvedValue(pinMemory('u1', 'Unpin me.', { state: true }))
    listMemoriesMock.mockClear()

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Unpin' }))

    await waitFor(() => {
      expect(setPinnedMock).toHaveBeenCalledWith('u1', 'unpin')
    })
    await waitFor(() => {
      expect(listMemoriesMock.mock.calls.length).toBeGreaterThanOrEqual(4)
    })
  })

  it('shows the error and keeps the memory listed when an action fails', async () => {
    mockQueues({ pending: [pinMemory('p1', 'Still pending.', { state: 'pending' })] })
    setPinnedMock.mockRejectedValue(new Error('backend exploded'))

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }))

    expect(await screen.findByText('backend exploded')).toBeInTheDocument()
    expect(screen.getByText('Still pending.')).toBeInTheDocument()
  })

  it('asks for the token on the first decision, saves it to sessionStorage only, and resumes the action', async () => {
    sessionStorage.clear()
    mockQueues({ pending: [pinMemory('p1', 'Needs a token.', { state: 'pending' })] })
    setPinnedMock.mockResolvedValue(pinMemory('p1', 'Needs a token.', { state: true }))

    renderPage()
    expect(screen.queryByLabelText('Admin token')).not.toBeInTheDocument()

    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }))
    expect(setPinnedMock).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText('Admin token'), { target: { value: '  s3cret  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save token' }))

    expect(sessionStorage.getItem('hippocampus.adminToken')).toBe('s3cret')
    expect(localStorage.length).toBe(0)
    await waitFor(() => {
      expect(setPinnedMock).toHaveBeenCalledWith('p1', 'approve')
    })
  })

  it('clears a stored token, and the next decision asks for it again', async () => {
    sessionStorage.setItem('hippocampus.adminToken', 'kept-for-now')
    mockQueues({ pinned: [pinMemory('u1', 'Clear me.', { state: true })] })

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Clear token' }))

    expect(sessionStorage.getItem('hippocampus.adminToken')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Unpin' }))
    expect(await screen.findByLabelText('Admin token')).toBeInTheDocument()
    expect(setPinnedMock).not.toHaveBeenCalled()
  })

  it('on 401 shows the rejected-token message, drops the token, and prompts again', async () => {
    sessionStorage.setItem('hippocampus.adminToken', 'wrong')
    mockQueues({ pending: [pinMemory('p1', 'Wrong token.', { state: 'pending' })] })
    setPinnedMock.mockRejectedValue(new ApiError('Request failed for /admin/memories/p1/pin', 401, null))

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }))

    expect(await screen.findByText(/Admin token rejected/)).toBeInTheDocument()
    expect(sessionStorage.getItem('hippocampus.adminToken')).toBeNull()
    expect(screen.getByLabelText('Admin token')).toBeInTheDocument()
  })

  it('shows the not-configured message on 503 and keeps the token', async () => {
    sessionStorage.setItem('hippocampus.adminToken', 'fine')
    mockQueues({ pinned: [pinMemory('u1', 'Server has no token.', { state: true })] })
    setPinnedMock.mockRejectedValue(new ApiError('Request failed', 503, null))

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Unpin' }))

    expect(await screen.findByText('pin approval disabled: set MEM0_ADMIN_TOKEN')).toBeInTheDocument()
    expect(sessionStorage.getItem('hippocampus.adminToken')).toBe('fine')
  })

  it('shows the empty state with links when nothing is pinned or pending', async () => {
    mockQueues({})

    renderPage()

    expect(await screen.findByText(/Nothing is pinned yet\./)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Library' })).toHaveAttribute('href', '/library')
    expect(screen.getByRole('link', { name: 'Worklist' })).toHaveAttribute('href', '/worklist')
  })

  it('shows the loading state, then the error with a retry', async () => {
    listMemoriesMock.mockRejectedValueOnce(new Error('network down')).mockResolvedValue({
      items: [],
      page: 1,
      page_size: 100,
      total_items: 0,
      total_pages: 1,
    })

    renderPage()
    expect(screen.getByText('Loading pins…')).toBeInTheDocument()
    expect(await screen.findByText('network down')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText(/Nothing is pinned yet\./)).toBeInTheDocument()
  })

  it('loads every page when there are more than 100 pins', async () => {
    const pinned = Array.from({ length: 150 }, (_, index) => pinMemory(`bulk-${index}`, `Bulk pin ${index}.`, { state: true }))
    mockQueues({ pinned })

    renderPage()

    expect(await screen.findByText('150 pinned · 0 pending review · 1 project')).toBeInTheDocument()
    const pinnedPages = listMemoriesMock.mock.calls
      .map((call) => call[0])
      .filter((filters) => filters.pinned === 'true')
      .map((filters) => filters.page)
    expect(pinnedPages.sort()).toEqual([1, 2])
    expect(within(sectionFor('Alpha')).getByText('Injected 5 of 5 slots')).toBeInTheDocument()
  })
})

describe('PendingPinsPage triage', () => {
  beforeEach(() => {
    listMemoriesMock.mockReset()
    sessionStorage.clear()
  })

  it('offers Triage on each pending request and each approved pin', async () => {
    mockQueues({
      pinned: [pinMemory('u1', 'Approved one.', { state: true })],
      pending: [pinMemory('p1', 'First pending.', { state: 'pending' })],
    })

    renderPage()

    const pendingRow = (await screen.findByText('First pending.')).closest('li') as HTMLElement
    expect(within(pendingRow).getByRole('button', { name: 'Triage' })).toBeInTheDocument()
    expect(within(pendingRow).getByRole('button', { name: 'Approve' })).toBeInTheDocument()
    const pinnedRow = screen.getByText('Approved one.').closest('li') as HTMLElement
    expect(within(pinnedRow).getByRole('button', { name: 'Triage' })).toBeInTheDocument()
  })
})
