import { useState } from 'react'
import { MergeHistory } from '../components/merge-history.tsx'
import { ProjectMergePanel } from '../components/project-merge-panel.tsx'
import { ProjectTable } from '../components/project-table.tsx'
import { useProjectList } from '../lib/project-list.ts'

/** Every project, with rename and rework; merging projects and the history of what was merged or undone. */
export function ProjectsPage() {
  const { projects, status, reload } = useProjectList()
  const [historyKey, setHistoryKey] = useState(0)

  const changed = () => {
    reload()
    setHistoryKey((key) => key + 1)
  }

  return (
    <div className="page-stack">
      <header className="page-header">
        <h1 className="page-title">Projects</h1>
        <p className="page-copy">
          Each project with its memory count. Merge folds one project into another; Rework tidies one project; Delete removes one project and
          can be undone from Merge history.
        </p>
      </header>

      <ProjectTable projects={projects} status={status} onRetry={reload} onChanged={reload} onDeleted={changed} />
      <ProjectMergePanel projects={projects} onMerged={changed} />
      <MergeHistory refreshKey={historyKey} onUndone={reload} />
    </div>
  )
}
