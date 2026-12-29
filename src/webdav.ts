import { z } from 'zod'
import {
  containsStoredKey,
  davKeyConflict,
  davPassword,
  obsidianKeyConflict,
  obsidianToken,
  type Settings,
} from './config'
import { abortable } from './llm/client'
import { obsidianOrigin, webdavOrigin } from './providers'
import { BodyLimitExceeded, limitedBody } from './search'
import { type VaultNote, vaultFilename, vaultMarkdown } from './vault'

type Access = {
  origin: string
  password: string
  settings: Settings
  active: () => boolean
  signal: AbortSignal
}
type Test = { kind: 'probe'; current: () => Promise<boolean>; approved: boolean; id: string }
type Write = {
  kind: 'note'
  readOnly?: boolean
  automatic?: boolean
  note: VaultNote
  markdown: string
  current: () => Promise<boolean>
}
type Result =
  | 'missingFile'
  | 'different'
  | 'verified'
  | 'cancelled'
  | 'unsafe'
  | 'access'
  | 'missing'
  | 'full'
  | 'conflict'
  | 'unknown'
  | 'failed'
type Input = Access & (Test | Write)
export const webdav = (input: Input) => deliver(input, 'webdav')
export const obsidian = (input: Input) => deliver(input, 'obsidian')
async function deliver(input: Input, service: 'webdav' | 'obsidian'): Promise<Result> {
  const dav = service === 'webdav'
  const destination = dav ? webdavOrigin : obsidianOrigin
  const saved = input.settings[service]
  const { origin, password, settings, active, signal } = input
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)])
  let dispatched = false
  try {
    if (
      !origin ||
      !(dav ? davPassword : obsidianToken).safeParse(password).success ||
      origin !== destination() ||
      (dav ? davKeyConflict : obsidianKeyConflict)(password, settings) ||
      (input.kind === 'probe' ? !!saved : saved?.apiKey !== password || saved.origin !== origin)
    )
      return 'unsafe'
    if (input.kind === 'probe' && (!input.approved || !z.uuidv4().safeParse(input.id).success)) return 'cancelled'
    const name = input.kind === 'probe' ? 'check-' + input.id + '.md' : vaultFilename(input.note)
    const text = input.kind === 'probe' ? crypto.randomUUID() : vaultMarkdown(input.note, settings)
    if (!text || (input.kind === 'note' && (input.note.source || input.markdown !== text))) return 'unsafe'
    const url = origin + (dav ? '/vault/' : '/vault/G2/') + name
    const encoded = dav ? btoa('g2:' + password) : password
    const visible = text.replace(/[\s\p{Default_Ignorable_Code_Point}\p{Cf}\u2800]/gu, '')
    if (
      url.includes(password) ||
      url.includes(encoded) ||
      containsStoredKey(url, settings) ||
      visible.includes(password) ||
      visible.includes(encoded)
    )
      return 'unsafe'
    const bytes = new TextEncoder().encode(text)
    const allowed = () => !deadline.aborted && !settings.privateMode && active() && origin === destination()
    async function request(method: 'HEAD' | 'PUT' | 'GET', body = bytes) {
      if (!allowed()) throw Error()
      if (input.kind === 'probe' && (!(await abortable(input.current(), deadline)) || !allowed())) throw Error()
      const put = method === 'PUT'
      if (put) dispatched = true
      const res = await abortable(
        fetch(url, {
          method,
          signal: deadline,
          mode: 'cors',
          cache: 'no-store',
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          redirect: 'error',
          headers: {
            Authorization: (dav ? 'Basic ' : 'Bearer ') + encoded,
            ...(put && { 'Content-Type': 'text/markdown; charset=utf-8', 'If-None-Match': '*' }),
          },
          ...(put && { body }),
        }),
        deadline,
      )
      // A confirmed refusal can still suspend this connection after a settings change.
      const refusal =
        input.kind === 'note' &&
        input.automatic &&
        method !== 'GET' &&
        (res.status === 401 || res.status === 403 || (method === 'HEAD' ? res.ok : res.status === 412))
      if ((!allowed() && !refusal) || res.redirected || (res.url && res.url !== url)) {
        void res.body?.cancel().catch(() => {})
        throw Error()
      }
      if (method !== 'GET' || res.status !== 200) void res.body?.cancel().catch(() => {})
      return res
    }
    if (!allowed()) return 'cancelled'
    if (input.kind === 'note' && input.readOnly) {
      if (!(await abortable(input.current(), deadline))) return 'cancelled'
    } else {
      if (input.kind === 'note') {
        if (!(await abortable(input.current(), deadline))) return 'cancelled'
        if (dav) {
          const head = await request('HEAD')
          if (head.status === 401 || head.status === 403) return 'access'
          if (head.status !== 404) return head.ok ? 'conflict' : 'failed'
          if (!(await abortable(input.current(), deadline))) return 'cancelled'
        }
      }
      const result = await request('PUT')
      if (result.status === 401 || result.status === 403) return 'access'
      if (result.status === 409) return 'missing'
      if (result.status === 507) return 'full'
      if (result.status === 412) return 'conflict'
      if (result.status !== (dav ? 201 : 204)) return 'unknown'
      if (input.kind === 'probe' && (await request('PUT', new TextEncoder().encode('check-' + text))).status !== 412)
        return 'unsafe'
      if (input.kind === 'note' && !(await abortable(input.current(), deadline))) return 'unknown'
    }
    const read = await request('GET')
    const checking = input.kind === 'note' && input.readOnly
    let result: Result = 'unknown'
    if (checking && read.status === 404) result = 'missingFile'
    if (read.status === 200) {
      try {
        const actual = new Uint8Array(
          await abortable(limitedBody(read, deadline, bytes.length).arrayBuffer(), deadline),
        )
        if (actual.length === bytes.length && actual.every((b, i) => b === bytes[i])) result = 'verified'
        else if (checking) result = 'different'
      } catch (error) {
        if (checking && error instanceof BodyLimitExceeded) result = 'different'
      }
    }
    if (input.kind === 'note' && !(await abortable(input.current(), deadline))) return 'unknown'
    return allowed() ? result : 'unknown'
  } catch {
    return dispatched ? 'unknown' : signal.aborted ? 'cancelled' : 'failed'
  }
}
