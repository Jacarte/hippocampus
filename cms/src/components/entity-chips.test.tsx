import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'

import { EntityChips } from './entity-chips.tsx'
import { adminApi } from '../lib/api/admin.ts'

vi.mock('../lib/api/admin.ts', () => ({
  adminApi: {
    getMemoryEntities: vi.fn(),
  },
}))

const getEntitiesMock = vi.mocked(adminApi.getMemoryEntities)

describe('EntityChips', () => {
  beforeEach(() => {
    getEntitiesMock.mockReset()
  })

  it('lists each linked entity with its type and shared-memory count', async () => {
    getEntitiesMock.mockResolvedValue({
      memory_id: 'mem-1',
      entities: [
        { name: 'TrustlyDev', type: 'COMPOUND', shared_memory_ids: ['mem-2'], shared_memory_total: 3 },
        { name: 'promote stg', type: null, shared_memory_ids: [], shared_memory_total: 0 },
      ],
    })
    render(<EntityChips memoryId="mem-1" />)
    expect(await screen.findByRole('list', { name: 'Entities' })).toBeInTheDocument()
    expect(getEntitiesMock).toHaveBeenCalledWith('mem-1')
    expect(screen.getByText(/TrustlyDev/)).toHaveTextContent('· 3 shared')
    expect(screen.getByText(/promote stg/)).not.toHaveTextContent('shared')
  })

  it('says so when the memory has no entity rows', async () => {
    getEntitiesMock.mockResolvedValue({ memory_id: 'mem-1', entities: [] })
    render(<EntityChips memoryId="mem-1" />)
    expect(await screen.findByText('No entities linked to this memory.')).toBeInTheDocument()
  })

  it('shows the error message when the request fails', async () => {
    getEntitiesMock.mockRejectedValue(new Error('upstream down'))
    render(<EntityChips memoryId="mem-1" />)
    expect(await screen.findByText('upstream down')).toBeInTheDocument()
  })
})
