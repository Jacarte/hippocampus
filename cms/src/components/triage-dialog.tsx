import { useEffect, useId, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { AdminTokenPrompt, AdminTokenStatus } from './admin-token-prompt.tsx'
import { ConfirmDialog } from './confirm-dialog.tsx'
import { adminApi } from '../lib/api/admin.ts'
import { describeAdminError } from '../lib/admin-action.ts'
import { useAdminToken } from '../lib/admin-token.ts'
import { shortMemoryId } from '../lib/format.ts'
import { describePinError, isAdminTokenRejected } from '../lib/pin.ts'
import { TRIAGE_CHIP, effectiveTriageAction } from '../lib/triage.ts'
import { useDialogFocus } from '../lib/use-dialog-focus.ts'
import type { TriageAction, TriageResponse } from '../lib/api/types.ts'

/** Most similar memories shown as evidence. */
const EVIDENCE_LIMIT = 3

/** What the dialog reports after a suggestion was applied; the host reloads what it shows. */
export type TriageOutcome = 'pinned' | 'deleted'

type TriageDialogProps = {
  memoryId: string
  suggestion: TriageResponse
  onApplied: (outcome: TriageOutcome, message: string) => void
  onClose: () => void
}

type MemoryText = { content: string } | 'failed' | null

/** The memory text the user judges the suggestion against; the detail is read-only and needs no token. */
function useMemoryText(memoryId: string): MemoryText {
  const [text, setText] = useState<MemoryText>(null)

  useEffect(() => {
    let cancelled = false
    adminApi
      .getMemoryDetail(memoryId)
      .then((detail) => {
        if (!cancelled) setText({ content: detail.content })
      })
      .catch(() => {
        if (!cancelled) setText('failed')
      })
    return () => {
      cancelled = true
    }
  }, [memoryId])

  return text
}

const VERB: Record<TriageAction, string> = { pin: 'pin', delete: 'delete', keep: 'keep' }

/**
 * The model's suggestion for one memory. Nothing changes until the user confirms: the primary button applies the
 * suggestion, the override buttons apply the other actions, and Dismiss leaves the memory as it is. Pin goes through
 * the admin token; delete always opens a confirm with the memory text first.
 */
export function TriageDialog({ memoryId, suggestion, onApplied, onClose }: TriageDialogProps) {
  const text = useMemoryText(memoryId)
  const adminToken = useAdminToken()
  const [applying, setApplying] = useState<'pin' | 'delete' | null>(null)
  const [applyError, setApplyError] = useState<string | null>(null)
  const [confirmingDelete, setConfirmingDelete] = useState(false)

  const applyPin = async () => {
    setApplying('pin')
    setApplyError(null)
    try {
      await adminApi.setPinned(memoryId, 'approve')
      onApplied('pinned', 'Pinned.')
    } catch (err) {
      setApplyError(describePinError(err))
      if (isAdminTokenRejected(err)) adminToken.rejectToken()
    } finally {
      setApplying(null)
    }
  }

  const applyDelete = async () => {
    setApplying('delete')
    setApplyError(null)
    try {
      await adminApi.deleteMemory(memoryId)
      onApplied('deleted', 'Deleted.')
    } catch (err) {
      setConfirmingDelete(false)
      setApplyError(describeAdminError(err, 'Could not delete this memory. Try again.'))
    } finally {
      setApplying(null)
    }
  }

  /** Pin needs the token: without one the prompt opens and the pin runs once the token is saved. */
  const requestPin = () => {
    if (adminToken.ensureToken(() => void applyPin())) void applyPin()
  }

  const requestDelete = () => setConfirmingDelete(true)

  const choose = (action: TriageAction) => {
    if (action === 'pin') requestPin()
    else if (action === 'delete') requestDelete()
    else onClose()
  }

  if (confirmingDelete) {
    return (
      <ConfirmDialog
        title="Delete this memory?"
        confirmLabel="Delete memory"
        busy={applying === 'delete'}
        onConfirm={() => void applyDelete()}
        onCancel={() => setConfirmingDelete(false)}
      >
        <p>{text !== null && text !== 'failed' ? text.content : 'The memory text could not be loaded.'}</p>
        <p>The memory is removed from the store. This cannot be undone.</p>
      </ConfirmDialog>
    )
  }

  return (
    <TriageSuggestion
      suggestion={suggestion}
      text={text}
      applying={applying}
      applyError={applyError}
      adminToken={adminToken}
      onChoose={choose}
      onDismiss={onClose}
    />
  )
}

type TriageSuggestionProps = {
  suggestion: TriageResponse
  text: MemoryText
  applying: 'pin' | 'delete' | null
  applyError: string | null
  adminToken: ReturnType<typeof useAdminToken>
  onChoose: (action: TriageAction) => void
  onDismiss: () => void
}

/** The suggestion view: the model's call, the reason, the memory text and the evidence, then the decisions. */
function TriageSuggestion({ suggestion, text, applying, applyError, adminToken, onChoose, onDismiss }: TriageSuggestionProps) {
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  const action = effectiveTriageAction(suggestion)
  const busy = applying !== null
  const evidence = suggestion.similar.slice(0, EVIDENCE_LIMIT)
  const confidence = Math.round(suggestion.confidence * 100)

  useDialogFocus({ dialogRef, busy, onEscape: onDismiss })

  const primary: Record<TriageAction, string> = {
    pin: 'Pin this memory',
    delete: 'Delete this memory',
    keep: 'Keep as is',
  }
  // Overrides offer the other actions: a pin or delete suggestion gets the opposite, keep gets both.
  const overrides: TriageAction[] = (['pin', 'delete'] as const).filter((override) => override !== action && !(override === 'pin' && suggestion.pinned === true))

  return (
    <div className="confirm-overlay">
      <div ref={dialogRef} className="confirm-dialog triage-dialog" role="alertdialog" aria-modal="true" aria-labelledby={titleId}>
        <header className="triage-head">
          <h2 className="confirm-title" id={titleId}>
            Triage suggestion
          </h2>
          <span className={`triage-chip is-${action}`}>{TRIAGE_CHIP[action]}</span>
        </header>

        <div className="triage-summary">
          <p className="triage-call">Suggested: {VERB[action]} this memory</p>
          <p className="triage-meta">Confidence {confidence}%</p>
          {suggestion.pinned === true && <p className="triage-note">This memory is already pinned.</p>}
          {suggestion.pinned === 'pending' && <p className="triage-note">This memory is waiting for pin approval.</p>}
          <p className="triage-reason">{suggestion.reason}</p>
        </div>

        <details className="triage-text" open>
          <summary>Memory text</summary>
          {text === null && <p className="status-text">Loading…</p>}
          {text === 'failed' && <p className="status-text is-error">The memory text could not be loaded.</p>}
          {text !== null && text !== 'failed' && <p dir="auto">{text.content}</p>}
        </details>

        <section className="triage-evidence-section" aria-label="Similar memories">
          <h3 className="subsection-title">Similar memories</h3>
          {evidence.length === 0 && <p className="empty-text">No similar memories.</p>}
          {evidence.length > 0 && (
            <ul className="triage-evidence">
              {evidence.map((similar) => (
                <li key={similar.memory_id}>
                  <div className="triage-evidence-meta">
                    <span className="scope-tag project-tag">{similar.project ? similar.project.name : 'no project'}</span>
                    <span className="triage-similarity">{Math.round(similar.similarity * 100)}% similar</span>
                    <Link className="button-text" to={`/library/${similar.memory_id}`} aria-label={`Open memory ${shortMemoryId(similar.memory_id)}`}>
                      Open
                    </Link>
                  </div>
                  <p className="triage-evidence-text" dir="auto">
                    {similar.text_preview}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </section>

        <p className="triage-note">The model only suggests. Nothing changes until you confirm.</p>

        <AdminTokenPrompt open={adminToken.promptOpen} onSave={adminToken.saveToken} onCancel={adminToken.dismissPrompt} />
        {adminToken.hasToken && <AdminTokenStatus onClear={adminToken.clearToken} />}
        {applyError && (
          <p className="form-error" role="alert">
            {applyError}
          </p>
        )}

        <div className="triage-actions">
          <button
            data-autofocus
            type="button"
            className={action === 'delete' ? 'button is-danger' : 'button'}
            disabled={busy}
            onClick={() => onChoose(action)}
          >
            {applying !== null ? 'Working…' : primary[action]}
          </button>
          {overrides.map((override) => (
            <button key={override} type="button" className="button-ghost" disabled={busy} onClick={() => onChoose(override)}>
              {override === 'pin' ? 'Pin' : 'Delete'}
            </button>
          ))}
          <button type="button" className="button-ghost" disabled={busy} onClick={onDismiss}>
            Dismiss
          </button>
        </div>
      </div>
    </div>
  )
}
