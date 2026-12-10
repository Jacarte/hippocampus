import { describe, it, expect } from 'vitest'
import { isTextOverflowing, showToggle } from './text-clamp.ts'

describe('isTextOverflowing', () => {
  it('reports overflow only when the content is taller than the clamped box', () => {
    expect(isTextOverflowing({ scrollHeight: 68, clientHeight: 68 })).toBe(false)
    expect(isTextOverflowing({ scrollHeight: 45, clientHeight: 45 })).toBe(false)
    expect(isTextOverflowing({ scrollHeight: 96, clientHeight: 68 })).toBe(true)
  })

  it('treats a box with no layout (0 by 0, as in jsdom) as not overflowing', () => {
    expect(isTextOverflowing({ scrollHeight: 0, clientHeight: 0 })).toBe(false)
  })
})

describe('showToggle', () => {
  it('offers the toggle for collapsed text only when it overflows', () => {
    expect(showToggle(true, false)).toBe(true)
    expect(showToggle(false, false)).toBe(false)
  })

  it('keeps the toggle on expanded text so the row can collapse again', () => {
    expect(showToggle(false, true)).toBe(true)
    expect(showToggle(true, true)).toBe(true)
  })
})
