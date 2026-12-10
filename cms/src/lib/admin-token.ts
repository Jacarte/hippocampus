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

/** Tracks whether an admin token is stored for this session; pages use it to show the token prompt. */
export function useAdminToken() {
  const [hasToken, setHasToken] = useState(() => getAdminToken() !== null)

  const saveToken = (token: string) => {
    const trimmed = token.trim()
    if (trimmed === '') return
    setAdminToken(trimmed)
    setHasToken(true)
  }

  const clearToken = () => {
    clearAdminToken()
    setHasToken(false)
  }

  return { hasToken, saveToken, clearToken }
}
