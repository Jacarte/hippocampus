import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { AdminTokenPrompt, AdminTokenStatus } from './admin-token-prompt.tsx'
import { ConfirmDialog } from './confirm-dialog.tsx'
import { MemoryGroupList } from './memory-group-list.tsx'
import { MemoryRow } from './memory-row.tsx'
import { ProjectTransferPanel } from './project-transfer-panel.tsx'
import { TriageButton } from './triage-button.tsx'
import { adminApi } from '../lib/api/admin.ts'
import { runPerMemory, type BatchFailure } from '../lib/batch.ts'
import { useAdminToken } from '../lib/admin-token.ts'
import { shortMemoryId } from '../lib/format.ts'
import { memoryGroupOf, type MemoryGroup } from '../lib/pinned-groups.ts'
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
import type {
  AdminMemoryFilters,
  AdminMemoryListResponse,
  PinDecision,
  PinnedFilter,
  ScopeKind,
  VisitedFilter,
} from '../lib/api/types.ts'

const PAGE_SIZE = 20

type MemoryListShellProps = {
  scope: ScopeKind
  scopeId: string
  query?: string
  type?: string
  project?: string
  pinned?: PinnedFilter
  visited?: VisitedFilter
  /** Pi session id (`run_id`) to keep; empty or undefined means all sessions. */
  run?: string
  /** Filters the list by a row's session; the Library passes its URL-backed setter. */
  onSessionFilter?: (runId: string) => void
  /** Created window, local calendar days; empty or undefined leaves that end open. */
  createdFrom?: string
  createdTo?: string
  refreshKey?: number
  onTotalCount?: (count: number) => void
  onDeleteSuccess?: () => void
}

type ListState = {
  requestKey: string
  response?: AdminMemoryListResponse
  error?: string
}

function messageFor(err: unknown): string {
  return err instanceof Error && err.message !== '' ? err.message : 'Failed to load memories'
}

/**
 * Library list: every memory matching the filters, with selection, pin, bulk copy and delete, and paging.
 * Selection and bulk actions cover only the rows on the current page; changing the page or any
 * filter clears the selection.
 */
export function MemoryListShell({
  scope,
  scopeId,
  query,
  type,
  project,
  pinned,
  visited,
  run,
  onSessionFilter,
  createdFrom,
  createdTo,
  refreshKey,
  onTotalCount,
  onDeleteSuccess,
}: MemoryListShellProps) {
  const [page, setPage] = useState(1)
  const [listState, setListState] = useState<ListState | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [reloadCount, setReloadCount] = useState(0)
  const [bulkCopyActive, setBulkCopyActive] = useState(false)
  const [projectTransferOpen, setProjectTransferOpen] = useState(false)
  const [bulkTargetScope, setBulkTargetScope] = useState<ScopeKind>('user')
  const [bulkTargetScopeId, setBulkTargetScopeId] = useState('')
  const [bulkCopying, setBulkCopying] = useState(false)
  const [bulkDeleting, setBulkDeleting] = useState(false)
  const [pendingDeleteIds, setPendingDeleteIds] = useState<string[] | null>(null)
  const [actionNotice, setActionNotice] = useState<string | null>(null)
  const [actionFailures, setActionFailures] = useState<BatchFailure[]>([])
  const adminToken = useAdminToken()
  const [rowBusyIds, setRowBusyIds] = useState<Set<string>>(new Set())
  const [pendingPin, setPendingPin] = useState<BulkPinPlan | null>(null)
  const [pinProgress, setPinProgress] = useState<{ done: number; total: number } | null>(null)
  /** Group of each loaded page's last row, so a page that continues a group does not repeat its header. */
  const [pageGroups, setPageGroups] = useState<Partial<Record<number, MemoryGroup>>>({})

  // A new filter set starts on page one with nothing selected. The filter key is compared during
  // render, so the request below never runs for the old page.
  const filterKey = JSON.stringify([scope, scopeId, query ?? '', type ?? '', project ?? '', pinned ?? '', visited ?? '', run ?? '', createdFrom ?? '', createdTo ?? ''])
  const [seenFilterKey, setSeenFilterKey] = useState(filterKey)
  if (filterKey !== seenFilterKey) {
    setSeenFilterKey(filterKey)
    setPage(1)
    setPageGroups({})
    setSelectedIds(new Set())
    setBulkCopyActive(false)
    setProjectTransferOpen(false)
    setPendingPin(null)
  }

  const requestKey = `${filterKey}:${page}:${refreshKey ?? 0}:${reloadCount}`

  useEffect(() => {
    let cancelled = false

    const filters: AdminMemoryFilters = {
      ...(scopeId ? { scope, scopeId } : {}),
      ...(query ? { query } : {}),
      ...(type ? { type } : {}),
      ...(project ? { project } : {}),
      ...(pinned ? { pinned } : {}),
      ...(visited ? { visited } : {}),
      ...(run ? { runId: run } : {}),
      ...(createdFrom ? { createdFrom } : {}),
      ...(createdTo ? { createdTo } : {}),
      pinnedFirst: true,
      page,
      pageSize: PAGE_SIZE,
    }

    adminApi
      .listMemories(filters)
      .then((response) => {
        if (cancelled) return
        // A delete can empty the last page; move back to the new last page instead of showing nothing.
        if (response.items.length === 0 && response.total_pages > 0 && page > response.total_pages) {
          setPage(response.total_pages)
          return
        }
        setListState({ requestKey, response })
        const lastItem = response.items.at(-1)
        if (lastItem) setPageGroups((prev) => ({ ...prev, [page]: memoryGroupOf(lastItem) }))
        onTotalCount?.(response.total_items)
      })
      .catch((err: unknown) => {
        if (!cancelled) setListState({ requestKey, error: messageFor(err) })
      })

    return () => {
      cancelled = true
    }
  }, [requestKey, scope, scopeId, query, type, project, pinned, visited, run, createdFrom, createdTo, page, onTotalCount])

  const loading = listState?.requestKey !== requestKey
  const response = loading ? undefined : listState?.response
  const error = loading ? undefined : listState?.error
  const items = response?.items ?? []
  const totalPages = response?.total_pages ?? 1
  const selectedOnPage = items.filter((item) => selectedIds.has(item.memory_id)).map((item) => item.memory_id)
  const allOnPageSelected = items.length > 0 && selectedOnPage.length === items.length

  const changePage = (nextPage: number) => {
    setPage(nextPage)
    setSelectedIds(new Set())
    setActionNotice(null)
    setActionFailures([])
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

  const handleSelectedChange = (memoryId: string, selected: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (selected) {
        next.add(memoryId)
      } else {
        next.delete(memoryId)
      }
      return next
    })
  }

  const setRowBusy = (memoryId: string, busy: boolean) => {
    setRowBusyIds((prev) => {
      const next = new Set(prev)
      if (busy) next.add(memoryId)
      else next.delete(memoryId)
      return next
    })
  }

  /** One row's pin decision; without a stored token the prompt opens and the decision resumes once it is saved. */
  const handleRowPin = (memoryId: string, decision: PinDecision) => {
    const run = async () => {
      setRowBusy(memoryId, true)
      setActionNotice(null)
      setActionFailures([])
      try {
        await adminApi.setPinned(memoryId, decision)
        setActionNotice(pinDecisionDoneText(decision, memoryId))
        setReloadCount((count) => count + 1)
      } catch (err) {
        setActionNotice(describePinError(err))
        if (isAdminTokenRejected(err)) adminToken.rejectToken()
      } finally {
        setRowBusy(memoryId, false)
      }
    }
    if (!adminToken.ensureToken(() => void run())) return
    void run()
  }

  /** Opens the bulk pin confirm for the selection; without a stored token the prompt opens first. */
  const handleBulkPin = (plan: BulkPinPlan) => {
    const openConfirm = () => setPendingPin(plan)
    if (!adminToken.ensureToken(openConfirm)) return
    openConfirm()
  }

  /** Pins or unpins the confirmed ids one at a time. A failed id stays selected; the list reloads when something changed. */
  const confirmPin = async () => {
    if (!pendingPin) return
    const plan = pendingPin
    setActionNotice(null)
    setActionFailures([])
    setPinProgress({ done: 0, total: plan.memoryIds.length })

    const { result, tokenRejected } = await runPinDecisions(plan.memoryIds, plan.decision, (done, total) =>
      setPinProgress({ done, total }),
    )

    setPinProgress(null)
    setPendingPin(null)
    if (tokenRejected) adminToken.rejectToken()
    setSelectedIds(new Set(result.failed.map((failure) => failure.memoryId)))
    setActionFailures(result.failed)
    setActionNotice(bulkPinNotice(plan.decision, plan.memoryIds.length, plan.skippedCount, result))
    if (result.succeeded.length > 0) setReloadCount((count) => count + 1)
  }

  const handleBulkCopy = async () => {
    if (!bulkTargetScopeId.trim() || selectedOnPage.length === 0) return
    setBulkCopying(true)
    try {
      for (const id of selectedOnPage) {
        await adminApi.copyMemory(id, { target_scope: bulkTargetScope, target_scope_id: bulkTargetScopeId.trim() })
      }
      setSelectedIds(new Set())
      setBulkCopyActive(false)
      setBulkTargetScopeId('')
    } catch {
      // silent
    }
    setBulkCopying(false)
  }

  /**
   * Deletes the confirmed ids one at a time. A failed id is listed with its reason and stays
   * selected; the rest continue. The list reloads only when something was deleted.
   */
  const confirmDelete = async () => {
    if (!pendingDeleteIds) return
    const ids = pendingDeleteIds
    setBulkDeleting(true)
    setActionNotice(null)
    setActionFailures([])

    const result = await runPerMemory(ids, (id) => adminApi.deleteMemory(id))

    const done = result.succeeded.length
    const failed = result.failed.length
    const base = `Deleted ${done} of ${ids.length} ${ids.length === 1 ? 'memory' : 'memories'}.`
    setActionNotice(failed === 0 ? base : `${base} ${failed} failed; they stay selected.`)
    setActionFailures(result.failed)
    setSelectedIds(new Set(result.failed.map((failure) => failure.memoryId)))
    setPendingDeleteIds(null)
    setBulkDeleting(false)
    if (done > 0) {
      setReloadCount((count) => count + 1)
      onDeleteSuccess?.()
    }
  }

  const deleteCount = pendingDeleteIds?.length ?? 0
  const selectedItems = items.filter((item) => selectedIds.has(item.memory_id))
  const pinPlan = planBulkPin(selectedItems)
  const pinCopy = pendingPin ? bulkPinCopy(pendingPin) : null
  const pinning = pinProgress !== null

  return (
    <section className="memory-list-section" aria-label="Memory list">
      <div className="list-toolbar">
        <label className="checkbox-row">
          <input
            type="checkbox"
            aria-label="Select every memory on this page"
            checked={allOnPageSelected}
            disabled={items.length === 0 || bulkDeleting}
            onChange={(event) => handlePageSelectAll(event.target.checked)}
          />
          <span>Select page</span>
        </label>
        <div className="bulk-bar" role="group" aria-label="Bulk actions">
          <button
            type="button"
            className="button-ghost"
            disabled={selectedOnPage.length === 0}
            onClick={() => setBulkCopyActive((v) => !v)}
          >
            Copy to user…{selectedOnPage.length > 0 ? ` (${selectedOnPage.length})` : ''}
          </button>
          <button
            type="button"
            className="button-ghost"
            disabled={selectedOnPage.length === 0 || bulkDeleting}
            onClick={() => setProjectTransferOpen((open) => !open)}
          >
            Move or copy to project…
          </button>
          <button
            type="button"
            className="button-ghost"
            disabled={selectedOnPage.length === 0 || bulkDeleting || pinning}
            onClick={() => handleBulkPin(pinPlan)}
          >
            {pinPlan.decision === 'unpin' ? 'Unpin' : 'Pin'}
            {selectedOnPage.length > 0 ? ` (${selectedOnPage.length})` : ''}
          </button>
          <button
            type="button"
            className="button is-danger"
            disabled={selectedOnPage.length === 0 || bulkDeleting}
            onClick={() => setPendingDeleteIds(selectedOnPage)}
          >
            {bulkDeleting ? 'Deleting…' : `Delete${selectedOnPage.length > 0 ? ` (${selectedOnPage.length})` : ''}`}
          </button>
        </div>
      </div>

      <AdminTokenPrompt open={adminToken.promptOpen} onSave={adminToken.saveToken} onCancel={adminToken.dismissPrompt} />
      {adminToken.hasToken && <AdminTokenStatus onClear={adminToken.clearToken} />}

      {projectTransferOpen && selectedOnPage.length > 0 && (
        <ProjectTransferPanel memoryIds={selectedOnPage} onDone={() => setReloadCount((count) => count + 1)} />
      )}

      {bulkCopyActive && selectedOnPage.length > 0 && (
        <div className="bulk-copy">
          <label className="field-stack">
            <span className="field-label">Target scope</span>
            <select className="control-select" value={bulkTargetScope} onChange={(e) => setBulkTargetScope(e.target.value as ScopeKind)}>
              <option value="user">user</option>
              <option value="agent">agent</option>
              <option value="run">run</option>
            </select>
          </label>
          <label className="field-stack">
            <span className="field-label">Target scope id</span>
            <input
              type="text"
              className="control-input mono"
              value={bulkTargetScopeId}
              onChange={(e) => setBulkTargetScopeId(e.target.value)}
              placeholder="e.g. bob"
            />
          </label>
          <div className="form-actions">
            <button type="button" className="button" disabled={bulkCopying || !bulkTargetScopeId.trim()} onClick={handleBulkCopy}>
              {bulkCopying ? 'Copying…' : `Copy ${selectedOnPage.length} memory${selectedOnPage.length === 1 ? '' : 'ies'}`}
            </button>
            <button type="button" className="button-ghost" onClick={() => setBulkCopyActive(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {pinProgress && (
        <p className="status-text" role="status">
          Working… {pinProgress.done} of {pinProgress.total}
        </p>
      )}
      {actionNotice && (
        <p className="status-text" role="status">
          {actionNotice}
        </p>
      )}
      {actionFailures.length > 0 && (
        <ul className="failure-list" aria-label="Failed memories">
          {actionFailures.map((failure) => (
            <li key={failure.memoryId}>
              <span className="mono">{shortMemoryId(failure.memoryId)}</span> {failure.message}
            </li>
          ))}
        </ul>
      )}

      {loading && <p className="status-text">Loading…</p>}
      {error && <p className="status-text is-error">{error}</p>}

      {!loading && !error && items.length === 0 && (
        <p className="empty-text">{scopeId ? 'No memories found for this scope' : 'No memories in the system'}</p>
      )}

      {!loading && !error && items.length > 0 && (
        <MemoryGroupList
          label="Library memories"
          items={items}
          pinnedTotal={response?.pinned_total ?? 0}
          previousPageGroup={pageGroups[page - 1]}
          renderRow={(memory) => (
            <MemoryRow
              key={memory.memory_id}
              memory={memory}
              selected={selectedIds.has(memory.memory_id)}
              onSelectedChange={handleSelectedChange}
              pin={{
                busy: rowBusyIds.has(memory.memory_id) || pinning,
                onDecision: (decision) => handleRowPin(memory.memory_id, decision),
              }}
              onSessionFilter={onSessionFilter}
              actions={
                <>
                  <Link className="button-text" to={`/library/${memory.memory_id}`}>
                    Edit
                  </Link>
                  <Link className="button-text" to={`/library/${memory.memory_id}`}>
                    Decay
                  </Link>
                  <TriageButton
                    memoryId={memory.memory_id}
                    compact
                    onChanged={(outcome) => {
                      setReloadCount((count) => count + 1)
                      if (outcome === 'deleted') onDeleteSuccess?.()
                    }}
                  />
                  <button type="button" className="button-text is-danger" onClick={() => setPendingDeleteIds([memory.memory_id])}>
                    Delete
                  </button>
                </>
              }
            />
          )}
        />
      )}

      {pendingPin && pinCopy && (
        <ConfirmDialog
          title={pinCopy.title}
          confirmLabel={pinCopy.label}
          busy={pinning}
          tone="neutral"
          onConfirm={confirmPin}
          onCancel={() => setPendingPin(null)}
        >
          <p>{pinCopy.body}</p>
        </ConfirmDialog>
      )}

      {pendingDeleteIds && (
        <ConfirmDialog
          title={deleteCount === 1 ? 'Delete this memory?' : `Delete ${deleteCount} memories?`}
          confirmLabel={deleteCount === 1 ? 'Delete memory' : `Delete ${deleteCount}`}
          busy={bulkDeleting}
          onConfirm={confirmDelete}
          onCancel={() => setPendingDeleteIds(null)}
        >
          <p>
            {deleteCount === 1
              ? 'The memory is removed from the store. This cannot be undone.'
              : `${deleteCount} selected memories are removed from the store. This cannot be undone.`}
          </p>
        </ConfirmDialog>
      )}

      {!loading && totalPages > 1 && (
        <nav className="pager" aria-label="Library pages">
          <button type="button" className="button-ghost" disabled={page <= 1} onClick={() => changePage(page - 1)}>
            Prev
          </button>
          <span className="status-text">
            Page {page} of {totalPages}
          </span>
          <button type="button" className="button-ghost" disabled={page >= totalPages} onClick={() => changePage(page + 1)}>
            Next
          </button>
        </nav>
      )}
    </section>
  )
}
