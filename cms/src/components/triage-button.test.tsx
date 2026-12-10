import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import '@testing-library/jest-dom/vitest'

import { TriageButton } from './triage-button.tsx'
import { adminApi } from '../lib/api/admin.ts'
import { ApiError } from '../lib/api/client.ts'
import type { AdminMemoryDetail, TriageResponse } from '../lib/api/types.ts'

vi.mock('../lib/api/admin.ts', () => ({
  adminApi: {
    triageMemory: vi.fn(),
    getMemoryDetail: vi.fn(),
    setPinned: vi.fn(),
    deleteMemory: vi.fn(),
  },
}))

const TOKEN_KEY = 'hippocampus.adminToken'
const MEMORY_ID = 'mem-triage-1'
const SIMILAR_ID = 'mem-similar-1'

function suggestion(overrides: Partial<TriageResponse> = {}): TriageResponse {
  return {
    memory_id: MEMORY_ID,
    action: 'pin',
    confidence: 0.91,
    reason: 'States the stack the user relies on in every session.',
    similar: [
      {
        memory_id: SIMILAR_ID,
        text_preview: 'Uses Vite 6 for builds',
        project: { hash: 'hash-hippo', name: 'hippocampus' },
        similarity: 0.87,
      },
    ],
    pinned: null,
    project: { hash: 'hash-hippo', name: 'hippocampus' },
    ...overrides,
  }
}

function detail(content: string): AdminMemoryDetail {
  return {
    memory_id: MEMORY_ID,
    scope: 'user',
    scope_id: 'alice',
    content,
    metadata: null,
  }
}

function renderButton(onChanged = vi.fn()) {
  render(
    <MemoryRouter>
      <TriageButton memoryId={MEMORY_ID} onChanged={onChanged} />
    </MemoryRouter>,
  )
  return onChanged
}

async function triageWith(response: TriageResponse | Error, text = 'Build tooling is Vite.') {
  const triage = vi.mocked(adminApi.triageMemory)
  if (response instanceof Error) triage.mockRejectedValueOnce(response)
  else triage.mockResolvedValueOnce(response)
  vi.mocked(adminApi.getMemoryDetail).mockResolvedValueOnce(detail(text))
  fireEvent.click(screen.getByRole('button', { name: 'Triage' }))
  return screen.findByRole('alertdialog', { name: 'Triage suggestion' })
}

beforeEach(() => {
  sessionStorage.clear()
  localStorage.clear()
  vi.mocked(adminApi.triageMemory).mockReset()
  vi.mocked(adminApi.getMemoryDetail).mockReset()
  vi.mocked(adminApi.setPinned).mockReset()
  vi.mocked(adminApi.deleteMemory).mockReset()
})

describe('TriageButton request states', () => {
  it('shows Analyzing and disables the button while the model answers', async () => {
    vi.mocked(adminApi.triageMemory).mockReturnValueOnce(new Promise(() => {}))
    renderButton()

    fireEvent.click(screen.getByRole('button', { name: 'Triage' }))

    const analyzing = await screen.findByRole('button', { name: 'Analyzing…' })
    expect(analyzing).toBeDisabled()
    expect(adminApi.triageMemory).toHaveBeenCalledWith(MEMORY_ID)
  })

  it('opens the suggestion with the action, plain wording, confidence, reason and evidence', async () => {
    renderButton()
    const dialog = await triageWith(suggestion())

    expect(within(dialog).getByText('PIN')).toBeInTheDocument()
    expect(within(dialog).getByText('Suggested: pin this memory')).toBeInTheDocument()
    expect(within(dialog).getByText('Confidence 91%')).toBeInTheDocument()
    expect(within(dialog).getByText('States the stack the user relies on in every session.')).toBeInTheDocument()
    expect(await within(dialog).findByText('Build tooling is Vite.')).toBeInTheDocument()
    expect(within(dialog).getByText('hippocampus')).toBeInTheDocument()
    expect(within(dialog).getByText('87% similar')).toBeInTheDocument()
    expect(within(dialog).getByText('Uses Vite 6 for builds')).toBeInTheDocument()
    expect(within(dialog).getByRole('link', { name: `Open memory ${SIMILAR_ID.slice(0, 8)}` })).toHaveAttribute('href', `/library/${SIMILAR_ID}`)
    expect(within(dialog).getByText('The model only suggests. Nothing changes until you confirm.')).toBeInTheDocument()
  })

  it('focuses the primary action when the suggestion opens', async () => {
    renderButton()
    const dialog = await triageWith(suggestion())

    expect(within(dialog).getByRole('button', { name: 'Pin this memory' })).toHaveFocus()
  })

  it('shows at most three similar memories', async () => {
    renderButton()
    const similar = [1, 2, 3, 4].map((n) => ({ memory_id: `s${n}`, text_preview: `Similar ${n}`, project: null, similarity: 0.5 }))
    const dialog = await triageWith(suggestion({ similar }))

    expect(within(dialog).getByText('Similar 3')).toBeInTheDocument()
    expect(within(dialog).queryByText('Similar 4')).not.toBeInTheDocument()
    expect(within(dialog).getAllByText('no project')).toHaveLength(3)
  })

  it('reads a pin suggestion for an already pinned memory as keep', async () => {
    renderButton()
    const dialog = await triageWith(suggestion({ pinned: true }))

    expect(within(dialog).getByText('KEEP')).toBeInTheDocument()
    expect(within(dialog).getByText('This memory is already pinned.')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Keep as is' })).toHaveFocus()
    expect(within(dialog).queryByRole('button', { name: 'Pin' })).not.toBeInTheDocument()
  })

  it('maps 429 to the retry wait from Retry-After', async () => {
    renderButton()
    vi.mocked(adminApi.triageMemory).mockRejectedValueOnce(new ApiError('Request failed', 429, null, 30))

    fireEvent.click(screen.getByRole('button', { name: 'Triage' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Too many triage requests, retry in 30 s')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('maps 429 without Retry-After to a plain retry message', async () => {
    renderButton()
    vi.mocked(adminApi.triageMemory).mockRejectedValueOnce(new ApiError('Request failed', 429, null))

    fireEvent.click(screen.getByRole('button', { name: 'Triage' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Too many triage requests. Retry later.')
  })

  it.each([
    [502, 'The model answered in an unexpected format. Try again.'],
    [503, 'The model is unavailable.'],
    [404, 'This memory was not found. It may have been deleted.'],
    [500, 'Triage failed. Try again.'],
  ])('maps %i to its message', async (status, message) => {
    renderButton()
    vi.mocked(adminApi.triageMemory).mockRejectedValueOnce(new ApiError('Request failed', status, null))

    fireEvent.click(screen.getByRole('button', { name: 'Triage' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(message)
  })

  it('lets the user ask again after an error', async () => {
    renderButton()
    vi.mocked(adminApi.triageMemory).mockRejectedValueOnce(new ApiError('Request failed', 503, null))
    fireEvent.click(screen.getByRole('button', { name: 'Triage' }))
    await screen.findByRole('alert')

    vi.mocked(adminApi.triageMemory).mockResolvedValueOnce(suggestion({ action: 'keep' }))
    vi.mocked(adminApi.getMemoryDetail).mockResolvedValueOnce(detail('Text.'))
    fireEvent.click(screen.getByRole('button', { name: 'Triage' }))

    expect(await screen.findByRole('alertdialog', { name: 'Triage suggestion' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('TriageButton pin suggestion', () => {
  it('asks for the admin token, then pins after it is saved, and reports Pinned.', async () => {
    const onChanged = renderButton()
    const dialog = await triageWith(suggestion())
    vi.mocked(adminApi.setPinned).mockResolvedValueOnce({} as AdminMemoryDetail)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Pin this memory' }))

    const tokenInput = await screen.findByLabelText('Admin token')
    expect(adminApi.setPinned).not.toHaveBeenCalled()
    fireEvent.change(tokenInput, { target: { value: 'secret-token' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save token' }))

    expect(await screen.findByRole('status')).toHaveTextContent('Pinned.')
    expect(adminApi.setPinned).toHaveBeenCalledWith(MEMORY_ID, 'approve')
    expect(sessionStorage.getItem(TOKEN_KEY)).toBe('secret-token')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(onChanged).toHaveBeenCalledWith('pinned')
  })

  it('pins at once when the token is already stored', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'stored')
    const onChanged = renderButton()
    const dialog = await triageWith(suggestion())
    vi.mocked(adminApi.setPinned).mockResolvedValueOnce({} as AdminMemoryDetail)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Pin this memory' }))

    await waitFor(() => expect(onChanged).toHaveBeenCalledWith('pinned'))
    expect(adminApi.setPinned).toHaveBeenCalledWith(MEMORY_ID, 'approve')
  })

  it('clears a rejected token, asks again and keeps the suggestion open', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'stale')
    const onChanged = renderButton()
    const dialog = await triageWith(suggestion())
    vi.mocked(adminApi.setPinned).mockRejectedValueOnce(new ApiError('Request failed', 401, { detail: 'invalid admin token' }))

    fireEvent.click(within(dialog).getByRole('button', { name: 'Pin this memory' }))

    expect(await screen.findByLabelText('Admin token')).toBeInTheDocument()
    expect(sessionStorage.getItem(TOKEN_KEY)).toBeNull()
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Admin token rejected')
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('pins a memory that is pending approval through the same call', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'stored')
    renderButton()
    const dialog = await triageWith(suggestion({ pinned: 'pending' }))
    vi.mocked(adminApi.setPinned).mockResolvedValueOnce({} as AdminMemoryDetail)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Pin this memory' }))

    await waitFor(() => expect(adminApi.setPinned).toHaveBeenCalledWith(MEMORY_ID, 'approve'))
  })
})

describe('TriageButton delete suggestion', () => {
  it('opens a confirm with the memory text, and deletes only after the confirm', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'stored')
    const onChanged = renderButton()
    const dialog = await triageWith(suggestion({ action: 'delete' }), 'Old note about the cron job.')

    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete this memory' }))

    const confirm = await screen.findByRole('alertdialog', { name: 'Delete this memory?' })
    expect(within(confirm).getByText('Old note about the cron job.')).toBeInTheDocument()
    expect(adminApi.deleteMemory).not.toHaveBeenCalled()

    vi.mocked(adminApi.deleteMemory).mockResolvedValueOnce(undefined)
    fireEvent.click(within(confirm).getByRole('button', { name: 'Delete memory' }))

    await waitFor(() => expect(onChanged).toHaveBeenCalledWith('deleted'))
    expect(adminApi.deleteMemory).toHaveBeenCalledWith(MEMORY_ID)
    expect(adminApi.setPinned).not.toHaveBeenCalled()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('returns to the suggestion when the delete confirm is cancelled', async () => {
    renderButton()
    const dialog = await triageWith(suggestion({ action: 'delete' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete this memory' }))

    const confirm = await screen.findByRole('alertdialog', { name: 'Delete this memory?' })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }))

    expect(await screen.findByRole('alertdialog', { name: 'Triage suggestion' })).toBeInTheDocument()
    expect(adminApi.deleteMemory).not.toHaveBeenCalled()
  })

  it('shows the delete failure on the suggestion and keeps the memory', async () => {
    const onChanged = renderButton()
    const dialog = await triageWith(suggestion({ action: 'delete' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete this memory' }))
    const confirm = await screen.findByRole('alertdialog', { name: 'Delete this memory?' })
    vi.mocked(adminApi.deleteMemory).mockRejectedValueOnce(new ApiError('Request failed', 404, { detail: 'memory not found' }))

    fireEvent.click(within(confirm).getByRole('button', { name: 'Delete memory' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('memory not found')
    expect(onChanged).not.toHaveBeenCalled()
  })
})

describe('TriageButton keep, override and dismiss', () => {
  it('keep closes without changing anything', async () => {
    const onChanged = renderButton()
    const dialog = await triageWith(suggestion({ action: 'keep' }))

    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep as is' }))

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(adminApi.setPinned).not.toHaveBeenCalled()
    expect(adminApi.deleteMemory).not.toHaveBeenCalled()
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('offers Pin and Delete as overrides on a keep suggestion', async () => {
    renderButton()
    const dialog = await triageWith(suggestion({ action: 'keep' }))

    expect(within(dialog).getByRole('button', { name: 'Pin' })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Delete' })).toBeInTheDocument()
  })

  it('overrules a pin suggestion with Delete, which still goes through the confirm', async () => {
    renderButton()
    const dialog = await triageWith(suggestion({ action: 'pin' }))

    expect(within(dialog).queryByRole('button', { name: 'Pin' })).not.toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

    expect(await screen.findByRole('alertdialog', { name: 'Delete this memory?' })).toBeInTheDocument()
    expect(adminApi.deleteMemory).not.toHaveBeenCalled()
  })

  it('overrules a delete suggestion with Pin, which asks for the token', async () => {
    renderButton()
    const dialog = await triageWith(suggestion({ action: 'delete' }))

    fireEvent.click(within(dialog).getByRole('button', { name: 'Pin' }))

    expect(await screen.findByLabelText('Admin token')).toBeInTheDocument()
    expect(adminApi.setPinned).not.toHaveBeenCalled()
  })

  it('Dismiss closes without a request', async () => {
    const onChanged = renderButton()
    const dialog = await triageWith(suggestion())

    fireEvent.click(within(dialog).getByRole('button', { name: 'Dismiss' }))

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(adminApi.setPinned).not.toHaveBeenCalled()
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('Escape closes the suggestion', async () => {
    renderButton()
    await triageWith(suggestion())

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('shows the memory text unavailable message without blocking the decisions', async () => {
    renderButton()
    const triage = vi.mocked(adminApi.triageMemory)
    triage.mockResolvedValueOnce(suggestion({ action: 'keep' }))
    vi.mocked(adminApi.getMemoryDetail).mockRejectedValueOnce(new Error('offline'))
    fireEvent.click(screen.getByRole('button', { name: 'Triage' }))

    const dialog = await screen.findByRole('alertdialog', { name: 'Triage suggestion' })
    expect(await within(dialog).findByText('The memory text could not be loaded.')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Keep as is' })).toBeEnabled()
  })
})
