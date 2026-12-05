import type { DeskEvent } from '@/types'

const TOKEN_KEY = 'waha-desk-access-token'
let token = sessionStorage.getItem(TOKEN_KEY) ?? ''

export function getAccessToken() { return token }
export function setAccessToken(value: string) {
  token = value
  if (value) sessionStorage.setItem(TOKEN_KEY, value)
  else sessionStorage.removeItem(TOKEN_KEY)
}

export class ApiError extends Error {
  status: number
  constructor(message: string, status: number) { super(message); this.status = status }
}

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers)
  if (token) headers.set('Authorization', `Bearer ${token}`)
  if (options.body && !(options.body instanceof FormData) && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  const response = await fetch(path, { ...options, headers })
  if (response.status === 204) return undefined as T
  const contentType = response.headers.get('content-type') ?? ''
  const result = contentType.includes('application/json') ? await response.json() : await response.text()
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new Event('waha-auth-required'))
    throw new ApiError(typeof result === 'object' && result?.error ? result.error : `Ошибка HTTP ${response.status}`, response.status)
  }
  return result as T
}

export async function apiBlob(path: string, timeoutMs = 20_000) {
  const response = await fetch(path, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new ApiError('Не удалось загрузить файл', response.status)
  return response.blob()
}

export async function streamEvents(
  filter: { connectionId: string; session: string },
  signal: AbortSignal,
  onEvent: (event: DeskEvent) => void,
  onState: (connected: boolean) => void,
) {
  const query = new URLSearchParams(filter)
  try {
    const response = await fetch(`/api/events?${query}`, {
      headers: { Authorization: `Bearer ${token}` }, signal,
    })
    if (!response.ok || !response.body) throw new Error('SSE unavailable')
    onState(true)
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const blocks = buffer.split('\n\n')
      buffer = blocks.pop() ?? ''
      for (const block of blocks) {
        const data = block.split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6)).join('\n')
        if (data) onEvent(JSON.parse(data))
      }
    }
  } catch (error) {
    if (!signal.aborted) console.warn('Realtime connection interrupted', error)
  } finally {
    onState(false)
  }
}
