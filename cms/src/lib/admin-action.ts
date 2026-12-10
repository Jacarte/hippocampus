import { ApiError, apiErrorDetail } from './api/client.ts'

/**
 * User-facing text for a failed admin action that needs the token (merge, move, copy, rework).
 * 401 means the stored token was rejected; 503 means the server has no token configured. Other
 * errors show the server's `detail` when it sent one.
 */
export function describeAdminError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return 'Admin token rejected. Enter the correct admin token to continue.'
    if (err.status === 503) return apiErrorDetail(err.payload) ?? 'Admin actions are disabled: set MEM0_ADMIN_TOKEN on the server.'
    const detail = apiErrorDetail(err.payload)
    if (detail !== undefined) return detail
  }
  return err instanceof Error && err.message !== '' && !(err instanceof ApiError) ? err.message : fallback
}
