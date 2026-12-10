import { getApiBaseUrl } from '../config.ts'

export class ApiError extends Error {
  status: number
  payload: unknown
  /** Seconds from the `Retry-After` header; undefined when the server sent none. */
  retryAfterSeconds: number | undefined

  constructor(message: string, status: number, payload: unknown, retryAfterSeconds?: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.payload = payload
    this.retryAfterSeconds = retryAfterSeconds
  }
}

function parseRetryAfter(value: string | null): number | undefined {
  const seconds = Number.parseInt(value ?? '', 10)
  return Number.isFinite(seconds) ? seconds : undefined
}

/** The `detail` text of a FastAPI-style error body: a string, or the `msg` of each validation item. */
export function apiErrorDetail(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const detail: unknown = (payload as { detail?: unknown }).detail
  if (typeof detail === 'string' && detail.trim() !== '') return detail
  if (Array.isArray(detail)) {
    const messages = detail
      .map((item: unknown) => (typeof item === 'object' && item !== null ? (item as { msg?: unknown }).msg : undefined))
      .filter((msg): msg is string => typeof msg === 'string' && msg !== '')
    if (messages.length > 0) return messages.join('; ')
  }
  return undefined
}

export type ApiClient = {
  get<T>(path: string): Promise<T>
  post<T>(path: string, body?: unknown, headers?: Record<string, string>): Promise<T>
  put<T>(path: string, body?: unknown): Promise<T>
  delete<T>(path: string): Promise<T>
}

async function parseResponse<T>(response: Response): Promise<T> {
  if (response.status === 204) {
    return undefined as T
  }

  return (await response.json()) as T
}

export function createApiClient(baseUrl = getApiBaseUrl()): ApiClient {
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, '')

  async function request<T>(path: string, init: RequestInit): Promise<T> {
    const response = await fetch(`${normalizedBaseUrl}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...init.headers,
      },
    })

    if (!response.ok) {
      const payload = await response.json().catch(() => null)
      throw new ApiError(`Request failed for ${path}`, response.status, payload, parseRetryAfter(response.headers.get('Retry-After')))
    }

    return parseResponse<T>(response)
  }

  return {
    get: <T>(path: string) => request<T>(path, { method: 'GET' }),
    post: <T>(path: string, body?: unknown, headers?: Record<string, string>) =>
      request<T>(path, {
        method: 'POST',
        body: body === undefined ? undefined : JSON.stringify(body),
        headers,
      }),
    put: <T>(path: string, body?: unknown) =>
      request<T>(path, {
        method: 'PUT',
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    delete: <T>(path: string) => request<T>(path, { method: 'DELETE' }),
  }
}

export const apiClient = createApiClient()
