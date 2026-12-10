import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { adminApi } from '../lib/api/admin.ts'
import { copyText } from '../lib/clipboard.ts'
import { deriveUserId, globalIdFor } from '../lib/who-am-i.ts'

type WhoAmIState =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'empty' }
  | { status: 'ready'; userId: string }

const SETTINGS_TOOLTIP = 'This is hippocampus.userId from ~/.pi/agent/settings.json'

export function WhoAmI() {
  const [state, setState] = useState<WhoAmIState>({ status: 'loading' })
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    let active = true

    void adminApi
      .listScopes()
      .then((scopes) => {
        if (!active) return
        const userId = deriveUserId(scopes.users)
        setState(userId === null ? { status: 'empty' } : { status: 'ready', userId })
      })
      .catch(() => {
        if (active) setState({ status: 'error' })
      })

    return () => {
      active = false
    }
  }, [])

  const userId = state.status === 'ready' ? state.userId : null
  const globalId = userId === null ? null : globalIdFor(userId)

  const handleCopy = async (text: string) => {
    const ok = await copyText(text)
    setCopied(ok)
  }

  const placeholder = state.status === 'loading' ? 'Loading…' : 'unknown'

  return (
    <section className="who-am-i" aria-label="Who am I">
      <h2 className="who-am-i-title" title={SETTINGS_TOOLTIP}>
        Who am I
      </h2>

      {state.status === 'empty' ? (
        <p className="who-am-i-empty">No user id in stored memories yet.</p>
      ) : (
        <dl className="who-am-i-list">
          <div className="who-am-i-row">
            <dt>User</dt>
            <dd className="mono who-am-i-value">{userId ?? placeholder}</dd>
            <button
              type="button"
              className="button-ghost who-am-i-copy"
              aria-label="Copy user id"
              disabled={userId === null}
              onClick={() => userId !== null && void handleCopy(userId)}
            >
              Copy
            </button>
          </div>
          <div className="who-am-i-row">
            <dt>Global</dt>
            <dd className="mono who-am-i-value">{globalId ?? placeholder}</dd>
            <button
              type="button"
              className="button-ghost who-am-i-copy"
              aria-label="Copy global id"
              disabled={globalId === null}
              onClick={() => globalId !== null && void handleCopy(globalId)}
            >
              Copy
            </button>
          </div>
        </dl>
      )}

      <p className="who-am-i-help">
        Use the Global id in{' '}
        <Link to={globalId === null ? '/add' : `/add?user=${encodeURIComponent(globalId)}`}>Add</Link> to write a
        global memory, then Pin it.
      </p>

      <span className="who-am-i-status" role="status" aria-live="polite">
        {copied ? 'Copied' : ''}
      </span>
    </section>
  )
}
