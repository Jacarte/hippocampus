import { useEffect, useState } from 'react'
import type { ProjectSummary, ScopeKind } from '../lib/api/types.ts'
import { adminApi } from '../lib/api/admin.ts'
import { GLOBAL_PICK, ProjectPicker } from './project-picker.tsx'

type ImpersonationPanelProps = {
  /** `projectId` is the project's git id when the picker knows it; the Add page writes it as `metadata.project_id`. */
  onImpersonate: (scope: ScopeKind, scopeId: string, projectId?: string) => void
  totalMemoryCount?: number
  /** Starts the User field with this id, for example when Add is opened from the rail's Who am I block. */
  initialUser?: string
}

const TEXT_FIELDS = [
  { label: 'User', key: 'user' },
  { label: 'Agent', key: 'agent' },
  { label: 'Run', key: 'run' },
] as const

type TextFieldKey = (typeof TEXT_FIELDS)[number]['key']

export function ImpersonationPanel({ onImpersonate, totalMemoryCount, initialUser = '' }: ImpersonationPanelProps) {
  const [fields, setFields] = useState<Record<TextFieldKey, string>>({
    user: initialUser,
    agent: '',
    run: '',
  })
  const [suggestions, setSuggestions] = useState<Record<TextFieldKey, string[]>>({
    user: [],
    agent: [],
    run: [],
  })
  const [projectChoice, setProjectChoice] = useState('')
  const [projectGitId, setProjectGitId] = useState<string | undefined>(undefined)
  const [projectError, setProjectError] = useState<string | null>(null)

  useEffect(() => {
    adminApi.listScopes().then((scopes) => {
      setSuggestions({
        user: scopes.users,
        agent: scopes.agents,
        run: scopes.runs,
      })
    }).catch(() => {
      // Scopes endpoint may fail; silently keep empty suggestions
    })
  }, [])

  const handleChange = (key: TextFieldKey, value: string) => {
    setFields((prev) => ({ ...prev, [key]: value }))
  }

  const handleProjectChange = (value: string, project: ProjectSummary | null) => {
    setProjectChoice(value)
    setProjectGitId(project?.project_id ?? undefined)
    setProjectError(null)
  }

  const handleSet = () => {
    const user = fields.user.trim()
    if (projectChoice !== '') {
      if (user === '') {
        setProjectError('Set a User first: a project belongs to one user.')
        return
      }
      if (projectChoice === GLOBAL_PICK) {
        onImpersonate('user', `${user}:global`)
        return
      }
      onImpersonate('user', `${user}:project:${projectChoice}`, projectGitId)
      return
    }
    const firstKeyWithValue = TEXT_FIELDS.find((field) => fields[field.key].trim())
    if (firstKeyWithValue) {
      onImpersonate(firstKeyWithValue.key, fields[firstKeyWithValue.key].trim())
      return
    }
    onImpersonate('user', user)
  }

  const textField = (field: (typeof TEXT_FIELDS)[number]) => (
    <label key={field.key} className="field-stack field-row-item">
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
  )

  return (
    <section className="panel" aria-label="Impersonation controls">
      <div className="panel-header">
        <h2 className="panel-title">Impersonate</h2>
        {totalMemoryCount !== undefined && <span className="count-badge">{totalMemoryCount.toLocaleString('en-GB')} memories</span>}
      </div>
      <p className="panel-copy">Choose who new memories are written for. A project or Global applies to the User.</p>
      <div className="field-row">
        {textField(TEXT_FIELDS[0])}
        {textField(TEXT_FIELDS[1])}
        <div className="field-row-item">
          <ProjectPicker label="Project" value={projectChoice} onChange={handleProjectChange} includeGlobal />
        </div>
        {textField(TEXT_FIELDS[2])}
        <button type="button" className="button field-row-action" onClick={handleSet}>
          Set impersonation
        </button>
      </div>
      {projectError && (
        <p className="form-error" role="alert">
          {projectError}
        </p>
      )}
    </section>
  )
}
