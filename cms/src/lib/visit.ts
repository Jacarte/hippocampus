import type { FreshnessSummary, PopularitySummary, VisitedFilter } from './api/types.ts'
import { formatRelativeAge } from './format.ts'

/** A visit within this many days counts as recent. */
export const RECENT_VISIT_DAYS = 7

const MS_PER_DAY = 86_400_000

/** `recent` is accent-tinted, `older` is muted; `never` is muted with distinct wording. */
export type VisitTone = 'recent' | 'older' | 'never'

export type VisitStatus = {
  tone: VisitTone
  /** Visible text, for example `Visited 3d ago` or `Never visited`. */
  label: string
  /** Tooltip: the exact last visit and the total visit count. */
  title: string
}

/** The `visited` Library filter from `?visited=`; any other value, or a missing one, means both (undefined). */
export function visitedFilterFromParam(value: string | null): VisitedFilter | undefined {
  return value === 'visited' || value === 'never' ? value : undefined
}

/** Local `10 Dec 2026 14:03`. */
function formatVisitTime(isoDate: string): string {
  const date = new Date(isoDate)
  const day = date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
  const time = date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  return `${day} ${time}`
}

/**
 * Visit status for a memory card, or `null` when the server sent no visit data (an older server).
 * A visit is a recorded CMS visit, not an agent recall.
 */
export function visitStatusOf(
  freshness: FreshnessSummary | undefined,
  popularity: PopularitySummary | undefined,
  now: number = Date.now(),
): VisitStatus | null {
  if (!freshness) return null
  const lastVisitedAt = freshness.last_visited_at

  if (freshness.never_visited === true || lastVisitedAt === null) {
    return { tone: 'never', label: 'Never visited', title: 'Never visited' }
  }
  if (typeof lastVisitedAt !== 'string') return null

  const visitedMs = Date.parse(lastVisitedAt)
  if (Number.isNaN(visitedMs)) return null

  const recent = now - visitedMs <= RECENT_VISIT_DAYS * MS_PER_DAY
  const titleParts: string[] = []
  if (popularity) {
    titleParts.push(popularity.total_visits === 1 ? '1 visit' : `${popularity.total_visits} visits`)
  }
  titleParts.push(`last ${formatVisitTime(lastVisitedAt)}`)

  return {
    tone: recent ? 'recent' : 'older',
    label: `Visited ${formatRelativeAge(lastVisitedAt, now)}`,
    title: titleParts.join(' · '),
  }
}
