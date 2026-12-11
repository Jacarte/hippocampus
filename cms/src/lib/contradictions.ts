import type { ContradictionPair, ReworkRunRequest } from './api/types.ts'

/** Shown next to each flagged pair: the two texts disagree on a number or on a negation. */
export const HEURISTIC_LABEL: Record<NonNullable<ContradictionPair['heuristic']>, string> = {
  numeric_or_negation_diff: 'Numbers or negation differ',
}

/** Explains the queue to the admin; the same text is the hover tooltip of the info mark. */
export const CONTRADICTIONS_EXPLANATION =
  'Mem0 does not resolve conflicting memories: it blocks only exact duplicates. These pairs have similar meaning (cosine similarity of their stored vectors) but different wording. ' +
  'Pairs flagged "Numbers or negation differ" are the likeliest real conflicts. Nothing here changes a memory or calls a model. ' +
  '"Review in Rework" starts a Rework run over just these two memories; the model runs only when you click it.'

/** Rework run scope for one pair: exactly its two memory ids. */
export function reworkRunForPair(pair: Pick<ContradictionPair, 'left' | 'right'>): ReworkRunRequest {
  return { memory_ids: [pair.left.memory_id, pair.right.memory_id] }
}

/** Similarity as a percentage with no decimals, such as `93%`. */
export function similarityText(similarity: number): string {
  return `${Math.round(similarity * 100)}%`
}

/** Pin flag text for one pair: `Pinned` when either side is an approved pin, else empty. */
export function pairPinText(pinned: boolean): string {
  return pinned ? 'Includes a pinned memory' : ''
}
