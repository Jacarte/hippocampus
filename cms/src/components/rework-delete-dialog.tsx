import { useState } from 'react'
import { ConfirmDialog } from './confirm-dialog.tsx'
import { TriageButton } from './triage-button.tsx'
import type { ReworkProposal } from '../lib/api/types.ts'
import { memoryCountText } from '../lib/rework.ts'

type ReworkDeleteDialogProps = {
  proposal: ReworkProposal
  /** True while the delete request runs; the checkboxes and buttons stay disabled. */
  busy: boolean
  /** Called with the ids of the memories ticked in the list. */
  onConfirm: (memoryIds: string[]) => void
  onCancel: () => void
  /** A memory was triaged and changed; the confirm closes and the list reads again. */
  onMemoryChanged: () => void
}

/**
 * Confirm for deleting memories from one proposal. Every memory starts ticked; the title counts the ticked ones and
 * Delete stays off while none is ticked. Reject keeps the memories; this removes the ticked ones until Undo restores them.
 */
export function ReworkDeleteDialog({ proposal, busy, onConfirm, onCancel, onMemoryChanged }: ReworkDeleteDialogProps) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set(proposal.items.map((item) => item.memory_id)))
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
      title={`Delete ${memoryCountText(count)}?`}
      confirmLabel={`Delete ${count.toLocaleString('en-GB')}`}
      busy={busy}
      confirmDisabled={count === 0}
      onConfirm={() => onConfirm(proposal.items.filter((item) => selected.has(item.memory_id)).map((item) => item.memory_id))}
      onCancel={onCancel}
    >
      <p>They can be restored with Undo.</p>
      <fieldset className="rework-pick-list">
        <legend className="field-label">Memories to delete</legend>
        {proposal.items.map((item) => (
          <div key={item.memory_id} className="rework-pick-item">
            <label className="rework-pick-label">
              <input type="checkbox" checked={selected.has(item.memory_id)} disabled={busy} onChange={() => toggle(item.memory_id)} />
              <span className="rework-pick-meta">
                <span className="rework-project">{item.project ? item.project.name : 'no project'}</span>
              </span>
              <span className="rework-pick-text">{item.text}</span>
            </label>
            <TriageButton memoryId={item.memory_id} compact onChanged={onMemoryChanged} />
          </div>
        ))}
      </fieldset>
    </ConfirmDialog>
  )
}
