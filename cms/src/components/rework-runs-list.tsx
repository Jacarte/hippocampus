import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { GroupsProgress, ProposalProgress } from './rework-progress.tsx'
import { adminApi } from '../lib/api/admin.ts'
import type { ReworkRun, ReworkRunPage } from '../lib/api/types.ts'
import { bulkRunningText, formatAge, RUN_POLL_MS, RUN_STATE_LABEL, isRunLive, runTitle } from '../lib/rework.ts'

const PAGE_SIZE = 20

type ListState = {
  response?: ReworkRunPage
  /** When `response` was read; ages are measured from it, so the list does not call the clock while rendering. */
  loadedAt?: number
  error?: string
}

function messageFor(err: unknown): string {
  return err instanceof Error && err.message !== '' ? err.message : 'Request failed'
}

/**
 * Every rework run, newest first, one compact row each. A row links to the run's page and shows its state, its age,
 * its proposal counts as a stacked bar, and while it is live its group or bulk progress. Live runs are read again
 * every `RUN_POLL_MS`; the list stops polling once none is live.
 */
export function ReworkRunsList() {
  const [page, setPage] = useState(1)
  const [reloadKey, setReloadKey] = useState(0)
  const [state, setState] = useState<ListState>({})

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    adminApi
      .listReworkRuns({ page, pageSize: PAGE_SIZE })
      .then((response) => {
        if (cancelled) return
        setState({ response, loadedAt: Date.now() })
        if (response.items.some(isRunLive)) timer = setTimeout(() => setReloadKey((key) => key + 1), RUN_POLL_MS)
      })
      .catch((err: unknown) => {
        if (!cancelled) setState((previous) => ({ ...previous, error: messageFor(err) }))
      })

    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [page, reloadKey])

  const response = state.response
  const pageCount = Math.max(1, Math.ceil((response?.total_items ?? 0) / PAGE_SIZE))
  const first = response && response.items.length > 0 ? (page - 1) * PAGE_SIZE + 1 : 0
  const last = response ? (page - 1) * PAGE_SIZE + response.items.length : 0

  if (state.error && !response) {
    return (
      <div className="queue-error" role="alert">
        <p>Could not load rework runs: {state.error}</p>
        <button type="button" className="button-ghost" onClick={() => setReloadKey((key) => key + 1)}>
          Retry
        </button>
      </div>
    )
  }

  if (!response) return <p className="status-text">Loading rework runs…</p>

  if (response.total_items === 0) {
    return (
      <p className="empty-text">
        No rework runs yet. Open a project on the Projects page and choose Rework, or select memories on the Worklist and choose Rework
        selection. The model then proposes a change for each group of memories, and nothing changes until you apply it.
      </p>
    )
  }

  return (
    <section className="rework-runs" aria-label="Rework runs">
      <ul className="rework-run-list">
        {response.items.map((run) => (
          <RunRow key={run.id} run={run} now={state.loadedAt ?? 0} />
        ))}
      </ul>
      <nav className="pager" aria-label="Run pages">
        <button type="button" className="button-ghost" disabled={page <= 1} onClick={() => setPage((current) => current - 1)}>
          Previous
        </button>
        <span className="status-text">
          Showing {first.toLocaleString('en-GB')}–{last.toLocaleString('en-GB')} of {response.total_items.toLocaleString('en-GB')}
        </span>
        <button type="button" className="button-ghost" disabled={page >= pageCount} onClick={() => setPage((current) => current + 1)}>
          Next
        </button>
      </nav>
      {state.error && (
        <p className="form-error" role="alert">
          Could not refresh the runs: {state.error}
        </p>
      )}
    </section>
  )
}

type RunRowProps = {
  run: ReworkRun
  now: number
}

function RunRow({ run, now }: RunRowProps) {
  const title = runTitle(run.scope)
  return (
    <li className="rework-run-row" data-state={run.state}>
      <div className="rework-run-head">
        <Link className="rework-run-title" to={`/rework/${encodeURIComponent(run.id)}`}>
          {title}
        </Link>
        <span className="scope-tag">{RUN_STATE_LABEL[run.state]}</span>
        <span className="rework-meta">{formatAge(run.created_at, now)}</span>
      </div>
      <ProposalProgress counts={run.proposals} />
      {run.state === 'running' || run.state === 'queued' ? <GroupsProgress done={run.groups_done} total={run.groups_total} /> : null}
      {run.bulk?.state === 'running' && <p className="status-text">{bulkRunningText(run.bulk)}</p>}
    </li>
  )
}
