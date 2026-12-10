import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Panel } from '../components/panel.tsx'
import { AdminTokenPrompt } from '../components/admin-token-prompt.tsx'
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
    setBusyIds((prev) => new Set(prev).add(memoryId))
    setActionError(null)
    try {
      await adminApi.setPinned(memoryId, decision)
      setReloadKey((k) => k + 1)
    } catch (err) {
      setActionError(describePinError(err))
      if (isAdminTokenRejected(err)) adminToken.clearToken()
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
      <Panel
        eyebrow="pins"
        title="Pending pins"
        subtitle="Memories an agent asked to pin. Approved pins are recalled for every session; rejected ones lose the pending marker."
        action={<span className="count-badge">{totalItems === undefined ? '…' : `${count} pending`}</span>}
      >
        <AdminTokenPrompt hasToken={adminToken.hasToken} onSave={adminToken.saveToken} onClear={adminToken.clearToken} />
        {loading && <p className="memory-status-text">Loading…</p>}
        {loadError && <p className="memory-status-text is-error">{loadError}</p>}
        {actionError && <p className="memory-status-text is-error">{actionError}</p>}

        {!loading && !loadError && items.length === 0 && (
          <p className="memory-status-text">No pending pins</p>
        )}

        {!loading && !loadError && items.length > 0 && (
          <div className="memory-grid">
            {items.map((memory) => {
              const busy = busyIds.has(memory.memory_id)
              return (
                <article key={memory.memory_id} className="memory-card">
                  <div className="scope-tag-row">
                    <span className="scope-tag">
                      {memory.scope}:{memory.scope_id}
                    </span>
                    <span className="scope-tag pin-tag is-pending">pending</span>
                  </div>
                  <p className="memory-summary">{memory.content}</p>
                  <div className="memory-card-footer">
                    <Link className="button-text is-link" to={`/memories/${memory.memory_id}`}>
                      Details
                    </Link>
                    <div className="summary-actions">
                      <button
                        type="button"
                        className="button"
                        disabled={busy}
                        onClick={() => handleDecision(memory.memory_id, 'approve')}
                      >
                        Approve
                      </button>
                      <button
                        type="button"
                        className="button-ghost"
                        disabled={busy}
                        onClick={() => handleDecision(memory.memory_id, 'reject')}
                      >
                        Reject
                      </button>
                    </div>
                  </div>
                </article>
              )
            })}
          </div>
        )}

        {!loading && !loadError && totalItems !== undefined && totalItems > items.length && (
          <p className="memory-status-text">
            Showing the first {items.length} of {totalItems} pending pins.
          </p>
        )}
      </Panel>
    </div>
  )
}
