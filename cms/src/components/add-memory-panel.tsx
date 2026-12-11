import { useState } from 'react'
import { adminApi } from '../lib/api/admin.ts'
import type { ScopeKind } from '../lib/api/types.ts'
import { Panel } from './panel.tsx'
import { scopeLabel } from '../lib/format.ts'
import { useMemorySaveToast } from '../lib/memory-save-toast.ts'

type AddMemoryPanelProps = {
  scope: ScopeKind
  scopeId: string
  /** Git id of the chosen project, written as `metadata.project_id`; omitted when the picker does not know it. */
  projectId?: string
  onAddSuccess?: () => void
}

export function AddMemoryPanel({ scope, scopeId, projectId, onAddSuccess }: AddMemoryPanelProps) {
  const showSaveToast = useMemorySaveToast()
  const [content, setContent] = useState('')
  const [memoryType, setMemoryType] = useState('stable-fact')
  const [status, setStatus] = useState<'idle' | 'loading' | 'error'>('idle')

  const canAdd = scopeId.length > 0 && content.trim().length > 0 && status !== 'loading'

  const handleAdd = async () => {
    if (!canAdd) return

    setStatus('loading')

    try {
      const created = await adminApi.createMemory({
        scope,
        scope_id: scopeId,
        messages: [{ role: 'user', content: content.trim() }],
        metadata: { type: memoryType, project_id: projectId },
      })

      setContent('')
      setStatus('idle')
      showSaveToast(created.memory_id)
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
              if (status === 'error') setStatus('idle')
            }}
            placeholder="e.g. Prefers concise answers; uses TanStack Router."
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
