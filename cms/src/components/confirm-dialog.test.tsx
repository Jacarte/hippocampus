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

/** Opens a typed-confirm dialog that expects the target name, so the tests can drive the gate. */
function TypedHarness({ onConfirm = vi.fn() }: { onConfirm?: () => void }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Merge row
      </button>
      {open && (
        <ConfirmDialog
          title="Merge projects?"
          confirmLabel="Merge projects"
          typedConfirm={{ expected: 'hippocampus', label: 'Type hippocampus to confirm' }}
          onConfirm={onConfirm}
          onCancel={() => setOpen(false)}
        >
          <p>Memories move.</p>
        </ConfirmDialog>
      )}
    </>
  )
}

describe('ConfirmDialog with a typed name', () => {
  it('keeps Confirm disabled until the exact name is typed', () => {
    const onConfirm = vi.fn()
    render(<TypedHarness onConfirm={onConfirm} />)
    fireEvent.click(screen.getByRole('button', { name: 'Merge row' }))

    const confirm = screen.getByRole('button', { name: 'Merge projects' })
    const field = screen.getByLabelText('Type hippocampus to confirm')
    expect(confirm).toBeDisabled()

    fireEvent.change(field, { target: { value: 'Hippocampus' } })
    expect(confirm).toBeDisabled()
    expect(field).toHaveAttribute('aria-invalid', 'true')

    fireEvent.change(field, { target: { value: 'hippocampus' } })
    expect(confirm).toBeEnabled()
    fireEvent.click(confirm)
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('starts focus in the typed-name field', () => {
    render(<TypedHarness />)
    fireEvent.click(screen.getByRole('button', { name: 'Merge row' }))

    expect(screen.getByLabelText('Type hippocampus to confirm')).toHaveFocus()
  })

  it('closes on Escape and returns focus to the opener', () => {
    render(<TypedHarness />)
    const opener = screen.getByRole('button', { name: 'Merge row' })
    opener.focus()
    fireEvent.click(opener)

    fireEvent.keyDown(screen.getByLabelText('Type hippocampus to confirm'), { key: 'Escape' })

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
  })

  it('leaves Escape pressed inside another alertdialog to that dialog', () => {
    const onCancel = vi.fn()
    render(
      <>
        <ConfirmDialog title="Pin 1 memory?" confirmLabel="Pin 1" onConfirm={vi.fn()} onCancel={onCancel}>
          <p>Pinned memories are injected into every session.</p>
        </ConfirmDialog>
        <div role="alertdialog" aria-modal="true" aria-label="Triage suggestion">
          <button type="button">Dismiss</button>
        </div>
      </>,
    )

    fireEvent.keyDown(screen.getByRole('button', { name: 'Dismiss' }), { key: 'Escape' })
    expect(onCancel).not.toHaveBeenCalled()

    fireEvent.keyDown(screen.getByRole('button', { name: 'Cancel' }), { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
  })
})
