import { useState } from 'react'
import { adminApi } from '../lib/api/admin.ts'
import type { ScopeKind } from '../lib/api/types.ts'
import { Panel } from './panel.tsx'
import { scopeLabel } from '../lib/format.ts'

type AddMemoryPanelProps = {
  scope: ScopeKind
  scopeId: string
  onAddSuccess?: () => void
}

export function AddMemoryPanel({ scope, scopeId, onAddSuccess }: AddMemoryPanelProps) {
  const [content, setContent] = useState('')
  const [memoryType, setMemoryType] = useState('stable-fact')
  const [projectId, setProjectId] = useState('')
  const [status, setStatus] = useState<'idle' | 'loading' | 'success' | 'error'>('idle')

  const canAdd = scopeId.length > 0 && content.trim().length > 0 && status !== 'loading'

  const handleAdd = async () => {
    if (!canAdd) return

    setStatus('loading')

    try {
      await adminApi.createMemory({
        scope,
        scope_id: scopeId,
        messages: [{ role: 'user', content: content.trim() }],
        metadata: { type: memoryType, project_id: projectId || undefined },
      })

      setContent('')
      setStatus('success')
      onAddSuccess?.()
    } catch {
      setStatus('error')
    }
  }

  return (
    <Panel title={scopeId ? `Add memory as ${scopeLabel(scope, scopeId)}` : 'Add memory'}>
      <div className="form-grid">
        <label className="form-label" htmlFor="add-content">
          Text
        </label>
        <div className="form-field">
          <textarea
            id="add-content"
            className="control-textarea"
            value={content}
            onChange={(e) => {
              setContent(e.target.value)
              if (status === 'success' || status === 'error') setStatus('idle')
            }}
            placeholder="e.g. Prefers concise answers; uses TanStack Router."
          />
        </div>

        <label className="form-label" htmlFor="add-project">
          Project
        </label>
        <div className="form-field">
          <input
            id="add-project"
            type="text"
            className="control-input mono"
            value={projectId}
            onChange={(e) => {
              setProjectId(e.target.value)
              if (status === 'success' || status === 'error') setStatus('idle')
            }}
            placeholder="e.g. my-project"
          />
        </div>

        <label className="form-label" htmlFor="add-type">
          Type
        </label>
        <div className="form-field">
          <select id="add-type" className="control-select" value={memoryType} onChange={(e) => setMemoryType(e.target.value)}>
            <option value="decision">decision</option>
            <option value="stable-fact">stable-fact</option>
            <option value="procedure">procedure</option>
            <option value="problem-fix">problem-fix</option>
          </select>
        </div>
      </div>

      <div className="form-actions">
        <button type="button" className="button" disabled={!canAdd} onClick={handleAdd}>
          {status === 'loading' ? 'Adding…' : 'Add memory'}
        </button>
        {status === 'success' && <span className="status-text">Memory created successfully.</span>}
        {status === 'error' && (
          <span className="form-error" role="alert">
            Failed to create memory.
          </span>
        )}
      </div>
      {status === 'idle' && scopeId.length === 0 && <p className="helper-text">Set an impersonation user above to add memories.</p>}
    </Panel>
  )
}
