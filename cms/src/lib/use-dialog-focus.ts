import { useEffect, type RefObject } from 'react'

/** Controls a dialog reads as focusable, in DOM order. */
const DIALOG_CONTROLS = 'button:not(:disabled), input:not(:disabled)'
/** The control that takes focus on open when the dialog marks one with `data-autofocus`, for example Cancel. */
const INITIAL_FOCUS = '[data-autofocus]:not(:disabled)'

type DialogFocusOptions = {
  dialogRef: RefObject<HTMLDivElement | null>
  /** True while an action runs; Escape then does nothing. */
  busy: boolean
  onEscape: () => void
}

/**
 * Focus handling for a blocking alertdialog: the `data-autofocus` control (else the first one) takes focus on open, Tab and Shift+Tab wrap inside the
 * dialog, Escape calls `onEscape`, and closing returns focus to the element that opened it. Key presses that come from
 * another alertdialog (a confirm opened on top) are left to that dialog.
 */
export function useDialogFocus({ dialogRef, busy, onEscape }: DialogFocusOptions): void {
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const initial = dialogRef.current?.querySelector<HTMLElement>(INITIAL_FOCUS) ?? dialogRef.current?.querySelector<HTMLElement>(DIALOG_CONTROLS)
    initial?.focus()
    return () => opener?.focus()
  }, [dialogRef])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target
      const nestedDialog = target instanceof Element && !dialogRef.current?.contains(target) && target.closest('[role="alertdialog"]') !== null
      if (nestedDialog) return

      if (event.key === 'Escape') {
        if (!busy) onEscape()
        return
      }
      if (event.key !== 'Tab') return

      const controls = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>(DIALOG_CONTROLS) ?? [])
      const first = controls[0]
      const last = controls[controls.length - 1]
      if (!first || !last) return

      const active = document.activeElement
      const outside = !(active instanceof Node) || !dialogRef.current?.contains(active)
      if (event.shiftKey && (active === first || outside)) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && (active === last || outside)) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [busy, onEscape, dialogRef])
}
