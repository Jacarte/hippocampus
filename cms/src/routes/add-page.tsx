import { AddMemoryPanel } from '../components/add-memory-panel.tsx'
import { ImpersonationPanel } from '../components/impersonation-panel.tsx'
import { useScopeContext } from '../lib/scope-state.ts'
import type { ScopeKind } from '../lib/api/types.ts'

/** Sets the scope that new memories are written to, then adds one. Its scope is separate from the Library's. */
export function AddPage() {
  const { impersonation, setImpersonation, totalMemoryCount } = useScopeContext()

  const handleImpersonate = (newScope: ScopeKind, newScopeId: string) => {
    setImpersonation({ scope: newScope, scopeId: newScopeId })
  }

  return (
    <div className="page-stack">
      <header className="page-header">
        <h1 className="page-title">Add</h1>
        <p className="page-copy">Write a memory for one scope. Set who it is for first.</p>
      </header>
      <ImpersonationPanel onImpersonate={handleImpersonate} totalMemoryCount={totalMemoryCount} />
      <AddMemoryPanel scope={impersonation.scope} scopeId={impersonation.scopeId} />
    </div>
  )
}
