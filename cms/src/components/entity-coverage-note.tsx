import { useEffect, useState } from 'react'
import { adminApi } from '../lib/api/admin.ts'
import type { EntityCoverage } from '../lib/api/types.ts'

/** Tooltip for the coverage line: why most memories show no entities. */
export const ENTITY_COVERAGE_TOOLTIP =
  'Entities are linked when a memory is written (mem0 2.0.7 entity linking). Memories written before that have no entity rows until a backfill runs, so the count stays low on older corpora.'

/** "Entity coverage: X of Y memories" with an explanation on hover; renders nothing until the count loads or when it fails. */
export function EntityCoverageNote() {
  const [coverage, setCoverage] = useState<EntityCoverage | null>(null)

  useEffect(() => {
    let cancelled = false
    adminApi
      .getEntityCoverage()
      .then((result) => {
        if (!cancelled) setCoverage(result)
      })
      .catch(() => {
        if (!cancelled) setCoverage(null)
      })
    return () => {
      cancelled = true
    }
  }, [])

  if (!coverage) return null
  return (
    <p className="page-copy entity-coverage" title={ENTITY_COVERAGE_TOOLTIP}>
      Entity coverage: {coverage.memories_with_entities} of {coverage.memories_total} memories
    </p>
  )
}
