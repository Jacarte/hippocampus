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

describe('adminApi worklist and list contract', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    sessionStorage.clear()
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    sessionStorage.clear()
  })

  function requestedUrl(): URL {
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit]
    return new URL(url, 'http://cms.test')
  }

  it('sends the untyped filter as type_missing=true', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { items: [], page: 1, page_size: 50, total_items: 0, total_pages: 1 }))

    await adminApi.listMemories({ typeMissing: true, page: 1, pageSize: 50 })

    expect(requestedUrl().pathname).toBe('/admin/memories')
    expect(requestedUrl().searchParams.get('type_missing')).toBe('true')
    expect(requestedUrl().searchParams.has('type')).toBe(false)
  })

  it('sends the stale filter with the recency sort', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { items: [], page: 1, page_size: 50, total_items: 0, total_pages: 1 }))

    await adminApi.listMemories({ stale: true, sort: 'recency_asc', page: 1, pageSize: 50 })

    expect(requestedUrl().searchParams.get('stale')).toBe('true')
    expect(requestedUrl().searchParams.get('sort')).toBe('recency_asc')
  })

  it('sends the duplicate filter and the created_desc sort', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { items: [], page: 1, page_size: 50, total_items: 0, total_pages: 1 }))

    await adminApi.listMemories({ duplicate: true, sort: 'created_desc', page: 1, pageSize: 50 })

    expect(requestedUrl().searchParams.get('duplicate')).toBe('true')
    expect(requestedUrl().searchParams.get('sort')).toBe('created_desc')
  })

  it('sends the recent window as recent=24h, with the created_desc sort', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { items: [], page: 1, page_size: 50, total_items: 0, total_pages: 1 }))

    await adminApi.listMemories({ recent: '24h', sort: 'created_desc', page: 1, pageSize: 50 })

    expect(requestedUrl().searchParams.get('recent')).toBe('24h')
    expect(requestedUrl().searchParams.get('sort')).toBe('created_desc')
  })

  it('omits the worklist parameters when they are not set', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { items: [], page: 1, page_size: 20, total_items: 0, total_pages: 1 }))

    await adminApi.listMemories({ page: 1, pageSize: 20 })

    for (const key of ['type_missing', 'stale', 'duplicate', 'recent', 'sort']) {
      expect(requestedUrl().searchParams.has(key)).toBe(false)
    }
  })

  it('reads the worklist summary from GET /admin/worklist/summary', async () => {
    const summary = { total: 5389, pending: 2, untyped: 380, stale: 812, duplicates: 14, recent_24h: 37, recent_7d: 210 }
    fetchMock.mockResolvedValue(jsonResponse(200, summary))

    const result = await adminApi.getWorklistSummary()

    expect(requestedUrl().pathname).toBe('/admin/worklist/summary')
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: 'GET' })
    expect(result).toEqual(summary)
  })

  it('keeps a memory with POST /admin/memories/{id}/keep and no admin token', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    fetchMock.mockResolvedValue(jsonResponse(200, { memory_id: 'm1' }))

    await adminApi.keepMemory('m1')

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toMatch(/\/admin\/memories\/m1\/keep$/)
    expect(init.method).toBe('POST')
    expect(new Headers(init.headers).has('X-Admin-Token')).toBe(false)
  })
})

describe('adminApi project names', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    sessionStorage.clear()
    localStorage.clear()
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  function requestedUrl(): URL {
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit]
    return new URL(url, 'http://cms.test')
  }

  afterEach(() => {
    vi.unstubAllGlobals()
    sessionStorage.clear()
    localStorage.clear()
  })

  it('lists projects from GET /admin/projects', async () => {
    const projects = [{ hash: 'h1', name: 'hippocampus', source: 'derived', count: 120 }]
    fetchMock.mockResolvedValue(jsonResponse(200, projects))

    const result = await adminApi.listProjects()

    const init = (fetchMock.mock.calls[0] as [string, RequestInit])[1]
    expect(requestedUrl().pathname).toBe('/admin/projects')
    expect(init.method).toBe('GET')
    expect(result).toEqual(projects)
  })

  it('sets an alias with PUT /admin/projects/{hash} and a name body', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { hash: 'h1', name: 'Hippo', source: 'alias', count: 120 }))

    const result = await adminApi.setProjectAlias('h1', 'Hippo')

    const init = (fetchMock.mock.calls[0] as [string, RequestInit])[1]
    expect(requestedUrl().pathname).toBe('/admin/projects/h1')
    expect(init.method).toBe('PUT')
    expect(init.body).toBe(JSON.stringify({ name: 'Hippo' }))
    expect(result.source).toBe('alias')
  })

  it('resets an alias with DELETE /admin/projects/{hash}', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))

    await adminApi.clearProjectAlias('h1')

    const init = (fetchMock.mock.calls[0] as [string, RequestInit])[1]
    expect(requestedUrl().pathname).toBe('/admin/projects/h1')
    expect(init.method).toBe('DELETE')
  })

  it('sends the project filter as a project query parameter on GET /admin/memories', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { items: [], page: 1, page_size: 20, total_items: 0, total_pages: 1 }))

    await adminApi.listMemories({ project: 'h1', page: 1, pageSize: 50 })

    expect(requestedUrl().searchParams.get('project')).toBe('h1')
  })
})
