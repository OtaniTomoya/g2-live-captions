import { containsAccess } from './calendar'
import { containsStoredKey, escapedStoredKey, type Settings, validResetId } from './config'
import { abortable } from './llm/client'
import { TASKS_API } from './providers'
import { limitedBody } from './search'

export type Source = {
  account: string
  token: string
  settings: Settings
  requestSignal?: AbortSignal
  signal: AbortSignal
  current: (account: string) => boolean
}
export type Failure = 'cancelled' | 'access' | 'rate' | 'unavailable' | 'changed' | 'unsafe'

export function taskReader({ account, token, settings, signal: lifetime, requestSignal, current }: Source) {
  const signal = requestSignal ? AbortSignal.any([lifetime, requestSignal]) : lifetime
  const live = () => !signal.aborted && !settings.privateMode && current(account)
  const unsafe = (value: string) =>
    containsAccess(value, token) || containsStoredKey(value, settings) || escapedStoredKey(value, settings)
  async function request(url: string, body?: string, match?: string) {
    const method = match === undefined ? (body === undefined ? 'GET' : 'POST') : body === undefined ? 'DELETE' : 'PATCH'
    if (match !== undefined && (!/^"[!#-~]{1,512}"$/.test(match) || unsafe(match))) throw 'unsafe'
    if (body !== undefined && unsafe(body)) throw 'unsafe'
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)])
    if (!live()) throw 'cancelled'
    if (!validResetId(account) || !token || !url.startsWith(TASKS_API + '/tasks/v1/') || unsafe(url)) throw 'unsafe'
    const response = await abortable(
      fetch(url, {
        method,
        ...(body !== undefined && { body }),
        signal: deadline,
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        headers: {
          Authorization: 'Bearer ' + token,
          ...(match !== undefined && { 'If-Match': match }),
          ...(body !== undefined && { 'Content-Type': 'application/json' }),
        },
      }),
      deadline,
    )
    if (method === 'DELETE' && live() && !response.redirected && (response.status === 204 || response.status === 200)) {
      if (response.body) {
        const text = await abortable(limitedBody(response, deadline, 1024).text(), deadline)
        if (!live() || !/^\s*(?:\{\s*\})?\s*$/.test(text)) throw 'changed'
      }
      return null
    }
    if (
      !live() ||
      response.redirected ||
      (response.status !== 200 && !(method === 'POST' && response.status === 201))
    ) {
      void response.body?.cancel().catch(() => {})
      if (!live()) throw 'cancelled'
      if (response.status === 401 || response.status === 403) throw 'access'
      if (response.status === 429) throw 'rate'
      if (response.status === 404 || response.status === 412) throw 'changed'
      throw 'unavailable'
    }
    const data = await abortable(limitedBody(response, deadline).json(), deadline)
    if (!live()) throw 'cancelled'
    return data
  }
  function failure(error: unknown): { error: Failure } {
    if (!live()) return { error: 'cancelled' }
    switch (error) {
      case 'access':
      case 'rate':
      case 'changed':
      case 'unsafe':
      case 'cancelled':
        return { error }
      default:
        return { error: 'unavailable' }
    }
  }
  return {
    get: (url: string) => request(url),
    conditional: (url: string, match: string, body?: string) => request(url, body, match),
    insert: (url: string, body: string) => request(url, body),
    live,
    unsafe,
    failure,
  }
}
