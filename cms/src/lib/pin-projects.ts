import type { AdminMemorySummary } from './api/types.ts'
import { projectHashOfScopeId, projectNameOf, shortProjectHash } from './project.ts'
import { readPinState } from './pin.ts'

/** The plugin injects at most this many approved pins per scope (one project, or the global scope). */
export const INJECTION_SLOTS = 5

/** Group keys: `global`, `other`, or `project:<hash>`. Used as select values and section keys. */
export type PinGroup = {
  key: string
  kind: 'global' | 'project' | 'other'
  /** The project hash for a project group; null for global and other. */
  hash: string | null
  /** Display name: the project name, `Global`, or `Other`. */
  name: string
  /** Approved pins in injection order (see `injectionOrder`). */
  pinned: AdminMemorySummary[]
  /** Pins awaiting review, in the order the list returned them. */
  pending: AdminMemorySummary[]
}

const GLOBAL_SCOPE_SUFFIX = ':global'

function createdAtMs(memory: AdminMemorySummary): number {
  return Date.parse(memory.freshness?.created_at ?? '') || 0
}

/** True for the project overview memory, which the plugin injects before any other pin. */
export function isOverviewPin(memory: AdminMemorySummary): boolean {
  return memory.metadata?.capture_kind === 'overview'
}

/**
 * The order the plugin injects approved pins in: the overview first, then the newest `created_at` first. The first
 * `INJECTION_SLOTS` are injected; the rest are not.
 */
export function injectionOrder(pins: AdminMemorySummary[]): AdminMemorySummary[] {
  return [...pins].sort((a, b) => Number(isOverviewPin(b)) - Number(isOverviewPin(a)) || createdAtMs(b) - createdAtMs(a))
}

/** The group a memory belongs to: global by scope id, else by project (the `project` field, then the scope id). */
function groupKeyOf(memory: AdminMemorySummary): Pick<PinGroup, 'key' | 'kind' | 'hash' | 'name'> {
  if (memory.scope_id.endsWith(GLOBAL_SCOPE_SUFFIX)) {
    return { key: 'global', kind: 'global', hash: null, name: 'Global' }
  }
  if (memory.project) {
    const hash = memory.project.hash
    return { key: `project:${hash}`, kind: 'project', hash, name: projectNameOf(memory.project) }
  }
  const scopeHash = projectHashOfScopeId(memory.scope_id)
  if (scopeHash) {
    return { key: `project:${scopeHash}`, kind: 'project', hash: scopeHash, name: shortProjectHash(scopeHash) }
  }
  return { key: 'other', kind: 'other', hash: null, name: 'Other' }
}

/**
 * Groups approved and pending pins by project. Global comes first; the rest sort by pending count (most first), then
 * name. Memories that are neither pinned nor pending are left out.
 */
export function groupPins(memories: AdminMemorySummary[]): PinGroup[] {
  const groups = new Map<string, PinGroup>()
  for (const memory of memories) {
    const state = readPinState(memory.metadata)
    if (state === null) continue
    const identity = groupKeyOf(memory)
    let group = groups.get(identity.key)
    if (!group) {
      group = { ...identity, pinned: [], pending: [] }
      groups.set(identity.key, group)
    }
    if (state === true) group.pinned.push(memory)
    else group.pending.push(memory)
  }
  return [...groups.values()]
    .map((group) => ({ ...group, pinned: injectionOrder(group.pinned) }))
    .sort(
      (a, b) =>
        Number(b.kind === 'global') - Number(a.kind === 'global') ||
        b.pending.length - a.pending.length ||
        a.name.localeCompare(b.name),
    )
}

/** "Requested today", "Requested 1 day ago", "Requested 3 days ago". The requested time is the memory's created_at. */
export function requestedAgeLabel(createdAt: string | null | undefined, now: number = Date.now()): string {
  const created = Date.parse(createdAt ?? '')
  if (Number.isNaN(created)) return 'Requested date unknown'
  const days = Math.floor((now - created) / 86_400_000)
  if (days <= 0) return 'Requested today'
  return `Requested ${days} ${days === 1 ? 'day' : 'days'} ago`
}
