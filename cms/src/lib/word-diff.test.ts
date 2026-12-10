import { describe, it, expect } from 'vitest'
import { wordDiff } from './word-diff.ts'

function textOf(kinds: readonly string[], segments: { kind: string; text: string }[]): string {
  return segments
    .filter((segment) => kinds.includes(segment.kind))
    .map((segment) => segment.text)
    .join('')
}

describe('wordDiff', () => {
  it('returns one shared run for identical text', () => {
    expect(wordDiff('Uses Vite 6', 'Uses Vite 6')).toEqual([{ kind: 'same', text: 'Uses Vite 6' }])
  })

  it('marks the changed word on each side and keeps the shared words', () => {
    const segments = wordDiff('Uses Vite 5 for builds', 'Uses Vite 6 for builds')

    expect(segments.filter((segment) => segment.kind === 'removed').map((segment) => segment.text)).toEqual(['5'])
    expect(segments.filter((segment) => segment.kind === 'added').map((segment) => segment.text)).toEqual(['6'])
    expect(segments.find((segment) => segment.kind === 'same' && segment.text.includes('builds'))).toBeDefined()
  })

  it('rebuilds the old text from shared and removed runs, and the new text from shared and added runs', () => {
    const oldText = 'The store keeps  every\nmemory for 30 days'
    const newText = 'The store keeps every memory for 30 days, then drops it'
    const segments = wordDiff(oldText, newText)

    expect(textOf(['same', 'removed'], segments)).toBe(oldText)
    expect(textOf(['same', 'added'], segments)).toBe(newText)
  })

  it('treats all of the old text as removed when the new text is empty', () => {
    expect(wordDiff('gone soon', '')).toEqual([{ kind: 'removed', text: 'gone soon' }])
  })
})
