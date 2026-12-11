import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'

import { ENTITY_COVERAGE_TOOLTIP, EntityCoverageNote } from './entity-coverage-note.tsx'
import { adminApi } from '../lib/api/admin.ts'

vi.mock('../lib/api/admin.ts', () => ({
  adminApi: {
    getEntityCoverage: vi.fn(),
  },
}))

const coverageMock = vi.mocked(adminApi.getEntityCoverage)

describe('EntityCoverageNote', () => {
  beforeEach(() => {
    coverageMock.mockReset()
  })

  it('shows the covered and total memory counts with the backfill tooltip', async () => {
    coverageMock.mockResolvedValue({ memories_total: 4200, memories_with_entities: 40 })
    render(<EntityCoverageNote />)
    const line = await screen.findByText('Entity coverage: 40 of 4200 memories')
    expect(line).toHaveAttribute('title', ENTITY_COVERAGE_TOOLTIP)
    expect(ENTITY_COVERAGE_TOOLTIP).toContain('backfill')
  })

  it('renders nothing when the count cannot be loaded', async () => {
    coverageMock.mockRejectedValue(new Error('down'))
    const { container } = render(<EntityCoverageNote />)
    await vi.waitFor(() => expect(coverageMock).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })
})
