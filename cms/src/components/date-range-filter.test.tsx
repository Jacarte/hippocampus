import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'

import { DateRangeFilter } from './date-range-filter.tsx'

vi.mock('../lib/api/admin.ts', () => ({
  adminApi: {
    getCreatedRange: vi.fn(),
  },
}))

import { adminApi } from '../lib/api/admin.ts'

const getCreatedRangeMock = vi.mocked(adminApi.getCreatedRange)

function renderFilter(from = '', to = '', onChange = vi.fn()) {
  render(<DateRangeFilter from={from} to={to} onChange={onChange} />)
  return { onChange }
}

describe('DateRangeFilter', () => {
  beforeEach(() => {
    getCreatedRangeMock.mockReset()
    getCreatedRangeMock.mockResolvedValue({ earliest: null, latest: null })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('offers From and To as labelled native date inputs under a Created group', () => {
    renderFilter()

    expect(screen.getByRole('group', { name: 'Created' })).toBeInTheDocument()
    expect(screen.getByLabelText('Created from')).toHaveAttribute('type', 'date')
    expect(screen.getByLabelText('Created to')).toHaveAttribute('type', 'date')
    expect(screen.getByLabelText('Created from')).toHaveValue('')
  })

  it('applies a typed window only on Apply dates, with both days as local calendar days', () => {
    const { onChange } = renderFilter()

    fireEvent.change(screen.getByLabelText('Created from'), { target: { value: '2026-12-01' } })
    fireEvent.change(screen.getByLabelText('Created to'), { target: { value: '2026-12-10' } })
    expect(onChange).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Apply dates' }))

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenLastCalledWith({ from: '2026-12-01', to: '2026-12-10' })
  })

  it('keeps Apply dates disabled until the picks differ from the window in effect', () => {
    renderFilter('2026-12-01', '2026-12-10')

    expect(screen.getByRole('button', { name: 'Apply dates' })).toBeDisabled()

    fireEvent.change(screen.getByLabelText('Created to'), { target: { value: '2026-12-11' } })
    expect(screen.getByRole('button', { name: 'Apply dates' })).toBeEnabled()
  })

  it('disables Apply and says so when From is after To, and applies nothing', () => {
    const { onChange } = renderFilter()

    fireEvent.change(screen.getByLabelText('Created from'), { target: { value: '2026-12-10' } })
    fireEvent.change(screen.getByLabelText('Created to'), { target: { value: '2026-12-01' } })

    expect(screen.getByRole('button', { name: 'Apply dates' })).toBeDisabled()
    expect(screen.getByRole('status')).toHaveTextContent('From is after To.')
    expect(screen.getByLabelText('Created from')).toHaveAttribute('aria-invalid', 'true')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('sets both ends from each preset and applies it at once', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 11, 10, 15, 30))
    const { onChange } = renderFilter()

    fireEvent.click(screen.getByRole('button', { name: 'Last 7 days' }))
    expect(onChange).toHaveBeenLastCalledWith({ from: '2026-12-04', to: '2026-12-10' })
    expect(screen.getByLabelText('Created from')).toHaveValue('2026-12-04')
    expect(screen.getByLabelText('Created to')).toHaveValue('2026-12-10')

    fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    expect(onChange).toHaveBeenLastCalledWith({ from: '2026-12-10', to: '2026-12-10' })

    fireEvent.click(screen.getByRole('button', { name: 'This month' }))
    expect(onChange).toHaveBeenLastCalledWith({ from: '2026-12-01', to: '2026-12-10' })

    fireEvent.click(screen.getByRole('button', { name: 'Last 30 days' }))
    expect(onChange).toHaveBeenLastCalledWith({ from: '2026-11-11', to: '2026-12-10' })
  })

  it('clears both ends for All time', () => {
    const { onChange } = renderFilter('2026-12-01', '2026-12-10')

    fireEvent.click(screen.getByRole('button', { name: 'All time' }))

    expect(onChange).toHaveBeenLastCalledWith({ from: '', to: '' })
    expect(screen.getByLabelText('Created from')).toHaveValue('')
  })

  it('shows the applied window as a chip, and the chip clear empties both ends', () => {
    const { onChange } = renderFilter('2026-12-01', '2026-12-10')

    expect(screen.getByText('Created 1 Dec – 10 Dec 2026')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Clear created dates' }))

    expect(onChange).toHaveBeenLastCalledWith({ from: '', to: '' })
  })

  it('shows no chip when no window is applied', () => {
    renderFilter()

    expect(screen.queryByRole('button', { name: 'Clear created dates' })).not.toBeInTheDocument()
    expect(document.querySelector('.created-chip')).toBeNull()
  })

  it('follows a window changed outside the control, such as the URL or Clear filters', () => {
    const { rerender } = render(<DateRangeFilter from="2026-12-01" to="2026-12-10" onChange={vi.fn()} />)
    expect(screen.getByLabelText('Created from')).toHaveValue('2026-12-01')

    rerender(<DateRangeFilter from="" to="" onChange={vi.fn()} />)

    expect(screen.getByLabelText('Created from')).toHaveValue('')
    expect(screen.getByLabelText('Created to')).toHaveValue('')
  })

  it('bounds both pickers by the corpus range, as local days', async () => {
    getCreatedRangeMock.mockResolvedValue({ earliest: '2026-11-02T09:00:00', latest: '2026-12-10T18:00:00' })
    renderFilter()

    await waitFor(() => expect(screen.getByLabelText('Created from')).toHaveAttribute('min', '2026-11-02'))
    expect(screen.getByLabelText('Created from')).toHaveAttribute('max', '2026-12-10')
    expect(screen.getByLabelText('Created to')).toHaveAttribute('min', '2026-11-02')
    expect(screen.getByLabelText('Created to')).toHaveAttribute('max', '2026-12-10')
  })

  it('stays unbounded when the range is unknown or the request fails', async () => {
    getCreatedRangeMock.mockRejectedValue(new Error('offline'))
    renderFilter()

    await waitFor(() => expect(getCreatedRangeMock).toHaveBeenCalled())
    expect(screen.getByLabelText('Created from')).not.toHaveAttribute('min')
    expect(screen.getByLabelText('Created to')).not.toHaveAttribute('max')
  })
})
