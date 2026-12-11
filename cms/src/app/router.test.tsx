import { describe, it, expect, vi, beforeEach } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { RouterProvider, createMemoryRouter } from 'react-router-dom'
import '@testing-library/jest-dom/vitest'

import { appRoutes } from './router.tsx'
import { ScopeProvider } from '../lib/scope-context.tsx'

vi.mock('../lib/api/admin.ts', () => ({
  adminApi: {
    getEntityCoverage: vi.fn(() => Promise.resolve({ memories_total: 0, memories_with_entities: 0 })),
    getMemoryEntities: vi.fn(() => Promise.resolve({ memory_id: '', entities: [] })),
    getHealth: vi.fn(),
    getWorklistSummary: vi.fn(),
    listMemories: vi.fn(),
    listScopes: vi.fn(),
    listProjects: vi.fn(() => Promise.resolve([])),
    deleteEmptyMemories: vi.fn(),
  },
}))

import { adminApi } from '../lib/api/admin.ts'

const emptyList = { items: [], page: 1, page_size: 20, total_items: 0, total_pages: 1 }

function renderAt(path: string) {
  const router = createMemoryRouter(appRoutes, { initialEntries: [path] })
  render(
    <ScopeProvider>
      <RouterProvider router={router} />
    </ScopeProvider>,
  )
  return router
}

describe('SPA routes', () => {
  beforeEach(() => {
    vi.mocked(adminApi.getHealth).mockResolvedValue({ status: 'ok' })
    vi.mocked(adminApi.getWorklistSummary).mockResolvedValue({
      total: 0,
      pending: 0,
      untyped: 0,
      stale: 0,
      duplicates: 0,
      recent_24h: 0,
      recent_7d: 0,
    })
    vi.mocked(adminApi.listMemories).mockResolvedValue(emptyList)
    vi.mocked(adminApi.listScopes).mockResolvedValue({ users: [], agents: [], runs: [], projects: [] })
  })

  it('redirects the root to the worklist', async () => {
    const router = renderAt('/')

    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/worklist')
    })
    expect(await screen.findByRole('heading', { name: 'Worklist' })).toBeInTheDocument()
  })

  it('serves the library under /library and the pin queue under /pins', async () => {
    const library = renderAt('/library')
    expect(await screen.findByRole('heading', { name: 'Library' })).toBeInTheDocument()
    expect(library.state.location.pathname).toBe('/library')

    cleanup()
    const pins = renderAt('/pins')
    expect(await screen.findByRole('heading', { name: 'Pins' })).toBeInTheDocument()
    expect(pins.state.location.pathname).toBe('/pins')
  })

  it('serves the add page under /add', async () => {
    renderAt('/add')
    expect(await screen.findByRole('region', { name: 'Impersonation controls' })).toBeInTheDocument()
  })

  it('serves pending pins under /pins', async () => {
    renderAt('/pins')
    expect(await screen.findByRole('heading', { name: 'Pins' })).toBeInTheDocument()
  })

  it('keeps every SPA path clear of the API prefixes', () => {
    const apiPrefixes = ['admin', 'memories', 'search', 'retrieve', 'query', 'health', 'index']
    const paths = appRoutes.flatMap((route) => (route.children ?? []).map((child) => child.path ?? ''))
    for (const path of paths) {
      expect(apiPrefixes).not.toContain(path.split('/')[0])
    }
  })
})
