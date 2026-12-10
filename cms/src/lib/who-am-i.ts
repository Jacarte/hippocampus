const PROJECT_MARKER = ':project:'

/**
 * The operator's user id, read from scope ids shaped `<user>:project:<hash>`. The most frequent user
 * part wins (ties go to the alphabetically first). Entries without the project marker, such as
 * `<user>:global`, are ignored. Returns null when no project-scoped entry exists.
 */
export function deriveUserId(scopeUsers: readonly string[]): string | null {
  const counts = new Map<string, number>()

  for (const entry of scopeUsers) {
    const markerIndex = entry.indexOf(PROJECT_MARKER)
    if (markerIndex <= 0) continue

    const userId = entry.slice(0, markerIndex)
    counts.set(userId, (counts.get(userId) ?? 0) + 1)
  }

  let best: string | null = null
  let bestCount = 0
  for (const [userId, count] of counts) {
    if (count > bestCount || (count === bestCount && best !== null && userId < best)) {
      best = userId
      bestCount = count
    }
  }

  return best
}

/** The global id for a user: the scope id that pinned global memories are written under. */
export function globalIdFor(userId: string): string {
  return `${userId}:global`
}
