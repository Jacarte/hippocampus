import { useState } from 'react'
import { copyText } from '../lib/clipboard.ts'
import { shortMemoryId } from '../lib/format.ts'

type SessionTagProps = {
  runId: string
  /** Filters the Library by this session; omit to show the id without a click action. */
  onFilter?: (runId: string) => void
}

/** The pi session a memory was written in, as a short id. Clicking filters by it when a handler is given. */
export function SessionTag({ runId, onFilter }: SessionTagProps) {
  return (
    <button
      type="button"
      className="scope-tag session-tag mono"
      title={`Session ${runId}${onFilter ? ' (click to filter by this session)' : ''}`}
      disabled={!onFilter}
      onClick={() => onFilter?.(runId)}
    >
      session {shortMemoryId(runId)}
    </button>
  )
}

type SessionCopyProps = {
  runId: string | null | undefined
}

/** Detail-page session value: the short id, copied in full on click. Shows `none` when the memory has no session. */
export function SessionCopy({ runId }: SessionCopyProps) {
  const [copied, setCopied] = useState(false)
  if (!runId) return <span>none</span>
  return (
    <span className="session-copy">
      <button
        type="button"
        className="button-text mono"
        title={`${runId} (click to copy)`}
        onClick={async () => {
          setCopied(await copyText(runId))
        }}
      >
        {shortMemoryId(runId)}
      </button>
      {copied && <span className="status-text"> copied</span>}
    </span>
  )
}
