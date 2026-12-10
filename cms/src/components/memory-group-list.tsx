import type { ReactNode } from 'react'
import type { AdminMemorySummary } from '../lib/api/types.ts'
import { groupRuns, type MemoryGroup } from '../lib/pinned-groups.ts'

type MemoryGroupListProps = {
  /** Accessible name of each list in the page. */
  label: string
  items: AdminMemorySummary[]
  /** Approved pins matching the filters; zero renders the rows without group headers. */
  pinnedTotal: number
  /** Group of the last row on the previous page; undefined on page one or when unknown. */
  previousPageGroup: MemoryGroup | undefined
  busy?: boolean
  renderRow: (memory: AdminMemorySummary) => ReactNode
}

/** A `pinned_first` page as runs of rows, each run under its group header where the group starts on this page. */
export function MemoryGroupList({ label, items, pinnedTotal, previousPageGroup, busy, renderRow }: MemoryGroupListProps) {
  const runs = groupRuns(items, pinnedTotal, previousPageGroup)
  return (
    <div className="memory-groups">
      {runs.map((run, index) => (
        <div className="memory-group" key={`${index}:${run.group}`}>
          {run.header && <h3 className="memory-group-title">{run.header}</h3>}
          <ul className="memory-list" aria-label={label} aria-busy={busy}>
            {run.items.map(renderRow)}
          </ul>
        </div>
      ))}
    </div>
  )
}
