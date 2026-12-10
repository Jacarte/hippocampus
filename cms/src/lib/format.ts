/** Creation date as `dd/mm/yyyy`; an em dash when the date is missing. */
export function formatDate(dateStr: string | null | undefined): string {
  if (!dateStr) return '—'
  try {
    const d = new Date(dateStr)
    return d.toLocaleDateString('en-GB', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    })
  } catch {
    return dateStr
  }
}

/** Short form of a memory id for labels; the full id stays in the link target. */
export function shortMemoryId(memoryId: string): string {
  return memoryId.length > 8 ? memoryId.slice(0, 8) : memoryId
}

/** Scope tag such as `u:alice`, `a:researcher` or `r:run-1`. */
export function scopeLabel(scope: 'user' | 'agent' | 'run', scopeId: string): string {
  const prefix = scope === 'user' ? 'u' : scope === 'agent' ? 'a' : 'r'
  return `${prefix}:${scopeId}`
}

const MS_PER_SECOND = 1_000
const SECONDS_PER_MINUTE = 60
const MINUTES_PER_HOUR = 60
const HOURS_PER_DAY = 24
const DAYS_PER_WEEK = 7
const DAYS_PER_MONTH = 30
const DAYS_PER_YEAR = 365

/**
 * Compact age of an ISO timestamp, such as `just now`, `42s ago`, `3d ago` or `2y ago`.
 * Units run s, m, h, d, w, mo, y; anything under a second, or in the future, reads `just now`.
 */
export function formatRelativeAge(isoDate: string, now: number = Date.now()): string {
  const elapsedMs = now - Date.parse(isoDate)
  const seconds = Math.floor(elapsedMs / MS_PER_SECOND)
  if (!Number.isFinite(seconds) || seconds < 1) return 'just now'
  if (seconds < SECONDS_PER_MINUTE) return `${seconds}s ago`
  const minutes = Math.floor(seconds / SECONDS_PER_MINUTE)
  if (minutes < MINUTES_PER_HOUR) return `${minutes}m ago`
  const hours = Math.floor(minutes / MINUTES_PER_HOUR)
  if (hours < HOURS_PER_DAY) return `${hours}h ago`
  const days = Math.floor(hours / HOURS_PER_DAY)
  if (days < DAYS_PER_WEEK) return `${days}d ago`
  if (days < DAYS_PER_MONTH) return `${Math.floor(days / DAYS_PER_WEEK)}w ago`
  if (days < DAYS_PER_YEAR) return `${Math.floor(days / DAYS_PER_MONTH)}mo ago`
  return `${Math.floor(days / DAYS_PER_YEAR)}y ago`
}
