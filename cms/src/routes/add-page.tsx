import { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { AddMemoryPanel } from '../components/add-memory-panel.tsx'
import { ImpersonationPanel } from '../components/impersonation-panel.tsx'
import { useScopeContext } from '../lib/scope-state.ts'
import type { ScopeKind } from '../lib/api/types.ts'

/**
 * Sets the scope that new memories are written to, then adds one. Its scope is separate from the Library's.
 * `?user=<id>` (from the rail's Who am I help link) prefills the User field and applies it as the scope.
 */
export function AddPage() {
  const { impersonation, setImpersonation, totalMemoryCount } = useScopeContext()
  const [searchParams] = useSearchParams()
  const prefillUser = searchParams.get('user')?.trim() ?? ''
  /** The git id of the project picked for `scopeId`; it applies only while that scope is still the impersonation. */
  const [pickedProject, setPickedProject] = useState<{ scopeId: string; projectId?: string } | null>(null)

  useEffect(() => {
    if (prefillUser !== '') {
      setImpersonation({ scope: 'user', scopeId: prefillUser })
    }
  }, [prefillUser, setImpersonation])

  const handleImpersonate = (newScope: ScopeKind, newScopeId: string, projectId?: string) => {
    setImpersonation({ scope: newScope, scopeId: newScopeId })
    setPickedProject({ scopeId: newScopeId, projectId })
  }

  const projectGitId = pickedProject?.scopeId === impersonation.scopeId ? pickedProject.projectId : undefined

  return (
    <div className="page-stack">
      <header className="page-header">
        <h1 className="page-title">Add</h1>
        <p className="page-copy">Write a memory for one scope. Set who it is for first.</p>
      </header>
      <ImpersonationPanel
        key={prefillUser}
        onImpersonate={handleImpersonate}
        totalMemoryCount={totalMemoryCount}
        initialUser={prefillUser}
      />
      <AddMemoryPanel scope={impersonation.scope} scopeId={impersonation.scopeId} projectId={projectGitId} />
    </div>
  )
}
