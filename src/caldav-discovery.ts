import { z } from 'zod'
import { listProperties, taskCollections } from './caldav-lists'
import { abortable } from './llm/client'
import { caldavOrigin } from './providers'
import { limitedBody } from './search'
import { SECRET_FORMATS } from './secret-formats'
export const taskPassword = z.string().regex(/^g2cal_[A-Za-z0-9_-]{43}$/)
type Source = {
  origin: string
  password: string
  signal: AbortSignal
  active: () => boolean
  authorized: (origin: string, password: string) => Promise<boolean>
  unsafe: (value: string) => boolean
}
export async function discoverTasks(
  { origin, password, signal, active, authorized, unsafe }: Source,
  selected?: string,
) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)])
  const live = () => !deadline.aborted && active() && origin === caldavOrigin()
  const current = async () => live() && (await abortable(authorized(origin, password), deadline)) && live()
  try {
    if (!taskPassword.safeParse(password).success || !live()) return { error: 'unsafe' as const }
    const encoded = btoa('g2:' + password)
    const hidden = (s: string) =>
      s.includes(password) || s.includes(encoded) || SECRET_FORMATS.some((re) => s.search(re) >= 0) || unsafe(s)
    if (selected !== undefined && (!/^[A-Za-z0-9_-]{1,128}$/.test(selected) || hidden(selected)))
      return { error: 'unsafe' as const }
    const home = new URL('/tasks/', origin)
    const url = home.href + (selected === undefined ? '' : selected + '/')
    if (hidden(url) || !(await current()) || !live()) return { error: 'cancelled' as const }
    const response = await abortable(
      fetch(url, {
        method: 'PROPFIND',
        body: listProperties,
        signal: deadline,
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        headers: {
          Authorization: 'Basic ' + encoded,
          Depth: selected === undefined ? '1' : '0',
          'Content-Type': 'application/xml; charset=utf-8',
        },
      }),
      deadline,
    )
    if (
      !live() ||
      response.redirected ||
      response.status !== 207 ||
      !/^(application|text)\/xml(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(
        response.headers.get('Content-Type') ?? '',
      )
    ) {
      void response.body?.cancel().catch(() => {})
      return { error: response.status === 401 || response.status === 403 ? ('access' as const) : ('failed' as const) }
    }
    const bytes = await abortable(limitedBody(response, deadline).arrayBuffer(), deadline)
    if (!(await current()) || !live()) return { error: 'cancelled' as const }
    const xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return { lists: taskCollections(xml, home, hidden, selected) }
  } catch {
    return { error: 'failed' as const }
  }
}
