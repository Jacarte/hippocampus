import { useState } from 'react'
import { AdminTokenPrompt, AdminTokenStatus } from './admin-token-prompt.tsx'
import { ConfirmDialog } from './confirm-dialog.tsx'
import { Panel } from './panel.tsx'
import { ProjectPicker } from './project-picker.tsx'
import { adminApi } from '../lib/api/admin.ts'
import { describeAdminError } from '../lib/admin-action.ts'
import { useAdminToken } from '../lib/admin-token.ts'
import type { ProjectSummary, SkippedMemory } from '../lib/api/types.ts'
import { isAdminTokenRejected } from '../lib/pin.ts'
import { shortMemoryId } from '../lib/format.ts'
import { projectNameOf } from '../lib/project.ts'

type TransferKind = 'move' | 'copy'

type TransferResult = {
  kind: TransferKind
  count: number
  targetName: string
  skipped: SkippedMemory[]
}

type ProjectTransferPanelProps = {
  /** The memories to move or copy: one on the detail page, the selection in a bulk bar. */
  memoryIds: string[]
  /** Called after a move or copy went through, so the caller can reload what it shows. */
  onDone: () => void
}

/** Plain text for the skip reasons the server sends; an unknown reason is shown as sent. */
const SKIP_REASON_COPY: Record<string, string> = {
  same_project: 'already in this project',
}

function memoryWord(count: number): string {
  return count === 1 ? 'memory' : 'memories'
}

function skipReasonCopy(reason: string): string {
  return SKIP_REASON_COPY[reason] ?? reason
}

/**
 * Moves or copies memories to one project. The target is a required pick from the project list. Move and
 * Copy need the admin token: without one the prompt opens and the dialog does not. The confirm names the count
 * and the target. The result lists the memories the server skipped, with the reason for each.
 */
export function ProjectTransferPanel({ memoryIds, onDone }: ProjectTransferPanelProps) {
  const adminToken = useAdminToken()
  const [target, setTarget] = useState<ProjectSummary | null>(null)
  const [confirming, setConfirming] = useState<TransferKind | null>(null)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<TransferResult | null>(null)
  const [error, setError] = useState<string | null>(null)

  const count = memoryIds.length
  const canTransfer = target !== null && count > 0 && !busy

  /** Opens the confirm only when a token is stored; otherwise the prompt opens and nothing is sent. */
  const askConfirm = (kind: TransferKind) => {
    if (!canTransfer) return
    setError(null)
    if (!adminToken.ensureToken()) return
    setConfirming(kind)
  }

  const runTransfer = async () => {
    if (!confirming || target === null) return
    const kind = confirming
    const targetName = projectNameOf(target)
    const payload = { memory_ids: memoryIds, target_hash: target.hash }
    setBusy(true)
    setError(null)
    setResult(null)
    try {
      if (kind === 'move') {
        const response = await adminApi.moveMemoriesToProject(payload)
        setResult({ kind, count: response.moved, targetName, skipped: response.skipped })
      } else {
        const response = await adminApi.copyMemoriesToProject(payload)
        setResult({ kind, count: response.copied, targetName, skipped: response.skipped })
      }
      onDone()
    } catch (err) {
      setError(describeAdminError(err, `Could not ${kind} the ${memoryWord(count)}. Try again.`))
      if (isAdminTokenRejected(err)) adminToken.rejectToken()
    } finally {
      setBusy(false)
      setConfirming(null)
    }
  }

  const confirmCopy = (kind: TransferKind) => {
    const targetName = target ? projectNameOf(target) : ''
    if (kind === 'move') {
      return {
        title: `Move ${count} ${memoryWord(count)} to ${targetName}?`,
        body: 'Each memory moves under the target project. Memories already in that project are skipped.',
        label: `Move ${count}`,
      }
    }
    return {
      title: `Copy ${count} ${memoryWord(count)} to ${targetName}?`,
      body: 'Each memory is copied under the target project. The originals stay where they are; memories already in that project are skipped.',
      label: `Copy ${count}`,
    }
  }

  return (
    <Panel title="Move or copy to project">
      <div className="transfer-form">
        <ProjectPicker
          label="Target project"
          value={target?.hash ?? ''}
          onChange={(_value, project) => setTarget(project)}
        />
        <div className="form-actions">
          <button type="button" className="button" disabled={!canTransfer} onClick={() => askConfirm('move')}>
            Move to project…
          </button>
          <button type="button" className="button-ghost" disabled={!canTransfer} onClick={() => askConfirm('copy')}>
            Copy to project…
          </button>
        </div>
      </div>
      {count === 0 && <p className="helper-text">Select memories first; the move or copy applies to the selection.</p>}

      <AdminTokenPrompt open={adminToken.promptOpen} onSave={adminToken.saveToken} onCancel={adminToken.dismissPrompt} />
      {adminToken.hasToken && <AdminTokenStatus onClear={adminToken.clearToken} />}

      {busy && <p className="status-text" role="status">Working…</p>}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {result && (
        <div className="transfer-result" role="status">
          <p className="status-text">
            {result.kind === 'move' ? 'Moved' : 'Copied'} {result.count} {memoryWord(result.count)} to {result.targetName}.
            {result.skipped.length > 0 ? ` ${result.skipped.length} skipped.` : ''}
          </p>
          {result.skipped.length > 0 && (
            <ul className="failure-list" aria-label="Skipped memories">
              {result.skipped.map((skipped) => (
                <li key={skipped.id}>
                  <span className="mono">{shortMemoryId(skipped.id)}</span> {skipReasonCopy(skipped.reason)}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {confirming && (
        <ConfirmDialog
          title={confirmCopy(confirming).title}
          confirmLabel={confirmCopy(confirming).label}
          busy={busy}
          onConfirm={runTransfer}
          onCancel={() => setConfirming(null)}
        >
          <p>{confirmCopy(confirming).body}</p>
        </ConfirmDialog>
      )}
    </Panel>
  )
}
