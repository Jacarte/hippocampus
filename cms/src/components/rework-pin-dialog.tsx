import { useState } from 'react'
import { ConfirmDialog } from './confirm-dialog.tsx'
import { TriageButton } from './triage-button.tsx'
import type { ReworkProposal } from '../lib/api/types.ts'
import { memoryCountText } from '../lib/rework.ts'

type ReworkPinDialogProps = {
  proposal: ReworkProposal
  /** True while the pin requests run; the checkboxes and buttons stay disabled. */
  busy: boolean
  /** Progress of the requests, one per memory; null before they start. */
  progress: { done: number; total: number } | null
  /** Called with the ids of the memories ticked in the list. */
  onConfirm: (memoryIds: string[]) => void
  onCancel: () => void
  /** A memory was triaged and changed; the confirm closes and the list reads again. */
  onMemoryChanged: () => void
}

/**
 * Confirm for pinning memories of one proposal. A memory that is already pinned is shown disabled with its badge and is
 * never sent. Pending pins can be approved here. Nothing is ticked unless the proposal has a single memory. Pinning
 * does not change the proposal: it stays in its status.
 */
export function ReworkPinDialog({ proposal, busy, progress, onConfirm, onCancel, onMemoryChanged }: ReworkPinDialogProps) {
  const pinnable = proposal.items.filter((item) => item.pinned !== true)
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(proposal.items.length === 1 ? pinnable.map((item) => item.memory_id) : []),
  )
  const count = selected.size

  const toggle = (memoryId: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(memoryId)) next.delete(memoryId)
      else next.add(memoryId)
      return next
    })
  }

  return (
    <ConfirmDialog
      title={`Pin ${memoryCountText(count)}?`}
      confirmLabel={`Pin ${count.toLocaleString('en-GB')}`}
      busy={busy}
      confirmDisabled={count === 0}
      tone="neutral"
      onConfirm={() => onConfirm(pinnable.filter((item) => selected.has(item.memory_id)).map((item) => item.memory_id))}
      onCancel={onCancel}
    >
      <p>Pinned memories are injected into every session.</p>
      {pinnable.length === 0 && <p>Every memory in this proposal is already pinned.</p>}
      {progress && (
        <p className="status-text" role="status">
          Pinning {progress.done.toLocaleString('en-GB')} of {progress.total.toLocaleString('en-GB')}…
        </p>
      )}
      <fieldset className="rework-pick-list">
        <legend className="field-label">Memories to pin</legend>
        {proposal.items.map((item) => {
          const alreadyPinned = item.pinned === true
          return (
            <div key={item.memory_id} className="rework-pick-item">
              <label className="rework-pick-label">
                <input
                  type="checkbox"
                  checked={alreadyPinned ? false : selected.has(item.memory_id)}
                  disabled={busy || alreadyPinned}
                  onChange={() => toggle(item.memory_id)}
                />
                <span className="rework-pick-meta">
                  <span className="rework-project">{item.project ? item.project.name : 'no project'}</span>
                  {alreadyPinned && <span className="scope-tag pin-tag">pinned</span>}
                  {item.pinned === 'pending' && <span className="scope-tag pin-tag is-pending">pending</span>}
                </span>
                <span className="rework-pick-text">{item.text}</span>
              </label>
              <TriageButton memoryId={item.memory_id} compact onChanged={onMemoryChanged} />
            </div>
          )
        })}
      </fieldset>
    </ConfirmDialog>
  )
}
