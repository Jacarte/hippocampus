import { ReworkRunsList } from '../components/rework-runs-list.tsx'

/** Every rework run as a compact row; a row opens the run's page at `/rework/:runId`. */
export function ReworkPage() {
  return (
    <div className="page-stack">
      <header className="page-header">
        <h1 className="page-title">Rework</h1>
        <p className="page-copy">The model proposes a change for each group of memories. Nothing changes until you apply it.</p>
      </header>

      <ReworkRunsList />
    </div>
  )
}
