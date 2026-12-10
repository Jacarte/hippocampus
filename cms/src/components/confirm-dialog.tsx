import { useId, useRef, useState, type ReactNode } from 'react'
import { useDialogFocus } from '../lib/use-dialog-focus.ts'

type TypedConfirm = {
  /** Text the user must type exactly, for example the target project's name. */
  expected: string
  /** Label of the text field, which says what to type. */
  label: string
}

type ConfirmDialogProps = {
  title: string
  children: ReactNode
  confirmLabel: string
  busy?: boolean
  /** Keeps Confirm disabled, for example while nothing is selected to confirm. */
  confirmDisabled?: boolean
  /** `danger` (the default) marks a destructive confirm; `neutral` is for a reversible, non-destructive one. */
  tone?: 'danger' | 'neutral'
  /** When set, Confirm stays disabled until the user types `expected` exactly. Focus starts in the field. */
  typedConfirm?: TypedConfirm
  onConfirm: () => void
  onCancel: () => void
}

/**
 * Blocking confirmation for destructive or bulk changes. Focus starts on Cancel (or on the typed-name
 * field when `typedConfirm` is set) and stays inside the dialog: Tab and Shift+Tab wrap between its
 * controls. Escape cancels unless a change is running. Closing returns focus to the element that
 * opened the dialog.
 */
export function ConfirmDialog({
  title,
  children,
  confirmLabel,
  busy = false,
  confirmDisabled = false,
  tone = 'danger',
  typedConfirm,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const titleId = useId()
  const fieldId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  const [typed, setTyped] = useState('')
  const typedMatches = typedConfirm === undefined || typed === typedConfirm.expected

  useDialogFocus({ dialogRef, busy, onEscape: onCancel })

  return (
    <div className="confirm-overlay">
      <div ref={dialogRef} className="confirm-dialog" role="alertdialog" aria-modal="true" aria-labelledby={titleId}>
        <h2 className="confirm-title" id={titleId}>
          {title}
        </h2>
        <div className="confirm-body">{children}</div>
        {typedConfirm && (
          <label className="field-stack confirm-typed" htmlFor={fieldId}>
            <span className="field-label">{typedConfirm.label}</span>
            <input
              id={fieldId}
              data-autofocus
              type="text"
              className="control-input mono"
              autoComplete="off"
              value={typed}
              disabled={busy}
              aria-invalid={typed !== '' && !typedMatches}
              onChange={(event) => setTyped(event.target.value)}
            />
          </label>
        )}
        <div className="confirm-actions">
          <button data-autofocus={typedConfirm ? undefined : true} type="button" className="button-ghost" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className={tone === 'danger' ? 'button is-danger' : 'button'}
            disabled={busy || confirmDisabled || !typedMatches}
            onClick={onConfirm}
          >
            {busy ? 'Working…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
