import type { ReworkRunCounts } from '../lib/api/types.ts'
import { proposalCountsText, reviewedProposals, totalProposals } from '../lib/rework.ts'

type ProposalProgressProps = {
  counts: ReworkRunCounts
}

/**
 * Stacked bar of a run's proposals: applied, rejected, deleted, then pending. The text beside it carries the numbers, so the
 * bar is a picture of the same counts. An empty run shows no bar.
 */
export function ProposalProgress({ counts }: ProposalProgressProps) {
  const total = totalProposals(counts)
  const segments: { status: 'applied' | 'rejected' | 'deleted' | 'pending'; count: number }[] = [
    { status: 'applied', count: counts.applied },
    { status: 'rejected', count: counts.rejected },
    { status: 'deleted', count: counts.deleted },
    { status: 'pending', count: counts.pending },
  ]

  return (
    <div className="proposal-progress">
      {total > 0 && (
        <div className="proposal-progress-bar" role="img" aria-label={proposalCountsText(counts)}>
          {segments.map((segment) =>
            segment.count > 0 ? (
              <span
                key={segment.status}
                className={`proposal-progress-segment is-${segment.status}`}
                style={{ width: `${(segment.count / total) * 100}%` }}
              />
            ) : null,
          )}
        </div>
      )}
      <p className="proposal-progress-text">{proposalCountsText(counts)}</p>
      <p className="proposal-progress-reviewed">
        Reviewed {reviewedProposals(counts).toLocaleString('en-GB')} of {total.toLocaleString('en-GB')}
      </p>
    </div>
  )
}

type GroupsProgressProps = {
  done: number
  total: number
}

/** Groups the model has reviewed so far. Shown while a run is still reading its memories. */
export function GroupsProgress({ done, total }: GroupsProgressProps) {
  return (
    <p className="groups-progress">
      <progress className="run-progress" max={Math.max(total, 1)} value={done} aria-label="Groups reviewed">
        {done} of {total}
      </progress>
      <span className="status-text">
        Groups {done.toLocaleString('en-GB')} of {total.toLocaleString('en-GB')}
      </span>
    </p>
  )
}
