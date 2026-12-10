import { useEffect, useRef, useState } from 'react'
import { adminApi } from '../lib/api/admin.ts'
import type { PinnedFilter, ScopeKind } from '../lib/api/types.ts'
import { ProjectFilter } from './project-filter.tsx'

const MEMORY_TYPES = ['', 'stable-fact', 'decision', 'procedure', 'problem-fix'] as const

/** Option values for the Pinned select; empty string means no pin filter. */
const PINNED_OPTIONS: ReadonlyArray<{ value: PinnedFilter | ''; label: string }> = [
  { value: '', label: 'All' },
  { value: 'pending', label: 'pending' },
  { value: 'true', label: 'pinned' },
]

type FiltersPanelProps = {
  /** The Library scope in effect; its input shows this value so the active filter is visible. */
  scope?: ScopeKind
  scopeId?: string
  onScopeChange: (scope: ScopeKind, scopeId: string) => void
  query?: string
  onQueryChange: (query: string) => void
  onTypeChange: (type: string) => void
  onProjectChange: (project: string) => void
  onPinnedChange: (pinned: PinnedFilter | undefined) => void
  type?: string
  /** Selected project hash; empty string means all projects. */
  project?: string
  pinned?: PinnedFilter
}

const SCOPE_KEYS = ['user', 'agent', 'run'] as const

/** Scope inputs with only the active scope filled in; the other two are empty. */
function scopeInputValues(scope: ScopeKind, scopeId: string): Record<ScopeKind, string> {
  return { user: '', agent: '', run: '', [scope]: scopeId }
}

export function FiltersPanel({
  scope = 'user',
  scopeId = '',
  onScopeChange,
  query: propQuery,
  onQueryChange,
  onTypeChange,
  onProjectChange,
  onPinnedChange,
  type: propType,
  project: propProject,
  pinned,
}: FiltersPanelProps) {
  const [search, setSearch] = useState(propQuery ?? '')
  // Adopt a query that changed outside this input (the shell search) during render, not in an effect.
  const [syncedQuery, setSyncedQuery] = useState(propQuery ?? '')
  if ((propQuery ?? '') !== syncedQuery) {
    setSyncedQuery(propQuery ?? '')
    setSearch(propQuery ?? '')
  }
  // The same for the scope: the inputs show the scope the Library is filtered by, not a stale guess.
  const [syncedScope, setSyncedScope] = useState({ scope, scopeId })
  const [scopeFilters, setScopeFilters] = useState<Record<ScopeKind, string>>(() => scopeInputValues(scope, scopeId))
  if (syncedScope.scope !== scope || syncedScope.scopeId !== scopeId) {
    setSyncedScope({ scope, scopeId })
    setScopeFilters(scopeInputValues(scope, scopeId))
  }
  const [suggestions, setSuggestions] = useState<Record<string, string[]>>({
    user: [],
    agent: [],
    run: [],
  })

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

  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => () => { if (debounceRef.current) clearTimeout(debounceRef.current) }, [])

  const debouncedCallback = (fn: () => void) => {
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(fn, 300)
  }

  const handleSearchChange = (value: string) => {
    setSearch(value)
    debouncedCallback(() => onQueryChange(value))
  }

  const handlePinnedChange = (value: string) => {
    onPinnedChange(PINNED_OPTIONS.find((option) => option.value === value)?.value || undefined)
  }

  const handleScopeChange = (key: ScopeKind, value: string) => {
    setScopeFilters(scopeInputValues(key, value))
    debouncedCallback(() => onScopeChange(key, value))
  }

  const handleClear = () => {
    if (debounceRef.current) clearTimeout(debounceRef.current)
    setSearch('')
    setScopeFilters(scopeInputValues('user', ''))
    onQueryChange('')
    onTypeChange('')
    onPinnedChange(undefined)
    onScopeChange('user', '')
    onProjectChange('')
  }

  return (
    <section className="filter-bar" aria-label="Filters">
      <label className="filter-field filter-field--search">
        <span className="field-label">Search</span>
        <input
          type="text"
          className="control-input"
          placeholder="Search memories…"
          value={search}
          onChange={(e) => handleSearchChange(e.target.value)}
        />
      </label>
      <label className="filter-field">
        <span className="field-label">Type</span>
        <select className="control-select" value={propType ?? ''} onChange={(e) => onTypeChange(e.target.value)}>
          {MEMORY_TYPES.map((t) => (
            <option key={t} value={t}>
              {t || 'All'}
            </option>
          ))}
        </select>
      </label>
      <label className="filter-field">
        <span className="field-label">Pinned</span>
        <select className="control-select" value={pinned ?? ''} onChange={(e) => handlePinnedChange(e.target.value)}>
          {PINNED_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
      {SCOPE_KEYS.map((key) => (
        <label key={key} className="filter-field">
          <span className="field-label">{key.charAt(0).toUpperCase() + key.slice(1)}</span>
          <input
            type="text"
            className="control-input"
            placeholder="e.g. alice"
            value={scopeFilters[key]}
            onChange={(e) => handleScopeChange(key, e.target.value)}
            list={`filter-suggestions-${key}`}
          />
          <datalist id={`filter-suggestions-${key}`}>
            {suggestions[key].map((item) => (
              <option key={item} value={item} />
            ))}
          </datalist>
        </label>
      ))}
      <ProjectFilter value={propProject ?? ''} onChange={onProjectChange} />
      <button type="button" className="button-text filter-clear" onClick={handleClear}>
        Clear filters
      </button>
    </section>
  )
}
