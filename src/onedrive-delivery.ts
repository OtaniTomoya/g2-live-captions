import { liveQuery } from 'dexie'
import { z } from 'zod'
import { containsAccess } from './calendar'
import { containsStoredKey } from './config'
import { abortable } from './llm/client'
import { oneDriveReport, oneDriveWord } from './onedrive-word'
import { GRAPH_ORIGIN } from './providers'
import { limitedBody } from './search'

const root = GRAPH_ORIGIN + '/v1.0/me/drive'
const fields = '?$select=id,name,folder,specialFolder,file,parentReference,shared,remoteItem,deleted,size,eTag'
const id = z.string().regex(/^[A-Za-z0-9!_-]{1,256}$/)
const item = z.object({
  id,
  shared: z.never().optional(),
  remoteItem: z.never().optional(),
  deleted: z.never().optional(),
})
const folder = item.extend({
  file: z.never().optional(),
  folder: z.object({}),
  specialFolder: z.object({ name: z.literal('approot') }),
})
const file = item.extend({
  folder: z.never().optional(),
  specialFolder: z.never().optional(),
  eTag: z.string().min(1).max(1024),
  name: z.string(),
  size: z.int().positive(),
  file: z.object({}),
  parentReference: z.object({ id }),
})
type Delivery = {
  approved: () => Promise<boolean>
  marker: string
  source: Parameters<typeof oneDriveReport>
  token: string
  signal: AbortSignal
  current: () => Promise<boolean>
  active: () => boolean
}
type Result = 'saved' | 'unknown' | 'access' | 'rate' | 'unavailable' | 'cancelled' | 'unsafe'
export async function deliverOneDrive({
  approved,
  marker,
  source,
  token,
  signal,
  current,
  active,
}: Delivery): Promise<Result> {
  const [settings] = source
  const invalidated = new AbortController()
  const deadline = AbortSignal.any([invalidated.signal, signal, AbortSignal.timeout(45000)])
  const stale = () => deadline.aborted || settings.privateMode || !active()
  let writing = false
  let failure: Result = 'unavailable'
  const sensitive = (s: string) => containsAccess(s, token) || containsStoredKey(s, settings)
  async function request(url: string, body?: Blob) {
    if (sensitive(url) || stale()) throw Error()
    if (body) writing = true
    const response = await abortable(
      fetch(url, {
        method: body ? 'PUT' : 'GET',
        headers: {
          Authorization: 'Bearer ' + token,
          ...(body
            ? { 'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }
            : {}),
        },
        ...(body ? { body } : {}),
        signal: deadline,
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      }),
      deadline,
    )
    if (response.redirected || response.status !== (body ? 201 : 200) || stale()) {
      void response.body?.cancel().catch(() => {})
      if (!response.redirected && !stale() && [401, 403, 429].includes(response.status)) {
        if (body) writing = false
        failure = response.status === 429 ? 'rate' : 'access'
      }
      throw Error()
    }
    const raw = await abortable(limitedBody(response, deadline).text(), deadline)
    if (stale() || sensitive(raw)) throw Error()
    return JSON.parse(raw) as unknown
  }
  const watch = liveQuery(() => approved().catch(() => false)).subscribe({
    next(ok) {
      if (!ok) invalidated.abort()
    },
    error() {
      invalidated.abort()
    },
  })
  try {
    if (stale() || !token || !z.uuidv4().safeParse(marker).success) return 'cancelled'
    const report = oneDriveReport(...source)
    if (!report || sensitive(JSON.stringify(report))) return 'unsafe'
    const word = await abortable(oneDriveWord(deadline, ...source), deadline)
    if (!word?.size || word.size > 4 * 1024 * 1024) return 'unsafe'
    if (stale() || !(await abortable(current(), deadline)) || stale()) return 'cancelled'
    const path = root + '/special/approot' + fields
    const parent = folder.safeParse(await request(path)).data
    if (!parent) return 'unsafe'
    if (stale() || !(await abortable(approved(), deadline)) || stale()) return 'cancelled'
    const name = 'G2-' + marker + '.docx'
    const url =
      root +
      '/items/' +
      encodeURIComponent(parent.id) +
      ':/' +
      name +
      ':/content?@microsoft.graph.conflictBehavior=fail'
    const created = file.parse(await request(url, word))
    const matches = (saved: z.infer<typeof file>) =>
      saved.name === name && saved.parentReference.id === parent.id && saved.size === word.size
    if (!matches(created) || folder.parse(await request(path)).id !== parent.id) return 'unknown'
    const latest = file.parse(await request(root + '/items/' + encodeURIComponent(created.id) + fields))
    return matches(latest) && latest.id === created.id && latest.eTag === created.eTag && !stale() ? 'saved' : 'unknown'
  } catch {
    return writing ? 'unknown' : stale() ? 'cancelled' : failure
  } finally {
    watch.unsubscribe()
  }
}
