import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

import { adminApi } from './admin.ts'
import { REWORK_PROPOSAL_SORTS } from '../rework.ts'

const TOKEN_KEY = 'hippocampus.adminToken'

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

describe('adminApi project, merge and rework endpoints', () => {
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

  function lastCall(): { url: URL; init: RequestInit } {
    const [url, init] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1] as [string, RequestInit]
    return { url: new URL(url, 'http://cms.test'), init }
  }

  function headerOf(init: RequestInit, name: string): string | null {
    return new Headers(init.headers).get(name)
  }

  const TRANSFER_CALLS = [
    ['moveMemoriesToProject', '/admin/memories/move'],
    ['copyMemoriesToProject', '/admin/memories/copy-to-project'],
  ] as const

  it.each(TRANSFER_CALLS)('%s posts memory_ids and target_hash with the stored token', async (method, path) => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { manifest_id: 'm1', moved: 2, copied: 2, skipped: [] })))

    await adminApi[method]({ memory_ids: ['a', 'b'], target_hash: 'hash-hippo' })

    const { url, init } = lastCall()
    expect(url.pathname).toBe(path)
    expect(init.method).toBe('POST')
    expect(init.body).toBe(JSON.stringify({ memory_ids: ['a', 'b'], target_hash: 'hash-hippo' }))
    expect(headerOf(init, 'X-Admin-Token')).toBe('secret-token')
  })

  it('previews a merge without the token', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, {})))

    await adminApi.previewProjectMerge({ source_hash: 'h-old', target_hash: 'h-hippo' })

    const { url, init } = lastCall()
    expect(url.pathname).toBe('/admin/projects/merge/preview')
    expect(init.body).toBe(JSON.stringify({ source_hash: 'h-old', target_hash: 'h-hippo' }))
    expect(headerOf(init, 'X-Admin-Token')).toBeNull()
  })

  it('merges with the token and the typed confirm_name', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { manifest_id: 'm1', moved: 3, deleted_duplicates: 1, kept_pins: 0 })))

    await adminApi.mergeProjects({ source_hash: 'h-old', target_hash: 'h-hippo', confirm_name: 'hippocampus' })

    const { url, init } = lastCall()
    expect(url.pathname).toBe('/admin/projects/merge')
    expect(init.body).toBe(JSON.stringify({ source_hash: 'h-old', target_hash: 'h-hippo', confirm_name: 'hippocampus' }))
    expect(headerOf(init, 'X-Admin-Token')).toBe('secret-token')
  })

  it('reads merge history without the token', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, [])))

    await adminApi.listMerges()

    const { url, init } = lastCall()
    expect(url.pathname).toBe('/admin/merges')
    expect(init.method).toBe('GET')
    expect(headerOf(init, 'X-Admin-Token')).toBeNull()
  })

  it('undoes a merge by id with the token', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { restored: 2, reinserted: 0, conflicts: [] })))

    await adminApi.undoMerge('m 1')

    const { url, init } = lastCall()
    expect(url.pathname).toBe('/admin/merges/m%201/undo')
    expect(init.method).toBe('POST')
    expect(headerOf(init, 'X-Admin-Token')).toBe('secret-token')
  })

  it('starts a rework run by project hash or by memory ids, with the token', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { run_id: 'r1' })))

    await adminApi.startReworkRun({ project_hash: 'hash-hippo' })
    expect(lastCall().init.body).toBe(JSON.stringify({ project_hash: 'hash-hippo' }))

    await adminApi.startReworkRun({ memory_ids: ['a'] })
    const { url, init } = lastCall()
    expect(url.pathname).toBe('/admin/rework/runs')
    expect(init.body).toBe(JSON.stringify({ memory_ids: ['a'] }))
    expect(headerOf(init, 'X-Admin-Token')).toBe('secret-token')
  })

  it('reads a run and cancels it with the token', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { state: 'cancelled' })))

    await adminApi.getReworkRun('r1')
    expect(lastCall().url.pathname).toBe('/admin/rework/runs/r1')
    expect(headerOf(lastCall().init, 'X-Admin-Token')).toBeNull()

    await adminApi.cancelReworkRun('r1')
    const { url, init } = lastCall()
    expect(url.pathname).toBe('/admin/rework/runs/r1/cancel')
    expect(headerOf(init, 'X-Admin-Token')).toBe('secret-token')
  })

  it('lists pending proposals of one run with paging', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { items: [], page: 2, page_size: 20, total_items: 0 })))

    await adminApi.listReworkProposals({ status: 'pending', runId: 'r1', page: 2, pageSize: 20 })

    const { url } = lastCall()
    expect(url.pathname).toBe('/admin/rework/proposals')
    expect(url.searchParams.get('status')).toBe('pending')
    expect(url.searchParams.get('run_id')).toBe('r1')
    expect(url.searchParams.get('page')).toBe('2')
    expect(url.searchParams.get('page_size')).toBe('20')
  })

  it('sends new_text only when an edit is given, and the token on every decision', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { status: 'applied', pin_demoted: false })))

    await adminApi.applyReworkProposal('p1')
    expect(lastCall().init.body).toBe(JSON.stringify({}))

    await adminApi.applyReworkProposal('p1', 'Uses Vite 7')
    expect(lastCall().init.body).toBe(JSON.stringify({ new_text: 'Uses Vite 7' }))
    expect(lastCall().url.pathname).toBe('/admin/rework/proposals/p1/apply')
    expect(headerOf(lastCall().init, 'X-Admin-Token')).toBe('secret-token')

    await adminApi.rejectReworkProposal('p1')
    expect(lastCall().url.pathname).toBe('/admin/rework/proposals/p1/reject')
    expect(headerOf(lastCall().init, 'X-Admin-Token')).toBe('secret-token')

    await adminApi.undoReworkProposal('p1')
    expect(lastCall().url.pathname).toBe('/admin/rework/proposals/p1/undo')
    expect(headerOf(lastCall().init, 'X-Admin-Token')).toBe('secret-token')
  })

  it('lists rework runs by page without the token', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { items: [], total_items: 0, page: 2, page_size: 20 })))

    await adminApi.listReworkRuns({ page: 2, pageSize: 20 })

    const { url, init } = lastCall()
    expect(url.pathname).toBe('/admin/rework/runs')
    expect(url.searchParams.get('page')).toBe('2')
    expect(url.searchParams.get('page_size')).toBe('20')
    expect(headerOf(init, 'X-Admin-Token')).toBeNull()
  })

  it('lists proposals with each sort the server accepts and leaves the sort out when none is given', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse(200, { items: [], page: 1, page_size: 20, total_items: 0, counts: {} })),
    )

    for (const sort of REWORK_PROPOSAL_SORTS) {
      await adminApi.listReworkProposals({ runId: 'r1', sort })
      expect(lastCall().url.searchParams.get('sort')).toBe(sort)
    }
    expect(lastCall().url.searchParams.has('status')).toBe(false)

    await adminApi.listReworkProposals({ runId: 'r1' })
    expect(lastCall().url.searchParams.has('sort')).toBe(false)
  })

  it('starts a bulk apply or reject on the run with the token and the action only', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse(202, { bulk: { action: 'reject', state: 'running', total: 3, done: 0, failed: 0, failed_reasons: {}, pins_demoted: 0 } })),
    )

    await adminApi.startReworkBulk('r1', 'reject')

    const { url, init } = lastCall()
    expect(url.pathname).toBe('/admin/rework/runs/r1/bulk')
    expect(init.method).toBe('POST')
    expect(init.body).toBe(JSON.stringify({ action: 'reject' }))
    expect(headerOf(init, 'X-Admin-Token')).toBe('secret-token')
  })

  it('cancels a bulk action on the run with the token', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse(200, { bulk: { action: 'apply', state: 'cancelled', total: 3, done: 1, failed: 0, failed_reasons: {}, pins_demoted: 0 } })),
    )

    await adminApi.cancelReworkBulk('r1')

    const { url, init } = lastCall()
    expect(url.pathname).toBe('/admin/rework/runs/r1/bulk/cancel')
    expect(init.method).toBe('POST')
    expect(headerOf(init, 'X-Admin-Token')).toBe('secret-token')
  })

  it('undoes a merge with no body by default and with skip_conflicts when asked', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { restored: 1, reinserted: 0, conflicts: [] })))

    await adminApi.undoMerge('m1')
    expect(lastCall().url.pathname).toBe('/admin/merges/m1/undo')
    expect(lastCall().init.body).toBeUndefined()
    expect(headerOf(lastCall().init, 'X-Admin-Token')).toBe('secret-token')

    await adminApi.undoMerge('m1', true)
    expect(lastCall().init.body).toBe(JSON.stringify({ skip_conflicts: true }))
    expect(headerOf(lastCall().init, 'X-Admin-Token')).toBe('secret-token')
  })

  it('omits the token header when none is stored', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { status: 'rejected' })))

    await adminApi.rejectReworkProposal('p1')

    expect(headerOf(lastCall().init, 'X-Admin-Token')).toBeNull()
  })
})
