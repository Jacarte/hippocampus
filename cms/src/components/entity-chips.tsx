import { useEffect, useState } from 'react'
import { adminApi } from '../lib/api/admin.ts'
import type { EntityLink } from '../lib/api/types.ts'

type EntityChipsProps = {
  memoryId: string
}

type EntityState = {
  memoryId: string
  entities?: EntityLink[]
  error?: string
}

/** Entities mem0 linked to this memory. Older memories have none until an entity backfill runs. */
export function EntityChips({ memoryId }: EntityChipsProps) {
  const [state, setState] = useState<EntityState | null>(null)

  useEffect(() => {
    let cancelled = false
    adminApi
      .getMemoryEntities(memoryId)
      .then((result) => {
        if (!cancelled) setState({ memoryId, entities: result.entities })
      })
      .catch((err: unknown) => {
        if (!cancelled) setState({ memoryId, error: err instanceof Error ? err.message : 'Failed to load entities' })
      })
    return () => {
      cancelled = true
    }
  }, [memoryId])

  const current = state?.memoryId === memoryId ? state : null
  if (!current) return <p className="status-text">Loading entities…</p>
  if (current.error) return <p className="status-text">{current.error}</p>
  if (!current.entities || current.entities.length === 0) {
    return <p className="status-text">No entities linked to this memory.</p>
  }

  return (
    <ul className="entity-chips" aria-label="Entities">
      {current.entities.map((entity) => (
        <li key={`${entity.name}|${entity.type ?? ''}`} className="scope-tag entity-chip" title={entityTitle(entity)}>
          {entity.name}
          {entity.type && <span className="entity-chip-type"> {entity.type}</span>}
          {entity.shared_memory_total > 0 && <span className="entity-chip-shared"> · {entity.shared_memory_total} shared</span>}
        </li>
      ))}
    </ul>
  )
}

function entityTitle(entity: EntityLink): string {
  if (entity.shared_memory_total === 0) return `${entity.name}: no other memory shares it`
  const shown = entity.shared_memory_ids.length
  return `${entity.name}: also in ${entity.shared_memory_total} other memor${entity.shared_memory_total === 1 ? 'y' : 'ies'}` +
    ` (first ${shown}: ${entity.shared_memory_ids.join(', ')})`
}
