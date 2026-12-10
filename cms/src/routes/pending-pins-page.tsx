import { useEffect, useMemo, useState } from 'react'
import { AdminTokenPrompt, AdminTokenStatus } from '../components/admin-token-prompt.tsx'
import { PinProjectSection } from '../components/pin-project-section.tsx'
import { Link } from 'react-router-dom'
import { adminApi } from '../lib/api/admin.ts'
import { useAdminToken } from '../lib/admin-token.ts'
import type { AdminMemorySummary, PinDecision, PinnedFilter } from '../lib/api/types.ts'
import { describePinError, isAdminTokenRejected } from '../lib/pin.ts'
import { groupPins } from '../lib/pin-projects.ts'

/** Largest page the backend returns for `GET /admin/memories` (clamped server-side). */
const PIN_PAGE_SIZE = 100

/** Every memory with this pin state, paged through until the reported total is reached. */
async function loadAllPins(pinned: PinnedFilter): Promise<AdminMemorySummary[]> {
  const first = await adminApi.listMemories({ pinned, page: 1, pageSize: PIN_PAGE_SIZE })
  const rest = await Promise.all(
    Array.from({ length: Math.max(0, first.total_pages - 1) }, (_, index) =>
      adminApi.listMemories({ pinned, page: index + 2, pageSize: PIN_PAGE_SIZE }),
    ),
  )
  return [first, ...rest].flatMap((response) => response.items)
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

export function PendingPinsPage() {
  const [memories, setMemories] = useState<AdminMemorySummary[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set())
  const [actionError, setActionError] = useState<string | null>(null)
  const [needsReviewOnly, setNeedsReviewOnly] = useState(false)
  const [projectKey, setProjectKey] = useState('')
  const adminToken = useAdminToken()

  useEffect(() => {
    let cancelled = false

    Promise.all([loadAllPins('true'), loadAllPins('pending')])
      .then(([pinned, pending]) => {
        if (!cancelled) {
          setMemories([...pinned, ...pending])
          setLoadError(null)
          setLoading(false)
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : 'Failed to load pins')
          setLoading(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [reloadKey])

  const groups = useMemo(() => groupPins(memories), [memories])
  const visibleGroups = needsReviewOnly ? groups.filter((group) => group.pending.length > 0) : groups
  // A project chosen before "Needs review" hid it falls back to all projects.
  const selectedKey = visibleGroups.some((group) => group.key === projectKey) ? projectKey : ''
  const shownGroups = visibleGroups.filter((group) => selectedKey === '' || group.key === selectedKey)

  const pinnedTotal = groups.reduce((sum, group) => sum + group.pinned.length, 0)
  const pendingTotal = groups.reduce((sum, group) => sum + group.pending.length, 0)
  const projectTotal = groups.filter((group) => group.kind !== 'global').length

  const handleDecision = async (memoryId: string, decision: PinDecision) => {
    if (!adminToken.ensureToken(() => void handleDecision(memoryId, decision))) return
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

  const reload = () => setReloadKey((k) => k + 1)
  const hasPins = memories.length > 0

  return (
    <div className="page-stack">
      <header className="page-header">
        <h1 className="page-title">Pins</h1>
        <p className="page-copy">
          Pinned memories for each project and the global scope. Approved pins are injected into sessions, up to five per scope.
          Pending requests from agents wait here for your review.
        </p>
      </header>

      <AdminTokenPrompt open={adminToken.promptOpen} onSave={adminToken.saveToken} onCancel={adminToken.dismissPrompt} />
      {adminToken.hasToken && <AdminTokenStatus onClear={adminToken.clearToken} />}
      {actionError && (
        <p className="form-error" role="alert">
          {actionError}
        </p>
      )}

      {loading && <p className="status-text">Loading pins…</p>}
      {loadError && (
        <div className="pin-load-error">
          <p className="status-text is-error">{loadError}</p>
          <button type="button" className="button-ghost is-compact" onClick={reload}>
            Try again
          </button>
        </div>
      )}

      {!loading && !loadError && !hasPins && (
        <p className="empty-text">
          Nothing is pinned yet. Pin a memory from the <Link to="/library">Library</Link> or the <Link to="/worklist">Worklist</Link>.
        </p>
      )}

      {!loading && !loadError && hasPins && (
        <>
          <div className="list-toolbar">
            <p className="pin-summary">
              {pinnedTotal} pinned · {pendingTotal} pending review · {plural(projectTotal, 'project')}
            </p>
            <div className="pin-filters">
              <button
                type="button"
                className="button-ghost is-compact pin-filter-toggle"
                aria-pressed={needsReviewOnly}
                onClick={() => setNeedsReviewOnly((value) => !value)}
              >
                Needs review
              </button>
              <label className="field-stack">
                <span className="field-label">Project</span>
                <select className="control-input" value={selectedKey} onChange={(event) => setProjectKey(event.target.value)}>
                  <option value="">All projects</option>
                  {visibleGroups.map((group) => (
                    <option key={group.key} value={group.key}>
                      {group.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </div>

          {shownGroups.length === 0 && <p className="empty-text">No project has pending pins.</p>}

          {shownGroups.map((group) => (
            <PinProjectSection key={group.key} group={group} busyIds={busyIds} onDecision={handleDecision} onChanged={reload} />
          ))}
        </>
      )}
    </div>
  )
}
