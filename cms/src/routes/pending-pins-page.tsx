import { useEffect, useState } from 'react'
import { AdminTokenPrompt, AdminTokenStatus } from '../components/admin-token-prompt.tsx'
import { MemoryRow } from '../components/memory-row.tsx'
import { Link } from 'react-router-dom'
import { adminApi } from '../lib/api/admin.ts'
import { useAdminToken } from '../lib/admin-token.ts'
import type { AdminMemorySummary, PinDecision } from '../lib/api/types.ts'
import { describePinError, isAdminTokenRejected } from '../lib/pin.ts'

/** Largest page the backend returns for `GET /admin/memories` (clamped server-side). */
const QUEUE_PAGE_SIZE = 100

export function PendingPinsPage() {
  const [items, setItems] = useState<AdminMemorySummary[]>([])
  const [totalItems, setTotalItems] = useState<number | undefined>()
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set())
  const [actionError, setActionError] = useState<string | null>(null)
  const adminToken = useAdminToken()

  useEffect(() => {
    let cancelled = false

    adminApi
      .listMemories({ pinned: 'pending', page: 1, pageSize: QUEUE_PAGE_SIZE })
      .then((response) => {
        if (!cancelled) {
          setItems(response.items)
          setTotalItems(response.total_items)
          setLoadError(null)
          setLoading(false)
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : 'Failed to load pending pins')
          setLoading(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [reloadKey])

  const handleDecision = async (memoryId: string, decision: Extract<PinDecision, 'approve' | 'reject'>) => {
    if (!adminToken.ensureToken()) return
    setBusyIds((prev) => new Set(prev).add(memoryId))
    setActionError(null)
    try {
      await adminApi.setPinned(memoryId, decision)
      setReloadKey((k) => k + 1)
    } catch (err) {
      setActionError(describePinError(err))
      if (isAdminTokenRejected(err)) adminToken.rejectToken()
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev)
        next.delete(memoryId)
        return next
      })
    }
  }

  const count = totalItems ?? 0

  return (
    <div className="page-stack">
      <header className="page-header">
        <div className="page-heading-row">
          <h1 className="page-title">Pins</h1>
          <span className="count-badge">{totalItems === undefined ? '…' : `${count} pending`}</span>
        </div>
        <p className="page-copy">
          Memories an agent asked to pin. Approved pins are recalled for every session; rejected ones lose the pending marker.
        </p>
      </header>

      <AdminTokenPrompt open={adminToken.promptOpen} onSave={adminToken.saveToken} onCancel={adminToken.dismissPrompt} />
      {adminToken.hasToken && <AdminTokenStatus onClear={adminToken.clearToken} />}
      {actionError && (
        <p className="form-error" role="alert">
          {actionError}
        </p>
      )}

      {loading && <p className="status-text">Loading…</p>}
      {loadError && <p className="status-text is-error">{loadError}</p>}

      {!loading && !loadError && items.length === 0 && <p className="empty-text">No pending pins</p>}

      {!loading && !loadError && items.length > 0 && (
        <ul className="memory-list" aria-label="Pending pins">
          {items.map((memory) => {
            const busy = busyIds.has(memory.memory_id)
            return (
              <MemoryRow
                key={memory.memory_id}
                memory={memory}
                actions={
                  <>
                    <button type="button" className="button is-compact" disabled={busy} onClick={() => handleDecision(memory.memory_id, 'approve')}>
                      Approve
                    </button>
                    <button type="button" className="button-ghost is-compact" disabled={busy} onClick={() => handleDecision(memory.memory_id, 'reject')}>
                      Reject
                    </button>
                    <Link className="button-text" to={`/library/${memory.memory_id}`}>
                      Details
                    </Link>
                  </>
                }
              />
            )
          })}
        </ul>
      )}

      {!loading && !loadError && totalItems !== undefined && totalItems > items.length && (
        <p className="helper-text">
          Showing the first {items.length} of {totalItems} pending pins.
        </p>
      )}
    </div>
  )
}
