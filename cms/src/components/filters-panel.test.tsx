import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'

import { FiltersPanel } from './filters-panel.tsx'

vi.mock('../lib/api/admin.ts', () => ({
  adminApi: {
    listMemories: vi.fn(),
    getHealth: vi.fn(),
    listScopes: vi.fn(),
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
