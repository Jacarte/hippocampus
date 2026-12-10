import { TriageButton } from './triage-button.tsx'
import { WordDiffText } from './word-diff-text.tsx'
import type { ReworkProposal, ReworkProposalStatus } from '../lib/api/types.ts'
import { isHighImpact } from '../lib/rework.ts'

const STATUS_LABEL: Record<ReworkProposalStatus, string> = {
  pending: 'Pending',
  applied: 'Applied',
  rejected: 'Rejected',
  deleted: 'Deleted',
  undone: 'Undone',
  error: 'Error',
}

/** The warning copy for a high-impact action; DROP removes memories, MERGE changes several at once. */
function highImpactCopy(action: ReworkProposal['action']): string {
  return action === 'DROP' ? 'applying DROP removes these memories from the store.' : 'applying MERGE changes several memories at once.'
}

type ReworkProposalCardProps = {
  proposal: ReworkProposal
  /** Only one row of the list is open at a time; an open row shows the diff, the edit and the decisions. */
  open: boolean
  /** The reviewer's edit of the new text; undefined while the stored text is shown. */
  draft: string | undefined
  /** True while this proposal or a bulk action is running; the decision buttons stay disabled. */
  busy: boolean
  onToggle: (proposalId: string) => void
  onDraftChange: (proposalId: string, text: string) => void
  onApply: (proposal: ReworkProposal) => void
  onReject: (proposal: ReworkProposal) => void
  onReopen: (proposal: ReworkProposal) => void
  /** Opens the confirm that picks the memories to pin; the list asks for the token first. */
  onPin: (proposal: ReworkProposal) => void
  /** Opens the confirm that picks the memories to delete; the list asks for the token first. */
  onDelete: (proposal: ReworkProposal) => void
  onUndo: (proposal: ReworkProposal) => void
  onUndoDelete: (proposal: ReworkProposal) => void
  /** A memory of this proposal was triaged and changed; the list reads again. */
  onMemoryChanged: () => void
}

/**
 * One proposal as a compact row: action, one-line reason, confidence and memory count. Opening it shows the current
 * texts beside the proposed text (removed words on the current side, added words on the proposed side) and the
 * decisions for its status.
 */
export function ReworkProposalCard({
  proposal,
  open,
  draft,
  busy,
  onToggle,
  onDraftChange,
  onApply,
  onReject,
  onReopen,
  onPin,
  onDelete,
  onUndo,
  onUndoDelete,
  onMemoryChanged,
}: ReworkProposalCardProps) {
  const hasNewText = proposal.action === 'UPDATE' || proposal.action === 'MERGE'
  const proposedText = draft ?? proposal.new_text ?? ''
  const currentText = proposal.items.map((item) => item.text).join('\n\n')
  const highImpact = isHighImpact(proposal)
  const detailId = `rework-detail-${proposal.id}`

  return (
    <li className="rework-row" data-action={proposal.action} data-status={proposal.status}>
      <button type="button" className="rework-row-toggle" aria-expanded={open} aria-controls={detailId} onClick={() => onToggle(proposal.id)}>
        <span className="rework-action">{proposal.action}</span>
        <span className="rework-reason-line" title={proposal.reason}>
          {proposal.reason}
        </span>
        {proposal.status !== 'pending' && <span className="scope-tag">{STATUS_LABEL[proposal.status]}</span>}
        {proposal.confidence !== null && <span className="rework-meta">confidence {proposal.confidence.toFixed(2)}</span>}
        <span className="rework-meta">
          {proposal.items.length} {proposal.items.length === 1 ? 'memory' : 'memories'}
        </span>
      </button>

      {open && (
        <div className="rework-detail" id={detailId}>
          <p className="rework-reason">{proposal.reason}</p>
          {highImpact && (
            <p className="rework-warning" role="note">
              High impact: {highImpactCopy(proposal.action)} Check the current text first.
            </p>
          )}

          <div className="rework-compare">
            <section className="rework-column" aria-label="Current text">
              <h3 className="subsection-title">Now</h3>
              <ul className="rework-items">
                {proposal.items.map((item) => (
                  <li key={item.memory_id}>
                    <span className="rework-project">{item.project ? item.project.name : 'no project'}</span>
                    {item.pinned === true && <span className="scope-tag pin-tag">pinned</span>}
                    {item.pinned === 'pending' && <span className="scope-tag pin-tag is-pending">pending</span>}
                    <p className="rework-text">
                      {hasNewText ? <WordDiffText oldText={item.text} newText={proposedText} side="old" /> : item.text}
                    </p>
                    <TriageButton memoryId={item.memory_id} compact onChanged={onMemoryChanged} />
                  </li>
                ))}
              </ul>
            </section>

            <section className="rework-column" aria-label="Proposed text">
              <h3 className="subsection-title">Proposed</h3>
              {hasNewText ? (
                <>
                  <label className="field-stack">
                    <span className="field-label">New text</span>
                    <textarea
                      className="control-textarea"
                      value={proposedText}
                      disabled={busy || proposal.status !== 'pending'}
                      rows={4}
                      onChange={(event) => onDraftChange(proposal.id, event.target.value)}
                    />
                  </label>
                  <p className="rework-text" aria-label="Changes against the current text">
                    <WordDiffText oldText={currentText} newText={proposedText} side="new" />
                  </p>
                </>
              ) : (
                <p className="empty-text">No new text for {proposal.action}.</p>
              )}
            </section>
          </div>

          <div className="form-actions">
            {proposal.status === 'pending' && (
              <>
                <button type="button" className="button" disabled={busy} onClick={() => onApply(proposal)}>
                  Apply
                </button>
                <button type="button" className="button-ghost" disabled={busy} onClick={() => onReject(proposal)}>
                  Reject
                </button>
              </>
            )}
            {proposal.status === 'rejected' && (
              <button type="button" className="button-ghost" disabled={busy} onClick={() => onReopen(proposal)}>
                Reopen
              </button>
            )}
            {proposal.status === 'applied' && (
              <button type="button" className="button-ghost" disabled={busy} onClick={() => onUndo(proposal)}>
                Undo
              </button>
            )}
            {proposal.status === 'deleted' && (
              <button type="button" className="button-ghost" disabled={busy} onClick={() => onUndoDelete(proposal)}>
                Undo delete
              </button>
            )}
            {proposal.status !== 'error' && (
              <button type="button" className="button-ghost" disabled={busy} onClick={() => onPin(proposal)}>
                Pin memories…
              </button>
            )}
            {proposal.status !== 'deleted' && (
              <button type="button" className="button-ghost" disabled={busy} onClick={() => onDelete(proposal)}>
                Delete memories…
              </button>
            )}
          </div>
        </div>
      )}
    </li>
  )
}
