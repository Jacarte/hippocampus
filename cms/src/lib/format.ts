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
