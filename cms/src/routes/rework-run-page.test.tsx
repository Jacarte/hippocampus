import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes } from 'react-router-dom'

import { ReworkRunPage } from './rework-run-page.tsx'
import { REWORK_PROPOSAL_SORTS, RUN_POLL_MS } from '../lib/rework.ts'
import { ApiError } from '../lib/api/client.ts'
import type {
  ReworkBulk,
  ReworkProposal,
  ReworkProposalFilters,
  ReworkProposalPage,
  ReworkProposalStatus,
  ReworkRun,
  ReworkRunCounts,
} from '../lib/api/types.ts'

vi.mock('../lib/api/admin.ts', () => ({
  adminApi: {
    getReworkRun: vi.fn(),
    cancelReworkRun: vi.fn(),
    startReworkBulk: vi.fn(),
    cancelReworkBulk: vi.fn(),
    listReworkProposals: vi.fn(),
    applyReworkProposal: vi.fn(),
    rejectReworkProposal: vi.fn(),
    undoReworkProposal: vi.fn(),
    reopenReworkProposal: vi.fn(),
    deleteReworkProposal: vi.fn(),
    setPinned: vi.fn(),
  },
}))

import { adminApi } from '../lib/api/admin.ts'

const TOKEN_KEY = 'hippocampus.adminToken'
const RUN_ID = 'run-1234abcd'

const UPDATE_PROPOSAL: ReworkProposal = {
  id: 'p1',
  run_id: RUN_ID,
  action: 'UPDATE',
  reason: 'Same fact, newer version number.',
  confidence: 0.82,
  items: [{ memory_id: 'm1', text: 'Uses Vite 5 for builds', project: { hash: 'hash-hippo', name: 'hippocampus' } }],
  new_text: 'Uses Vite 6 for builds',
  status: 'pending',
}

const DROP_PROPOSAL: ReworkProposal = {
  id: 'p2',
  run_id: RUN_ID,
  action: 'DROP',
  reason: 'Stale duplicate of a newer note.',
  confidence: 0.91,
  items: [{ memory_id: 'm2', text: 'Old note about the cron job', project: null }],
  new_text: null,
  status: 'pending',
}

const APPLIED_KEEP: ReworkProposal = {
  id: 'p3',
  run_id: RUN_ID,
  action: 'KEEP',
  reason: 'Already accurate.',
  confidence: null,
  items: [{ memory_id: 'm3', text: 'Keep this', project: null }],
  new_text: null,
  status: 'applied',
}

const MERGE_PROPOSAL: ReworkProposal = {
  id: 'p5',
  run_id: RUN_ID,
  action: 'MERGE',
  reason: 'Two notes on the same Vite setup.',
  confidence: 0.7,
  items: [
    { memory_id: 'm5a', text: 'Vite setup uses port 5173', project: { hash: 'hash-hippo', name: 'hippocampus' } },
    { memory_id: 'm5b', text: 'Vite dev server listens on 5173', project: null },
  ],
  new_text: 'Vite dev server listens on port 5173',
  status: 'pending',
}

const REJECTED_DROP: ReworkProposal = {
  id: 'p4',
  run_id: RUN_ID,
  action: 'DROP',
  reason: 'Superseded by a newer note.',
  confidence: 0.66,
  items: [{ memory_id: 'm4', text: 'Old cron note', project: null }],
  new_text: null,
  status: 'rejected',
}

/** The stored proposals and bulk state; the mocks answer from them, so a decision shows up in the next read. */
let proposals: ReworkProposal[] = []
let bulk: ReworkBulk | null = null

function countsOf(items: ReworkProposal[]): ReworkRunCounts {
  const counts: ReworkRunCounts = { pending: 0, applied: 0, rejected: 0, deleted: 0, error: 0, undone: 0 }
  for (const item of items) counts[item.status] += 1
  return counts
}

function currentRun(): ReworkRun {
  return {
    id: RUN_ID,
    state: 'done',
    scope: { kind: 'project', project: { hash: 'hash-hippo', name: 'hippocampus' }, memory_count: 3 },
    created_at: new Date().toISOString(),
    finished_at: new Date().toISOString(),
    groups_total: 2,
    groups_done: 2,
    calls: 2,
    call_cap: 100,
    proposals: countsOf(proposals),
    bulk,
  }
}

function proposalPage(filters: ReworkProposalFilters): ReworkProposalPage {
  const status: ReworkProposalStatus | undefined = filters.status
  const items = proposals.filter((item) => status === undefined || item.status === status)
  return { items, page: 1, page_size: 20, total_items: items.length, counts: countsOf(proposals) }
}

function renderPage(path = `/rework/${RUN_ID}`) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/rework/:runId" element={<ReworkRunPage />} />
        <Route path="/rework" element={<p>runs list</p>} />
      </Routes>
    </MemoryRouter>,
  )
}

/** The run's header and the proposal list are both read: the tab counts show once the list has its first page. */
async function waitForList() {
  expect(await screen.findByRole('heading', { name: 'hippocampus' })).toBeInTheDocument()
  await screen.findByRole('button', { name: /^Pending \d+$/ })
}

function row(action: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`.rework-row[data-action="${action}"]`)
  if (!element) throw new Error(`no ${action} row`)
  return element
}

describe('ReworkRunPage header and progress', () => {
  beforeEach(() => {
    proposals = [UPDATE_PROPOSAL, DROP_PROPOSAL, APPLIED_KEEP]
    bulk = null
    vi.mocked(adminApi.getReworkRun).mockImplementation(() => Promise.resolve(currentRun()))
    vi.mocked(adminApi.listReworkProposals).mockImplementation((filters) => Promise.resolve(proposalPage(filters)))
  })

  afterEach(() => {
    sessionStorage.clear()
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it('shows the run name, the reviewed-of-total progress and the counts', async () => {
    renderPage()

    await waitForList()
    expect(screen.getByText('Reviewed 1 of 3')).toBeInTheDocument()
    expect(screen.getByText('2 pending · 1 applied · 0 rejected')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: '2 pending · 1 applied · 0 rejected' })).toBeInTheDocument()
  })

  it('labels each filter with its count and shows pending by default', async () => {
    renderPage()
    await waitForList()

    for (const label of ['Pending 2', 'Applied 1', 'Rejected 0', 'Errors 0', 'All 3']) {
      expect(screen.getByRole('button', { name: label })).toBeInTheDocument()
    }
    expect(screen.getByRole('button', { name: 'Pending 2' })).toHaveAttribute('aria-pressed', 'true')
    expect(document.querySelectorAll('.rework-row')).toHaveLength(2)
    expect(adminApi.listReworkProposals).toHaveBeenCalledWith(expect.objectContaining({ runId: RUN_ID, status: 'pending', page: 1 }))
  })

  it('switches filter and sort, and reads the list with them', async () => {
    renderPage()
    await waitForList()

    fireEvent.click(screen.getByRole('button', { name: 'Applied 1' }))
    expect(await screen.findByText('Already accurate.')).toBeInTheDocument()
    expect(adminApi.listReworkProposals).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'applied', page: 1 }))

    const sortOptions = within(screen.getByLabelText('Sort')).getAllByRole('option') as HTMLOptionElement[]
    expect(sortOptions.map((option) => option.value)).toEqual(['', ...REWORK_PROPOSAL_SORTS])

    fireEvent.change(screen.getByLabelText('Sort'), { target: { value: 'confidence_asc' } })
    await waitFor(() => expect(adminApi.listReworkProposals).toHaveBeenLastCalledWith(expect.objectContaining({ sort: 'confidence_asc' })))
  })

  it('says the pin went back to pending when a single apply changed an approved pin', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    vi.mocked(adminApi.applyReworkProposal).mockResolvedValueOnce({ status: 'applied', pin_demoted: true })
    renderPage()
    await waitForList()

    fireEvent.click(within(row('UPDATE')).getByRole('button', { expanded: false }))
    fireEvent.click(within(row('UPDATE')).getByRole('button', { name: 'Apply' }))

    expect(
      await screen.findByText('Applied UPDATE. This pin returned to pending because its text changed. Approve it again in Pins.'),
    ).toBeInTheDocument()
  })

  it('shows the empty line for a filter with nothing in it', async () => {
    renderPage()
    await waitForList()

    fireEvent.click(screen.getByRole('button', { name: 'Errors 0' }))

    expect(await screen.findByText('No proposals with errors.')).toBeInTheDocument()
  })

  it('updates the header counts at once when one proposal is rejected', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    vi.mocked(adminApi.rejectReworkProposal).mockImplementation((id) => {
      proposals = proposals.map((item) => (item.id === id ? { ...item, status: 'rejected' } : item))
      return Promise.resolve({ status: 'rejected' })
    })
    renderPage()
    await waitForList()
    expect(screen.getByText('Reviewed 1 of 3')).toBeInTheDocument()

    fireEvent.click(within(row('DROP')).getByRole('button', { expanded: false }))
    fireEvent.click(within(row('DROP')).getByRole('button', { name: 'Reject' }))

    expect(await screen.findByText('Reviewed 2 of 3')).toBeInTheDocument()
    expect(screen.getByText('1 pending · 1 applied · 1 rejected')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Pending 1' })).toBeInTheDocument()
  })

  it('shows Showing a–b of TOTAL under the list', async () => {
    renderPage()
    await waitForList()

    expect(screen.getByText('Showing 1–2 of 2')).toBeInTheDocument()
  })
})

describe('ReworkRunPage proposal rows', () => {
  beforeEach(() => {
    proposals = [UPDATE_PROPOSAL, DROP_PROPOSAL]
    bulk = null
    vi.mocked(adminApi.getReworkRun).mockImplementation(() => Promise.resolve(currentRun()))
    vi.mocked(adminApi.listReworkProposals).mockImplementation((filters) => Promise.resolve(proposalPage(filters)))
    vi.mocked(adminApi.applyReworkProposal).mockImplementation((id) => {
      proposals = proposals.map((item) => (item.id === id ? { ...item, status: 'applied' } : item))
      return Promise.resolve({ status: 'applied', pin_demoted: false })
    })
  })

  afterEach(() => {
    sessionStorage.clear()
    vi.clearAllMocks()
  })

  it('offers Triage on each memory of an opened proposal, and in its pin and delete confirms', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    renderPage()
    await waitForList()

    fireEvent.click(within(row('UPDATE')).getByRole('button', { expanded: false }))
    expect(within(row('UPDATE')).getByRole('button', { name: 'Triage' })).toBeInTheDocument()

    fireEvent.click(within(row('UPDATE')).getByRole('button', { name: 'Pin memories…' }))
    const pinDialog = await screen.findByRole('alertdialog')
    expect(within(pinDialog).getByRole('button', { name: 'Triage' })).toBeInTheDocument()
    fireEvent.click(within(pinDialog).getByRole('button', { name: 'Cancel' }))

    fireEvent.click(within(row('UPDATE')).getByRole('button', { name: 'Delete memories…' }))
    const deleteDialog = await screen.findByRole('alertdialog')
    expect(within(deleteDialog).getByRole('button', { name: 'Triage' })).toBeInTheDocument()
  })

  it('shows rows collapsed: action, one-line reason, confidence and memory count, without the diff', async () => {
    renderPage()
    await waitForList()

    expect(row('UPDATE')).toHaveTextContent('UPDATE')
    expect(row('UPDATE')).toHaveTextContent('Same fact, newer version number.')
    expect(row('UPDATE')).toHaveTextContent('confidence 0.82')
    expect(row('UPDATE')).toHaveTextContent('1 memory')
    expect(row('UPDATE').querySelector('.rework-detail')).toBeNull()
    expect(row('UPDATE').querySelector('del.diff-removed')).toBeNull()
  })

  it('expands one row in place and closes the one that was open', async () => {
    renderPage()
    await waitForList()

    fireEvent.click(within(row('UPDATE')).getByRole('button', { expanded: false }))
    expect(within(row('UPDATE')).getByRole('button', { expanded: true })).toBeInTheDocument()
    expect(row('UPDATE').querySelector('[aria-label="Current text"] del.diff-removed')).toHaveTextContent('5')
    expect(within(row('UPDATE')).getByLabelText('New text')).toHaveValue('Uses Vite 6 for builds')

    fireEvent.click(within(row('DROP')).getByRole('button', { expanded: false }))
    expect(row('UPDATE').querySelector('.rework-detail')).toBeNull()
    expect(row('DROP').querySelector('.rework-detail')).not.toBeNull()
  })

  it('asks for the token before applying, and sends nothing when none is stored', async () => {
    renderPage()
    await waitForList()

    fireEvent.click(within(row('UPDATE')).getByRole('button', { expanded: false }))
    fireEvent.click(within(row('UPDATE')).getByRole('button', { name: 'Apply' }))

    expect(screen.getByLabelText('Admin token')).toBeInTheDocument()
    expect(adminApi.applyReworkProposal).not.toHaveBeenCalled()
  })

  it('applies an edited new text, closes the row and reads the run again', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    renderPage()
    await waitForList()
    const runReadsBefore = vi.mocked(adminApi.getReworkRun).mock.calls.length

    fireEvent.click(within(row('UPDATE')).getByRole('button', { expanded: false }))
    fireEvent.change(within(row('UPDATE')).getByLabelText('New text'), { target: { value: 'Uses Vite 7 for builds' } })
    fireEvent.click(within(row('UPDATE')).getByRole('button', { name: 'Apply' }))

    await waitFor(() => expect(adminApi.applyReworkProposal).toHaveBeenCalledWith('p1', 'Uses Vite 7 for builds'))
    expect(await screen.findByText('Applied UPDATE.')).toBeInTheDocument()
    expect(vi.mocked(adminApi.getReworkRun).mock.calls.length).toBeGreaterThan(runReadsBefore)
    expect(await screen.findByText('Reviewed 1 of 2')).toBeInTheDocument()
  })

  it('shows the Undo button, not Apply, on an applied row', async () => {
    proposals = [APPLIED_KEEP]
    renderPage(`/rework/${RUN_ID}`)
    await waitForList()
    fireEvent.click(screen.getByRole('button', { name: 'Applied 1' }))
    fireEvent.click(await screen.findByRole('button', { expanded: false, name: /KEEP/ }))

    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Apply' })).not.toBeInTheDocument()
  })

  it('shows the load error of the run with a retry', async () => {
    vi.mocked(adminApi.getReworkRun).mockRejectedValueOnce(new Error('server unreachable'))
    renderPage()

    expect(await screen.findByText('Could not read this run: server unreachable')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })
})

describe('ReworkRunPage bulk decisions', () => {
  beforeEach(() => {
    proposals = [UPDATE_PROPOSAL, DROP_PROPOSAL]
    bulk = null
    vi.mocked(adminApi.getReworkRun).mockImplementation(() => Promise.resolve(currentRun()))
    vi.mocked(adminApi.listReworkProposals).mockImplementation((filters) => Promise.resolve(proposalPage(filters)))
  })

  afterEach(() => {
    sessionStorage.clear()
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it('asks for the token before the bulk confirm, and sends nothing when none is stored', async () => {
    renderPage()
    await waitForList()

    fireEvent.click(screen.getByRole('button', { name: 'Apply all pending (2)' }))

    expect(screen.getByLabelText('Admin token')).toBeInTheDocument()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(adminApi.startReworkBulk).not.toHaveBeenCalled()
  })

  it('confirms with the exact count and the action counts, warns on DROP and MERGE, then starts the bulk apply', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    vi.mocked(adminApi.startReworkBulk).mockResolvedValue({ bulk: { action: 'apply', state: 'running', total: 2, done: 0, failed: 0, failed_reasons: {}, pins_demoted: 0 } })
    renderPage()
    await waitForList()

    fireEvent.click(screen.getByRole('button', { name: 'Apply all pending (2)' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText('Apply 2 pending proposals?')).toBeInTheDocument()
    expect(await within(dialog).findByText('1 UPDATE and 1 DROP.')).toBeInTheDocument()
    expect(within(dialog).getByRole('note')).toHaveTextContent('This run includes 1 DROP.')
    expect(within(dialog).getByText('If a proposal changes the text of an approved pin, that pin goes back to pending review.')).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply 2' }))

    await waitFor(() => expect(adminApi.startReworkBulk).toHaveBeenCalledWith(RUN_ID, 'apply'))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('rejects every pending proposal of the run with a reject bulk', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    vi.mocked(adminApi.startReworkBulk).mockResolvedValue({ bulk: { action: 'reject', state: 'running', total: 2, done: 0, failed: 0, failed_reasons: {}, pins_demoted: 0 } })
    renderPage()
    await waitForList()

    fireEvent.click(screen.getByRole('button', { name: 'Reject all pending (2)' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText('Reject 2 pending proposals?')).toBeInTheDocument()
    expect(within(dialog).queryByRole('note')).not.toBeInTheDocument()
    expect(within(dialog).queryByText(/approved pin/)).not.toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reject 2' }))

    await waitFor(() => expect(adminApi.startReworkBulk).toHaveBeenCalledWith(RUN_ID, 'reject'))
  })

  it('shows live progress from the bulk object, polling every poll interval, then a summary and fresh counts', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    vi.mocked(adminApi.startReworkBulk).mockImplementation(() => {
      const started: ReworkBulk = { action: 'apply', state: 'running', total: 2, done: 0, failed: 0, failed_reasons: {}, pins_demoted: 0 }
      bulk = started
      return Promise.resolve({ bulk: started })
    })
    renderPage()
    await waitForList()

    fireEvent.click(screen.getByRole('button', { name: 'Apply all pending (2)' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Apply 2' }))

    expect(await screen.findByText('Applying 0 of 2')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Apply all pending (2)' })).toBeDisabled()

    // The server finishes the bulk: one proposal applied, one skipped as stale.
    proposals = [{ ...UPDATE_PROPOSAL, status: 'applied' }, DROP_PROPOSAL]
    bulk = { action: 'apply', state: 'done', total: 2, done: 2, failed: 1, failed_reasons: {}, pins_demoted: 1 }
    await act(async () => {
      vi.advanceTimersByTime(RUN_POLL_MS)
    })

    expect(await screen.findByText('Applied 1, skipped 1. 1 approved pin returned to pending.')).toBeInTheDocument()
    expect(screen.getByText('Reviewed 1 of 2')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Apply all pending (1)' })).toBeEnabled()
  })

  it('stops reading the run once the bulk is no longer running', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    bulk = { action: 'reject', state: 'done', total: 2, done: 2, failed: 0, failed_reasons: {}, pins_demoted: 0 }
    renderPage()
    await screen.findByText('Rejected 2.')
    const reads = vi.mocked(adminApi.getReworkRun).mock.calls.length

    await act(async () => {
      vi.advanceTimersByTime(RUN_POLL_MS * 3)
    })

    expect(vi.mocked(adminApi.getReworkRun).mock.calls.length).toBe(reads)
  })

  it('cancels a running bulk with the token', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    bulk = { action: 'apply', state: 'running', total: 2, done: 1, failed: 0, failed_reasons: {}, pins_demoted: 0 }
    vi.mocked(adminApi.cancelReworkBulk).mockImplementation(() => {
      const started: ReworkBulk = { action: 'apply', state: 'cancelled', total: 2, done: 1, failed: 0, failed_reasons: {}, pins_demoted: 0 }
      bulk = started
      return Promise.resolve({ bulk: started })
    })
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))

    expect(await screen.findByText('Cancelled after 1 of 2. Applied 1.')).toBeInTheDocument()
    expect(adminApi.cancelReworkBulk).toHaveBeenCalledWith(RUN_ID)
  })

  it('shows the server reason when a bulk cannot start', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    vi.mocked(adminApi.startReworkBulk).mockRejectedValue(new ApiError('Request failed', 409, { detail: 'a bulk action is already running' }))
    renderPage()
    await waitForList()

    fireEvent.click(screen.getByRole('button', { name: 'Apply all pending (2)' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Apply 2' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('a bulk action is already running')
  })

  it('clears a rejected token and asks for it again', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'stale-token')
    vi.mocked(adminApi.startReworkBulk).mockRejectedValue(new ApiError('Request failed', 401, { detail: 'invalid admin token' }))
    renderPage()
    await waitForList()

    fireEvent.click(screen.getByRole('button', { name: 'Reject all pending (2)' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Reject 2' }))

    expect(await screen.findByLabelText('Admin token')).toBeInTheDocument()
    expect(sessionStorage.getItem(TOKEN_KEY)).toBeNull()
  })

  it('cancels the run itself with the token while it is live', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    vi.mocked(adminApi.getReworkRun).mockImplementation(() => Promise.resolve({ ...currentRun(), state: 'running' }))
    vi.mocked(adminApi.cancelReworkRun).mockResolvedValue({ state: 'cancelled' })
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: 'Cancel run' }))

    await waitFor(() => expect(adminApi.cancelReworkRun).toHaveBeenCalledWith(RUN_ID))
  })
})

describe('ReworkRunPage delete memories', () => {
  beforeEach(() => {
    proposals = [UPDATE_PROPOSAL, MERGE_PROPOSAL]
    bulk = null
    vi.mocked(adminApi.getReworkRun).mockImplementation(() => Promise.resolve(currentRun()))
    vi.mocked(adminApi.listReworkProposals).mockImplementation((filters) => Promise.resolve(proposalPage(filters)))
    vi.mocked(adminApi.deleteReworkProposal).mockImplementation((id, memoryIds) => {
      proposals = proposals.map((item) => (item.id === id ? { ...item, status: 'deleted' } : item))
      return Promise.resolve({ status: 'deleted', deleted: memoryIds.length })
    })
  })

  afterEach(() => {
    sessionStorage.clear()
    vi.clearAllMocks()
  })

  it('asks for the token before the delete confirm, and sends nothing when none is stored', async () => {
    renderPage()
    await waitForList()

    fireEvent.click(within(row('MERGE')).getByRole('button', { expanded: false }))
    fireEvent.click(within(row('MERGE')).getByRole('button', { name: 'Delete memories…' }))

    expect(screen.getByLabelText('Admin token')).toBeInTheDocument()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(adminApi.deleteReworkProposal).not.toHaveBeenCalled()
  })

  it('deletes every memory of a proposal after the confirm names the count', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    renderPage()
    await waitForList()

    fireEvent.click(within(row('MERGE')).getByRole('button', { expanded: false }))
    fireEvent.click(within(row('MERGE')).getByRole('button', { name: 'Delete memories…' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByRole('heading', { name: 'Delete 2 memories?' })).toBeInTheDocument()
    expect(within(dialog).getByText('They can be restored with Undo.')).toBeInTheDocument()
    const boxes = within(dialog).getAllByRole('checkbox')
    expect(boxes).toHaveLength(2)
    expect(boxes.every((box) => (box as HTMLInputElement).checked)).toBe(true)
    expect(within(dialog).getByText('Vite setup uses port 5173')).toBeInTheDocument()
    expect(within(dialog).getByText('hippocampus')).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete 2' }))

    await waitFor(() => expect(adminApi.deleteReworkProposal).toHaveBeenCalledWith('p5', ['m5a', 'm5b']))
    expect(await screen.findByText('Deleted 2 memories.')).toBeInTheDocument()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(await screen.findByText('Reviewed 1 of 2')).toBeInTheDocument()
  })

  it('deletes only the ticked memories and counts them in the title', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    renderPage()
    await waitForList()

    fireEvent.click(within(row('MERGE')).getByRole('button', { expanded: false }))
    fireEvent.click(within(row('MERGE')).getByRole('button', { name: 'Delete memories…' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getAllByRole('checkbox')[1])

    expect(within(dialog).getByRole('heading', { name: 'Delete 1 memory?' })).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete 1' }))

    await waitFor(() => expect(adminApi.deleteReworkProposal).toHaveBeenCalledWith('p5', ['m5a']))
  })

  it('keeps Delete off while no memory is ticked', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    renderPage()
    await waitForList()

    fireEvent.click(within(row('MERGE')).getByRole('button', { expanded: false }))
    fireEvent.click(within(row('MERGE')).getByRole('button', { name: 'Delete memories…' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getAllByRole('checkbox')[0])
    fireEvent.click(within(dialog).getAllByRole('checkbox')[1])

    expect(within(dialog).getByRole('heading', { name: 'Delete 0 memories?' })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Delete 0' })).toBeDisabled()
  })

  it('clears a rejected token, closes the confirm and asks for the token again', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'stale-token')
    vi.mocked(adminApi.deleteReworkProposal).mockRejectedValue(new ApiError('Request failed', 401, { detail: 'invalid admin token' }))
    renderPage()
    await waitForList()

    fireEvent.click(within(row('MERGE')).getByRole('button', { expanded: false }))
    fireEvent.click(within(row('MERGE')).getByRole('button', { name: 'Delete memories…' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete 2' }))

    expect(await screen.findByLabelText('Admin token')).toBeInTheDocument()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(sessionStorage.getItem(TOKEN_KEY)).toBeNull()
    expect(screen.getByText('Admin token rejected. Enter the correct admin token to continue.')).toBeInTheDocument()
  })

  it('offers Delete memories on an applied proposal too, but not on a deleted one', async () => {
    proposals = [{ ...UPDATE_PROPOSAL, status: 'applied' }, { ...MERGE_PROPOSAL, status: 'deleted' }]
    renderPage()
    await waitForList()

    fireEvent.click(screen.getByRole('button', { name: 'Applied 1' }))
    fireEvent.click(await within(await screen.findByRole('list', { name: 'Rework proposals' })).findByRole('button', { expanded: false }))
    expect(screen.getByRole('button', { name: 'Delete memories…' })).toBeInTheDocument()
  })
})

describe('ReworkRunPage deleted and reopened proposals', () => {
  beforeEach(() => {
    proposals = [UPDATE_PROPOSAL, { ...MERGE_PROPOSAL, status: 'deleted' }, REJECTED_DROP]
    bulk = null
    vi.mocked(adminApi.getReworkRun).mockImplementation(() => Promise.resolve(currentRun()))
    vi.mocked(adminApi.listReworkProposals).mockImplementation((filters) => Promise.resolve(proposalPage(filters)))
    vi.mocked(adminApi.reopenReworkProposal).mockImplementation((id) => {
      proposals = proposals.map((item) => (item.id === id ? { ...item, status: 'pending' } : item))
      return Promise.resolve({ status: 'pending' })
    })
    vi.mocked(adminApi.undoReworkProposal).mockImplementation((id) => {
      proposals = proposals.map((item) => (item.id === id ? { ...item, status: 'pending' } : item))
      return Promise.resolve({ status: 'pending' })
    })
  })

  afterEach(() => {
    sessionStorage.clear()
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it('counts deleted proposals as reviewed and names them in the header counts', async () => {
    renderPage()
    await waitForList()

    expect(screen.getByText('Reviewed 2 of 3')).toBeInTheDocument()
    expect(screen.getByText('1 pending · 0 applied · 1 rejected · 1 deleted')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Deleted 1' })).toBeInTheDocument()
  })

  it('lists deleted proposals under the Deleted tab, with a muted state and Undo delete', async () => {
    renderPage()
    await waitForList()

    fireEvent.click(screen.getByRole('button', { name: 'Deleted 1' }))

    const deletedRow = await waitFor(() => row('MERGE'))
    expect(deletedRow).toHaveAttribute('data-status', 'deleted')
    expect(within(deletedRow).getByText('Deleted')).toBeInTheDocument()
    fireEvent.click(within(deletedRow).getByRole('button', { expanded: false }))
    expect(within(deletedRow).getByRole('button', { name: 'Undo delete' })).toBeInTheDocument()
    expect(within(deletedRow).queryByRole('button', { name: 'Delete memories…' })).not.toBeInTheDocument()
    expect(adminApi.listReworkProposals).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'deleted', page: 1 }))
  })

  it('restores a deleted proposal with Undo delete and reads the run again', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    renderPage()
    await waitForList()
    fireEvent.click(screen.getByRole('button', { name: 'Deleted 1' }))

    await waitFor(() => expect(row('MERGE')).toHaveAttribute('data-status', 'deleted'))
    fireEvent.click(within(row('MERGE')).getByRole('button', { expanded: false }))
    fireEvent.click(within(row('MERGE')).getByRole('button', { name: 'Undo delete' }))

    await waitFor(() => expect(adminApi.undoReworkProposal).toHaveBeenCalledWith('p5'))
    expect(await screen.findByText('Undid the delete.')).toBeInTheDocument()
    expect(await screen.findByText('Reviewed 1 of 3')).toBeInTheDocument()
  })

  it('reopens one rejected proposal to pending behind the token', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    renderPage()
    await waitForList()
    fireEvent.click(screen.getByRole('button', { name: 'Rejected 1' }))

    fireEvent.click(await waitFor(() => within(row('DROP')).getByRole('button', { expanded: false })))
    fireEvent.click(within(row('DROP')).getByRole('button', { name: 'Reopen' }))

    await waitFor(() => expect(adminApi.reopenReworkProposal).toHaveBeenCalledWith('p4'))
    expect(await screen.findByText('Reopened DROP.')).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Rejected 0' })).toBeInTheDocument()
  })

  it('asks for the token before reopening, and sends nothing when none is stored', async () => {
    renderPage()
    await waitForList()
    fireEvent.click(screen.getByRole('button', { name: 'Rejected 1' }))

    fireEvent.click(await waitFor(() => within(row('DROP')).getByRole('button', { expanded: false })))
    fireEvent.click(within(row('DROP')).getByRole('button', { name: 'Reopen' }))

    expect(screen.getByLabelText('Admin token')).toBeInTheDocument()
    expect(adminApi.reopenReworkProposal).not.toHaveBeenCalled()
  })

  it('shows Reopen all rejected only on the Rejected tab and confirms with the count', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    vi.mocked(adminApi.startReworkBulk).mockResolvedValue({ bulk: { action: 'reopen', state: 'running', total: 1, done: 0, failed: 0, failed_reasons: {}, pins_demoted: 0 } })
    renderPage()
    await waitForList()

    expect(screen.queryByRole('button', { name: 'Reopen all rejected (1)' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Rejected 1' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Reopen all rejected (1)' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByRole('heading', { name: 'Reopen 1 rejected proposal?' })).toBeInTheDocument()
    expect(within(dialog).getByText('They return to Pending. No memory is changed.')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reopen 1' }))

    await waitFor(() => expect(adminApi.startReworkBulk).toHaveBeenCalledWith(RUN_ID, 'reopen'))
  })

  it('shows the finished reopen bulk as a summary line', async () => {
    bulk = { action: 'reopen', state: 'done', total: 1, done: 1, failed: 0, failed_reasons: {}, pins_demoted: 0 }
    proposals = [UPDATE_PROPOSAL, REJECTED_DROP]
    renderPage()
    await waitForList()

    expect(await screen.findByText('Reopened 1.')).toBeInTheDocument()
  })

  it('states the Reject and Delete difference in the queue description', async () => {
    renderPage()
    await waitForList()

    expect(screen.getByText(/Reject keeps every memory; Pin keeps the memories you pick and pins them for every session; Delete removes the memories you pick\./)).toBeInTheDocument()
  })
})

describe('ReworkRunPage pin memories', () => {
  beforeEach(() => {
    proposals = [UPDATE_PROPOSAL, MERGE_PROPOSAL, DROP_PROPOSAL]
    bulk = null
    vi.mocked(adminApi.getReworkRun).mockImplementation(() => Promise.resolve(currentRun()))
    vi.mocked(adminApi.listReworkProposals).mockImplementation((filters) => Promise.resolve(proposalPage(filters)))
    vi.mocked(adminApi.setPinned).mockImplementation((memoryId) => Promise.resolve({ id: memoryId } as never))
    vi.mocked(adminApi.applyReworkProposal).mockImplementation((id) => {
      proposals = proposals.map((item) => (item.id === id ? { ...item, status: 'applied' } : item))
      return Promise.resolve({ status: 'applied', pin_demoted: false })
    })
    vi.mocked(adminApi.rejectReworkProposal).mockImplementation((id) => {
      proposals = proposals.map((item) => (item.id === id ? { ...item, status: 'rejected' } : item))
      return Promise.resolve({ status: 'rejected' })
    })
  })

  afterEach(() => {
    sessionStorage.clear()
    vi.clearAllMocks()
  })

  async function openPinDialog(action: string) {
    fireEvent.click(within(row(action)).getByRole('button', { expanded: false }))
    fireEvent.click(within(row(action)).getByRole('button', { name: 'Pin memories…' }))
    return within(await screen.findByRole('alertdialog'))
  }

  it('offers Pin memories… after Apply and Reject, before Delete, on every status but error', async () => {
    renderPage()
    await waitForList()

    fireEvent.click(within(row('UPDATE')).getByRole('button', { expanded: false }))
    const labels = within(row('UPDATE'))
      .getAllByRole('button')
      .map((button) => button.textContent)
      .filter((label) => label === 'Apply' || label === 'Reject' || label === 'Pin memories…' || label === 'Delete memories…')
    expect(labels).toEqual(['Apply', 'Reject', 'Pin memories…', 'Delete memories…'])

    proposals = [{ ...UPDATE_PROPOSAL, status: 'error' }]
    fireEvent.click(screen.getByRole('button', { name: /^Errors \d+$/ }))
    fireEvent.click(await within(await screen.findByRole('list', { name: 'Rework proposals' })).findByRole('button', { expanded: false }))
    expect(screen.queryByRole('button', { name: 'Pin memories…' })).not.toBeInTheDocument()
  })

  it('asks for the token before the pin confirm, and sends nothing when none is stored', async () => {
    renderPage()
    await waitForList()

    fireEvent.click(within(row('MERGE')).getByRole('button', { expanded: false }))
    fireEvent.click(within(row('MERGE')).getByRole('button', { name: 'Pin memories…' }))

    expect(screen.getByLabelText('Admin token')).toBeInTheDocument()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(adminApi.setPinned).not.toHaveBeenCalled()
  })

  it('ticks nothing on a multi-memory proposal and pins only the ticked memory, leaving the proposal pending', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    renderPage()
    await waitForList()

    const dialog = await openPinDialog('MERGE')
    expect(dialog.getByRole('heading', { name: 'Pin 0 memories?' })).toBeInTheDocument()
    expect(dialog.getByText('Pinned memories are injected into every session.')).toBeInTheDocument()
    expect(dialog.getByRole('button', { name: 'Pin 0' })).toBeDisabled()

    fireEvent.click(dialog.getAllByRole('checkbox')[1])
    expect(dialog.getByRole('heading', { name: 'Pin 1 memory?' })).toBeInTheDocument()
    fireEvent.click(dialog.getByRole('button', { name: 'Pin 1' }))

    await waitFor(() => expect(adminApi.setPinned).toHaveBeenCalledTimes(1))
    expect(adminApi.setPinned).toHaveBeenCalledWith('m5b', 'approve')
    expect(await screen.findByText('Pinned 1 memory.')).toBeInTheDocument()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(proposals.find((item) => item.id === 'p5')?.status).toBe('pending')
    expect(adminApi.rejectReworkProposal).not.toHaveBeenCalled()
  })

  it('ticks the one memory of a single-memory proposal by default', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    renderPage()
    await waitForList()

    const dialog = await openPinDialog('DROP')

    expect(dialog.getByRole('heading', { name: 'Pin 1 memory?' })).toBeInTheDocument()
    expect(dialog.getAllByRole('checkbox')[0]).toBeChecked()
  })

  it('shows an already pinned memory disabled with its badge, and never sends it', async () => {
    proposals = [
      {
        ...MERGE_PROPOSAL,
        items: [
          { ...MERGE_PROPOSAL.items[0], pinned: true },
          { ...MERGE_PROPOSAL.items[1], pinned: 'pending' },
        ],
      },
    ]
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    renderPage()
    await waitForList()

    const dialog = await openPinDialog('MERGE')
    const boxes = dialog.getAllByRole('checkbox') as HTMLInputElement[]
    expect(boxes[0]).toBeDisabled()
    expect(boxes[0].checked).toBe(false)
    expect(boxes[1]).not.toBeDisabled()
    expect(dialog.getByText('pinned')).toBeInTheDocument()
    expect(dialog.getByText('pending')).toBeInTheDocument()

    fireEvent.click(boxes[1])
    fireEvent.click(dialog.getByRole('button', { name: 'Pin 1' }))

    await waitFor(() => expect(adminApi.setPinned).toHaveBeenCalledTimes(1))
    expect(adminApi.setPinned).toHaveBeenCalledWith('m5b', 'approve')
  })

  it('shows the pinned badge on the memory rows once the list reads again', async () => {
    proposals = [{ ...MERGE_PROPOSAL, items: [{ ...MERGE_PROPOSAL.items[0], pinned: true }, MERGE_PROPOSAL.items[1]] }]
    renderPage()
    await waitForList()

    fireEvent.click(within(row('MERGE')).getByRole('button', { expanded: false }))

    expect(within(row('MERGE')).getByText('pinned')).toBeInTheDocument()
    expect(within(row('MERGE')).queryByText('pending')).not.toBeInTheDocument()
  })

  it('reports progress per memory, then the memory that failed with its reason', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    vi.mocked(adminApi.setPinned).mockImplementation((memoryId) =>
      memoryId === 'm5b' ? Promise.reject(new Error('memory is gone')) : Promise.resolve({ id: memoryId } as never),
    )
    renderPage()
    await waitForList()

    const dialog = await openPinDialog('MERGE')
    fireEvent.click(dialog.getAllByRole('checkbox')[0])
    fireEvent.click(dialog.getAllByRole('checkbox')[1])
    fireEvent.click(dialog.getByRole('button', { name: 'Pin 2' }))

    expect(await screen.findByText(/Could not pin: “Vite dev server listens on 5173” \(memory is gone\)/)).toBeInTheDocument()
    expect(screen.getByText(/Pinned 1 of 2\./)).toBeInTheDocument()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('shows Pinning N of M while the requests run', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    let releaseSecond: () => void = () => undefined
    vi.mocked(adminApi.setPinned).mockImplementation((memoryId) => {
      if (memoryId === 'm5a') return Promise.resolve({ id: memoryId } as never)
      return new Promise((resolve) => {
        releaseSecond = () => resolve({ id: memoryId } as never)
      })
    })
    renderPage()
    await waitForList()

    const dialog = await openPinDialog('MERGE')
    fireEvent.click(dialog.getAllByRole('checkbox')[0])
    fireEvent.click(dialog.getAllByRole('checkbox')[1])
    fireEvent.click(dialog.getByRole('button', { name: 'Pin 2' }))

    expect(await within(await screen.findByRole('alertdialog')).findByText('Pinning 1 of 2…')).toBeInTheDocument()
    await act(async () => releaseSecond())
    expect(await screen.findByText('Pinned 2 memories.')).toBeInTheDocument()
  })

  it('clears a rejected token on pin and asks for it again', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'stale-token')
    vi.mocked(adminApi.setPinned).mockRejectedValue(new ApiError('Request failed', 401, { detail: 'invalid admin token' }))
    renderPage()
    await waitForList()

    const dialog = await openPinDialog('DROP')
    fireEvent.click(dialog.getByRole('button', { name: 'Pin 1' }))

    expect(await screen.findByLabelText('Admin token')).toBeInTheDocument()
    expect(sessionStorage.getItem(TOKEN_KEY)).toBeNull()
    expect(screen.getByText(/Admin token rejected\./)).toBeInTheDocument()
  })

  it('pins the ticked memories once the token is saved in the prompt', async () => {
    renderPage()
    await waitForList()

    fireEvent.click(within(row('DROP')).getByRole('button', { expanded: false }))
    fireEvent.click(within(row('DROP')).getByRole('button', { name: 'Pin memories…' }))
    expect(adminApi.setPinned).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('Admin token'), { target: { value: 'secret-token' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save token' }))

    const dialog = within(await screen.findByRole('alertdialog'))
    expect(dialog.getByRole('heading', { name: 'Pin 1 memory?' })).toBeInTheDocument()
    fireEvent.click(dialog.getByRole('button', { name: 'Pin 1' }))

    await waitFor(() => expect(adminApi.setPinned).toHaveBeenCalledWith('m2', 'approve'))
    expect(sessionStorage.getItem(TOKEN_KEY)).toBe('secret-token')
  })

  it('applies the proposal once the token is saved in the prompt', async () => {
    renderPage()
    await waitForList()

    fireEvent.click(within(row('UPDATE')).getByRole('button', { expanded: false }))
    fireEvent.click(within(row('UPDATE')).getByRole('button', { name: 'Apply' }))
    expect(adminApi.applyReworkProposal).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('Admin token'), { target: { value: 'secret-token' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save token' }))

    await waitFor(() => expect(adminApi.applyReworkProposal).toHaveBeenCalledWith('p1', undefined))
    expect(await screen.findByText('Applied UPDATE.')).toBeInTheDocument()
  })

  it('drops the interrupted action when the prompt is cancelled', async () => {
    renderPage()
    await waitForList()

    fireEvent.click(within(row('UPDATE')).getByRole('button', { expanded: false }))
    fireEvent.click(within(row('UPDATE')).getByRole('button', { name: 'Apply' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByLabelText('Admin token')).not.toBeInTheDocument()

    fireEvent.click(within(row('UPDATE')).getByRole('button', { name: 'Reject' }))
    fireEvent.change(screen.getByLabelText('Admin token'), { target: { value: 'secret-token' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save token' }))

    await waitFor(() => expect(adminApi.rejectReworkProposal).toHaveBeenCalledWith('p1'))
    expect(adminApi.applyReworkProposal).not.toHaveBeenCalled()
  })
})
