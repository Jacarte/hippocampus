import { describe, it, expect, vi } from 'vitest'

import { runPerMemory } from './batch.ts'

describe('runPerMemory', () => {
  it('runs the action once per id in order and reports progress after each', async () => {
    const calls: string[] = []
    const progress: Array<[number, number]> = []

    const result = await runPerMemory(
      ['a', 'b', 'c'],
      async (id) => {
        calls.push(id)
      },
      (done, total) => progress.push([done, total]),
    )

    expect(calls).toEqual(['a', 'b', 'c'])
    expect(result).toEqual({ succeeded: ['a', 'b', 'c'], failed: [] })
    expect(progress).toEqual([
      [1, 3],
      [2, 3],
      [3, 3],
    ])
  })

  it('records a failure against its id and keeps going', async () => {
    const action = vi.fn(async (id: string) => {
      if (id === 'b') throw new Error('conflict')
    })

    const result = await runPerMemory(['a', 'b', 'c'], action)

    expect(action).toHaveBeenCalledTimes(3)
    expect(result.succeeded).toEqual(['a', 'c'])
    expect(result.failed).toEqual([{ memoryId: 'b', message: 'conflict' }])
  })

  it('falls back to a generic message for a non-Error rejection', async () => {
    const result = await runPerMemory(['x'], () => Promise.reject('nope'))
    expect(result.failed).toEqual([{ memoryId: 'x', message: 'Request failed' }])
  })

  it('handles an empty selection without calling the action', async () => {
    const action = vi.fn()
    const result = await runPerMemory([], action)
    expect(action).not.toHaveBeenCalled()
    expect(result).toEqual({ succeeded: [], failed: [] })
  })
})
