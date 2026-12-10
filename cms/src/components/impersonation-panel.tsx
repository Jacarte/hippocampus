import { useEffect, useState } from 'react'
import type { ScopeKind } from '../lib/api/types.ts'
import { adminApi } from '../lib/api/admin.ts'

type ImpersonationPanelProps = {
  onImpersonate: (scope: ScopeKind, scopeId: string) => void
  totalMemoryCount?: number
}

const IMPERSONATION_FIELDS = [
  { label: 'User', key: 'user' as const },
  { label: 'Agent', key: 'agent' as const },
  { label: 'Project', key: 'project' as const },
  { label: 'Run', key: 'run' as const },
] as const

export function ImpersonationPanel({ onImpersonate, totalMemoryCount }: ImpersonationPanelProps) {
  const [fields, setFields] = useState<Record<string, string>>({
    user: '',
    agent: '',
    project: '',
    run: '',
  })
  const [suggestions, setSuggestions] = useState<Record<string, string[]>>({
    user: [],
    agent: [],
    project: [],
    run: [],
  })

  useEffect(() => {
    adminApi.listScopes().then((scopes) => {
      setSuggestions({
        user: scopes.users,
        agent: scopes.agents,
        project: scopes.projects,
        run: scopes.runs,
      })
    }).catch(() => {
      // Scopes endpoint may fail; silently keep empty suggestions
    })
  }, [])

  const handleChange = (key: string, value: string) => {
    setFields((prev) => ({ ...prev, [key]: value }))
  }

  const handleSet = () => {
    const firstKeyWithValue = IMPERSONATION_FIELDS.find((f) => fields[f.key].trim())
    if (firstKeyWithValue) {
      onImpersonate(firstKeyWithValue.key as ScopeKind, fields[firstKeyWithValue.key].trim())
      return
    }
    onImpersonate('user', fields.user.trim())
  }

  return (
    <section className="panel" aria-label="Impersonation controls">
      <div className="panel-header">
        <h2 className="panel-title">Impersonate</h2>
        {totalMemoryCount !== undefined && <span className="count-badge">{totalMemoryCount.toLocaleString('en-GB')} memories</span>}
      </div>
      <p className="panel-copy">Choose who new memories are written for. The first filled field sets the scope.</p>
      <div className="field-row">
        {IMPERSONATION_FIELDS.map((field) => (
          <label key={field.label} className="field-stack field-row-item">
            <span className="field-label">{field.label}</span>
            <input
              type="text"
              className="control-input"
              placeholder="e.g. alice"
              value={fields[field.key]}
              onChange={(e) => handleChange(field.key, e.target.value)}
              list={`impersonation-suggestions-${field.key}`}
            />
            <datalist id={`impersonation-suggestions-${field.key}`}>
              {suggestions[field.key].map((item) => (
                <option key={item} value={item} />
              ))}
            </datalist>
          </label>
        ))}
        <button type="button" className="button field-row-action" onClick={handleSet}>
          Set impersonation
        </button>
      </div>
    </section>
  )
}
