import { describe, it, expect, vi, afterEach } from 'vitest'
import { act, renderHook } from '@testing-library/react'

import { useAdminToken } from './admin-token.ts'

const TOKEN_KEY = 'hippocampus.adminToken'

describe('useAdminToken', () => {
  afterEach(() => {
    sessionStorage.clear()
  })

  it('lets the action run straight away when a token is stored', () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    const { result } = renderHook(() => useAdminToken())
    const resume = vi.fn()

    expect(result.current.ensureToken(resume)).toBe(true)
    expect(result.current.promptOpen).toBe(false)
    expect(resume).not.toHaveBeenCalled()
  })

  it('opens the prompt without running the action when no token is stored', () => {
    const { result } = renderHook(() => useAdminToken())
    const resume = vi.fn()

    let allowed = true
    act(() => {
      allowed = result.current.ensureToken(resume)
    })

    expect(allowed).toBe(false)
    expect(result.current.promptOpen).toBe(true)
    expect(resume).not.toHaveBeenCalled()
  })

  it('runs the interrupted action once the token is saved, and closes the prompt', () => {
    const { result } = renderHook(() => useAdminToken())
    const resume = vi.fn(() => {
      expect(sessionStorage.getItem(TOKEN_KEY)).toBe('secret-token')
    })
    act(() => {
      result.current.ensureToken(resume)
    })

    act(() => result.current.saveToken('  secret-token  '))

    expect(resume).toHaveBeenCalledTimes(1)
    expect(sessionStorage.getItem(TOKEN_KEY)).toBe('secret-token')
    expect(result.current.promptOpen).toBe(false)
    expect(result.current.hasToken).toBe(true)

    act(() => result.current.saveToken('another-token'))
    expect(resume).toHaveBeenCalledTimes(1)
  })

  it('drops the interrupted action when the prompt is cancelled', () => {
    const { result } = renderHook(() => useAdminToken())
    const resume = vi.fn()
    act(() => {
      result.current.ensureToken(resume)
    })

    act(() => result.current.dismissPrompt())
    act(() => result.current.saveToken('secret-token'))

    expect(resume).not.toHaveBeenCalled()
    expect(result.current.promptOpen).toBe(false)
  })

  it('keeps only the latest interrupted action when two are asked for', () => {
    const { result } = renderHook(() => useAdminToken())
    const first = vi.fn()
    const second = vi.fn()
    act(() => {
      result.current.ensureToken(first)
    })
    act(() => {
      result.current.ensureToken(second)
    })

    act(() => result.current.saveToken('secret-token'))

    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
  })

  it('clears a rejected token and asks again without resuming the action', () => {
    sessionStorage.setItem(TOKEN_KEY, 'stale-token')
    const { result } = renderHook(() => useAdminToken())

    act(() => result.current.rejectToken())

    expect(sessionStorage.getItem(TOKEN_KEY)).toBeNull()
    expect(result.current.hasToken).toBe(false)
    expect(result.current.promptOpen).toBe(true)
    act(() => result.current.saveToken('fresh-token'))
    expect(sessionStorage.getItem(TOKEN_KEY)).toBe('fresh-token')
  })
})
