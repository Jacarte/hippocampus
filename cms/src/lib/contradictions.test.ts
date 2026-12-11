import { describe, it, expect } from 'vitest'
import { pairPinText, reworkRunForPair, similarityText } from './contradictions.ts'
import type { ContradictionMemory } from './api/types.ts'

function memory(memoryId: string): ContradictionMemory {
  return { memory_id: memoryId, content: 'text', created_at: '2026-01-01T00:00:00Z', pinned: null }
}

describe('reworkRunForPair', () => {
  it('starts a run over exactly the two memory ids of the pair, older first', () => {
    const pair = { left: memory('old-id'), right: memory('new-id') }
    expect(reworkRunForPair(pair)).toEqual({ memory_ids: ['old-id', 'new-id'] })
  })
})

describe('similarityText', () => {
  it('rounds the cosine similarity to a whole percentage', () => {
    expect(similarityText(0.8)).toBe('80%')
    expect(similarityText(0.934)).toBe('93%')
  })
})

describe('pairPinText', () => {
  it('names a pinned pair and stays empty otherwise', () => {
    expect(pairPinText(true)).toBe('Includes a pinned memory')
    expect(pairPinText(false)).toBe('')
  })
})
