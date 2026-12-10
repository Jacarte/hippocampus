import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { useState } from 'react'
import '@testing-library/jest-dom/vitest'

import { ConfirmDialog } from './confirm-dialog.tsx'

/** An opener button that shows the dialog, so focus has somewhere to return to. */
function Harness({ onConfirm = vi.fn(), busy = false }: { onConfirm?: () => void; busy?: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Delete row
      </button>
      {open && (
        <ConfirmDialog title="Delete this memory?" confirmLabel="Delete memory" busy={busy} onConfirm={onConfirm} onCancel={() => setOpen(false)}>
          <p>Gone for good.</p>
        </ConfirmDialog>
      )}
    </>
  )
}

describe('ConfirmDialog', () => {
  it('starts focus on Cancel inside the dialog', async () => {
    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete row' }))

    expect(await screen.findByRole('button', { name: 'Cancel' })).toHaveFocus()
  })

  it('wraps Tab from the last button to the first, and Shift+Tab from the first to the last', () => {
    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete row' }))

    const cancel = screen.getByRole('button', { name: 'Cancel' })
    const confirm = screen.getByRole('button', { name: 'Delete memory' })

    confirm.focus()
    fireEvent.keyDown(confirm, { key: 'Tab' })
    expect(cancel).toHaveFocus()

    fireEvent.keyDown(cancel, { key: 'Tab', shiftKey: true })
    expect(confirm).toHaveFocus()
  })

  it('leaves Tab alone between the middle buttons, so the browser moves focus normally', () => {
    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete row' }))

    const cancel = screen.getByRole('button', { name: 'Cancel' })
    cancel.focus()
    const notPrevented = fireEvent.keyDown(cancel, { key: 'Tab' })

    expect(notPrevented).toBe(true)
  })

  it('pulls focus back into the dialog when it has left it', () => {
    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete row' }))
    screen.getByRole('button', { name: 'Delete row' }).focus()

    fireEvent.keyDown(document, { key: 'Tab' })

    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus()
  })

  it('closes on Escape and returns focus to the button that opened it', async () => {
    render(<Harness />)
    const opener = screen.getByRole('button', { name: 'Delete row' })
    opener.focus()
    fireEvent.click(opener)
    await screen.findByRole('alertdialog')

    fireEvent.keyDown(document, { key: 'Escape' })

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
  })

  it('does not close on Escape while a change is running', async () => {
    const { rerender } = render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete row' }))
    await screen.findByRole('alertdialog')

    rerender(<Harness busy />)
    fireEvent.keyDown(document, { key: 'Escape' })

    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
  })

  it('runs the confirm only from the confirm button', async () => {
    const onConfirm = vi.fn()
    render(<Harness onConfirm={onConfirm} />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete row' }))
    await screen.findByRole('alertdialog')

    fireEvent.keyDown(document, { key: 'Enter' })
    expect(onConfirm).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Delete memory' }))
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })
})
