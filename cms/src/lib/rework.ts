import type {
  ReworkAction,
  ReworkBulk,
  ReworkBulkAction,
  ReworkProposal,
  ReworkProposalSort,
  ReworkProposalStatus,
  ReworkRun,
  ReworkRunCounts,
  ReworkRunScope,
  ReworkRunState,
} from './api/types.ts'

/** Actions that remove or merge memories; they get a warning line on the card and in the bulk confirm. */
export const HIGH_IMPACT_ACTIONS: readonly ReworkAction[] = ['DROP', 'MERGE']

/** Sort values the server accepts for `GET /admin/rework/proposals?sort=` (`server/routes_rework.py`), in the order the control lists them. */
export const REWORK_PROPOSAL_SORTS: readonly ReworkProposalSort[] = ['confidence_desc', 'confidence_asc', 'action']

export const REWORK_PROPOSAL_SORT_LABEL: Record<ReworkProposalSort, string> = {
  confidence_desc: 'Confidence, highest first',
  confidence_asc: 'Confidence, lowest first',
  action: 'Action',
}

/** Shown after a single apply whose text changed an approved pin: the server returned the pin to pending. */
export const PIN_DEMOTED_NOTICE = 'This pin returned to pending because its text changed. Approve it again in Pins.'

/** Helper copy under the Apply all pending confirm: a bulk apply can change approved pins too. */
export const BULK_APPLY_PIN_COPY = 'If a proposal changes the text of an approved pin, that pin goes back to pending review.'

/** How often a run is read while it is queued, running, or has a bulk action in progress. */
export const RUN_POLL_MS = 2000

export function isHighImpact(proposal: Pick<ReworkProposal, 'action'>): boolean {
  return HIGH_IMPACT_ACTIONS.includes(proposal.action)
}

/** True while the run's progress can still change, so the page keeps reading it. */
export function isRunLive(run: Pick<ReworkRun, 'state' | 'bulk'>): boolean {
  return run.state === 'queued' || run.state === 'running' || run.bulk?.state === 'running'
}

export const RUN_STATE_LABEL: Record<ReworkRunState, string> = {
  queued: 'Queued',
  running: 'Running',
  done: 'Done',
  cancelled: 'Cancelled',
  failed: 'Failed',
}

/** Every proposal of the run, whatever its status. */
export function totalProposals(counts: ReworkRunCounts): number {
  return counts.pending + counts.applied + counts.rejected + counts.deleted + counts.error + counts.undone
}

/** Proposals a reviewer has decided: applied, rejected or deleted. Pending, errored and undone ones still need a decision. */
export function reviewedProposals(counts: ReworkRunCounts): number {
  return counts.applied + counts.rejected + counts.deleted
}

/** The run's name: its project, or `selection of N` for memories picked on the worklist. */
export function runTitle(scope: ReworkRunScope): string {
  return scope.project?.name ?? `selection of ${scope.memory_count.toLocaleString('en-GB')}`
}

/** Status counts as text: `38 pending · 12 applied · 3 rejected`; error, undone and deleted are added only when non-zero. */
export function proposalCountsText(counts: ReworkRunCounts): string {
  const parts: string[] = [`${counts.pending.toLocaleString('en-GB')} pending`, `${counts.applied.toLocaleString('en-GB')} applied`, `${counts.rejected.toLocaleString('en-GB')} rejected`]
  if (counts.error > 0) parts.push(`${counts.error.toLocaleString('en-GB')} error`)
  if (counts.undone > 0) parts.push(`${counts.undone.toLocaleString('en-GB')} undone`)
  if (counts.deleted > 0) parts.push(`${counts.deleted.toLocaleString('en-GB')} deleted`)
  return parts.join(' · ')
}

/** `1 memory` or `2 memories`. */
export function memoryCountText(count: number): string {
  return `${count.toLocaleString('en-GB')} ${count === 1 ? 'memory' : 'memories'}`
}

/** Count of a status, for the filter tabs; `all` is every proposal of the run. */
export function countForFilter(counts: ReworkRunCounts, filter: ProposalFilter): number {
  return filter === 'all' ? totalProposals(counts) : counts[filter]
}

/** The proposal list's filter: one status, or every status. Undone proposals show under All only. */
export type ProposalFilter = Exclude<ReworkProposalStatus, 'undone'> | 'all'

const BULK_PROGRESS_VERB: Record<ReworkBulkAction, string> = { apply: 'Applying', reject: 'Rejecting', reopen: 'Reopening' }
const BULK_DONE_VERB: Record<ReworkBulkAction, string> = { apply: 'Applied', reject: 'Rejected', reopen: 'Reopened' }

/** Progress of a bulk action while it runs: `Applying 12 of 38 · 1 failed`. */
export function bulkRunningText(bulk: ReworkBulk): string {
  const verb = BULK_PROGRESS_VERB[bulk.action]
  const failed = bulk.failed > 0 ? ` · ${bulk.failed.toLocaleString('en-GB')} failed` : ''
  return `${verb} ${bulk.done.toLocaleString('en-GB')} of ${bulk.total.toLocaleString('en-GB')}${failed}`
}

/**
 * Outcome of a finished bulk action: `Applied 36, skipped 2.`, plus `1 approved pin returned to pending.` when an apply
 * demoted pins; a cancelled or failed one says where it stopped.
 */
export function bulkSummaryText(bulk: ReworkBulk): string {
  const done = BULK_DONE_VERB[bulk.action]
  const succeeded = bulk.done - bulk.failed
  const outcome = `${done} ${succeeded.toLocaleString('en-GB')}${bulk.failed > 0 ? `, skipped ${bulk.failed.toLocaleString('en-GB')}` : ''}.`
  const pins = bulk.pins_demoted > 0 ? ` ${bulk.pins_demoted.toLocaleString('en-GB')} approved ${bulk.pins_demoted === 1 ? 'pin' : 'pins'} returned to pending.` : ''
  const position = `${bulk.done.toLocaleString('en-GB')} of ${bulk.total.toLocaleString('en-GB')}`
  if (bulk.state === 'cancelled') return `Cancelled after ${position}. ${outcome}${pins}`
  if (bulk.state === 'failed') return `Stopped after ${position}. ${outcome}${pins}`
  return `${outcome}${pins}`
}

/** Approximate age of a run: `just now`, `12 min ago`, `3 h ago`, `2 d ago`. */
export function formatAge(createdAt: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(createdAt)) / 60_000)
  if (!Number.isFinite(minutes) || minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours} h ago`
  return `${Math.floor(hours / 24)} d ago`
}

/** `"5 MERGE and 2 DROP"`: counts per action in the order they first appear, joined as an English list. */
export function actionCountsText(proposals: Pick<ReworkProposal, 'action'>[]): string {
  const counts = new Map<ReworkAction, number>()
  for (const proposal of proposals) counts.set(proposal.action, (counts.get(proposal.action) ?? 0) + 1)
  const parts = Array.from(counts, ([action, count]) => `${count.toLocaleString('en-GB')} ${action}`)
  if (parts.length <= 1) return parts.join('')
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
}
