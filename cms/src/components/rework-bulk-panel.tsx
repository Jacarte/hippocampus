import { useEffect, useRef, useState } from 'react'
import { AdminTokenPrompt, AdminTokenStatus } from './admin-token-prompt.tsx'
import { ConfirmDialog } from './confirm-dialog.tsx'
import { adminApi } from '../lib/api/admin.ts'
import { describeAdminError } from '../lib/admin-action.ts'
import { useAdminToken } from '../lib/admin-token.ts'
import type { ReworkBulkAction, ReworkProposal, ReworkRun } from '../lib/api/types.ts'
import { isAdminTokenRejected } from '../lib/pin.ts'
import { actionCountsText, BULK_APPLY_PIN_COPY, bulkRunningText, bulkSummaryText, isHighImpact } from '../lib/rework.ts'

/** Page size for reading every pending proposal of a run, the largest the server accepts. */
const TALLY_PAGE_SIZE = 200

type PendingTally =
  | { status: 'loading' }
  | { status: 'ready'; proposals: ReworkProposal[] }
  | { status: 'error'; message: string }

type BulkPanelProps = {
  run: ReworkRun
  /** Shows the bulk reopen of the run's rejected proposals; the page sets it while the Rejected tab is open. */
  showReopen: boolean
  /** Called after a bulk action starts, is cancelled, or finishes; the page reads the run and the proposals again. */
  onChanged: () => void
}

const ACTION_COPY: Record<ReworkBulkAction, { verb: string; past: string; warning: string; failure: string }> = {
  apply: {
    verb: 'Apply',
    past: 'applied',
    warning: 'Applying DROP removes memories from the store; MERGE changes several at once. Check the cards first.',
    failure: 'Could not apply the pending proposals. Try again.',
  },
  reject: { verb: 'Reject', past: 'rejected', warning: '', failure: 'Could not reject the pending proposals. Try again.' },
  reopen: { verb: 'Reopen', past: 'reopened', warning: '', failure: 'Could not reopen the rejected proposals. Try again.' },
}

/** Every pending proposal of the run, read page by page, to count them by action before a bulk action. */
async function readAllPending(runId: string): Promise<ReworkProposal[]> {
  const proposals: ReworkProposal[] = []
  for (let page = 1; ; page += 1) {
    const response = await adminApi.listReworkProposals({ status: 'pending', runId, page, pageSize: TALLY_PAGE_SIZE })
    proposals.push(...response.items)
    if (response.items.length === 0 || proposals.length >= response.total_items) return proposals
  }
}

/**
 * Bulk apply or reject over every pending proposal of the run, not the visible page, and bulk reopen of the rejected
 * ones. Each button opens a confirm that states the exact count (apply also counts each action and warns on DROP and
 * MERGE). Once started, the run's `bulk` object shows the progress, which the page polls; Cancel stops it after the
 * current proposal.
 */
export function ReworkBulkPanel({ run, showReopen, onChanged }: BulkPanelProps) {
  const adminToken = useAdminToken()
  const [confirm, setConfirm] = useState<ReworkBulkAction | null>(null)
  const [tally, setTally] = useState<PendingTally>({ status: 'loading' })
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const wasRunning = useRef(false)

  const pending = run.proposals.pending
  const rejected = run.proposals.rejected
  const bulk = run.bulk
  const bulkRunning = bulk?.state === 'running'

  useEffect(() => {
    // Reopen needs no count of the pending proposals: its confirm states the rejected count from the run.
    if (confirm === null || confirm === 'reopen') return
    let cancelled = false
    readAllPending(run.id)
      .then((proposals) => {
        if (!cancelled) setTally({ status: 'ready', proposals })
      })
      .catch((err: unknown) => {
        if (!cancelled) setTally({ status: 'error', message: describeAdminError(err, 'Could not count the pending proposals.') })
      })
    return () => {
      cancelled = true
    }
  }, [confirm, run.id])

  // The page reads the proposals again once a bulk action that was running has finished.
  useEffect(() => {
    if (wasRunning.current && !bulkRunning) onChanged()
    wasRunning.current = bulkRunning
  }, [bulkRunning, onChanged])

  /** Opens the confirm only when a token is stored; otherwise the prompt opens and nothing is sent. */
  const askBulk = (action: ReworkBulkAction) => {
    setActionError(null)
    if (!adminToken.ensureToken()) return
    setTally({ status: 'loading' })
    setConfirm(action)
  }

  const startBulk = async (action: ReworkBulkAction) => {
    setBusy(true)
    setActionError(null)
    try {
      await adminApi.startReworkBulk(run.id, action)
      setConfirm(null)
      onChanged()
    } catch (err) {
      setConfirm(null)
      setActionError(describeAdminError(err, ACTION_COPY[action].failure))
      if (isAdminTokenRejected(err)) adminToken.rejectToken()
    } finally {
      setBusy(false)
    }
  }

  const cancelBulk = async () => {
    if (!adminToken.ensureToken()) return
    setBusy(true)
    setActionError(null)
    try {
      await adminApi.cancelReworkBulk(run.id)
      onChanged()
    } catch (err) {
      setActionError(describeAdminError(err, 'Could not cancel. Try again.'))
      if (isAdminTokenRejected(err)) adminToken.rejectToken()
    } finally {
      setBusy(false)
    }
  }

  const controlsDisabled = busy || bulkRunning

  return (
    <section className="rework-bulk" aria-label="Bulk actions for this run">
      <AdminTokenPrompt open={adminToken.promptOpen} onSave={adminToken.saveToken} onCancel={adminToken.dismissPrompt} />
      {adminToken.hasToken && <AdminTokenStatus onClear={adminToken.clearToken} />}

      <div className="bulk-bar" role="group" aria-label="Bulk decisions for this run">
        <button type="button" className="button" disabled={controlsDisabled || pending === 0} onClick={() => askBulk('apply')}>
          Apply all pending ({pending.toLocaleString('en-GB')})
        </button>
        <button type="button" className="button-ghost" disabled={controlsDisabled || pending === 0} onClick={() => askBulk('reject')}>
          Reject all pending ({pending.toLocaleString('en-GB')})
        </button>
        {showReopen && (
          <button type="button" className="button-ghost" disabled={controlsDisabled || rejected === 0} onClick={() => askBulk('reopen')}>
            Reopen all rejected ({rejected.toLocaleString('en-GB')})
          </button>
        )}
      </div>

      {bulkRunning && bulk && (
        <div className="bulk-progress" role="status">
          <p className="status-text">{bulkRunningText(bulk)}</p>
          <button type="button" className="button-ghost" disabled={busy} onClick={cancelBulk}>
            {busy ? 'Cancelling…' : 'Cancel'}
          </button>
        </div>
      )}
      {!bulkRunning && bulk && (
        <p className="status-text" role="status">
          {bulkSummaryText(bulk)}
        </p>
      )}
      {actionError && (
        <p className="form-error" role="alert">
          {actionError}
        </p>
      )}

      {confirm && (
        <BulkConfirm
          action={confirm}
          count={confirm === 'reopen' ? rejected : pending}
          tally={tally}
          busy={busy}
          onConfirm={startBulk}
          onCancel={() => setConfirm(null)}
        />
      )}
    </section>
  )
}

type BulkConfirmProps = {
  action: ReworkBulkAction
  /** Pending proposals for apply and reject; rejected proposals for reopen. */
  count: number
  tally: PendingTally
  busy: boolean
  onConfirm: (action: ReworkBulkAction) => void
  onCancel: () => void
}

function BulkConfirm({ action, count, tally, busy, onConfirm, onCancel }: BulkConfirmProps) {
  const copy = ACTION_COPY[action]
  const noun = count === 1 ? 'proposal' : 'proposals'

  if (action === 'reopen') {
    return (
      <ConfirmDialog
        title={`Reopen ${count.toLocaleString('en-GB')} rejected ${noun}?`}
        confirmLabel={`Reopen ${count.toLocaleString('en-GB')}`}
        busy={busy}
        onConfirm={() => onConfirm(action)}
        onCancel={onCancel}
      >
        <p>They return to Pending. No memory is changed.</p>
      </ConfirmDialog>
    )
  }

  const counting = tally.status === 'loading'
  const proposals = tally.status === 'ready' ? tally.proposals : []
  const highImpact = proposals.filter(isHighImpact)

  return (
    <ConfirmDialog
      title={`${copy.verb} ${count.toLocaleString('en-GB')} pending ${noun}?`}
      confirmLabel={`${copy.verb} ${count.toLocaleString('en-GB')}`}
      busy={busy || counting}
      onConfirm={() => onConfirm(action)}
      onCancel={onCancel}
    >
      {counting && <p className="status-text">Counting the pending proposals…</p>}
      {tally.status === 'error' && (
        <p className="form-error" role="alert">
          {tally.message}
        </p>
      )}
      {tally.status === 'ready' && proposals.length > 0 && <p>{actionCountsText(proposals)}.</p>}
      {tally.status === 'ready' && action === 'apply' && highImpact.length > 0 && (
        <p className="rework-warning" role="note">
          This run includes {actionCountsText(highImpact)}. {copy.warning}
        </p>
      )}
      {tally.status === 'ready' && proposals.length === 0 && <p>No pending proposals are left to {copy.past}.</p>}
      {action === 'apply' && <p className="status-text">{BULK_APPLY_PIN_COPY}</p>}
    </ConfirmDialog>
  )
}
