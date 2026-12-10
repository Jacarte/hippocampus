import { WORKLIST_QUEUES, WORKLIST_QUEUE_ORDER, type WorklistQueue } from '../lib/worklist.ts'
import type { WorklistSummary } from '../lib/api/types.ts'

type WorklistQueueSummaryProps = {
  summary: WorklistSummary | undefined
  error: string | undefined
  activeQueue: WorklistQueue
  onSelect: (queue: WorklistQueue) => void
}

/** Queue counts as a row of buttons; the active queue is the one whose memories are listed below. */
export function WorklistQueueSummary({ summary, error, activeQueue, onSelect }: WorklistQueueSummaryProps) {
  return (
    <section className="queue-summary" aria-label="Queue summary">
      <div className="queue-tabs" role="group" aria-label="Queues">
        {WORKLIST_QUEUE_ORDER.map((queue) => {
          const definition = WORKLIST_QUEUES[queue]
          const active = queue === activeQueue
          const count = summary ? summary[definition.summaryKey].toLocaleString('en-GB') : '…'
          return (
            <button
              key={queue}
              type="button"
              className={`queue-tab${active ? ' is-active' : ''}`}
              aria-pressed={active}
              onClick={() => onSelect(queue)}
            >
              <span className="queue-tab-label">{definition.label}</span>
              <span className="queue-tab-count">{count}</span>
            </button>
          )
        })}
      </div>
      {error && (
        <p className="status-text is-error" role="status">
          Counts unavailable: {error}
        </p>
      )}
    </section>
  )
}
