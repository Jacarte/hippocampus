import { deriveHalfLifeDays } from './decay.ts'

export type MemoryMetadata = Record<string, unknown>

/**
 * The memory type as the server reads it: a non-empty `metadata.type`, then a non-empty `metadata.memory_type`.
 * A memory with neither is untyped.
 */
export function memoryTypeOf(metadata: MemoryMetadata | null | undefined): string | undefined {
  if (typeof metadata?.type === 'string' && metadata.type !== '') return metadata.type
  if (typeof metadata?.memory_type === 'string' && metadata.memory_type !== '') return metadata.memory_type
  return undefined
}

/**
 * A copy of the metadata without `pinned`. Every write from the CMS goes through this: the pin
 * endpoint owns `pinned`, and the server restores the stored value on a metadata update.
 */
export function withoutPinned(metadata: MemoryMetadata | null | undefined): MemoryMetadata {
  const next: MemoryMetadata = { ...metadata }
  delete next.pinned
  return next
}

/**
 * Metadata for a type change: `type` is set, and `decay_half_life_days` follows the new type only
 * when the memory has no explicit value or still has its previous type's default. An explicit value
 * (for example 3650 from Keep) survives the change. `pinned` is never included.
 */
export function metadataWithType(metadata: MemoryMetadata | null | undefined, previousType: string | undefined, type: string): MemoryMetadata {
  const next = withoutPinned(metadata)
  next.type = type
  const current = next.decay_half_life_days
  const followsPreviousDefault = current === undefined || current === null || current === deriveHalfLifeDays(previousType ?? '')
  if (followsPreviousDefault) next.decay_half_life_days = deriveHalfLifeDays(type)
  return next
}

/** The project label as the list filter matches it: `metadata.project_id`, then `metadata.project`. */
export function projectOf(metadata: MemoryMetadata | null | undefined): string | undefined {
  if (typeof metadata?.project_id === 'string' && metadata.project_id !== '') return metadata.project_id
  if (typeof metadata?.project === 'string' && metadata.project !== '') return metadata.project
  return undefined
}

/** The anchor a memory points at (`metadata.anchor`), only when both `type` and `locator` are strings. */
export function anchorOf(metadata: MemoryMetadata | null | undefined): { type: string; locator: string } | undefined {
  const anchor = metadata?.anchor
  if (typeof anchor !== 'object' || anchor === null) return undefined
  const { type, locator } = anchor as Record<string, unknown>
  return typeof type === 'string' && typeof locator === 'string' ? { type, locator } : undefined
}
