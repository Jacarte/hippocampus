import type { FreshnessSummary, PopularitySummary } from '../lib/api/types.ts'
import { visitStatusOf } from '../lib/visit.ts'

type VisitStatusTagProps = {
  freshness: FreshnessSummary | undefined
  popularity: PopularitySummary | undefined
}

/**
 * Whether the memory was visited in the CMS recently. The visible text carries the state; the
 * hidden prefix keeps it readable without the colour, and the title gives the exact time and count.
 */
export function VisitStatusTag({ freshness, popularity }: VisitStatusTagProps) {
  const status = visitStatusOf(freshness, popularity)
  if (!status) return null

  return (
    <span className={`scope-tag visit-tag is-${status.tone}`} title={status.title}>
      <span className="visually-hidden">Visit status: </span>
      {status.label}
    </span>
  )
}
