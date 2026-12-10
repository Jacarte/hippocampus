import { useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { FiltersPanel } from '../components/filters-panel.tsx'
import { MemoryListShell } from '../components/memory-list-shell.tsx'
import { useScopeContext } from '../lib/scope-state.ts'
import { adminApi } from '../lib/api/admin.ts'
import type { ScopeKind } from '../lib/api/types.ts'

/** Every memory, filtered. The search text lives in the `query` URL parameter so the shell search can set it. */
export function LibraryPage() {
  const {
    scope,
    setScope,
    scopeId,
    setScopeId,
    typeFilter,
    setTypeFilter,
    projectFilter,
    setProjectFilter,
    pinnedFilter,
    setPinnedFilter,
    refreshKey,
    triggerRefresh,
    setTotalMemoryCount,
  } = useScopeContext()
  const [searchParams, setSearchParams] = useSearchParams()
  const query = searchParams.get('query') ?? ''
  const [deletingEmpty, setDeletingEmpty] = useState(false)
  const [emptyDeleteMessage, setEmptyDeleteMessage] = useState('')

  const handleScopeChange = (newScope: ScopeKind, newScopeId: string) => {
    setScope(newScope)
    setScopeId(newScopeId)
  }

  const handleQueryChange = (value: string) => {
    setSearchParams(value === '' ? {} : { query: value }, { replace: true })
  }

  const handleDeleteEmpty = async () => {
    setDeletingEmpty(true)
    setEmptyDeleteMessage('')
    try {
      const result = await adminApi.deleteEmptyMemories()
      setEmptyDeleteMessage(result.message)
      triggerRefresh()
    } catch (err) {
      setEmptyDeleteMessage(err instanceof Error ? err.message : 'Failed to delete empty memories')
    }
    setDeletingEmpty(false)
  }

  return (
    <div className="page-stack">
      <header className="page-header">
        <h1 className="page-title">Library</h1>
        <p className="page-copy">Every memory, filtered by scope, type, pin state and text.</p>
      </header>
      <FiltersPanel
        scope={scope}
        scopeId={scopeId}
        query={query}
        onScopeChange={handleScopeChange}
        onQueryChange={handleQueryChange}
        onTypeChange={setTypeFilter}
        onProjectChange={setProjectFilter}
        onPinnedChange={setPinnedFilter}
        type={typeFilter}
        project={projectFilter}
        pinned={pinnedFilter}
      />
      <div className="page-actions">
        <button type="button" className="button-text is-danger" disabled={deletingEmpty} onClick={handleDeleteEmpty}>
          {deletingEmpty ? 'Deleting…' : 'Delete empty memories'}
        </button>
        {emptyDeleteMessage && <span className="status-text">{emptyDeleteMessage}</span>}
      </div>
      <MemoryListShell
        scope={scope}
        scopeId={scopeId}
        query={query}
        type={typeFilter}
        project={projectFilter}
        pinned={pinnedFilter}
        refreshKey={refreshKey}
        onTotalCount={setTotalMemoryCount}
        onDeleteSuccess={triggerRefresh}
      />
    </div>
  )
}
