import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter } from 'react-router-dom'

import { AddPage } from './add-page.tsx'
import { MemorySaveToastProvider } from '../components/memory-save-toast.tsx'
import { ScopeProvider } from '../lib/scope-context.tsx'
import { useScopeContext } from '../lib/scope-state.ts'

vi.mock('../lib/api/admin.ts', () => ({
  adminApi: {
    listScopes: vi.fn(),
    listProjects: vi.fn(() => Promise.resolve([])),
    listMemories: vi.fn(),
    createMemory: vi.fn(),
  },
}))

import { adminApi } from '../lib/api/admin.ts'

/** Shows the Library scope from the shared context, so a test can see whether Add leaked into it. */
function LibraryScopeProbe() {
  const { scope, scopeId } = useScopeContext()
  return <p data-testid="library-scope">{`${scope}:${scopeId}`}</p>
}

describe('AddPage scope', () => {
  beforeEach(() => {
    vi.mocked(adminApi.listScopes).mockResolvedValue({ users: [], agents: [], runs: [], projects: [] })
  })

  it('keeps the impersonation apart from the Library scope', async () => {
    render(
      <MemoryRouter>
        <ScopeProvider>
          <MemorySaveToastProvider><AddPage /></MemorySaveToastProvider>
          <LibraryScopeProbe />
        </ScopeProvider>
      </MemoryRouter>,
    )

    fireEvent.change(screen.getByLabelText('User'), { target: { value: 'bob' } })
    fireEvent.click(screen.getByRole('button', { name: 'Set impersonation' }))

    await waitFor(() => expect(screen.getByText(/Add memory as .*bob/)).toBeInTheDocument())
    expect(screen.getByTestId('library-scope')).toHaveTextContent('user:')
  })
})

describe('AddPage prefill', () => {
  beforeEach(() => {
    vi.mocked(adminApi.listScopes).mockResolvedValue({ users: [], agents: [], runs: [], projects: [] })
  })

  it('fills the User field and applies it when opened with ?user=', async () => {
    render(
      <ScopeProvider>
        <MemoryRouter initialEntries={['/add?user=default-user%3Aglobal']}>
          <MemorySaveToastProvider><AddPage /></MemorySaveToastProvider>
        </MemoryRouter>
      </ScopeProvider>,
    )

    expect(screen.getByLabelText('User')).toHaveValue('default-user:global')
    await waitFor(() => {
      expect(screen.getByText('Add memory as u:default-user:global')).toBeInTheDocument()
    })
  })
})

describe('AddPage project choice', () => {
  const PROJECTS = [
    { hash: 'hash-hippo', name: 'hippocampus', source: 'derived' as const, count: 300, project_id: 'git:github.com/acme/hippocampus' },
  ]

  beforeEach(() => {
    vi.mocked(adminApi.listScopes).mockResolvedValue({ users: [], agents: [], runs: [], projects: [] })
    vi.mocked(adminApi.listProjects).mockResolvedValue(PROJECTS)
    vi.mocked(adminApi.createMemory).mockReset().mockResolvedValue({
      memory_id: 'created-id', scope: 'user', scope_id: 'bob:global',
      messages: [{ role: 'user', content: 'Shared note' }], metadata: {}, impersonated_by: 'admin',
    })
  })

  function chooseProject(value: string) {
    const input = screen.getByLabelText('Project')
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value } })
  }

  it('writes to the user project scope and carries the project git id as metadata', async () => {
    render(
      <ScopeProvider>
        <MemoryRouter>
          <MemorySaveToastProvider><AddPage /></MemorySaveToastProvider>
        </MemoryRouter>
      </ScopeProvider>,
    )
    await waitFor(() => expect(adminApi.listProjects).toHaveBeenCalled())
    // The Global entry and the one project are the two picker options.
    await waitFor(() => expect(document.querySelectorAll('datalist option')).toHaveLength(2))

    fireEvent.change(screen.getByLabelText('User'), { target: { value: 'bob' } })
    chooseProject('hippocampus (300)')
    fireEvent.click(screen.getByRole('button', { name: 'Set impersonation' }))
    fireEvent.change(screen.getByLabelText('Text'), { target: { value: 'Prefers tabs' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add memory' }))

    await waitFor(() => expect(adminApi.createMemory).toHaveBeenCalledTimes(1))
    expect(vi.mocked(adminApi.createMemory).mock.calls[0]?.[0]).toEqual({
      scope: 'user',
      scope_id: 'bob:project:hash-hippo',
      messages: [{ role: 'user', content: 'Prefers tabs' }],
      metadata: { type: 'stable-fact', project_id: 'git:github.com/acme/hippocampus' },
    })
  })

  it('writes to the Global scope of the user with no project id', async () => {
    render(
      <ScopeProvider>
        <MemoryRouter>
          <MemorySaveToastProvider><AddPage /></MemorySaveToastProvider>
        </MemoryRouter>
      </ScopeProvider>,
    )
    await waitFor(() => expect(document.querySelectorAll('datalist option')).toHaveLength(2))

    fireEvent.change(screen.getByLabelText('User'), { target: { value: 'bob' } })
    chooseProject('Global (no project)')
    fireEvent.click(screen.getByRole('button', { name: 'Set impersonation' }))
    fireEvent.change(screen.getByLabelText('Text'), { target: { value: 'Shared note' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add memory' }))

    await waitFor(() => expect(adminApi.createMemory).toHaveBeenCalledTimes(1))
    expect(vi.mocked(adminApi.createMemory).mock.calls[0]?.[0]).toMatchObject({ scope: 'user', scope_id: 'bob:global' })
    expect(vi.mocked(adminApi.createMemory).mock.calls[0]?.[0].metadata?.project_id).toBeUndefined()
  })

  it('asks for a User before a project can be chosen', async () => {
    render(
      <ScopeProvider>
        <MemoryRouter>
          <MemorySaveToastProvider><AddPage /></MemorySaveToastProvider>
        </MemoryRouter>
      </ScopeProvider>,
    )
    await waitFor(() => expect(document.querySelectorAll('datalist option')).toHaveLength(2))

    chooseProject('hippocampus (300)')
    fireEvent.click(screen.getByRole('button', { name: 'Set impersonation' }))

    expect(screen.getByRole('alert')).toHaveTextContent('Set a User first: a project belongs to one user.')
  })
})
