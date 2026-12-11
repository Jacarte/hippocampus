import { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { AdminTokenPrompt, AdminTokenStatus } from './admin-token-prompt.tsx'
import { ConfirmDialog } from './confirm-dialog.tsx'
import { MemoryGroupList } from './memory-group-list.tsx'
import { MemoryRow } from './memory-row.tsx'
import { ProjectTransferPanel } from './project-transfer-panel.tsx'
import { TriageButton } from './triage-button.tsx'
import { adminApi } from '../lib/api/admin.ts'
import { describeAdminError } from '../lib/admin-action.ts'
import { useAdminToken } from '../lib/admin-token.ts'
import type { AdminMemoryListResponse, AdminMemorySummary, PinDecision, ReworkRunRequest } from '../lib/api/types.ts'
import { REFRESH_TOOLTIP } from '../lib/decay.ts'
import { memoryTypeOf, metadataWithType } from '../lib/memory-metadata.ts'
import {
  bulkPinCopy,
  bulkPinNotice,
  describePinError,
  isAdminTokenRejected,
  pinDecisionDoneText,
  planBulkPin,
  runPinDecisions,
  type BulkPinPlan,
} from '../lib/pin.ts'
import { runPerMemory, type BatchFailure, type BatchResult } from '../lib/batch.ts'
import { shortMemoryId } from '../lib/format.ts'
import { memoryGroupOf, type MemoryGroup } from '../lib/pinned-groups.ts'
import { WORKLIST_QUEUES, type WorklistQueue } from '../lib/worklist.ts'

const PAGE_SIZE = 50

/** Types offered by the row selector. A row whose type is outside this list keeps its own value first. */
const ROW_TYPE_OPTIONS = ['stable-fact', 'decision', 'procedure', 'problem-fix'] as const

function rowTypeOptions(type: string | undefined): readonly string[] {
  if (type === undefined || ROW_TYPE_OPTIONS.some((option) => option === type)) return ROW_TYPE_OPTIONS
  return [type, ...ROW_TYPE_OPTIONS]
}

type PendingConfirm =
  | { kind: 'delete'; ids: string[] }
  | { kind: 'type'; ids: string[]; type: string }
  | { kind: 'pin'; plan: BulkPinPlan }

type ListState = {
  requestKey: string
  response?: AdminMemoryListResponse
  error?: string
}

type WorklistQueueProps = {
  queue: WorklistQueue
  /** Project hash to list within; empty string lists every project. */
  project: string
  /** Created window, local calendar days; empty or undefined leaves that end open. */
  createdFrom?: string
  createdTo?: string
  refreshKey: number
  onChanged: () => void
}

function messageFor(err: unknown): string {
  return err instanceof Error && err.message !== '' ? err.message : 'Request failed'
}

function memoryWord(count: number): string {
  return count === 1 ? 'memory' : 'memories'
}

function resultNotice(action: string, total: number, result: BatchResult): string {
  const done = result.succeeded.length
  const failed = result.failed.length
  const base = `${action} ${done} of ${total} ${memoryWord(total)}.`
  return failed === 0 ? base : `${base} ${failed} failed; they stay selected.`
}

/**
 * One queue's list: paging, selection, inline row actions, and bulk actions behind a confirm.
 * Mounted with a key of queue and project so paging and selection reset when either changes.
 */
export function WorklistQueue({ queue, project, createdFrom = '', createdTo = '', refreshKey, onChanged }: WorklistQueueProps) {
  const definition = WORKLIST_QUEUES[queue]
  const adminToken = useAdminToken()
  const navigate = useNavigate()
  const [page, setPage] = useState(1)
  const [listState, setListState] = useState<ListState | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set())
  const [confirm, setConfirm] = useState<PendingConfirm | null>(null)
  const [bulkProgress, setBulkProgress] = useState<{ done: number; total: number } | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [failures, setFailures] = useState<BatchFailure[]>([])
  const [transferOpen, setTransferOpen] = useState(false)
  /** Group of each loaded page's last row, so a page that continues a group does not repeat its header. */
  const [pageGroups, setPageGroups] = useState<Partial<Record<number, MemoryGroup>>>({})

  const requestKey = `${queue}:${project}:${createdFrom}:${createdTo}:${page}:${refreshKey}`

  useEffect(() => {
    let cancelled = false

    adminApi
      .listMemories({
        ...definition.listFilters,
        ...(project ? { project } : {}),
        ...(createdFrom ? { createdFrom } : {}),
        ...(createdTo ? { createdTo } : {}),
        pinnedFirst: true,
        page,
        pageSize: PAGE_SIZE,
      })
      .then((response) => {
        if (cancelled) return
        setListState({ requestKey, response })
        const lastItem = response.items.at(-1)
        if (lastItem) setPageGroups((prev) => ({ ...prev, [page]: memoryGroupOf(lastItem) }))
      })
      .catch((err: unknown) => {
        if (!cancelled) setListState({ requestKey, error: messageFor(err) })
      })

    return () => {
      cancelled = true
    }
  }, [definition, project, createdFrom, createdTo, page, requestKey])

  const response = listState?.response
  const items = response?.items ?? []
  const loading = listState?.requestKey !== requestKey
  const loadError = loading ? undefined : listState?.error
  const itemById = new Map(items.map((item) => [item.memory_id, item]))
  const selectedOnPage = items.filter((item) => selectedIds.has(item.memory_id)).map((item) => item.memory_id)
  const allOnPageSelected = items.length > 0 && selectedOnPage.length === items.length
  const totalPages = response?.total_pages ?? 1

  const setRowBusy = (memoryId: string, busy: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev)
      if (busy) next.add(memoryId)
      else next.delete(memoryId)
      return next
    })
  }

  const runRowAction = async (
    memoryId: string,
    action: () => Promise<unknown>,
    describe: (err: unknown) => string = messageFor,
    done?: string,
  ) => {
    setRowBusy(memoryId, true)
    setNotice(null)
    setFailures([])
    try {
      await action()
      if (done) setNotice(done)
      onChanged()
    } catch (err) {
      setNotice(describe(err))
      if (isAdminTokenRejected(err)) adminToken.rejectToken()
    } finally {
      setRowBusy(memoryId, false)
    }
  }

  const typeUpdate = (memoryId: string, type: string) => {
    const memory = itemById.get(memoryId)
    if (!memory) throw new Error('This memory is no longer on the page. Reload the queue.')
    return adminApi.updateMemory(memoryId, {
      messages: [{ role: 'user', content: memory.content }],
      metadata: metadataWithType(memory.metadata, memoryTypeOf(memory.metadata), type),
    })
  }

  const handleRowTypeChange = (memory: AdminMemorySummary, type: string) => {
    void runRowAction(memory.memory_id, () => typeUpdate(memory.memory_id, type))
  }

  /** Runs one row's pin decision; without a stored token the prompt opens and the decision resumes once it is saved. */
  const handleRowPin = (memory: AdminMemorySummary, decision: PinDecision) => {
    const run = () =>
      void runRowAction(
        memory.memory_id,
        () => adminApi.setPinned(memory.memory_id, decision),
        describePinError,
        pinDecisionDoneText(decision, memory.memory_id),
      )
    if (!adminToken.ensureToken(run)) return
    run()
  }

  /** Opens the bulk pin confirm for the selection; without a stored token the prompt opens first. */
  const handleBulkPin = (plan: BulkPinPlan) => {
    const openConfirm = () => setConfirm({ kind: 'pin', plan })
    if (!adminToken.ensureToken(openConfirm)) return
    openConfirm()
  }

  const handleRowKeep = (memory: AdminMemorySummary) => {
    void runRowAction(memory.memory_id, () => adminApi.keepMemory(memory.memory_id))
  }

  const handleRowRefresh = (memory: AdminMemorySummary) => {
    void runRowAction(
      memory.memory_id,
      () => adminApi.refreshMemory(memory.memory_id),
      messageFor,
      `Refreshed memory ${shortMemoryId(memory.memory_id)}.`,
    )
  }

  /** Starts a rework run over the selection or the project filter, then opens its progress on the Rework page. */
  const startRework = async (payload: ReworkRunRequest) => {
    if (!adminToken.ensureToken()) return
    setNotice(null)
    setFailures([])
    try {
      const started = await adminApi.startReworkRun(payload)
      navigate(`/rework/${encodeURIComponent(started.run_id)}`)
    } catch (err) {
      setNotice(describeAdminError(err, 'Could not start the rework. Try again.'))
      if (isAdminTokenRejected(err)) adminToken.rejectToken()
    }
  }

  const handleSelectedChange = (memoryId: string, selected: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (selected) next.add(memoryId)
      else next.delete(memoryId)
      return next
    })
  }

  const handlePageSelectAll = (selected: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      for (const item of items) {
        if (selected) next.add(item.memory_id)
        else next.delete(item.memory_id)
      }
      return next
    })
  }

  const handleConfirm = async () => {
    if (!confirm) return
    const ids = confirm.kind === 'pin' ? confirm.plan.memoryIds : confirm.ids
    setNotice(null)
    setFailures([])
    setBulkProgress({ done: 0, total: ids.length })
    const onProgress = (done: number, total: number) => setBulkProgress({ done, total })

    let result: BatchResult
    if (confirm.kind === 'pin') {
      const pinned = await runPinDecisions(ids, confirm.plan.decision, onProgress)
      result = pinned.result
      if (pinned.tokenRejected) adminToken.rejectToken()
    } else {
      result = await runPerMemory(
        ids,
        (memoryId) => (confirm.kind === 'delete' ? adminApi.deleteMemory(memoryId) : typeUpdate(memoryId, confirm.type)),
        onProgress,
      )
    }

    setBulkProgress(null)
    setConfirm(null)
    setSelectedIds(new Set(result.failed.map((failure) => failure.memoryId)))
    setFailures(result.failed)
    if (confirm.kind === 'pin') {
      setNotice(bulkPinNotice(confirm.plan.decision, ids.length, confirm.plan.skippedCount, result))
    } else {
      const action = confirm.kind === 'delete' ? 'Deleted' : `Set type to ${confirm.type} on`
      setNotice(resultNotice(action, ids.length, result))
    }
    if (result.succeeded.length > 0) onChanged()
  }

  const bulkBusy = bulkProgress !== null
  const selectedItems = items.filter((item) => selectedIds.has(item.memory_id))
  const pinPlan = planBulkPin(selectedItems)

  const confirmCopy = (pending: PendingConfirm) => {
    if (pending.kind === 'pin') return bulkPinCopy(pending.plan)
    if (pending.kind === 'delete' && pending.ids.length === 1) {
      return {
        title: 'Delete this memory?',
        body: `Memory ${shortMemoryId(pending.ids[0] ?? '')} is removed from the store. This cannot be undone.`,
        label: 'Delete memory',
      }
    }
    if (pending.kind === 'delete') {
      const count = pending.ids.length
      return {
        title: `Delete ${count} ${memoryWord(count)}?`,
        body: 'The selected memories are removed from the store. This cannot be undone.',
        label: `Delete ${count}`,
      }
    }
    const count = pending.ids.length
    return {
      title: `Set type to ${pending.type} on ${count} ${memoryWord(count)}?`,
      body: `Each memory moves to the default half-life for ${pending.type}. A half-life set on purpose (for example by Keep) is kept.`,
      label: `Set type on ${count}`,
    }
  }

  return (
    <section className="queue-panel" aria-labelledby="queue-title">
      <header className="queue-header">
        <div className="queue-heading">
          <h2 className="queue-title" id="queue-title">
            {definition.label}
          </h2>
          <p className="queue-description">{definition.description}</p>
        </div>
        {response && <span className="queue-count">{response.total_items.toLocaleString('en-GB')} in queue</span>}
      </header>
      <p className="status-text">Pinned memories that match the current queue and filters are listed first.</p>

      <AdminTokenPrompt open={adminToken.promptOpen} onSave={adminToken.saveToken} onCancel={adminToken.dismissPrompt} />
      {adminToken.hasToken && <AdminTokenStatus onClear={adminToken.clearToken} />}

      {items.length > 0 && (
        <div className="list-toolbar">
          <label className="checkbox-row">
            <input
              type="checkbox"
              aria-label="Select every memory on this page"
              checked={allOnPageSelected}
              disabled={bulkBusy}
              onChange={(event) => handlePageSelectAll(event.target.checked)}
            />
            <span>Select page</span>
          </label>
          {project !== '' && (
            <button type="button" className="button-ghost" disabled={bulkBusy} onClick={() => startRework({ project_hash: project })}>
              Rework this project
            </button>
          )}
          {selectedOnPage.length > 0 && (
            <div className="bulk-bar" role="group" aria-label="Bulk actions">
              <span className="bulk-count">{selectedOnPage.length} selected</span>
              <select
                className="control-select bulk-type"
                aria-label="Set type for selected memories"
                value=""
                disabled={bulkBusy}
                onChange={(event) => {
                  if (event.target.value !== '') {
                    setConfirm({ kind: 'type', ids: selectedOnPage, type: event.target.value })
                  }
                }}
              >
                <option value="">Set type…</option>
                <option value="stable-fact">stable-fact</option>
                <option value="decision">decision</option>
                <option value="procedure">procedure</option>
                <option value="problem-fix">problem-fix</option>
              </select>
              <button type="button" className="button-ghost" disabled={bulkBusy} onClick={() => handleBulkPin(pinPlan)}>
                {pinPlan.decision === 'unpin' ? 'Unpin' : 'Pin'} {selectedOnPage.length}
              </button>
              <button type="button" className="button-ghost" disabled={bulkBusy} onClick={() => setTransferOpen((open) => !open)}>
                Move or copy to project…
              </button>
              <button type="button" className="button-ghost" disabled={bulkBusy} onClick={() => startRework({ memory_ids: selectedOnPage })}>
                Rework selection
              </button>
              <button
                type="button"
                className="button is-danger"
                disabled={bulkBusy}
                onClick={() => setConfirm({ kind: 'delete', ids: selectedOnPage })}
              >
                Delete {selectedOnPage.length}
              </button>
              <button type="button" className="button-ghost" disabled={bulkBusy} onClick={() => setSelectedIds(new Set())}>
                Clear selection
              </button>
            </div>
          )}
        </div>
      )}

      {transferOpen && selectedOnPage.length > 0 && <ProjectTransferPanel memoryIds={selectedOnPage} onDone={onChanged} />}

      {bulkProgress && (
        <p className="status-text" role="status">
          Working… {bulkProgress.done} of {bulkProgress.total}
        </p>
      )}
      {notice && (
        <p className="status-text" role="status">
          {notice}
        </p>
      )}
      {failures.length > 0 && (
        <ul className="failure-list" aria-label="Failed memories">
          {failures.map((failure) => (
            <li key={failure.memoryId}>
              <span className="mono">{shortMemoryId(failure.memoryId)}</span> {failure.message}
            </li>
          ))}
        </ul>
      )}

      {loading && !response && <p className="status-text">Loading {definition.label.toLowerCase()}…</p>}
      {loadError && (
        <div className="queue-error" role="alert">
          <p>Could not load {definition.label.toLowerCase()}: {loadError}</p>
          <button type="button" className="button-ghost" onClick={onChanged}>
            Retry
          </button>
        </div>
      )}

      {!loadError && response && items.length === 0 && <p className="empty-text">{definition.emptyText}</p>}

      {!loadError && items.length > 0 && (
        <MemoryGroupList
          label={`${definition.label} memories`}
          items={items}
          pinnedTotal={response?.pinned_total ?? 0}
          previousPageGroup={pageGroups[page - 1]}
          busy={loading}
          renderRow={(memory) => {
            const busy = busyIds.has(memory.memory_id) || bulkBusy
            const type = memoryTypeOf(memory.metadata)
            return (
              <MemoryRow
                key={memory.memory_id}
                memory={memory}
                selected={selectedIds.has(memory.memory_id)}
                onSelectedChange={handleSelectedChange}
                pin={{ busy, onDecision: (decision) => handleRowPin(memory, decision) }}
                typeControl={
                  <select
                    className="control-select row-type-select"
                    aria-label={`Type for memory ${shortMemoryId(memory.memory_id)}`}
                    value={type ?? ''}
                    disabled={busy}
                    onChange={(event) => handleRowTypeChange(memory, event.target.value)}
                  >
                    {type === undefined && (
                      <option value="" disabled>
                        untyped
                      </option>
                    )}
                    {rowTypeOptions(type).map((option) => (
                      <option key={option} value={option}>
                        {option}
                      </option>
                    ))}
                  </select>
                }
                actions={
                  <>
                    <Link className="button-text" to={`/library/${memory.memory_id}`}>
                      Edit
                    </Link>
                    <button
                      type="button"
                      className="button-ghost is-compact"
                      disabled={busy}
                      title={REFRESH_TOOLTIP}
                      onClick={() => handleRowRefresh(memory)}
                    >
                      Refresh
                    </button>
                    <button type="button" className="button-ghost is-compact" disabled={busy} onClick={() => handleRowKeep(memory)}>
                      Keep
                    </button>
                    <TriageButton memoryId={memory.memory_id} compact onChanged={() => onChanged()} />
                    <button
                      type="button"
                      className="button-text is-danger"
                      disabled={busy}
                      onClick={() => setConfirm({ kind: 'delete', ids: [memory.memory_id] })}
                    >
                      Delete
                    </button>
                  </>
                }
              />
            )
          }}
        />
      )}

      {!loadError && totalPages > 1 && (
        <nav className="pager" aria-label="Queue pages">
          <button type="button" className="button-ghost" disabled={page <= 1 || loading} onClick={() => setPage((p) => p - 1)}>
            Previous
          </button>
          <span className="status-text">
            Page {page} of {totalPages}
          </span>
          <button
            type="button"
            className="button-ghost"
            disabled={page >= totalPages || loading}
            onClick={() => setPage((p) => p + 1)}
          >
            Next
          </button>
        </nav>
      )}

      {confirm && (
        <ConfirmDialog
          title={confirmCopy(confirm).title}
          confirmLabel={confirmCopy(confirm).label}
          busy={bulkBusy}
          onConfirm={handleConfirm}
          onCancel={() => setConfirm(null)}
        >
          <p>{confirmCopy(confirm).body}</p>
        </ConfirmDialog>
      )}
    </section>
  )
}
