import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import '@testing-library/jest-dom/vitest'

import { AppShell } from './app-shell.tsx'

vi.mock('../lib/api/admin.ts', () => ({
  adminApi: {
    getHealth: vi.fn(),
    listScopes: vi.fn(),
  },
}))

import { adminApi } from '../lib/api/admin.ts'

const getHealthMock = vi.mocked(adminApi.getHealth)
const listScopesMock = vi.mocked(adminApi.listScopes)

function LocationProbe() {
  const location = useLocation()
  return <p data-testid="location">{`${location.pathname}${location.search}`}</p>
}

function renderShell(path = '/worklist') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/" element={<AppShell />}>
          <Route path="worklist" element={<p>worklist page</p>} />
          <Route path="library" element={<LocationProbe />} />
          <Route path="pins" element={<p>pins page</p>} />
          <Route path="add" element={<p>add page</p>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  )
}

describe('AppShell rail and search', () => {
  beforeEach(() => {
    getHealthMock.mockReset()
    getHealthMock.mockResolvedValue({ status: 'ok' })
    listScopesMock.mockReset()
    listScopesMock.mockResolvedValue({ users: [], agents: [], runs: [], projects: [] })
  })

  it('exposes Worklist, Library, Pins and Add as the primary navigation', () => {
    renderShell()

    const navigation = screen.getByRole('navigation', { name: 'Primary navigation' })
    expect(screen.getByRole('link', { name: 'Worklist' })).toHaveAttribute('href', '/worklist')
    expect(screen.getByRole('link', { name: 'Library' })).toHaveAttribute('href', '/library')
    expect(screen.getByRole('link', { name: 'Pins' })).toHaveAttribute('href', '/pins')
    expect(within(navigation).getByRole('link', { name: 'Add' })).toHaveAttribute('href', '/add')
    expect(navigation).toContainElement(screen.getByRole('link', { name: 'Library' }))
  })

  it('marks the current section as the active link', () => {
    renderShell('/pins')
    expect(screen.getByRole('link', { name: 'Pins' })).toHaveClass('is-active')
    expect(screen.getByRole('link', { name: 'Worklist' })).not.toHaveClass('is-active')
  })

  it('shows the backend status in the rail', async () => {
    renderShell()
    expect(await screen.findByText('Backend ready')).toBeInTheDocument()
  })

  it('sends the search text to the library query', async () => {
    renderShell()

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search memories' }), {
      target: { value: '  alpha beta  ' },
    })
    fireEvent.submit(screen.getByRole('search', { name: 'Search memories' }))

    await waitFor(() => {
      expect(screen.getByTestId('location')).toHaveTextContent('/library?query=alpha%20beta')
    })
  })

  it('opens the library without a query when the search is empty', async () => {
    renderShell()

    fireEvent.submit(screen.getByRole('search', { name: 'Search memories' }))

    await waitFor(() => {
      expect(screen.getByTestId('location')).toHaveTextContent(/^\/library$/)
    })
  })
})
