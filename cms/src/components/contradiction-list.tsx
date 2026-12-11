import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { AdminTokenPrompt, AdminTokenStatus } from './admin-token-prompt.tsx'
import { adminApi } from '../lib/api/admin.ts'
import { describeAdminError } from '../lib/admin-action.ts'
import { useAdminToken } from '../lib/admin-token.ts'
import { HEURISTIC_LABEL, pairPinText, reworkRunForPair, similarityText } from '../lib/contradictions.ts'
import type { ContradictionMemory, ContradictionPage, ContradictionPair } from '../lib/api/types.ts'
import { formatRelativeAge, shortMemoryId } from '../lib/format.ts'
import { isAdminTokenRejected } from '../lib/pin.ts'

type ListState = {
  projectHash: string
  response?: ContradictionPage
  error?: string
}

type ContradictionListProps = {
  /** Project hash to scan; the page mounts this with a key of the hash, so a new project starts fresh. */
  project: string
}

function messageFor(err: unknown): string {
  return err instanceof Error && err.message !== '' ? err.message : 'Request failed'
}

/**
 * The possible-contradiction pairs of one project, most suspicious first. Each pair shows both texts side by side.
 * "Review in Rework" starts a Rework run over only those two memories and opens its page; the model runs only then.
 */
export function ContradictionList({ project }: ContradictionListProps) {
  const adminToken = useAdminToken()
  const navigate = useNavigate()
  const [listState, setListState] = useState<ListState | null>(null)
  const [reworkError, setReworkError] = useState<string | null>(null)
  const [reworkBusy, setReworkBusy] = useState(false)
  const [now] = useState(() => Date.now())

  useEffect(() => {
    let cancelled = false

    adminApi
      .listContradictions(project)
      .then((response) => {
        if (!cancelled) setListState({ projectHash: project, response })
      })
      .catch((err: unknown) => {
        if (!cancelled) setListState({ projectHash: project, error: messageFor(err) })
      })

    return () => {
      cancelled = true
    }
  }, [project])

  const loading = listState === null || listState.projectHash !== project
  const response = loading ? undefined : listState.response
  const loadError = loading ? undefined : listState.error

  /** Starts a two-memory Rework run once a token is stored (the prompt opens first when none is). */
  const startPairRework = (pair: ContradictionPair) => {
    const run = async () => {
      setReworkError(null)
      setReworkBusy(true)
      try {
        const started = await adminApi.startReworkRun(reworkRunForPair(pair))
        navigate(`/rework/${encodeURIComponent(started.run_id)}`)
      } catch (err) {
        setReworkError(describeAdminError(err, 'Could not start the rework. Try again.'))
        if (isAdminTokenRejected(err)) adminToken.rejectToken()
      } finally {
        setReworkBusy(false)
      }
    }
    if (!adminToken.ensureToken(() => void run())) return
    void run()
  }

  if (loading) return <p className="status-text">Looking for possible contradictions…</p>

  if (loadError) {
    return (
      <div className="queue-error" role="alert">
        <p>Could not load possible contradictions: {loadError}</p>
      </div>
    )
  }

  if (!response) return null

  return (
    <section className="contradiction-list" aria-label="Possible contradictions">
      <AdminTokenPrompt open={adminToken.promptOpen} onSave={adminToken.saveToken} onCancel={adminToken.dismissPrompt} />
      {adminToken.hasToken && <AdminTokenStatus onClear={adminToken.clearToken} />}

      <p className="status-text">
        {response.pair_total.toLocaleString('en-GB')} possible {response.pair_total === 1 ? 'pair' : 'pairs'} at similarity{' '}
        {similarityText(response.min_similarity)} or more, {response.flagged_total.toLocaleString('en-GB')} flagged. Scanned{' '}
        {response.scanned.toLocaleString('en-GB')} memories in {response.project.name}.
        {response.truncated ? ' Only the newest memories were scanned; older ones are not checked.' : ''}
      </p>
      {reworkError && (
        <p className="form-error" role="alert">
          {reworkError}
        </p>
      )}

      {response.items.length === 0 && (
        <p className="empty-text">
          No possible contradictions in this project. Pairs appear here when two memories are very similar but their wording differs.
        </p>
      )}

      <ul className="contradiction-pairs">
        {response.items.map((pair) => {
          const key = `${pair.left.memory_id}:${pair.right.memory_id}`
          return (
            <li key={key} className="contradiction-pair" data-flagged={pair.heuristic !== null}>
              <div className="contradiction-pair-head">
                <span className="scope-tag">{similarityText(pair.similarity)} similar</span>
                {pair.heuristic && <span className="scope-tag">{HEURISTIC_LABEL[pair.heuristic]}</span>}
                {pairPinText(pair.pinned) && <span className="scope-tag">{pairPinText(pair.pinned)}</span>}
                <button
                  type="button"
                  className="button-ghost is-compact"
                  disabled={reworkBusy}
                  onClick={() => startPairRework(pair)}
                >
                  Review in Rework
                </button>
              </div>
              <div className="contradiction-sides">
                <ContradictionSide label="Older" memory={pair.left} now={now} />
                <ContradictionSide label="Newer" memory={pair.right} now={now} />
              </div>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

type ContradictionSideProps = {
  label: string
  memory: ContradictionMemory
  now: number
}

function ContradictionSide({ label, memory, now }: ContradictionSideProps) {
  return (
    <article className="contradiction-side">
      <header className="contradiction-side-head">
        <span className="mono">{shortMemoryId(memory.memory_id)}</span>
        <span className="rework-meta">
          {label}
          {memory.created_at ? `, ${formatRelativeAge(memory.created_at, now)}` : ''}
        </span>
        {memory.pinned === true && <span className="scope-tag">Pinned</span>}
        {memory.pinned === 'pending' && <span className="scope-tag">Pin pending</span>}
      </header>
      <p className="contradiction-text">{memory.content}</p>
    </article>
  )
}
