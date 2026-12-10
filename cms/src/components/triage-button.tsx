import { useState } from 'react'
import { createPortal } from 'react-dom'
import { TriageDialog, type TriageOutcome } from './triage-dialog.tsx'
import { adminApi } from '../lib/api/admin.ts'
import type { TriageResponse } from '../lib/api/types.ts'
import { describeTriageError, withTriageTimeout } from '../lib/triage.ts'

type TriageButtonProps = {
  memoryId: string
  /** Smaller button for rows and list items. */
  compact?: boolean
  /** Called after a suggestion was applied: `pinned` or `deleted`. The host reloads or removes the memory it shows. */
  onChanged: (outcome: TriageOutcome) => void
}

/**
 * Asks the model whether one memory should be pinned, deleted or kept. The answer opens a dialog; the model only
 * suggests, and the dialog applies a choice only once the user confirms it. Analysis takes up to 60 s, so the button
 * shows "Analyzing…" until the answer or a failure arrives.
 */
export function TriageButton({ memoryId, compact = false, onChanged }: TriageButtonProps) {
  const [analyzing, setAnalyzing] = useState(false)
  const [analyzeError, setAnalyzeError] = useState<string | null>(null)
  const [suggestion, setSuggestion] = useState<TriageResponse | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const analyze = async () => {
    setAnalyzing(true)
    setAnalyzeError(null)
    setNotice(null)
    try {
      setSuggestion(await withTriageTimeout(adminApi.triageMemory(memoryId)))
    } catch (err) {
      setAnalyzeError(describeTriageError(err))
    } finally {
      setAnalyzing(false)
    }
  }

  const applied = (outcome: TriageOutcome, message: string) => {
    setSuggestion(null)
    setNotice(message)
    onChanged(outcome)
  }

  return (
    <span className="triage">
      <button type="button" className={compact ? 'button-ghost is-compact' : 'button-ghost'} disabled={analyzing} onClick={() => void analyze()}>
        {analyzing ? 'Analyzing…' : 'Triage'}
      </button>
      {analyzeError && (
        <span className="form-error" role="alert">
          {analyzeError}
        </span>
      )}
      {notice && (
        <span className="status-text" role="status">
          {notice}
        </span>
      )}
      {suggestion &&
        createPortal(
          <TriageDialog memoryId={memoryId} suggestion={suggestion} onApplied={applied} onClose={() => setSuggestion(null)} />,
          document.body,
        )}
    </span>
  )
}
