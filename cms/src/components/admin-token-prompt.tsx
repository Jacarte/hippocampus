import { useState } from 'react'

type AdminTokenPromptProps = {
  hasToken: boolean
  onSave: (token: string) => void
  onClear: () => void
}

/** Asks for the admin token needed to approve or reject pins; shows a clear action once a token is stored. */
export function AdminTokenPrompt({ hasToken, onSave, onClear }: AdminTokenPromptProps) {
  const [draft, setDraft] = useState('')

  if (hasToken) {
    return (
      <div className="summary-actions" aria-label="Admin token controls">
        <span className="memory-status-text">Admin token set for this session.</span>
        <button type="button" className="button-ghost" onClick={onClear}>
          Clear token
        </button>
      </div>
    )
  }

  return (
    <form
      className="summary-actions"
      aria-label="Admin token controls"
      onSubmit={(event) => {
        event.preventDefault()
        onSave(draft)
        setDraft('')
      }}
    >
      <label className="memory-status-text">
        Admin token
        <input
          type="password"
          className="control-input"
          autoComplete="off"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
      </label>
      <button type="submit" className="button" disabled={draft.trim() === ''}>
        Save token
      </button>
    </form>
  )
}
