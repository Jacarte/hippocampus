import type { AdminMemorySummary } from './api/types.ts'
import { readPinState } from './pin.ts'

/** Rank of a row in a `pinned_first` list: approved pins, then pending pins, then everything else. */
export type MemoryGroup = 'pinned' | 'pending' | 'other'

/** A run of consecutive rows from one group on a page; `header` is null when the group continues from the previous page. */
export type MemoryGroupRun = {
  group: MemoryGroup
  header: string | null
  items: AdminMemorySummary[]
}

export function memoryGroupOf(memory: AdminMemorySummary): MemoryGroup {
  const state = readPinState(memory.metadata)
  if (state === true) return 'pinned'
  if (state === 'pending') return 'pending'
  return 'other'
}

/**
 * Splits one page of a `pinned_first` list into group runs. Nothing is grouped when no approved pin matches the
 * filters, so the list renders as it did before. A run gets a header when it starts on this page: the first run
 * starts here unless the previous page ended in the same group (`previousPageGroup`; undefined when unknown or page one).
 */
export function groupRuns(items: AdminMemorySummary[], pinnedTotal: number, previousPageGroup: MemoryGroup | undefined): MemoryGroupRun[] {
  if (items.length === 0) return []
  if (pinnedTotal <= 0) return [{ group: 'other', header: null, items }]

  const runs: { group: MemoryGroup; startsHere: boolean; items: AdminMemorySummary[] }[] = []
  for (const memory of items) {
    const group = memoryGroupOf(memory)
    const last = runs.at(-1)
    if (last && last.group === group) {
      last.items.push(memory)
      continue
    }
    runs.push({ group, startsHere: last !== undefined || previousPageGroup !== group, items: [memory] })
  }

  return runs.map((run) => ({
    group: run.group,
    header: run.startsHere ? headerFor(run.group, pinnedTotal, run.items.length) : null,
    items: run.items,
  }))
}

function headerFor(group: MemoryGroup, pinnedTotal: number, pendingOnPage: number): string {
  if (group === 'pinned') return `Pinned (${pinnedTotal.toLocaleString('en-GB')})`
  if (group === 'pending') return `Pending pins (${pendingOnPage.toLocaleString('en-GB')})`
  return 'Other memories'
}
