import { useCallback, useEffect, useState } from 'react'
import { adminApi } from './api/admin.ts'
import type { ProjectSummary } from './api/types.ts'

export type ProjectListStatus = 'loading' | 'ready' | 'error'

/**
 * The project list from `GET /admin/projects`, loaded on mount. `reload` fetches it again; a failed
 * load keeps the last list and sets `status` to `error`.
 */
export function useProjectList() {
  const [projects, setProjects] = useState<ProjectSummary[]>([])
  const [status, setStatus] = useState<ProjectListStatus>('loading')

  const reload = useCallback(() => {
    adminApi
      .listProjects()
      .then((list) => {
        setProjects(list)
        setStatus('ready')
      })
      .catch(() => {
        setStatus('error')
      })
  }, [])

  useEffect(() => {
    reload()
  }, [reload])

  return { projects, status, reload }
}
