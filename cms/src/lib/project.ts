import { ApiError, apiErrorDetail } from './api/client.ts'
import type { AdminMemorySummary, ProjectNameSource, ProjectRef, ProjectSummary } from './api/types.ts'
import { projectOf } from './memory-metadata.ts'

/** What each project name source means, for the Project panel and the Projects table. */
export const PROJECT_SOURCE_LABEL: Record<ProjectNameSource, string> = {
  alias: 'alias (set by you)',
  derived: 'derived from the project id',
  legacy: 'legacy name list',
  unknown: 'unknown project',
}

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

/** A project hash as the server writes it: 12 (legacy) or 24 lowercase hex characters. */
const PROJECT_HASH_PATTERN = /^(?:[0-9a-f]{12}|[0-9a-f]{24})$/

/** True for a project hash. A `<user>:global` scope id is not one, so it never passes. */
export function isProjectHash(value: string): boolean {
  return PROJECT_HASH_PATTERN.test(value)
}

/** The `project` URL parameter as a project hash, or empty string when it is missing or not a hash. */
export function projectHashFromParam(value: string | null): string {
  return value !== null && isProjectHash(value) ? value : ''
}

/** The project hash in a `:project:<hash>` scope id, or undefined when the scope id carries none. */
export function projectHashOfScopeId(scopeId: string): string | undefined {
  return PROJECT_SCOPE_PATTERN.exec(scopeId)?.[1]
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

/** User-facing text for a failed project rename or reset. A 400 or 422 shows the server's reason. */
export function describeProjectError(err: unknown, fallback: string): string {
  if (err instanceof ApiError && (err.status === 400 || err.status === 422)) {
    return apiErrorDetail(err.payload) ?? 'The server rejected that name.'
  }
  return err instanceof Error && err.message !== '' ? err.message : fallback
}

/**
 * User-facing text for a failed project preview or delete. 400 is a name mismatch, 401 a rejected token (the
 * caller re-prompts), 404 a project that is already gone, 409 the global scope, which is not a project, and
 * 503 a server without an admin token.
 */
export function describeProjectDeleteError(err: unknown): string {
  if (err instanceof ApiError) {
    const detail = apiErrorDetail(err.payload)
    if (err.status === 400) return detail ?? 'The name does not match the project. Type the project name exactly as shown.'
    if (err.status === 401) return 'Admin token rejected. Enter the correct admin token to delete the project.'
    if (err.status === 404) return 'This project no longer exists. Reload the list.'
    if (err.status === 409) return detail ?? 'The global scope cannot be deleted. Only a project can.'
    if (err.status === 503) return detail ?? 'Admin actions are disabled: set MEM0_ADMIN_TOKEN on the server.'
    if (detail !== undefined) return detail
  }
  return err instanceof Error && err.message !== '' && !(err instanceof ApiError) ? err.message : 'Could not delete the project. Try again.'
}
