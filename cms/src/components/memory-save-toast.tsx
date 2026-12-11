import { useEffect, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { MemorySaveToastContext } from '../lib/memory-save-toast.ts'

export function MemorySaveToastProvider({ children }: { children: ReactNode }) {
  const [notice, setNotice] = useState<{ memoryId: string } | null>(null)

  useEffect(() => {
    if (!notice) return
    const timeout = setTimeout(() => setNotice(null), 5000)
    return () => clearTimeout(timeout)
  }, [notice])

  return (
    <MemorySaveToastContext.Provider value={(memoryId) => setNotice({ memoryId })}>
      {children}
      <div role="status" aria-atomic="true">
        {notice && (
          <div className="memory-save-toast">
            <span>Memory saved.</span>
            <Link to={`/library/${notice.memoryId}`}>View memory</Link>
            <button type="button" className="button-ghost" onClick={() => setNotice(null)} aria-label="Dismiss notification">
              Dismiss
            </button>
          </div>
        )}
      </div>
    </MemorySaveToastContext.Provider>
  )
}
