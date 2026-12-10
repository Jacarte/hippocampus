import { useState } from 'react'
import { AdminTokenPrompt, AdminTokenStatus } from './admin-token-prompt.tsx'
import { GroupsProgress, ProposalProgress } from './rework-progress.tsx'
import { adminApi } from '../lib/api/admin.ts'
import { describeAdminError } from '../lib/admin-action.ts'
import { useAdminToken } from '../lib/admin-token.ts'
import type { ReworkRun } from '../lib/api/types.ts'
import { formatDate } from '../lib/format.ts'
import { isAdminTokenRejected } from '../lib/pin.ts'
import { RUN_STATE_LABEL, runTitle } from '../lib/rework.ts'

type RunHeaderProps = {
  run?: ReworkRun
  /** Set when the last read of the run failed; the header keeps the last good `run` above it. */
  error?: string
  /** Reads the run again: after a cancel, and from the Retry button. */
  onRefresh: () => void
}

/**
 * Header of one run: its name, state and start date, the reviewed-of-total progress bar with the proposal counts,
 * the groups progress while the model is still reading, and Cancel while the run is live.
 */
export function ReworkRunHeader({ run, error, onRefresh }: RunHeaderProps) {
  const adminToken = useAdminToken()
  const [cancelBusy, setCancelBusy] = useState(false)
  const [cancelError, setCancelError] = useState<string | null>(null)
  const live = run !== undefined && (run.state === 'queued' || run.state === 'running')

  const cancelRun = async () => {
    if (!run || !adminToken.ensureToken()) return
    setCancelBusy(true)
    setCancelError(null)
    try {
      await adminApi.cancelReworkRun(run.id)
      onRefresh()
    } catch (err) {
      setCancelError(describeAdminError(err, 'Could not cancel the run. Try again.'))
      if (isAdminTokenRejected(err)) adminToken.rejectToken()
    } finally {
      setCancelBusy(false)
    }
  }

  return (
    <header className="rework-run-header">
      <AdminTokenPrompt open={adminToken.promptOpen} onSave={adminToken.saveToken} onCancel={adminToken.dismissPrompt} />
      {adminToken.hasToken && <AdminTokenStatus onClear={adminToken.clearToken} />}

      {!run && !error && <p className="status-text">Loading run…</p>}
      {error && (
        <div className="queue-error" role="alert">
          <p>Could not read this run: {error}</p>
          <button type="button" className="button-ghost" onClick={onRefresh}>
            Retry
          </button>
        </div>
      )}

      {run && (
        <>
          <div className="rework-run-title-row">
            <h1 className="page-title">{runTitle(run.scope)}</h1>
            <span className="scope-tag">{RUN_STATE_LABEL[run.state]}</span>
          </div>
          <p className="helper-text">
            Started {formatDate(run.created_at)} · {run.scope.memory_count.toLocaleString('en-GB')} memories in scope · model calls{' '}
            {run.calls.toLocaleString('en-GB')} of {run.call_cap.toLocaleString('en-GB')} cap
          </p>
          {run.state === 'failed' && <p className="form-error">The run failed. Check the server log for the cause.</p>}
          <ProposalProgress counts={run.proposals} />
          {(run.state === 'running' || run.state === 'queued') && <GroupsProgress done={run.groups_done} total={run.groups_total} />}
          {live && (
            <div className="form-actions">
              <button type="button" className="button-ghost" disabled={cancelBusy} onClick={cancelRun}>
                {cancelBusy ? 'Cancelling…' : 'Cancel run'}
              </button>
            </div>
          )}
          {cancelError && (
            <p className="form-error" role="alert">
              {cancelError}
            </p>
          )}
        </>
      )}
    </header>
  )
}
