import { useState, type ReactNode } from 'react'
import type { PinnedFilter, ScopeKind, ScopeSelection } from './api/types.ts'
import { ScopeContext } from './scope-state.ts'

export function ScopeProvider({ children }: { children: ReactNode }) {
  const [scope, setScope] = useState<ScopeKind>('user')
  const [scopeId, setScopeId] = useState('')
  const [impersonation, setImpersonation] = useState<ScopeSelection>({ scope: 'user', scopeId: '' })
  const [typeFilter, setTypeFilter] = useState('')
  const [projectFilter, setProjectFilter] = useState('')
  const [pinnedFilter, setPinnedFilter] = useState<PinnedFilter | undefined>()
  const [refreshKey, setRefreshKey] = useState(0)
  const [totalMemoryCount, setTotalMemoryCount] = useState<number>()

  const triggerRefresh = () => setRefreshKey((k) => k + 1)

  return (
    <ScopeContext.Provider
      value={{
        scope,
        setScope,
        scopeId,
        setScopeId,
        impersonation,
        setImpersonation,
        typeFilter,
        setTypeFilter,
        projectFilter,
        setProjectFilter,
        pinnedFilter,
        setPinnedFilter,
        refreshKey,
        triggerRefresh,
        totalMemoryCount,
        setTotalMemoryCount,
      }}
    >
      {children}
    </ScopeContext.Provider>
  )
}
