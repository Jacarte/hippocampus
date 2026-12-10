import { useCallback, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ReworkBulkPanel } from '../components/rework-bulk-panel.tsx'
import { ReworkProposalList } from '../components/rework-proposal-list.tsx'
import { ReworkRunHeader } from '../components/rework-run-panel.tsx'
import { useReworkRun } from '../lib/use-rework-run.ts'
import type { ProposalFilter } from '../lib/rework.ts'

/**
 * One rework run: its counts and progress, the bulk decisions over every pending proposal, and the proposal list.
 * Any change (a decision, a bulk action starting, finishing or being cancelled) reads the run and reloads the list.
 */
export function ReworkRunPage() {
  const { runId = '' } = useParams()
  const { run, error, refresh } = useReworkRun(runId)
  const [version, setVersion] = useState(0)
  const [filter, setFilter] = useState<ProposalFilter>('pending')

  const changed = useCallback(() => {
    refresh()
    setVersion((current) => current + 1)
  }, [refresh])

  const bulkRunning = run?.bulk?.state === 'running'

  return (
    <div className="page-stack">
      <nav className="page-actions" aria-label="Run navigation">
        <Link to="/rework" className="button-text">
          All runs
        </Link>
      </nav>

      <ReworkRunHeader run={run} error={error} onRefresh={changed} />

      {run && (
        <>
          <ReworkBulkPanel run={run} showReopen={filter === 'rejected'} onChanged={changed} />
          <ReworkProposalList
            runId={runId}
            filter={filter}
            onFilterChange={setFilter}
            version={version}
            locked={bulkRunning}
            onChanged={changed}
          />
        </>
      )}
    </div>
  )
}
