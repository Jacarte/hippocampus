import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'

import { FiltersPanel } from './filters-panel.tsx'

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
  },
}))

import { adminApi } from '../lib/api/admin.ts'

function renderPanel(pinned?: 'pending' | 'true', onPinnedChange = vi.fn()) {
  vi.mocked(adminApi.listScopes).mockResolvedValue({ users: [], agents: [], runs: [], projects: [] })
  render(
    <FiltersPanel
      onScopeChange={vi.fn()}
      onQueryChange={vi.fn()}
      onTypeChange={vi.fn()}
      onProjectChange={vi.fn()}
      onPinnedChange={onPinnedChange}
      pinned={pinned}
    />,
  )
  return { onPinnedChange }
}

describe('FiltersPanel pinned control', () => {
  beforeEach(() => {
    vi.mocked(adminApi.listScopes).mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('offers all, pending, and pinned options', () => {
    renderPanel()
    const select = screen.getByLabelText('Pinned')
    const options = Array.from(select.querySelectorAll('option')).map((o) => [o.value, o.textContent])
    expect(options).toEqual([
      ['', 'All'],
      ['pending', 'pending'],
      ['true', 'pinned'],
    ])
  })

  it('reports the chosen pin filter, and clears it back to undefined for All', () => {
    const { onPinnedChange } = renderPanel()
    const select = screen.getByLabelText('Pinned')

    fireEvent.change(select, { target: { value: 'pending' } })
    expect(onPinnedChange).toHaveBeenLastCalledWith('pending')

    fireEvent.change(select, { target: { value: 'true' } })
    expect(onPinnedChange).toHaveBeenLastCalledWith('true')

    fireEvent.change(select, { target: { value: '' } })
    expect(onPinnedChange).toHaveBeenLastCalledWith(undefined)
  })

  it('reflects the pinned value supplied by the parent', () => {
    renderPanel('pending')
    expect(screen.getByLabelText('Pinned')).toHaveValue('pending')
  })
})

describe('FiltersPanel visited control', () => {
  beforeEach(() => {
    vi.mocked(adminApi.listScopes).mockReset()
    vi.mocked(adminApi.listScopes).mockResolvedValue({ users: [], agents: [], runs: [], projects: [] })
  })

  it('offers both, visited, and never options, with the help text on the label', () => {
    render(
      <FiltersPanel
        onScopeChange={vi.fn()}
        onQueryChange={vi.fn()}
        onTypeChange={vi.fn()}
        onProjectChange={vi.fn()}
        onPinnedChange={vi.fn()}
        onVisitedChange={vi.fn()}
      />,
    )
    const select = screen.getByLabelText('Visited')
    const options = Array.from(select.querySelectorAll('option')).map((o) => [o.value, o.textContent])
    expect(options).toEqual([
      ['', 'Both'],
      ['visited', 'Visited'],
      ['never', 'Never'],
    ])
    expect(select.closest('label')).toHaveAttribute('title', 'Visited = opened, edited or copied in the CMS')
  })

  it('reports the chosen visit filter, and reports undefined for Both', () => {
    const onVisitedChange = vi.fn()
    render(
      <FiltersPanel
        onScopeChange={vi.fn()}
        onQueryChange={vi.fn()}
        onTypeChange={vi.fn()}
        onProjectChange={vi.fn()}
        onPinnedChange={vi.fn()}
        onVisitedChange={onVisitedChange}
        visited="never"
      />,
    )
    const select = screen.getByLabelText('Visited')
    expect(select).toHaveValue('never')

    fireEvent.change(select, { target: { value: 'visited' } })
    expect(onVisitedChange).toHaveBeenLastCalledWith('visited')

    fireEvent.change(select, { target: { value: '' } })
    expect(onVisitedChange).toHaveBeenLastCalledWith(undefined)
  })

  it('clears the visit filter on Clear filters', () => {
    const onVisitedChange = vi.fn()
    render(
      <FiltersPanel
        onScopeChange={vi.fn()}
        onQueryChange={vi.fn()}
        onTypeChange={vi.fn()}
        onProjectChange={vi.fn()}
        onPinnedChange={vi.fn()}
        onVisitedChange={onVisitedChange}
        visited="visited"
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))

    expect(onVisitedChange).toHaveBeenLastCalledWith(undefined)
  })
})

describe('FiltersPanel scope inputs', () => {
  beforeEach(() => {
    vi.mocked(adminApi.listScopes).mockReset()
    vi.mocked(adminApi.listScopes).mockResolvedValue({ users: [], agents: [], runs: [], projects: [] })
  })

  it('shows the Library scope in its input, so an active scope filter is visible', () => {
    render(
      <FiltersPanel
        scope="user"
        scopeId="bob"
        onScopeChange={vi.fn()}
        onQueryChange={vi.fn()}
        onTypeChange={vi.fn()}
        onProjectChange={vi.fn()}
        onPinnedChange={vi.fn()}
      />,
    )

    expect(screen.getByLabelText('User')).toHaveValue('bob')
    expect(screen.getByLabelText('Agent')).toHaveValue('')
    expect(screen.getByLabelText('Run')).toHaveValue('')
  })

  it('clears the scope input when the scope is cleared outside the panel', () => {
    const { rerender } = render(
      <FiltersPanel
        scope="agent"
        scopeId="coder"
        onScopeChange={vi.fn()}
        onQueryChange={vi.fn()}
        onTypeChange={vi.fn()}
        onProjectChange={vi.fn()}
        onPinnedChange={vi.fn()}
      />,
    )
    expect(screen.getByLabelText('Agent')).toHaveValue('coder')

    rerender(
      <FiltersPanel
        scope="user"
        scopeId=""
        onScopeChange={vi.fn()}
        onQueryChange={vi.fn()}
        onTypeChange={vi.fn()}
        onProjectChange={vi.fn()}
        onPinnedChange={vi.fn()}
      />,
    )
    expect(screen.getByLabelText('Agent')).toHaveValue('')
  })
})

describe('FiltersPanel search text', () => {
  beforeEach(() => {
    vi.mocked(adminApi.listScopes).mockReset()
    vi.mocked(adminApi.listScopes).mockResolvedValue({ users: [], agents: [], runs: [], projects: [] })
  })

  it('shows the query the parent supplies and follows it when it changes', () => {
    const { rerender } = render(
      <FiltersPanel
        query="alpha"
        onScopeChange={vi.fn()}
        onQueryChange={vi.fn()}
        onTypeChange={vi.fn()}
        onProjectChange={vi.fn()}
        onPinnedChange={vi.fn()}
      />,
    )
    expect(screen.getByPlaceholderText('Search memories…')).toHaveValue('alpha')

    rerender(
      <FiltersPanel
        query="beta"
        onScopeChange={vi.fn()}
        onQueryChange={vi.fn()}
        onTypeChange={vi.fn()}
        onProjectChange={vi.fn()}
        onPinnedChange={vi.fn()}
      />,
    )
    expect(screen.getByPlaceholderText('Search memories…')).toHaveValue('beta')
  })
})

describe('FiltersPanel project filter', () => {
  beforeEach(() => {
    vi.mocked(adminApi.listScopes).mockReset()
    vi.mocked(adminApi.listScopes).mockResolvedValue({ users: [], agents: [], runs: [], projects: [] })
    vi.mocked(adminApi.listProjects).mockResolvedValue([{ hash: 'hash-hippo', name: 'hippocampus', source: 'alias', count: 12, project_id: null }])
  })

  it('reports the project hash chosen from the project list, not free text', async () => {
    const onProjectChange = vi.fn()
    render(
      <FiltersPanel
        onScopeChange={vi.fn()}
        onQueryChange={vi.fn()}
        onTypeChange={vi.fn()}
        onProjectChange={onProjectChange}
        onPinnedChange={vi.fn()}
      />,
    )
    const input = screen.getByLabelText('Project')
    await waitFor(() => expect(adminApi.listProjects).toHaveBeenCalled())

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'hippocampus (12)' } })

    expect(onProjectChange).toHaveBeenLastCalledWith('hash-hippo')
  })
})


describe('FiltersPanel More filters', () => {
  beforeEach(() => {
    vi.mocked(adminApi.listScopes).mockReset()
    vi.mocked(adminApi.listScopes).mockResolvedValue({ users: [], agents: [], runs: [], projects: [] })
  })

  it('keeps the User, Agent and Run inputs in a closed More filters disclosure by default', () => {
    render(
      <FiltersPanel
        onScopeChange={vi.fn()}
        onQueryChange={vi.fn()}
        onTypeChange={vi.fn()}
        onProjectChange={vi.fn()}
        onPinnedChange={vi.fn()}
      />,
    )

    const disclosure = screen.getByText('More filters').closest('details')
    expect(disclosure).not.toHaveAttribute('open')
    expect(screen.getByRole('button', { name: 'Clear filters' })).toBeVisible()
  })

  it('opens the disclosure when a scope value arrives from the URL', () => {
    render(
      <FiltersPanel
        scope="run"
        scopeId="run-7"
        onScopeChange={vi.fn()}
        onQueryChange={vi.fn()}
        onTypeChange={vi.fn()}
        onProjectChange={vi.fn()}
        onPinnedChange={vi.fn()}
      />,
    )

    expect(screen.getByText('More filters').closest('details')).toHaveAttribute('open')
    expect(screen.getByLabelText('Run')).toHaveValue('run-7')
  })
})
