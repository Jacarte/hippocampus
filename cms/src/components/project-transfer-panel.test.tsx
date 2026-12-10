import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'

import { ProjectTransferPanel } from './project-transfer-panel.tsx'
import { ApiError } from '../lib/api/client.ts'

vi.mock('../lib/api/admin.ts', () => ({
  adminApi: {
    listProjects: vi.fn(),
    moveMemoriesToProject: vi.fn(),
    copyMemoriesToProject: vi.fn(),
  },
}))

import { adminApi } from '../lib/api/admin.ts'

const TOKEN_KEY = 'hippocampus.adminToken'
const PROJECTS = [{ hash: 'hash-hippo', name: 'hippocampus', source: 'derived' as const, count: 1234, project_id: null }]

/** Picks the target by its label once the project list has loaded. */
async function pickTarget(label: string) {
  const input = screen.getByLabelText('Target project')
  await waitFor(() => expect(document.querySelectorAll('datalist option')).toHaveLength(1))
  fireEvent.focus(input)
  fireEvent.change(input, { target: { value: label } })
}

describe('ProjectTransferPanel', () => {
  beforeEach(() => {
    sessionStorage.clear()
    vi.mocked(adminApi.listProjects).mockReset()
    vi.mocked(adminApi.listProjects).mockResolvedValue(PROJECTS)
    vi.mocked(adminApi.moveMemoriesToProject).mockReset()
    vi.mocked(adminApi.copyMemoriesToProject).mockReset()
  })

  afterEach(() => {
    sessionStorage.clear()
  })

  it('opens the token prompt and sends nothing when no token is stored', async () => {
    render(<ProjectTransferPanel memoryIds={['m1', 'm2']} onDone={vi.fn()} />)
    await pickTarget('hippocampus (1,234)')

    fireEvent.click(screen.getByRole('button', { name: 'Move to project…' }))

    expect(screen.getByLabelText('Admin token')).toBeInTheDocument()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(adminApi.moveMemoriesToProject).not.toHaveBeenCalled()
  })

  it('confirms the count and target, moves the selection, and lists the skipped memories with reasons', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    const onDone = vi.fn()
    vi.mocked(adminApi.moveMemoriesToProject).mockResolvedValue({
      manifest_id: 'mf1',
      moved: 1,
      skipped: [{ id: 'm2-abcdef12', reason: 'same_project' }],
    })
    render(<ProjectTransferPanel memoryIds={['m1', 'm2-abcdef12']} onDone={onDone} />)
    await pickTarget('hippocampus (1,234)')

    fireEvent.click(screen.getByRole('button', { name: 'Move to project…' }))
    const dialog = screen.getByRole('alertdialog')
    expect(within(dialog).getByText('Move 2 memories to hippocampus?')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move 2' }))

    await waitFor(() => expect(screen.getByText('Moved 1 memory to hippocampus. 1 skipped.')).toBeInTheDocument())
    expect(adminApi.moveMemoriesToProject).toHaveBeenCalledWith({ memory_ids: ['m1', 'm2-abcdef12'], target_hash: 'hash-hippo' })
    expect(screen.getByRole('list', { name: 'Skipped memories' })).toHaveTextContent('already in this project')
    expect(onDone).toHaveBeenCalledTimes(1)
  })

  it('copies to the target through the copy endpoint', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    vi.mocked(adminApi.copyMemoriesToProject).mockResolvedValue({ manifest_id: 'mf2', copied: 2, skipped: [] })
    render(<ProjectTransferPanel memoryIds={['m1', 'm2']} onDone={vi.fn()} />)
    await pickTarget('hippocampus (1,234)')

    fireEvent.click(screen.getByRole('button', { name: 'Copy to project…' }))
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Copy 2' }))

    await waitFor(() => expect(screen.getByText('Copied 2 memories to hippocampus.')).toBeInTheDocument())
    expect(adminApi.copyMemoriesToProject).toHaveBeenCalledWith({ memory_ids: ['m1', 'm2'], target_hash: 'hash-hippo' })
  })

  it('clears a rejected token, reopens the prompt, and shows that the token was rejected', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'wrong')
    vi.mocked(adminApi.moveMemoriesToProject).mockRejectedValue(new ApiError('Request failed', 401, { detail: 'invalid admin token' }))
    render(<ProjectTransferPanel memoryIds={['m1']} onDone={vi.fn()} />)
    await pickTarget('hippocampus (1,234)')

    fireEvent.click(screen.getByRole('button', { name: 'Move to project…' }))
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Move 1' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Admin token rejected')
    expect(sessionStorage.getItem(TOKEN_KEY)).toBeNull()
    expect(screen.getByLabelText('Admin token')).toBeInTheDocument()
  })

  it('shows the server reason when the server has no admin token configured', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    vi.mocked(adminApi.moveMemoriesToProject).mockRejectedValue(
      new ApiError('Request failed', 503, { detail: 'pin approval disabled: set MEM0_ADMIN_TOKEN' }),
    )
    render(<ProjectTransferPanel memoryIds={['m1']} onDone={vi.fn()} />)
    await pickTarget('hippocampus (1,234)')

    fireEvent.click(screen.getByRole('button', { name: 'Move to project…' }))
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Move 1' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('pin approval disabled: set MEM0_ADMIN_TOKEN')
  })
})
