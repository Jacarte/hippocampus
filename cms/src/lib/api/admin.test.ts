import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

import { adminApi } from './admin.ts'
import { ApiError } from './client.ts'
import { describePinError } from '../pin.ts'

const TOKEN_KEY = 'hippocampus.adminToken'

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

describe('adminApi.setPinned admin token', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    sessionStorage.clear()
    localStorage.clear()
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    sessionStorage.clear()
    localStorage.clear()
  })

  it('sends the stored token in the X-Admin-Token header', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    fetchMock.mockResolvedValue(jsonResponse(200, { memory_id: 'm1' }))

    await adminApi.setPinned('m1', 'approve')

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toMatch(/\/admin\/memories\/m1\/pin$/)
    expect(new Headers(init.headers).get('X-Admin-Token')).toBe('secret-token')
    expect(init.body).toBe(JSON.stringify({ decision: 'approve' }))
  })

  it('omits the header when no token is stored', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { memory_id: 'm1' }))

    await adminApi.setPinned('m1', 'reject')

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(new Headers(init.headers).has('X-Admin-Token')).toBe(false)
  })

  it('leaves other admin calls without the header', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    fetchMock.mockResolvedValue(jsonResponse(200, { status: 'ok' }))

    await adminApi.getHealth()

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(new Headers(init.headers).has('X-Admin-Token')).toBe(false)
  })

  it('surfaces a 401 as an ApiError with the rejected-token message', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'wrong')
    fetchMock.mockResolvedValue(jsonResponse(401, { detail: 'invalid admin token' }))

    const err = await adminApi.setPinned('m1', 'approve').catch((e: unknown) => e)

    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).status).toBe(401)
    expect(describePinError(err)).toMatch(/Admin token rejected/)
  })

  it('maps a 503 to the server-not-configured message', async () => {
    fetchMock.mockResolvedValue(jsonResponse(503, { detail: 'pin approval disabled: set MEM0_ADMIN_TOKEN' }))

    const err = await adminApi.setPinned('m1', 'approve').catch((e: unknown) => e)

    expect((err as ApiError).status).toBe(503)
    expect(describePinError(err)).toBe('pin approval disabled: set MEM0_ADMIN_TOKEN')
  })

  it('never writes the token to localStorage', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    fetchMock.mockResolvedValue(jsonResponse(200, { memory_id: 'm1' }))

    await adminApi.setPinned('m1', 'approve')

    expect(localStorage.length).toBe(0)
  })
})
