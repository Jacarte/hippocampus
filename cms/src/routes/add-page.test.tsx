import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'

import { AddPage } from './add-page.tsx'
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
      <ScopeProvider>
        <AddPage />
        <LibraryScopeProbe />
      </ScopeProvider>,
    )

    fireEvent.change(screen.getByLabelText('User'), { target: { value: 'bob' } })
    fireEvent.click(screen.getByRole('button', { name: 'Set impersonation' }))

    await waitFor(() => expect(screen.getByText(/Add memory as .*bob/)).toBeInTheDocument())
    expect(screen.getByTestId('library-scope')).toHaveTextContent('user:')
  })
})
