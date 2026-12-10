import { createContext, useContext } from 'react'
import type { PinnedFilter, ScopeKind, ScopeSelection } from './api/types.ts'

export type ScopeContextValue = {
  /** Library list scope, set by the Library's filters. */
  scope: ScopeKind
  setScope: (s: ScopeKind) => void
  scopeId: string
  setScopeId: (id: string) => void
  /** Add page impersonation. Kept apart from the Library scope so one never filters the other. */
  impersonation: ScopeSelection
  setImpersonation: (selection: ScopeSelection) => void
  typeFilter: string
  setTypeFilter: (t: string) => void
  projectFilter: string
  setProjectFilter: (p: string) => void
  pinnedFilter: PinnedFilter | undefined
  setPinnedFilter: (p: PinnedFilter | undefined) => void
  refreshKey: number
  triggerRefresh: () => void
  totalMemoryCount: number | undefined
  setTotalMemoryCount: (c: number | undefined) => void
}

export const ScopeContext = createContext<ScopeContextValue | null>(null)

export function useScopeContext(): ScopeContextValue {
  const ctx = useContext(ScopeContext)
  if (!ctx) throw new Error('useScopeContext must be used within ScopeProvider')
  return ctx
}
