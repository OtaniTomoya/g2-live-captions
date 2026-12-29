import { containsAccess } from './calendar'
import { containsStoredKey, escapedStoredKey, type Settings, validResetId } from './config'
import { abortable } from './llm/client'
import { TASKS_API } from './providers'
import { limitedBody } from './search'

export type Source = {
  account: string
  token: string
  settings: Settings
  signal: AbortSignal
  current: (account: string) => boolean
}
export type Failure = 'cancelled' | 'access' | 'rate' | 'unavailable' | 'changed' | 'unsafe'

export function taskReader({ account, token, settings, signal, current }: Source) {
  const live = () => !signal.aborted && !settings.privateMode && current(account)
  const unsafe = (value: string) =>
    containsAccess(value, token) || containsStoredKey(value, settings) || escapedStoredKey(value, settings)
  async function request(url: string, body?: string) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)])
    if (!live()) throw 'cancelled'
    if (!validResetId(account) || !token || !url.startsWith(TASKS_API + '/tasks/v1/') || unsafe(url)) throw 'unsafe'
    const response = await abortable(
      fetch(url, {
        ...(body !== undefined && { method: 'POST', body }),
        signal: deadline,
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        headers: {
          Authorization: 'Bearer ' + token,
          ...(body !== undefined && { 'Content-Type': 'application/json' }),
        },
      }),
      deadline,
    )
    if (
      !live() ||
      response.redirected ||
      (response.status !== 200 && !(body !== undefined && response.status === 201))
    ) {
      void response.body?.cancel().catch(() => {})
      if (!live()) throw 'cancelled'
      if (response.status === 401 || response.status === 403) throw 'access'
      if (response.status === 429) throw 'rate'
      if (response.status === 404) throw 'changed'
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
    insert: (url: string, body: string) => request(url, body),
    live,
    unsafe,
    failure,
  }
}
