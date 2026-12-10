import { describe, it, expect, vi, afterEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'

import { AdminTokenPrompt } from './admin-token-prompt.tsx'

describe('AdminTokenPrompt', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('says the action needs the token, whatever the action, and that it is kept for this tab only', () => {
    render(<AdminTokenPrompt open onSave={vi.fn()} onCancel={vi.fn()} />)

    expect(screen.getByText('This action needs the admin token. It is kept for this browser tab only.')).toBeInTheDocument()
    expect(screen.queryByText(/Pin decisions/)).not.toBeInTheDocument()
  })

  it('renders nothing while closed', () => {
    render(<AdminTokenPrompt open={false} onSave={vi.fn()} onCancel={vi.fn()} />)

    expect(screen.queryByLabelText('Admin token')).not.toBeInTheDocument()
  })

  it('saves the typed token on submit and cancels from its button', () => {
    const onSave = vi.fn()
    const onCancel = vi.fn()
    render(<AdminTokenPrompt open onSave={onSave} onCancel={onCancel} />)

    fireEvent.change(screen.getByLabelText('Admin token'), { target: { value: 'secret-token' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save token' }))
    expect(onSave).toHaveBeenCalledWith('secret-token')

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
  })
})
