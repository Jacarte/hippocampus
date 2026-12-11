import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { FiltersPanel } from '../components/filters-panel.tsx'
import { MemoryListShell } from '../components/memory-list-shell.tsx'
import { useScopeContext } from '../lib/scope-state.ts'
import { adminApi } from '../lib/api/admin.ts'
import type { ScopeKind, VisitedFilter } from '../lib/api/types.ts'
import { projectHashFromParam } from '../lib/project.ts'
import { createdWindowFromSearch, type CreatedWindow } from '../lib/created-range.ts'
import { visitedFilterFromParam } from '../lib/visit.ts'
import { sessionFilterFromParam } from '../lib/session.ts'
import { EntityCoverageNote } from '../components/entity-coverage-note.tsx'

/**
 * Every memory, filtered. The search text lives in the `query` URL parameter so the shell search can set it;
 * the project lives in the `project` parameter (a project hash), so the Projects page can link to a filtered Library,
 * the created window lives in the `from` and `to` parameters (local calendar days), and the visit state lives in
 * the `visited` parameter (`visited` or `never`; absent means both), and the pi session lives in the `run` parameter.
 */
export function LibraryPage() {
  const {
    scope,
    setScope,
    scopeId,
    setScopeId,
    typeFilter,
    setTypeFilter,
    pinnedFilter,
    setPinnedFilter,
    refreshKey,
    triggerRefresh,
    setTotalMemoryCount,
  } = useScopeContext()
  const [searchParams, setSearchParams] = useSearchParams()
  const query = searchParams.get('query') ?? ''
  const projectFilter = projectHashFromParam(searchParams.get('project'))
  const visitedFilter = visitedFilterFromParam(searchParams.get('visited'))
  const runFilter = sessionFilterFromParam(searchParams.get('run'))
  const createdWindow = createdWindowFromSearch(searchParams)
  // Clear filters writes the query and the project in one event, and each write must build on the previous
  // one, not on the URL of this render. So the writes go through this ref, which follows the URL between renders.
  const urlParamsRef = useRef(searchParams)
  useEffect(() => {
    urlParamsRef.current = searchParams
  }, [searchParams])
  const [deletingEmpty, setDeletingEmpty] = useState(false)
  const [emptyDeleteMessage, setEmptyDeleteMessage] = useState('')

  const handleScopeChange = (newScope: ScopeKind, newScopeId: string) => {
    setScope(newScope)
    setScopeId(newScopeId)
  }

  const writeUrlParams = (updates: Record<string, string>) => {
    const next = new URLSearchParams(urlParamsRef.current)
    for (const [name, value] of Object.entries(updates)) {
      if (value === '') next.delete(name)
      else next.set(name, value)
    }
    urlParamsRef.current = next
    setSearchParams(next, { replace: true })
  }

  const writeUrlParam = (name: string, value: string) => writeUrlParams({ [name]: value })

  const handleQueryChange = (value: string) => writeUrlParam('query', value)

  const handleProjectChange = (hash: string) => writeUrlParam('project', hash)

  const handleVisitedChange = (visited: VisitedFilter | undefined) => writeUrlParam('visited', visited ?? '')

  const handleRunChange = (run: string) => writeUrlParam('run', run)

  const handleCreatedChange = (window: CreatedWindow) => writeUrlParams({ from: window.from, to: window.to })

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
        <EntityCoverageNote />
      </header>
      <FiltersPanel
        scope={scope}
        scopeId={scopeId}
        query={query}
        onScopeChange={handleScopeChange}
        onQueryChange={handleQueryChange}
        onTypeChange={setTypeFilter}
        onProjectChange={handleProjectChange}
        onPinnedChange={setPinnedFilter}
        onVisitedChange={handleVisitedChange}
        onRunChange={handleRunChange}
        run={runFilter}
        onCreatedChange={handleCreatedChange}
        type={typeFilter}
        project={projectFilter}
        pinned={pinnedFilter}
        visited={visitedFilter}
        createdFrom={createdWindow.from}
        createdTo={createdWindow.to}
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
        visited={visitedFilter}
        run={runFilter}
        onSessionFilter={handleRunChange}
        createdFrom={createdWindow.from}
        createdTo={createdWindow.to}
        refreshKey={refreshKey}
        onTotalCount={setTotalMemoryCount}
        onDeleteSuccess={triggerRefresh}
      />
    </div>
  )
}
