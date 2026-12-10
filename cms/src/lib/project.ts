import { ApiError } from './api/client.ts'
import type { AdminMemorySummary, ProjectRef, ProjectSummary } from './api/types.ts'
import { projectOf } from './memory-metadata.ts'

/** The `:project:<hash>` suffix the pi client appends to a user scope id. */
const PROJECT_SCOPE_PATTERN = /:project:([^:]+)$/

/** Short form of a project hash, used when no readable name is known. */
export function shortProjectHash(hash: string): string {
  return hash.slice(0, 8)
}

/** The name to show for a project: the server name, or the short hash when the server knows none. */
export function projectNameOf(project: ProjectRef): string {
  return project.source === 'unknown' || project.name.trim() === '' ? shortProjectHash(project.hash) : project.name
}

/** Scope id without the `:project:<hash>` suffix, so rows do not repeat the long scope string. */
export function scopeIdWithoutProject(scopeId: string): string {
  return scopeId.replace(PROJECT_SCOPE_PATTERN, '')
}

/** One project label for a row or header. `title` is the full hash, shown as a tooltip only. */
export type ProjectChip = {
  label: string
  title: string
  /** True when the label is not a readable name (unknown project, or a hash from the scope id). */
  muted: boolean
}

/**
 * The project chip for one memory. Order: the server's `project` (the name), then the hash in the
 * scope id (servers before the names change omit `project`), then the raw `metadata` project.
 */
export function projectChipOf(memory: Pick<AdminMemorySummary, 'project' | 'scope_id' | 'metadata'>): ProjectChip | undefined {
  const project = memory.project
  if (project) {
    return { label: projectNameOf(project), title: project.hash, muted: project.source === 'unknown' || project.name.trim() === '' }
  }

  const scopeHash = PROJECT_SCOPE_PATTERN.exec(memory.scope_id)?.[1]
  if (scopeHash) return { label: shortProjectHash(scopeHash), title: scopeHash, muted: true }

  const metadataProject = projectOf(memory.metadata)
  if (metadataProject) return { label: metadataProject, title: metadataProject, muted: true }

  return undefined
}

/** Option text for the project filter: `name (count)`. */
export function projectOptionLabel(project: ProjectSummary): string {
  return `${projectNameOf(project)} (${project.count.toLocaleString('en-GB')})`
}

/** The `detail` text of a FastAPI-style error body: a string, or the `msg` of each validation item. */
function detailText(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const detail: unknown = (payload as { detail?: unknown }).detail
  if (typeof detail === 'string' && detail.trim() !== '') return detail
  if (Array.isArray(detail)) {
    const messages = detail
      .map((item: unknown) => (typeof item === 'object' && item !== null ? (item as { msg?: unknown }).msg : undefined))
      .filter((msg): msg is string => typeof msg === 'string' && msg !== '')
    if (messages.length > 0) return messages.join('; ')
  }
  return undefined
}

/** User-facing text for a failed project rename or reset. A 400 or 422 shows the server's reason. */
export function describeProjectError(err: unknown, fallback: string): string {
  if (err instanceof ApiError && (err.status === 400 || err.status === 422)) {
    return detailText(err.payload) ?? 'The server rejected that name.'
  }
  return err instanceof Error && err.message !== '' ? err.message : fallback
}
