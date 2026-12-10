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

  it('sends pinned_first=true only when pinnedFirst is set', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { items: [], page: 1, page_size: 20, total_items: 0, total_pages: 1, pinned_total: 0 }))

    await adminApi.listMemories({ pinnedFirst: true, page: 1, pageSize: 20 })
    expect(requestedUrl().searchParams.get('pinned_first')).toBe('true')

    fetchMock.mockResolvedValue(jsonResponse(200, { items: [], page: 1, page_size: 20, total_items: 0, total_pages: 1 }))
    await adminApi.listMemories({ page: 1, pageSize: 20 })
    const [latestUrl] = fetchMock.mock.calls.at(-1) as [string, RequestInit]
    expect(new URL(latestUrl, 'http://cms.test').searchParams.has('pinned_first')).toBe(false)
  })

  it.each([
    ['visited', 'visited'],
    ['never', 'never'],
  ] as const)('sends visited=%s to the list endpoint', async (visited, expected) => {
    fetchMock.mockResolvedValue(jsonResponse(200, { items: [], page: 1, page_size: 20, total_items: 0, total_pages: 1 }))

    await adminApi.listMemories({ visited, page: 1, pageSize: 20 })
    expect(requestedUrl().searchParams.get('visited')).toBe(expected)
  })

  it('omits visited for Both, so the server returns visited and never-visited memories', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { items: [], page: 1, page_size: 20, total_items: 0, total_pages: 1 }))

    await adminApi.listMemories({ page: 1, pageSize: 20 })
    expect(requestedUrl().searchParams.has('visited')).toBe(false)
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

describe('adminApi created window', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    sessionStorage.clear()
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    // Pins the zone to UTC+01:00, so the offset-aware strings are the same on every machine.
    vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(-60)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    sessionStorage.clear()
  })

  function requestedUrl(): URL {
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit]
    return new URL(url, 'http://cms.test')
  }

  it('sends the start and end of each local day as offset-aware datetimes on GET /admin/memories', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { items: [], page: 1, page_size: 20, total_items: 0, total_pages: 1 }))

    await adminApi.listMemories({ createdFrom: '2026-12-01', createdTo: '2026-12-10', page: 1, pageSize: 20 })

    expect(requestedUrl().pathname).toBe('/admin/memories')
    expect(requestedUrl().searchParams.get('created_from')).toBe('2026-12-01T00:00:00+01:00')
    expect(requestedUrl().searchParams.get('created_to')).toBe('2026-12-10T23:59:59.999999+01:00')
  })

  it('sends one open end alone and omits both when no window is set', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { items: [], page: 1, page_size: 20, total_items: 0, total_pages: 1 }))

    await adminApi.listMemories({ createdTo: '2026-12-10', page: 1, pageSize: 20 })

    expect(requestedUrl().searchParams.has('created_from')).toBe(false)
    expect(requestedUrl().searchParams.get('created_to')).toBe('2026-12-10T23:59:59.999999+01:00')
  })

  it('sends the same window to GET /admin/worklist/summary, so the queue counts match the list', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { total: 0, pending: 0, untyped: 0, stale: 0, duplicates: 0, recent_24h: 0, recent_7d: 0 }))

    await adminApi.getWorklistSummary({ createdFrom: '2026-12-01', createdTo: '2026-12-10' })

    expect(requestedUrl().pathname).toBe('/admin/worklist/summary')
    expect(requestedUrl().searchParams.get('created_from')).toBe('2026-12-01T00:00:00+01:00')
    expect(requestedUrl().searchParams.get('created_to')).toBe('2026-12-10T23:59:59.999999+01:00')
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: 'GET' })
  })

  it('sends no window parameters to the summary when none is set', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { total: 0, pending: 0, untyped: 0, stale: 0, duplicates: 0, recent_24h: 0, recent_7d: 0 }))

    await adminApi.getWorklistSummary()

    expect(requestedUrl().search).toBe('')
  })

  it('reads the corpus date range from GET /admin/memories/created-range', async () => {
    const range = { earliest: '2026-11-02T09:00:00+00:00', latest: null }
    fetchMock.mockResolvedValue(jsonResponse(200, range))

    const result = await adminApi.getCreatedRange()

    expect(requestedUrl().pathname).toBe('/admin/memories/created-range')
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: 'GET' })
    expect(result).toEqual(range)
  })
})

describe('adminApi.triageMemory', () => {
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

  it('posts to the triage route without the admin token, even when one is stored', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { memory_id: 'a/b', action: 'keep', confidence: 0.4, reason: 'r', similar: [], pinned: null, project: null }))

    await adminApi.triageMemory('a/b')

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(new URL(url, 'http://cms.test').pathname).toBe('/admin/memories/a%2Fb/triage')
    expect(init.method).toBe('POST')
    expect(new Headers(init.headers).has('X-Admin-Token')).toBe(false)
  })

  it('keeps Retry-After from a 429 on the error', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: 'slow down' }), { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '7' } }),
    )

    const err = await adminApi.triageMemory('m1').catch((caught: unknown) => caught)

    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).retryAfterSeconds).toBe(7)
  })
})
