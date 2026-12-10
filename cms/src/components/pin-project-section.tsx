import { useId } from 'react'
import { Link } from 'react-router-dom'
import { MemoryRow } from './memory-row.tsx'
import { TriageButton } from './triage-button.tsx'
import type { AdminMemorySummary, PinDecision } from '../lib/api/types.ts'
import { INJECTION_SLOTS, isOverviewPin, requestedAgeLabel, type PinGroup } from '../lib/pin-projects.ts'

type PinProjectSectionProps = {
  group: PinGroup
  busyIds: Set<string>
  onDecision: (memoryId: string, decision: PinDecision) => void
  /** Called after a triage suggestion was applied, so the page reloads its pins. */
  onChanged: () => void
}

/**
 * One project (or the global scope): its pins and pending requests, and how many approved pins the plugin
 * injects. Pending review comes first because it is the work to do; pinned follows in injection order.
 */
export function PinProjectSection({ group, busyIds, onDecision, onChanged }: PinProjectSectionProps) {
  const headingId = useId()
  const injected = Math.min(group.pinned.length, INJECTION_SLOTS)
  const notInjected = group.pinned.length - injected

  return (
    <section className="pin-project" aria-labelledby={headingId}>
      <header className="pin-project-header">
        <h2 id={headingId} className="panel-title">
          {group.hash ? (
            <Link to={`/library?project=${encodeURIComponent(group.hash)}`}>{group.name}</Link>
          ) : (
            group.name
          )}
        </h2>
        <p className="helper-text">
          {group.pinned.length} pinned · {group.pending.length} pending
        </p>
        <div className="pin-slot-meter">
          <p className="pin-slot-text">
            Injected {injected} of {INJECTION_SLOTS} slots
          </p>
          <div className="pin-slots" aria-hidden="true">
            {Array.from({ length: INJECTION_SLOTS }, (_, index) => (
              <span key={index} className={`pin-slot${index < injected ? ' is-filled' : ''}`} />
            ))}
          </div>
        </div>
        {notInjected > 0 && (
          <p className="pin-slot-warning">
            {notInjected} {notInjected === 1 ? 'pin is' : 'pins are'} over the {INJECTION_SLOTS}-slot limit and not injected. The oldest
            pins go first; unpin one to make room.
          </p>
        )}
      </header>

      <div className="pin-project-lists">
        <div className="pin-list-block">
          <h3 className="subsection-title">Pending review</h3>
          {group.pending.length === 0 ? (
            <p className="helper-text">Nothing waiting for review.</p>
          ) : (
            <ul className="memory-list" aria-label={`Pending review: ${group.name}`}>
              {group.pending.map((memory) => (
                <PendingPinRow
                  key={memory.memory_id}
                  memory={memory}
                  busy={busyIds.has(memory.memory_id)}
                  onDecision={onDecision}
                  onChanged={onChanged}
                />
              ))}
            </ul>
          )}
        </div>

        <div className="pin-list-block">
          <h3 className="subsection-title">Pinned</h3>
          {group.pinned.length === 0 ? (
            <p className="helper-text">Nothing pinned here yet.</p>
          ) : (
            <ul className="memory-list" aria-label={`Pinned: ${group.name}`}>
              {group.pinned.map((memory, index) => (
                <ApprovedPinRow
                  key={memory.memory_id}
                  memory={memory}
                  notInjected={index >= INJECTION_SLOTS}
                  busy={busyIds.has(memory.memory_id)}
                  onDecision={onDecision}
                  onChanged={onChanged}
                />
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  )
}

type PinRowProps = {
  memory: AdminMemorySummary
  busy: boolean
  onDecision: (memoryId: string, decision: PinDecision) => void
  onChanged: () => void
}

function PendingPinRow({ memory, busy, onDecision, onChanged }: PinRowProps) {
  return (
    <MemoryRow
      memory={memory}
      badges={<span className="memory-row-created">{requestedAgeLabel(memory.freshness?.created_at)}</span>}
      actions={
        <>
          <TriageButton memoryId={memory.memory_id} compact onChanged={onChanged} />
          <button type="button" className="button is-compact" disabled={busy} onClick={() => onDecision(memory.memory_id, 'approve')}>
            Approve
          </button>
          <button type="button" className="button-ghost is-compact" disabled={busy} onClick={() => onDecision(memory.memory_id, 'reject')}>
            Reject
          </button>
          <Link className="button-text" to={`/library/${memory.memory_id}`}>
            Details
          </Link>
        </>
      }
    />
  )
}

type ApprovedPinRowProps = PinRowProps & { notInjected: boolean }

function ApprovedPinRow({ memory, notInjected, busy, onDecision, onChanged }: ApprovedPinRowProps) {
  return (
    <MemoryRow
      memory={memory}
      badges={
        <>
          {isOverviewPin(memory) && <span className="scope-tag">overview</span>}
          {notInjected && <span className="scope-tag is-muted">Not injected (over the {INJECTION_SLOTS}-slot limit)</span>}
        </>
      }
      actions={
        <>
          <TriageButton memoryId={memory.memory_id} compact onChanged={onChanged} />
          <button type="button" className="button-ghost is-compact" disabled={busy} onClick={() => onDecision(memory.memory_id, 'unpin')}>
            Unpin
          </button>
          <Link className="button-text" to={`/library/${memory.memory_id}`}>
            Details
          </Link>
        </>
      }
    />
  )
}
