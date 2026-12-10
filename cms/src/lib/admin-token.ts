import { useRef, useState } from 'react'

/** sessionStorage key: the token lives only for this browser tab session, never in localStorage or URLs. */
const ADMIN_TOKEN_STORAGE_KEY = 'hippocampus.adminToken'

export function getAdminToken(): string | null {
  return sessionStorage.getItem(ADMIN_TOKEN_STORAGE_KEY)
}

function setAdminToken(token: string): void {
  sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, token)
}

function clearAdminToken(): void {
  sessionStorage.removeItem(ADMIN_TOKEN_STORAGE_KEY)
}

/**
 * Admin token for the actions that need it. `ensureToken` opens the prompt when no token is stored and keeps the
 * interrupted action as `resume`: saving the token runs it, cancelling drops it. A rejected stored token
 * (`rejectToken`) is cleared and the prompt asks again without resuming anything.
 */
export function useAdminToken() {
  const [hasToken, setHasToken] = useState(() => getAdminToken() !== null)
  const [promptOpen, setPromptOpen] = useState(false)
  const resumeRef = useRef<(() => void) | null>(null)

  const saveToken = (token: string) => {
    const trimmed = token.trim()
    if (trimmed === '') return
    setAdminToken(trimmed)
    setHasToken(true)
    setPromptOpen(false)
    const resume = resumeRef.current
    resumeRef.current = null
    resume?.()
  }

  const clearToken = () => {
    clearAdminToken()
    setHasToken(false)
  }

  /**
   * Call before an action that needs the token: true when it may run now. Otherwise the prompt opens, `resume`
   * is kept, and nothing is sent until the token is saved. `resume` reads the token from sessionStorage, so it
   * works from the render that created it.
   */
  const ensureToken = (resume?: () => void): boolean => {
    if (getAdminToken() !== null) return true
    resumeRef.current = resume ?? null
    setPromptOpen(true)
    return false
  }

  /** Call when the server answers 401: the stored token is dropped and the prompt asks again. */
  const rejectToken = () => {
    clearAdminToken()
    setHasToken(false)
    resumeRef.current = null
    setPromptOpen(true)
  }

  const dismissPrompt = () => {
    resumeRef.current = null
    setPromptOpen(false)
  }

  return { hasToken, promptOpen, saveToken, clearToken, ensureToken, rejectToken, dismissPrompt }
}
