import { useState } from 'react'
import { adminApi } from '../lib/api/admin.ts'
import type { ScopeKind } from '../lib/api/types.ts'
import { Panel } from './panel.tsx'

type CopyActionShellProps = {
  sourceLabel: string
  sourceMemoryId: string
  onCopy: () => void
}

export function CopyActionShell({ sourceLabel, sourceMemoryId, onCopy }: CopyActionShellProps) {
  const [targetScope, setTargetScope] = useState<ScopeKind>('user')
  const [targetScopeId, setTargetScopeId] = useState('')
  const [status, setStatus] = useState<'idle' | 'loading' | 'success' | 'error'>('idle')

  const canCopy = targetScopeId.trim().length > 0 && status !== 'loading'

  const handleCopy = async () => {
    if (!canCopy) return

    setStatus('loading')

    try {
      await adminApi.copyMemory(sourceMemoryId, {
        target_scope: targetScope,
        target_scope_id: targetScopeId.trim(),
      })

      await adminApi.recordVisit(sourceMemoryId, { reason: 'copy_source' }).catch(() => {
        // silent — visit recording is best-effort
      })

      setStatus('success')
      onCopy()
    } catch {
      setStatus('error')
    }
  }

  return (
    <Panel title="Copy to user">
      <div className="form-grid">
        <label className="form-label" htmlFor="copy-source">
          Source
        </label>
        <div className="form-field">
          <input id="copy-source" className="control-input mono" value={sourceLabel} readOnly />
        </div>
        <label className="form-label" htmlFor="copy-scope">
          Target scope
        </label>
        <div className="form-field">
          <select
            id="copy-scope"
            className="control-select"
            value={targetScope}
            onChange={(e) => {
              setTargetScope(e.target.value as ScopeKind)
              if (status === 'success' || status === 'error') setStatus('idle')
            }}
          >
            <option value="user">user</option>
            <option value="agent">agent</option>
            <option value="run">run</option>
          </select>
        </div>
        <label className="form-label" htmlFor="copy-scope-id">
          Target scope id
        </label>
        <div className="form-field">
          <input
            id="copy-scope-id"
            className="control-input mono"
            value={targetScopeId}
            onChange={(e) => {
              setTargetScopeId(e.target.value)
              if (status === 'success' || status === 'error') setStatus('idle')
            }}
            placeholder="e.g. bob"
          />
        </div>
      </div>

      <div className="form-actions">
        <button type="button" className="button" disabled={!canCopy} onClick={handleCopy}>
          {status === 'loading' ? 'Copying…' : 'Copy memory'}
        </button>
        {status === 'success' && <span className="status-text">Memory copied successfully.</span>}
        {status === 'error' && <span className="form-error" role="alert">Failed to copy memory.</span>}
      </div>
      {status === 'idle' && (
        <p className="helper-text">
          Writes from this shell add <span className="mono">impersonated_by=admin</span> and copy provenance via the admin API.
        </p>
      )}
    </Panel>
  )
}
