import { useEffect, useRef, useState } from 'react'

type AdminTokenPromptProps = {
  open: boolean
  onSave: (token: string) => void
  onCancel: () => void
}

/**
 * Inline form for the admin token that a destructive or pin action needs. Renders nothing until an action asks
 * for it; when it opens it scrolls into view and takes focus, so an action far down a list still shows the
 * prompt. The token is saved to sessionStorage only and the form closes on save.
 */
export function AdminTokenPrompt({ open, onSave, onCancel }: AdminTokenPromptProps) {
  const [draft, setDraft] = useState('')
  const formRef = useRef<HTMLFormElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return
    formRef.current?.scrollIntoView({ block: 'nearest' })
    inputRef.current?.focus()
  }, [open])

  if (!open) return null

  return (
    <form
      ref={formRef}
      className="token-prompt"
      aria-label="Admin token controls"
      onSubmit={(event) => {
        event.preventDefault()
        onSave(draft)
        setDraft('')
      }}
    >
      <p className="token-prompt-copy">This action needs the admin token. It is kept for this browser tab only.</p>
      <div className="token-prompt-row">
        <label className="field-stack token-prompt-field">
          <span className="field-label">Admin token</span>
          <input
            ref={inputRef}
            type="password"
            className="control-input"
            autoComplete="off"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
        </label>
        <div className="form-actions">
          <button type="submit" className="button" disabled={draft.trim() === ''}>
            Save token
          </button>
          <button type="button" className="button-ghost" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>
    </form>
  )
}

type AdminTokenStatusProps = {
  onClear: () => void
}

/** Standing status for pages that make pin decisions: the token is set, and can be cleared. */
export function AdminTokenStatus({ onClear }: AdminTokenStatusProps) {
  return (
    <p className="token-status">
      <span>Admin token set for this session.</span>
      <button type="button" className="button-text" onClick={onClear}>
        Clear token
      </button>
    </p>
  )
}
