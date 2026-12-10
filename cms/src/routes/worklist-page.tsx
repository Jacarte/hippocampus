import { useEffect, useState } from 'react'
import { DateRangeFilter } from '../components/date-range-filter.tsx'
import { ProjectFilter } from '../components/project-filter.tsx'
import { WorklistQueue } from '../components/worklist-queue.tsx'
import { WorklistQueueSummary } from '../components/worklist-queue-summary.tsx'
import { adminApi } from '../lib/api/admin.ts'
import type { WorklistSummary } from '../lib/api/types.ts'
import { DEFAULT_WORKLIST_QUEUE, type WorklistQueue as WorklistQueueName } from '../lib/worklist.ts'
import { NO_CREATED_WINDOW, type CreatedWindow } from '../lib/created-range.ts'

type SummaryState = {
  refreshKey: number
  summary?: WorklistSummary
  error?: string
}

export function WorklistPage() {
  const [queue, setQueue] = useState<WorklistQueueName>(DEFAULT_WORKLIST_QUEUE)
  const [project, setProject] = useState('')
  const [created, setCreated] = useState<CreatedWindow>(NO_CREATED_WINDOW)
  const [refreshKey, setRefreshKey] = useState(0)
  const [summaryState, setSummaryState] = useState<SummaryState | null>(null)

  // The counts and the queue list use the same created window, so a tab and its list agree.
  useEffect(() => {
    let cancelled = false

    adminApi
      .getWorklistSummary({ createdFrom: created.from, createdTo: created.to })
      .then((summary) => {
        if (!cancelled) setSummaryState({ refreshKey, summary })
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setSummaryState({
            refreshKey,
            error: err instanceof Error ? err.message : 'Request failed',
          })
        }
      })

    return () => {
      cancelled = true
    }
  }, [refreshKey, created.from, created.to])

  return (
    <div className="page-stack">
      <header className="page-header">
        <h1 className="page-title">Worklist</h1>
        <p className="page-copy">Work one queue at a time. Each action removes the memory from the queue it no longer belongs to.</p>
      </header>

      <WorklistQueueSummary
        summary={summaryState?.summary}
        error={summaryState?.error}
        activeQueue={queue}
        onSelect={setQueue}
      />

      <section className="filter-bar" aria-label="Worklist filters">
        <ProjectFilter value={project} onChange={setProject} />
        <DateRangeFilter from={created.from} to={created.to} onChange={setCreated} />
        {project !== '' && <p className="status-text">Queue counts above cover every project.</p>}
      </section>

      <WorklistQueue
        key={`${queue}:${project}:${created.from}:${created.to}`}
        queue={queue}
        project={project}
        createdFrom={created.from}
        createdTo={created.to}
        refreshKey={refreshKey}
        onChanged={() => setRefreshKey((key) => key + 1)}
      />
    </div>
  )
}
