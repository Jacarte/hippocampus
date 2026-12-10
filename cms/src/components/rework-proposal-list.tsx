import { useEffect, useState } from 'react'
import { AdminTokenPrompt, AdminTokenStatus } from './admin-token-prompt.tsx'
import { ReworkDeleteDialog } from './rework-delete-dialog.tsx'
import { ReworkPinDialog } from './rework-pin-dialog.tsx'
import { ReworkProposalCard } from './rework-proposal-card.tsx'
import { adminApi } from '../lib/api/admin.ts'
import { describeAdminError } from '../lib/admin-action.ts'
import { type BatchResult, runPerMemory } from '../lib/batch.ts'
import { useAdminToken } from '../lib/admin-token.ts'
import type { ReworkProposal, ReworkProposalPage, ReworkProposalSort } from '../lib/api/types.ts'
import { isAdminTokenRejected } from '../lib/pin.ts'
import {
  countForFilter,
  memoryCountText,
  PIN_DEMOTED_NOTICE,
  type ProposalFilter,
  REWORK_PROPOSAL_SORT_LABEL,
  REWORK_PROPOSAL_SORTS,
} from '../lib/rework.ts'

const PAGE_SIZE = 20

const FILTER_OPTIONS: readonly { value: ProposalFilter; label: string }[] = [
  { value: 'pending', label: 'Pending' },
  { value: 'applied', label: 'Applied' },
  { value: 'rejected', label: 'Rejected' },
  { value: 'deleted', label: 'Deleted' },
  { value: 'error', label: 'Errors' },
  { value: 'all', label: 'All' },
]

const EMPTY_COPY: Record<ProposalFilter, string> = {
  pending: 'No pending proposals left in this run.',
  applied: 'No applied proposals yet.',
  rejected: 'No rejected proposals.',
  deleted: 'No deleted proposals.',
  error: 'No proposals with errors.',
  all: 'This run has no proposals yet.',
}

type ListState = {
  requestKey: string
  response?: ReworkProposalPage
  error?: string
}

type ReworkProposalListProps = {
  runId: string
  /** The status tab the page shows; the page also reads it for the bulk reopen button. */
  filter: ProposalFilter
  onFilterChange: (filter: ProposalFilter) => void
  /** Changes when the run's proposals change elsewhere (a bulk action finished); a new value reloads the list. */
  version: number
  /** True while a bulk action runs; the decision buttons stay disabled until it finishes. */
  locked: boolean
  /** Called after one proposal is applied, rejected or undone, so the page reads the run's counts again. */
  onChanged: () => void
}

function messageFor(err: unknown): string {
  return err instanceof Error && err.message !== '' ? err.message : 'Request failed'
}

/** Result line of a pin run: the count pinned, then each memory that failed with its reason. */
function pinSummary(proposal: ReworkProposal, result: BatchResult): string {
  const pinned = result.succeeded.length
  if (result.failed.length === 0) return `Pinned ${memoryCountText(pinned)}.`
  const failures = result.failed.map((failure) => {
    const text = proposal.items.find((item) => item.memory_id === failure.memoryId)?.text ?? failure.memoryId
    const shortText = text.length > 60 ? `${text.slice(0, 59)}…` : text
    return `“${shortText}” (${failure.message})`
  })
  return `Pinned ${pinned.toLocaleString('en-GB')} of ${(pinned + result.failed.length).toLocaleString('en-GB')}. Could not pin: ${failures.join('; ')}`
}

/**
 * The run's proposals, one compact row each, filtered by status (each tab shows its count) and sorted by confidence or
 * action, `PAGE_SIZE` to a page. One row is open at a time; its decisions act on that proposal only. Delete opens a
 * confirm that picks the memories to remove. Bulk decisions over the whole run are in `ReworkBulkPanel`.
 */
export function ReworkProposalList({ runId, filter, onFilterChange, version, locked, onChanged }: ReworkProposalListProps) {
  const adminToken = useAdminToken()
  const [sort, setSort] = useState<ReworkProposalSort | ''>('')
  const [page, setPage] = useState(1)
  const [reloadKey, setReloadKey] = useState(0)
  const [listState, setListState] = useState<ListState | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set())
  const [notice, setNotice] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<ReworkProposal | null>(null)
  const [pinning, setPinning] = useState<ReworkProposal | null>(null)
  const [pinProgress, setPinProgress] = useState<{ done: number; total: number } | null>(null)

  const status = filter === 'all' ? undefined : filter
  const requestKey = `${runId}:${filter}:${sort}:${page}:${version}:${reloadKey}`

  useEffect(() => {
    let cancelled = false

    adminApi
      .listReworkProposals({ status, runId, sort: sort === '' ? undefined : sort, page, pageSize: PAGE_SIZE })
      .then((response) => {
        if (!cancelled) setListState({ requestKey, response })
      })
      .catch((err: unknown) => {
        if (!cancelled) setListState({ requestKey, error: messageFor(err) })
      })

    return () => {
      cancelled = true
    }
  }, [status, runId, sort, page, requestKey])

  const loading = listState?.requestKey !== requestKey
  const response = listState?.response
  const loadError = listState?.error
  const items = response?.items ?? []
  const first = items.length > 0 ? (page - 1) * PAGE_SIZE + 1 : 0
  const last = (page - 1) * PAGE_SIZE + items.length
  const pageCount = Math.max(1, Math.ceil((response?.total_items ?? 0) / PAGE_SIZE))

  const setBusy = (proposalId: string, busy: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev)
      if (busy) next.add(proposalId)
      else next.delete(proposalId)
      return next
    })
  }

  const changeFilter = (next: ProposalFilter) => {
    onFilterChange(next)
    setPage(1)
    setOpenId(null)
    setNotice(null)
  }

  const changeSort = (next: ReworkProposalSort | '') => {
    setSort(next)
    setPage(1)
    setOpenId(null)
  }

  const handleDraftChange = (proposalId: string, text: string) => {
    setDrafts((prev) => ({ ...prev, [proposalId]: text }))
  }

  /**
   * Runs one decision on one proposal behind the token. Without a stored token the prompt opens and the decision runs
   * once it is saved. A rejected token is cleared and the prompt asks again.
   */
  const decide = async <T,>(proposal: ReworkProposal, action: () => Promise<T>, done: (result: T) => string) => {
    if (!adminToken.ensureToken(() => void decide(proposal, action, done))) return
    setBusy(proposal.id, true)
    setNotice(null)
    try {
      setNotice(done(await action()))
      setOpenId(null)
      setDrafts((prev) => {
        const next = { ...prev }
        delete next[proposal.id]
        return next
      })
      onChanged()
    } catch (err) {
      setNotice(describeAdminError(err, 'Could not update this proposal. Try again.'))
      if (isAdminTokenRejected(err)) adminToken.rejectToken()
    } finally {
      setBusy(proposal.id, false)
    }
  }

  const applyOne = (proposal: ReworkProposal) =>
    decide(
      proposal,
      () => adminApi.applyReworkProposal(proposal.id, drafts[proposal.id]),
      (response) => (response.pin_demoted ? `Applied ${proposal.action}. ${PIN_DEMOTED_NOTICE}` : `Applied ${proposal.action}.`),
    )

  const rejectOne = (proposal: ReworkProposal) =>
    decide(proposal, () => adminApi.rejectReworkProposal(proposal.id), () => `Rejected ${proposal.action}.`)

  const reopenOne = (proposal: ReworkProposal) =>
    decide(proposal, () => adminApi.reopenReworkProposal(proposal.id), () => `Reopened ${proposal.action}.`)

  const undoOne = (proposal: ReworkProposal) =>
    decide(proposal, () => adminApi.undoReworkProposal(proposal.id), () => `Undid ${proposal.action}.`)

  const undoDeleteOne = (proposal: ReworkProposal) => decide(proposal, () => adminApi.undoReworkProposal(proposal.id), () => 'Undid the delete.')

  /** Opens the delete confirm behind the token: without a stored token the prompt opens and the confirm opens once it is saved. */
  const askDelete = (proposal: ReworkProposal) => {
    setNotice(null)
    const open = () => setDeleting(proposal)
    if (adminToken.ensureToken(open)) open()
  }

  /** Opens the pin confirm behind the token, the same way as the delete confirm. */
  const askPin = (proposal: ReworkProposal) => {
    setNotice(null)
    const open = () => setPinning(proposal)
    if (adminToken.ensureToken(open)) open()
  }

  /**
   * Approves the pin of each ticked memory, one request at a time, reporting progress. The proposal itself does not
   * change; the list reads again so the memories show their pinned badge. A rejected token is cleared and asked again.
   */
  const pinMemories = async (proposal: ReworkProposal, memoryIds: string[]) => {
    setBusy(proposal.id, true)
    setNotice(null)
    let tokenRejected = false
    const result = await runPerMemory(
      memoryIds,
      (memoryId) =>
        adminApi.setPinned(memoryId, 'approve').catch((err: unknown) => {
          if (isAdminTokenRejected(err)) tokenRejected = true
          throw new Error(describeAdminError(err, 'Could not pin this memory. Try again.'))
        }),
      (done, total) => setPinProgress({ done, total }),
    )
    setPinning(null)
    setPinProgress(null)
    setBusy(proposal.id, false)
    setNotice(pinSummary(proposal, result))
    reload()
    if (tokenRejected) adminToken.rejectToken()
  }

  /** Deletes the ticked memories of one proposal. The confirm closes either way; a rejected token asks for it again. */
  const deleteOne = async (proposal: ReworkProposal, memoryIds: string[]) => {
    setBusy(proposal.id, true)
    setNotice(null)
    try {
      const response = await adminApi.deleteReworkProposal(proposal.id, memoryIds)
      setDeleting(null)
      setOpenId(null)
      setNotice(`Deleted ${memoryCountText(response.deleted)}.`)
      onChanged()
    } catch (err) {
      setDeleting(null)
      setNotice(describeAdminError(err, 'Could not delete these memories. Try again.'))
      if (isAdminTokenRejected(err)) adminToken.rejectToken()
    } finally {
      setBusy(proposal.id, false)
    }
  }

  const reload = () => setReloadKey((key) => key + 1)

  /** A memory was triaged: the open pin or delete confirm may now list a memory that is gone, so it closes with the list reload. */
  const memoryChanged = () => {
    setPinning(null)
    setDeleting(null)
    onChanged()
  }

  return (
    <section className="rework-queue" aria-labelledby="rework-queue-title">
      <header className="queue-header">
        <div className="queue-heading">
          <h2 className="queue-title" id="rework-queue-title">
            Proposals
          </h2>
          <p className="queue-description">
            Open a row to compare the texts. Apply writes the change to the store. Reject keeps every memory; Pin keeps the memories you pick
            and pins them for every session; Delete removes the memories you pick. Undo reverses an applied proposal, and Undo delete brings
            back deleted memories.
          </p>
        </div>
      </header>

      <AdminTokenPrompt open={adminToken.promptOpen} onSave={adminToken.saveToken} onCancel={adminToken.dismissPrompt} />
      {adminToken.hasToken && <AdminTokenStatus onClear={adminToken.clearToken} />}

      <div className="queue-tabs is-six" role="group" aria-label="Proposal status">
        {FILTER_OPTIONS.map((option) => {
          const active = option.value === filter
          const count = response ? countForFilter(response.counts, option.value).toLocaleString('en-GB') : '…'
          return (
            <button
              key={option.value}
              type="button"
              className={`queue-tab${active ? ' is-active' : ''}`}
              aria-pressed={active}
              disabled={locked}
              onClick={() => changeFilter(option.value)}
            >
              <span className="queue-tab-label">{option.label}</span>{' '}
              <span className="queue-tab-count">{count}</span>
            </button>
          )
        })}
      </div>

      <div className="list-toolbar">
        <label className="field-stack">
          <span className="field-label">Sort</span>
          <select className="control-select" value={sort} disabled={loading} onChange={(event) => changeSort(event.target.value as ReworkProposalSort | '')}>
            <option value="">Order received</option>
            {REWORK_PROPOSAL_SORTS.map((value) => (
              <option key={value} value={value}>
                {REWORK_PROPOSAL_SORT_LABEL[value]}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className="button-ghost" disabled={loading} onClick={reload}>
          Refresh
        </button>
      </div>

      {notice && (
        <p className="status-text" role="status">
          {notice}
        </p>
      )}

      {loading && !response && <p className="status-text">Loading proposals…</p>}
      {loadError && (
        <div className="queue-error" role="alert">
          <p>Could not load proposals: {loadError}</p>
          <button type="button" className="button-ghost" onClick={reload}>
            Retry
          </button>
        </div>
      )}
      {!loadError && response && items.length === 0 && <p className="empty-text">{EMPTY_COPY[filter]}</p>}

      {!loadError && items.length > 0 && (
        <ul className="rework-list" aria-label="Rework proposals" aria-busy={loading}>
          {items.map((proposal) => (
            <ReworkProposalCard
              key={proposal.id}
              proposal={proposal}
              open={openId === proposal.id}
              draft={drafts[proposal.id]}
              busy={busyIds.has(proposal.id) || locked}
              onToggle={(proposalId) => setOpenId((current) => (current === proposalId ? null : proposalId))}
              onDraftChange={handleDraftChange}
              onApply={applyOne}
              onReject={rejectOne}
              onReopen={reopenOne}
              onPin={askPin}
              onDelete={askDelete}
              onUndo={undoOne}
              onUndoDelete={undoDeleteOne}
              onMemoryChanged={memoryChanged}
            />
          ))}
        </ul>
      )}

      {pinning && (
        <ReworkPinDialog
          key={pinning.id}
          proposal={pinning}
          busy={busyIds.has(pinning.id)}
          progress={pinProgress}
          onConfirm={(memoryIds) => void pinMemories(pinning, memoryIds)}
          onCancel={() => setPinning(null)}
          onMemoryChanged={memoryChanged}
        />
      )}

      {deleting && (
        <ReworkDeleteDialog
          key={deleting.id}
          proposal={deleting}
          busy={busyIds.has(deleting.id)}
          onConfirm={(memoryIds) => void deleteOne(deleting, memoryIds)}
          onCancel={() => setDeleting(null)}
          onMemoryChanged={memoryChanged}
        />
      )}

      {!loadError && response && response.total_items > 0 && (
        <nav className="pager" aria-label="Proposal pages">
          <button type="button" className="button-ghost" disabled={page <= 1 || loading} onClick={() => setPage((current) => current - 1)}>
            Previous
          </button>
          <span className="status-text">
            Showing {first.toLocaleString('en-GB')}–{last.toLocaleString('en-GB')} of {response.total_items.toLocaleString('en-GB')}
          </span>
          <button type="button" className="button-ghost" disabled={page >= pageCount || loading} onClick={() => setPage((current) => current + 1)}>
            Next
          </button>
        </nav>
      )}
    </section>
  )
}
