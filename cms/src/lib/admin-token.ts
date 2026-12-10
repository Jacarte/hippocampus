import { useState } from 'react'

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
 * Admin token for pin decisions. The prompt opens only when a pin action needs a token and none is
 * stored (`ensureToken`), or after the server rejects the stored one (`rejectToken`).
 */
export function useAdminToken() {
  const [hasToken, setHasToken] = useState(() => getAdminToken() !== null)
  const [promptOpen, setPromptOpen] = useState(false)

  const saveToken = (token: string) => {
    const trimmed = token.trim()
    if (trimmed === '') return
    setAdminToken(trimmed)
    setHasToken(true)
    setPromptOpen(false)
  }

  const clearToken = () => {
    clearAdminToken()
    setHasToken(false)
  }

  /** Call before a pin request: true when it may be sent; otherwise the prompt opens and nothing is sent. */
  const ensureToken = (): boolean => {
    if (hasToken) return true
    setPromptOpen(true)
    return false
  }

  /** Call when the server answers 401: the stored token is dropped and the prompt asks again. */
  const rejectToken = () => {
    clearAdminToken()
    setHasToken(false)
    setPromptOpen(true)
  }

  const dismissPrompt = () => setPromptOpen(false)

  return { hasToken, promptOpen, saveToken, clearToken, ensureToken, rejectToken, dismissPrompt }
}
