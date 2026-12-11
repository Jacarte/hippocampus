import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'

import { SessionCopy, SessionTag } from './session-tag.tsx'
import { sessionFilterFromParam } from '../lib/session.ts'

const RUN_ID = '01a26530-6359-7434-a3c5-716c9ac261a7'

describe('SessionTag', () => {
  it('shows the short session id and filters by the full id on click', () => {
    const onFilter = vi.fn()
    render(<SessionTag runId={RUN_ID} onFilter={onFilter} />)
    const tag = screen.getByRole('button', { name: 'session 01a26530' })
    fireEvent.click(tag)
    expect(onFilter).toHaveBeenCalledWith(RUN_ID)
  })

  it('is inert without a filter handler', () => {
    render(<SessionTag runId={RUN_ID} />)
    expect(screen.getByRole('button', { name: 'session 01a26530' })).toBeDisabled()
  })
})

describe('SessionCopy', () => {
  const writeText = vi.fn(() => Promise.resolve())

  beforeEach(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  })

  afterEach(() => {
    writeText.mockClear()
    Reflect.deleteProperty(navigator, 'clipboard')
  })

  it('copies the full session id on click', async () => {
    render(<SessionCopy runId={RUN_ID} />)
    fireEvent.click(screen.getByRole('button', { name: '01a26530' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(RUN_ID))
    expect(await screen.findByText('copied')).toBeInTheDocument()
  })

  it('shows none when the memory has no session', () => {
    render(<SessionCopy runId={null} />)
    expect(screen.getByText('none')).toBeInTheDocument()
    expect(screen.queryByRole('button')).toBeNull()
  })
})

describe('sessionFilterFromParam', () => {
  it('trims the run parameter and treats a missing or blank one as no filter', () => {
    expect(sessionFilterFromParam(` ${RUN_ID} `)).toBe(RUN_ID)
    expect(sessionFilterFromParam(null)).toBe('')
    expect(sessionFilterFromParam('   ')).toBe('')
  })
})
