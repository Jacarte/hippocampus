import { useEffect, useState } from 'react'
import { AdminTokenPrompt, AdminTokenStatus } from './admin-token-prompt.tsx'
import { ConfirmDialog } from './confirm-dialog.tsx'
import { Panel } from './panel.tsx'
import { adminApi } from '../lib/api/admin.ts'
import { useAdminToken } from '../lib/admin-token.ts'
import type { MergeManifest, MergeManifestKind, MergeUndoResponse } from '../lib/api/types.ts'
import { formatDate, shortMemoryId } from '../lib/format.ts'
import { isAdminTokenRejected } from '../lib/pin.ts'
import { describeUndoFailure, type UndoFailure } from '../lib/undo-failure.ts'

type MergeHistoryProps = {
  /** Changing this value reloads the history (after a merge or a move). */
  refreshKey: number
  /** Called after an undo, so the project list reloads its counts. */
  onUndone: () => void
}

type HistoryState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; manifests: MergeManifest[] }

type UndoOutcome = {
  manifestId: string
  response: MergeUndoResponse
}

type UndoProblem = {
  manifest: MergeManifest
  failure: UndoFailure
}

const KIND_LABEL: Record<MergeManifestKind, string> = {
  merge: 'Merge',
  move: 'Move',
  copy: 'Copy',
  delete: 'Delete',
}

const STATE_LABEL: Record<MergeManifest['state'], string> = {
  active: 'Active',
  undone: 'Undone',
}

/**
 * Merges, moves, copies and project deletes the server recorded, newest first, each with Undo while it is active.
 * Undo restores what the record still matches. If any row changed since, the server refuses the whole undo and
 * the rows are listed, so nothing is half-restored.
 */
export function MergeHistory({ refreshKey, onUndone }: MergeHistoryProps) {
  const adminToken = useAdminToken()
  const [history, setHistory] = useState<HistoryState>({ status: 'loading' })
  const [reloadKey, setReloadKey] = useState(0)
  const [undoing, setUndoing] = useState<MergeManifest | null>(null)
  const [skipping, setSkipping] = useState<MergeManifest | null>(null)
  const [undoBusy, setUndoBusy] = useState(false)
  const [problem, setProblem] = useState<UndoProblem | null>(null)
  const [outcome, setOutcome] = useState<UndoOutcome | null>(null)

  useEffect(() => {
    let cancelled = false

    adminApi
      .listMerges()
      .then((manifests) => {
        if (!cancelled) setHistory({ status: 'ready', manifests })
      })
      .catch((err: unknown) => {
        if (!cancelled) setHistory({ status: 'error', message: err instanceof Error ? err.message : 'Request failed' })
      })

    return () => {
      cancelled = true
    }
  }, [refreshKey, reloadKey])

  /** Opens the undo confirm only when a token is stored; otherwise the prompt opens and nothing is sent. */
  const askUndo = (manifest: MergeManifest) => {
    setProblem(null)
    if (!adminToken.ensureToken()) return
    setUndoing(manifest)
  }

  /** Opens the skip confirm for a refused undo; the token was already checked when the undo was first sent. */
  const askSkipUndo = (manifest: MergeManifest) => {
    if (!adminToken.ensureToken()) return
    setSkipping(manifest)
  }

  /** Sends the undo, all or nothing, or with `skipConflicts` leaving the changed rows as they are. */
  const runUndo = async (manifest: MergeManifest, skipConflicts: boolean) => {
    setUndoBusy(true)
    setProblem(null)
    setOutcome(null)
    try {
      const response = await adminApi.undoMerge(manifest.id, skipConflicts)
      setOutcome({ manifestId: manifest.id, response })
      setReloadKey((key) => key + 1)
      onUndone()
    } catch (err) {
      setProblem({ manifest, failure: describeUndoFailure(err) })
      if (isAdminTokenRejected(err)) adminToken.rejectToken()
    } finally {
      setUndoBusy(false)
      setUndoing(null)
      setSkipping(null)
    }
  }

  return (
    <Panel title="Merge history" id="merge-history">
      <AdminTokenPrompt open={adminToken.promptOpen} onSave={adminToken.saveToken} onCancel={adminToken.dismissPrompt} />
      {adminToken.hasToken && <AdminTokenStatus onClear={adminToken.clearToken} />}
      {history.status === 'loading' && <p className="status-text">Loading merge history…</p>}
      {history.status === 'error' && (
        <div className="queue-error" role="alert">
          <p>Could not load merge history: {history.message}</p>
          <button type="button" className="button-ghost" onClick={() => setReloadKey((key) => key + 1)}>
            Retry
          </button>
        </div>
      )}
      {history.status === 'ready' && history.manifests.length === 0 && (
        <p className="empty-text">No merges, moves or copies recorded yet.</p>
      )}

      {history.status === 'ready' && history.manifests.length > 0 && (
        <ul className="merge-history" aria-label="Recorded merges">
          {history.manifests.map((manifest) => (
            <li key={manifest.id} className="merge-history-row">
              <div className="merge-history-text">
                <span className="scope-tag">{KIND_LABEL[manifest.kind]}</span>
                {manifest.kind === 'delete' ? (
                  <span>Deleted {deletedProjectName(manifest)}</span>
                ) : (
                  <span>
                    {sourceLabel(manifest)} → {manifest.target?.name}
                  </span>
                )}
                <span className="helper-text">
                  {formatDate(manifest.created_at)} ·{' '}
                  {manifest.kind === 'delete'
                    ? `${manifest.deleted.toLocaleString('en-GB')} ${memoryWord(manifest.deleted)} deleted`
                    : `${manifest.moved} moved · ${manifest.deleted} deleted`}{' '}
                  · {STATE_LABEL[manifest.state]}
                </span>
              </div>
              {manifest.state === 'active' && (
                <button type="button" className="button-ghost is-compact" disabled={undoBusy} onClick={() => askUndo(manifest)}>
                  Undo
                </button>
              )}
              {outcome?.manifestId === manifest.id && <UndoResult outcome={outcome.response} />}
              {problem?.manifest.id === manifest.id && (
                <UndoProblemNotice failure={problem.failure} undoBusy={undoBusy} onSkipConflicts={() => askSkipUndo(manifest)} />
              )}
            </li>
          ))}
        </ul>
      )}

      {undoing && undoing.kind === 'delete' && (
        <ConfirmDialog
          title={`Restore ${undoing.deleted.toLocaleString('en-GB')} ${memoryWord(undoing.deleted)}?`}
          confirmLabel="Restore"
          busy={undoBusy}
          onConfirm={() => runUndo(undoing, false)}
          onCancel={() => setUndoing(null)}
        >
          <p>
            The memories deleted from {deletedProjectName(undoing)} go back into it. If any row changed since, the restore is refused and nothing
            is changed; the rows are listed.
          </p>
        </ConfirmDialog>
      )}
      {undoing && undoing.kind !== 'delete' && (
        <ConfirmDialog
          title={`Undo this ${KIND_LABEL[undoing.kind].toLowerCase()}?`}
          confirmLabel="Undo"
          busy={undoBusy}
          onConfirm={() => runUndo(undoing, false)}
          onCancel={() => setUndoing(null)}
        >
          <p>
            Memories from {sourceLabel(undoing)} go back where the record says they were. If any row changed since, the undo is refused and
            nothing is changed; the rows are listed.
          </p>
        </ConfirmDialog>
      )}

      {skipping && problem?.manifest.id === skipping.id && problem.failure.restorable !== null && (
        <ConfirmDialog
          title={`Undo the other ${rowsText(problem.failure.restorable)}?`}
          confirmLabel={`Undo ${problem.failure.restorable.toLocaleString('en-GB')} ${rowWord(problem.failure.restorable)}`}
          busy={undoBusy}
          onConfirm={() => runUndo(skipping, true)}
          onCancel={() => setSkipping(null)}
        >
          <p>
            Restore the {rowsText(problem.failure.restorable)} that did not change. The {rowsText(problem.failure.conflicts.length)} that changed
            since this was recorded stay as they are. The {KIND_LABEL[skipping.kind].toLowerCase()} is then marked undone.
          </p>
        </ConfirmDialog>
      )}
    </Panel>
  )
}

/** Where a manifest's rows came from; a move or copy from several projects has no single source. */
function sourceLabel(manifest: MergeManifest): string {
  return manifest.source?.name ?? 'several projects'
}

/** The project a delete removed; a delete records it as the source, and has no target. */
function deletedProjectName(manifest: MergeManifest): string {
  return manifest.source?.name ?? 'a project'
}

function memoryWord(count: number): string {
  return count === 1 ? 'memory' : 'memories'
}

/** `1 row` or `3 rows`. */
function rowWord(count: number): string {
  return count === 1 ? 'row' : 'rows'
}

function rowsText(count: number): string {
  return `${count.toLocaleString('en-GB')} ${rowWord(count)}`
}

function UndoResult({ outcome }: { outcome: MergeUndoResponse }) {
  return (
    <div className="merge-undo-result" role="status">
      <p className="status-text">
        {outcome.skipped === undefined
          ? `Undone: restored ${outcome.restored}, reinserted ${outcome.reinserted}.`
          : `Undone: restored ${outcome.restored}, reinserted ${outcome.reinserted}, skipped ${outcome.skipped} that changed.`}
      </p>
    </div>
  )
}

type UndoProblemNoticeProps = {
  failure: UndoFailure
  undoBusy: boolean
  onSkipConflicts: () => void
}

function UndoProblemNotice({ failure, undoBusy, onSkipConflicts }: UndoProblemNoticeProps) {
  return (
    <div className="merge-undo-result" role="alert">
      <p className="form-error">{failure.message}</p>
      {failure.conflicts.length > 0 && (
        <ul className="failure-list" aria-label="Undo conflicts">
          {failure.conflicts.map((conflict) => (
            <li key={conflict.id}>
              <span className="mono" title={conflict.id}>
                {shortMemoryId(conflict.id)}
              </span>{' '}
              {conflict.reason}
            </li>
          ))}
        </ul>
      )}
      {failure.canSkipConflicts && failure.restorable !== null && (
        <div className="form-actions">
          <button type="button" className="button-ghost" disabled={undoBusy} onClick={onSkipConflicts}>
            {`Undo the other ${rowsText(failure.restorable)} (skip the ${failure.conflicts.length.toLocaleString('en-GB')} that changed)`}
          </button>
        </div>
      )}
    </div>
  )
}
