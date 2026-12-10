import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import '@testing-library/jest-dom/vitest'

import { WhoAmI } from './who-am-i.tsx'

vi.mock('../lib/api/admin.ts', () => ({
  adminApi: {
    listScopes: vi.fn(),
  },
}))

import { adminApi } from '../lib/api/admin.ts'

const listScopesMock = vi.mocked(adminApi.listScopes)

function renderWhoAmI() {
  return render(
    <MemoryRouter>
      <WhoAmI />
    </MemoryRouter>,
  )
}

const scopesFor = (users: string[]) => ({ users, agents: [], runs: [], projects: [] })

describe('WhoAmI', () => {
  let writeText: ReturnType<typeof vi.fn>

  beforeEach(() => {
    listScopesMock.mockReset()
    writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  })

  afterEach(() => {
    Reflect.deleteProperty(navigator, 'clipboard')
    vi.restoreAllMocks()
  })

  it('shows the derived user and global ids with a copy button each', async () => {
    listScopesMock.mockResolvedValue(scopesFor(['default-user:project:0040bb1858da', 'default-user:global']))
    renderWhoAmI()

    expect(await screen.findByText('default-user')).toBeInTheDocument()
    expect(screen.getByText('default-user:global')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy user id' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Copy global id' })).toBeEnabled()
  })

  it('links the help line to Add with the global id prefilled', async () => {
    listScopesMock.mockResolvedValue(scopesFor(['default-user:project:0040bb1858da']))
    renderWhoAmI()

    await screen.findByText('default-user')
    expect(screen.getByRole('link', { name: 'Add' })).toHaveAttribute(
      'href',
      '/add?user=default-user%3Aglobal',
    )
    expect(screen.getByText(/to write a global memory, then Pin it\./)).toBeInTheDocument()
  })

  it('copies the global id with the Clipboard API and confirms it politely', async () => {
    listScopesMock.mockResolvedValue(scopesFor(['default-user:project:0040bb1858da']))
    renderWhoAmI()

    fireEvent.click(await screen.findByRole('button', { name: 'Copy global id' }))

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('default-user:global'))
    expect(await screen.findByText('Copied')).toHaveAttribute('aria-live', 'polite')
  })

  it('falls back to a selected textarea when the Clipboard API is missing', async () => {
    Reflect.deleteProperty(navigator, 'clipboard')
    const execCommand = vi.fn().mockReturnValue(true)
    Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true })
    listScopesMock.mockResolvedValue(scopesFor(['default-user:project:0040bb1858da']))
    renderWhoAmI()

    fireEvent.click(await screen.findByRole('button', { name: 'Copy user id' }))

    expect(await screen.findByText('Copied')).toBeInTheDocument()
    expect(execCommand).toHaveBeenCalledWith('copy')
    expect(document.querySelector('textarea')).toBeNull()
    Reflect.deleteProperty(document, 'execCommand')
  })

  it('shows unknown and disables copy when the scopes request fails', async () => {
    listScopesMock.mockRejectedValue(new Error('offline'))
    renderWhoAmI()

    expect(await screen.findAllByText('unknown')).toHaveLength(2)
    expect(screen.getByRole('button', { name: 'Copy user id' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Copy global id' })).toBeDisabled()
  })

  it('shows the empty state when only global ids exist', async () => {
    listScopesMock.mockResolvedValue(scopesFor(['default-user:global']))
    renderWhoAmI()

    expect(await screen.findByText('No user id in stored memories yet.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Copy user id' })).not.toBeInTheDocument()
  })

  it('shows a loading placeholder until the scopes arrive', () => {
    listScopesMock.mockReturnValue(new Promise(() => {}))
    renderWhoAmI()

    expect(screen.getAllByText('Loading…')).toHaveLength(2)
  })
})
