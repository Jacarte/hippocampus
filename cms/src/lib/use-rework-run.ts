import { useCallback, useEffect, useState } from 'react'
import { adminApi } from './api/admin.ts'
import type { ReworkRun } from './api/types.ts'
import { RUN_POLL_MS, isRunLive } from './rework.ts'

type RunReadState = {
  run?: ReworkRun
  error?: string
}

/**
 * One rework run, read again every `RUN_POLL_MS` while it is live (queued, running, or a bulk action running),
 * then left alone. `refresh` reads it once more right away. Leaving the page clears the pending timer.
 */
export function useReworkRun(runId: string) {
  const [readState, setReadState] = useState<RunReadState>({})
  const [refreshKey, setRefreshKey] = useState(0)

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const read = () => {
      adminApi
        .getReworkRun(runId)
        .then((run) => {
          if (cancelled) return
          setReadState({ run })
          if (isRunLive(run)) timer = setTimeout(read, RUN_POLL_MS)
        })
        .catch((err: unknown) => {
          if (!cancelled) setReadState({ error: err instanceof Error && err.message !== '' ? err.message : 'Request failed' })
        })
    }

    read()

    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [runId, refreshKey])

  const refresh = useCallback(() => setRefreshKey((key) => key + 1), [])

  return { run: readState.run, error: readState.error, refresh }
}
