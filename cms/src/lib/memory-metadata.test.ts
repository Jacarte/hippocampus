import { describe, it, expect } from 'vitest'

import { memoryTypeOf, metadataWithType, projectOf, withoutPinned } from './memory-metadata.ts'

describe('memoryTypeOf', () => {
  it('reads metadata.type, then metadata.memory_type, as the server does', () => {
    expect(memoryTypeOf({ type: 'decision' })).toBe('decision')
    expect(memoryTypeOf({ memory_type: 'procedure' })).toBe('procedure')
    expect(memoryTypeOf({ type: '', memory_type: 'procedure' })).toBe('procedure')
  })

  it('returns undefined when no usable type is present', () => {
    expect(memoryTypeOf(null)).toBeUndefined()
    expect(memoryTypeOf({})).toBeUndefined()
    expect(memoryTypeOf({ type: 7 })).toBeUndefined()
    expect(memoryTypeOf({ type: '', memory_type: '' })).toBeUndefined()
  })

  it('counts a memory with only memory_type as typed, the same rule the server applies', () => {
    expect(memoryTypeOf({ memory_type: 'decision', project_id: 'p1' })).toBe('decision')
  })
})

describe('metadataWithType', () => {
  it('sets the type and the half-life for that type when the memory has no explicit value', () => {
    const next = metadataWithType({ type: 'stable-fact', project_id: 'p1' }, 'stable-fact', 'procedure')
    expect(next).toEqual({ type: 'procedure', project_id: 'p1', decay_half_life_days: 7 })
  })

  it('gives an untyped memory with no half-life the half-life for its new type', () => {
    expect(metadataWithType({ project_id: 'p1' }, undefined, 'decision')).toEqual({
      type: 'decision',
      project_id: 'p1',
      decay_half_life_days: 30,
    })
    expect(metadataWithType(null, undefined, 'problem-fix')).toEqual({ type: 'problem-fix', decay_half_life_days: 4 })
  })

  it('moves a half-life that still has the previous type default to the new type default', () => {
    const next = metadataWithType({ type: 'decision', decay_half_life_days: 30 }, 'decision', 'procedure')
    expect(next).toMatchObject({ type: 'procedure', decay_half_life_days: 7 })
  })

  it('keeps an explicit half-life across a type change, as Keep sets it (3650)', () => {
    const next = metadataWithType({ type: 'decision', decay_half_life_days: 3650 }, 'decision', 'procedure')
    expect(next).toMatchObject({ type: 'procedure', decay_half_life_days: 3650 })
  })

  it('keeps an explicit half-life that differs from the previous type default, even when it is not 3650', () => {
    const next = metadataWithType({ type: 'decision', decay_half_life_days: 90 }, 'decision', 'problem-fix')
    expect(next).toMatchObject({ type: 'problem-fix', decay_half_life_days: 90 })
  })

  it('never includes pinned, for an approved pin, a pending pin, or none', () => {
    const approved = metadataWithType({ type: 'decision', pinned: true }, 'decision', 'procedure')
    const pending = metadataWithType({ type: 'decision', pinned: 'pending' }, 'decision', 'problem-fix')
    const none = metadataWithType({ type: 'decision' }, 'decision', 'stable-fact')
    expect(approved).not.toHaveProperty('pinned')
    expect(pending).not.toHaveProperty('pinned')
    expect(none).not.toHaveProperty('pinned')
  })

  it('does not mutate the snapshot it was given', () => {
    const snapshot = { type: 'decision', pinned: 'pending', decay_half_life_days: 30 }
    metadataWithType(snapshot, 'decision', 'procedure')
    expect(snapshot).toEqual({ type: 'decision', pinned: 'pending', decay_half_life_days: 30 })
  })
})

describe('withoutPinned', () => {
  it('drops pinned and keeps every other key', () => {
    expect(withoutPinned({ type: 'decision', pinned: true, project_id: 'p1' })).toEqual({ type: 'decision', project_id: 'p1' })
    expect(withoutPinned({ pinned: 'pending' })).toEqual({})
    expect(withoutPinned(null)).toEqual({})
  })
})

describe('projectOf', () => {
  it('reads project_id, then project', () => {
    expect(projectOf({ project_id: 'hippocampus', project: 'other' })).toBe('hippocampus')
    expect(projectOf({ project: 'other' })).toBe('other')
    expect(projectOf({})).toBeUndefined()
  })
})
