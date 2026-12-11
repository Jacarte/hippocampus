import type { FreshnessSummary, HalfLifeSource } from './api/types.ts'

const MS_PER_DAY = 86_400_000

/** Recency used when `created_at` is missing or unparseable: neutral, as on the server. */
const NEUTRAL_RECENCY = 0.5

/** Quarter applied to recency once `ttl_expires_at` has passed, as on the server. */
const EXPIRED_TTL_FACTOR = 0.25

/** Half-life by memory type; mirrors `_DEFAULT_HALF_LIFE_DAYS` in retrieval_service.py. */
const HALF_LIFE_BY_TYPE: ReadonlyMap<string, number> = new Map([
  ['decision', 30],
  ['stable-fact', 30],
  ['procedure', 7],
  ['problem-fix', 4],
])

/** Hover text for Refresh: it changes the decay age only, unlike Keep, which stops decay. */
export const REFRESH_TOOLTIP =
  'Makes this memory rank as new again; keeps the original created date. Use Keep to stop decay entirely.'

/** Half-life for memories with no explicit value and no known type; mirrors the server fallback. */
const FALLBACK_HALF_LIFE_DAYS = 30

/** Map memory type to a default half-life in days. Unknown or missing types use the fallback. */
export function deriveHalfLifeDays(type: string): number {
  return HALF_LIFE_BY_TYPE.get(type) ?? FALLBACK_HALF_LIFE_DAYS
}

/**
 * Epoch milliseconds for an ISO-8601 timestamp, or `undefined` when unusable.
 * A timestamp with a time but no zone is read as UTC, as the backend writes them.
 */
export function parseTimestampMs(value: string | null | undefined): number | undefined {
  if (!value) return undefined
  const hasZone = /(?:z|[+-]\d{2}:?\d{2})$/i.test(value)
  const normalized = value.includes('T') && !hasZone ? `${value}Z` : value
  const ms = Date.parse(normalized)
  return Number.isFinite(ms) ? ms : undefined
}

/** A refresh timestamp this far ahead of the clock still counts, as on the server. */
const REFRESH_CLOCK_SKEW_MS = 300_000

/**
 * Epoch ms that decay age counts from: the later of `created_at` and `refreshed_at`. A refresh
 * more than the clock-skew allowance ahead of `nowMs` is ignored, as on the server.
 */
export function decayAnchorMs(
  createdAtMs: number | undefined,
  refreshedAtMs: number | undefined,
  nowMs: number,
): number | undefined {
  const refresh = refreshedAtMs !== undefined && refreshedAtMs <= nowMs + REFRESH_CLOCK_SKEW_MS ? refreshedAtMs : undefined
  const candidates = [createdAtMs, refresh].filter((ms): ms is number => ms !== undefined && Number.isFinite(ms))
  return candidates.length === 0 ? undefined : Math.max(...candidates)
}

/**
 * Compute the recency score for a memory. `anchorMs` is the decay anchor from `decayAnchorMs`
 * (the later of `created_at` and `refreshed_at`).
 *
 * ageDays = max(0, (nowMs - anchorMs) / 86400000)
 * recency = 0.5 ** (ageDays / halfLifeDays)
 * if ttlExpiresAt is in the past → recency *= 0.25
 * no finite anchorMs → 0.5
 */
export function computeRecencyScore(
  nowMs: number,
  anchorMs: number | undefined,
  halfLifeDays: number,
  ttlExpiresAtMs: number | undefined,
): number {
  if (anchorMs === undefined || !Number.isFinite(anchorMs)) return NEUTRAL_RECENCY
  const ageDays = Math.max(0, (nowMs - anchorMs) / MS_PER_DAY)
  const decay = 0.5 ** (ageDays / halfLifeDays)
  const ttlExpired = ttlExpiresAtMs !== undefined && nowMs > ttlExpiresAtMs
  return ttlExpired ? decay * EXPIRED_TTL_FACTOR : decay
}

/** Return values ready for display on the detail page and the worklist age strip. */
export type DecayDisplay = {
  halfLifeDays: number
  halfLifeSource: HalfLifeSource
  ageDays: number
  hasCreatedAt: boolean
  recency: number
  neverVisited: boolean
  ttlExpired: boolean
  /** Days since the last refresh; undefined when the memory was never refreshed. */
  refreshedAgeDays: number | undefined
  refreshCount: number
}

/**
 * Half-life in the server's order: the server's effective value when present, then an explicit
 * positive value, then the memory type, then the fallback.
 */
function resolveHalfLife(
  freshness: FreshnessSummary | undefined,
  type: string | undefined,
): { days: number; source: HalfLifeSource } {
  const effective = freshness?.effective_half_life_days
  if (typeof effective === 'number' && Number.isFinite(effective) && effective > 0) {
    return { days: effective, source: freshness?.half_life_source ?? 'type' }
  }

  const explicit = freshness?.decay_half_life_days
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) {
    return { days: explicit, source: 'explicit' }
  }

  if (type !== undefined && HALF_LIFE_BY_TYPE.has(type)) {
    return { days: deriveHalfLifeDays(type), source: 'type' }
  }
  return { days: FALLBACK_HALF_LIFE_DAYS, source: 'fallback' }
}

/**
 * Decay values for one memory. `type` is `metadata.type` (or `memory_type`) and is only used when
 * no explicit or server-provided half-life exists. A server `recency_score` wins over the local formula.
 */
export function computeDecayDisplay(
  freshness: FreshnessSummary | undefined,
  type: string | undefined,
  nowMs = Date.now(),
): DecayDisplay {
  const halfLife = resolveHalfLife(freshness, type)
  const createdAtMs = parseTimestampMs(freshness?.created_at)
  const refreshedAtMs = parseTimestampMs(freshness?.refreshed_at)
  const ttlExpiresAtMs = parseTimestampMs(freshness?.ttl_expires_at)
  const ageDays = createdAtMs === undefined ? 0 : Math.max(0, (nowMs - createdAtMs) / MS_PER_DAY)
  const serverRecency = freshness?.recency_score
  const recency =
    typeof serverRecency === 'number' && Number.isFinite(serverRecency)
      ? serverRecency
      : computeRecencyScore(
          nowMs,
          decayAnchorMs(createdAtMs, refreshedAtMs, nowMs),
          halfLife.days,
          ttlExpiresAtMs,
        )
  const refreshCount = freshness?.refresh_count
  const refreshedAgeDays =
    refreshedAtMs === undefined ? undefined : Math.max(0, (nowMs - refreshedAtMs) / MS_PER_DAY)

  return {
    halfLifeDays: halfLife.days,
    halfLifeSource: halfLife.source,
    ageDays,
    hasCreatedAt: createdAtMs !== undefined,
    recency,
    neverVisited: freshness?.never_visited ?? true,
    ttlExpired: ttlExpiresAtMs !== undefined && nowMs > ttlExpiresAtMs,
    refreshedAgeDays,
    refreshCount: typeof refreshCount === 'number' && Number.isInteger(refreshCount) && refreshCount > 0 ? refreshCount : 0,
  }
}

/** One line of text for a decay value, used as the age strip's text equivalent. */
export function describeDecay(decay: DecayDisplay): string {
  const age = decay.hasCreatedAt ? `age ${decay.ageDays.toFixed(1)} d` : 'age unknown'
  const halfLife = `half-life ${decay.halfLifeDays} d (${decay.halfLifeSource})`
  const recency = `recency ${decay.recency.toFixed(2)}`
  const refreshed =
    decay.refreshedAgeDays === undefined
      ? ''
      : ` · refreshed ${decay.refreshedAgeDays.toFixed(1)} d ago (${decay.refreshCount}×)`
  const ttl = decay.ttlExpired ? ' · TTL passed' : ''
  return `${age}${refreshed} · ${halfLife} · ${recency}${ttl}`
}
