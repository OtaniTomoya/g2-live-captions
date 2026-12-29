import { z } from 'zod'
import { googleFields, googleId, googlePage } from './google-task-items'
import { googleTaskObservation } from './google-task-observation'
import { type Source, taskReader } from './google-task-read'
import { TASKS_API } from './providers'
import { compareLinkedTask, type SharedTask } from './task-sync'

const standalone = z.object({ parent: z.never().optional(), etag: z.string() })
const relation = z.object({ parent: googleId.optional() })
export function googleConditional(source: Source, list: string, remote: string, verify: () => Promise<void>) {
  const { get, conditional, unsafe, live } = taskReader(source)
  const base = TASKS_API + '/tasks/v1/lists/' + list + '/tasks'
  const path = base + '/' + remote
  function check() {
    if (
      !live() ||
      !googleId.safeParse(list).success ||
      !googleId.safeParse(remote).success ||
      unsafe(list) ||
      unsafe(remote)
    )
      throw 'unsafe'
  }
  async function excludeChildren() {
    const url = new URL(base)
    url.search = new URLSearchParams({
      maxResults: '100',
      showCompleted: 'true',
      showHidden: 'true',
      showAssigned: 'true',
      showDeleted: 'false',
      fields: 'kind,nextPageToken,items(id,parent)',
    }).toString()
    const seen = new Set<string>()
    const cursors = new Set<string>()
    for (let i = 0; i < 100; i++) {
      check()
      const page = googlePage.parse(await get(url.href))
      await verify()
      for (const item of page.items) {
        if (seen.has(item.id) || relation.parse(item).parent === remote) throw 'changed'
        seen.add(item.id)
      }
      const next = page.nextPageToken
      if (!next) {
        if (!seen.has(remote)) throw 'changed'
        return
      }
      if (cursors.has(next) || unsafe(next)) throw 'changed'
      cursors.add(next)
      url.searchParams.set('pageToken', next)
    }
    throw 'changed'
  }
  async function prepare(version: string, value: SharedTask, affectsChildren: boolean) {
    check()
    if (affectsChildren) await excludeChildren()
    const url = new URL(path)
    url.searchParams.set('fields', googleFields + ',parent')
    const raw = await get(url.href)
    const item = await googleTaskObservation(raw, source.settings, source.token)
    if (
      !item ||
      item.remote !== remote ||
      item.version !== version ||
      compareLinkedTask(item.value, value, undefined, source.settings).kind !== 'same'
    )
      throw 'changed'
    const { etag } = standalone.parse(raw)
    const match = etag.startsWith('"') ? etag : '"' + etag + '"'
    check()
    let unused = true
    return async (body?: string) => {
      if (!unused || (!affectsChildren && body === undefined)) throw 'changed'
      unused = false
      check()
      if (body === undefined) return conditional(path, match)
      url.searchParams.set('fields', googleFields)
      return conditional(url.href, match, body)
    }
  }
  return { prepare }
}
