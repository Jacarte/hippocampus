import { useState } from 'react'
import { ContradictionList } from '../components/contradiction-list.tsx'
import { ProjectFilter } from '../components/project-filter.tsx'
import { CONTRADICTIONS_EXPLANATION } from '../lib/contradictions.ts'

/**
 * Memories in one project that look like they disagree. Mem0 never resolves conflicts itself, so the admin decides;
 * a pair can start a Rework run for its two memories.
 */
export function ContradictionsPage() {
  const [project, setProject] = useState('')

  return (
    <div className="page-stack">
      <header className="page-header">
        <h1 className="page-title">Contradictions</h1>
        <p className="page-copy">
          Possible conflicts between similar memories.{' '}
          <span className="info-mark" role="img" aria-label="About this queue" title={CONTRADICTIONS_EXPLANATION}>
            ⓘ
          </span>
        </p>
      </header>

      <section className="filter-bar" aria-label="Contradiction filters">
        <ProjectFilter value={project} onChange={setProject} />
      </section>

      {project === '' ? (
        <p className="empty-text">Choose a project to look for possible contradictions between its memories.</p>
      ) : (
        <ContradictionList key={project} project={project} />
      )}
    </div>
  )
}
