// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { linkedCalDAV } from '../src/caldav-linked'
import { taskJournalHandler } from '../worker/caldav/caldav-journal'
import { account, allowed, body, collection, entry, origin, password, xml } from './helpers/caldav'
import { $, click, configured, disabled, harness, settle, top } from './helpers/ui'

const byId = (id: string) => $('[data-testid="' + id + '"]')
const ready = async (id: string) => vi.waitFor(() => expect(disabled(byId(id))).toBe(false))
afterEach(() => {
  allowed.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
async function open() {
  allowed.add(origin)
  vi.stubGlobal('origin', 'https://app.example.org')
  const h = await harness(configured({ caldav: { origin, generation: account, apiKey: password } }))
  const send = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', send)
  await h.db.caldavEpoch.put({ id: 'current', revision: account })
  await h.db.taskSelections.put({
    service: 'caldav',
    account,
    list: 'work',
    generation: crypto.randomUUID(),
    importStamp: crypto.randomUUID(),
  })
  h.env.nav.selectTab('settings')
  await settle()
  await click(byId('nav-caldav'))
  const local = {
    id: crypto.randomUUID(),
    createdAt: Date.now(),
    title: '確認',
    due: null,
    status: 'open' as const,
    category: '家庭' as const,
    urgent: true,
    revision: 1,
  }
  await h.db.tasks.add(local)
  const target = (await h.db.taskSelections.get('caldav'))!
  const baseline = { title: '確認', due: null, done: false }
  await h.db.taskLinks.put({
    generation: target.generation,
    local: local.id,
    remote: hash(JSON.stringify(['work', 'a.ics', 'abc'])),
    version: hash('"v1"'),
    baseline,
    revision: 1,
    stamp: crypto.randomUUID(),
  })

  await ready('dav-linked')
  await click(byId('dav-linked'))
  await ready('dav-compare-0')
  expect(send).not.toHaveBeenCalled()

  return { ...h, local, send, target }
}
const hash = (v: string) => createHash('sha256').update(v).digest('hex')
it.each([
  'incoming',
  'pending',
  'cancel',
  'edited',
  'changed',
  'missing',
  'revoked',
  'invalid',
  'recreated',
  'renamed',
  'wrong-list',
  'stale',
  'other',
  'unauthorized',
  'abort',
  'unsupported',
  'oversized',
  'malformed',
  'empty',
  'redirect',
  'wrong-media',
  'privacy',
])('deletion proof %s', async (mode) => {
  const { db, send, local, overlays } = await open()
  const link = (await db.taskLinks.get(local.id))!
  const pending = mode === 'pending' || mode === 'missing'
  if (pending)
    await db.taskLinks.put({
      ...link,
      write: { id: crypto.randomUUID(), revision: 1, result: 'deleted', priorVersion: link.version },
    })
  await ready('dav-evidence-0')
  const event = crypto.randomUUID()
  const record = { event, remote: link.remote, version: link.version }
  let count = 0,
    lists = 0
  send.mockImplementation(async (url, init) => {
    expect(init?.redirect).toBe('error')
    if (init?.method === 'REPORT')
      return xml(count === 1 && mode === 'recreated' ? entry() : mode === 'unsupported' ? entry('x', 'invalid') : '')
    if (init?.method === 'PROPFIND') {
      lists++
      if (mode === 'renamed' && lists >= 3)
        return new Response((await collection().text()).replace('仕事', '別'), {
          status: 207,
          headers: { 'Content-Type': 'application/xml' },
        })
      return collection()
    }
    expect(String(url)).toBe(origin + '/tasks/work/.deleted.json')
    expect(init?.method).toBe('GET')
    expect(init?.body).toBeUndefined()
    expect(init?.credentials).toBe('omit')
    expect(init?.cache).toBe('no-store')
    expect(init?.headers).toMatchObject({ Authorization: 'Basic ' + btoa('g2:' + password) })
    count++
    if (mode === 'missing') return Response.json({}, { status: 404 })
    if (mode === 'unauthorized') return Response.json({}, { status: 403 })
    if (mode === 'redirect') return Response.redirect('https://other.invalid/')
    if (mode === 'oversized')
      return new Response(' '.repeat(32769) + JSON.stringify({ list: 'work', removed: [record] }), {
        headers: { 'Content-Type': 'application/json' },
      })
    if (mode === 'malformed') return new Response('{', { headers: { 'Content-Type': 'application/json' } })
    if (mode === 'edited' && count === 2) await db.tasks.update(local.id, { revision: 2, title: '変更' })
    if (mode === 'privacy' && count === 2) await db.deletion.put({ scope: 'privacy', id: crypto.randomUUID() })
    if (mode === 'abort' && count === 2) window.dispatchEvent(new Event('pagehide'))
    if (mode === 'revoked' && count === 2) await db.caldavEpoch.put({ id: 'current', revision: crypto.randomUUID() })
    const removed =
      mode === 'empty'
        ? []
        : [
            {
              ...record,
              ...(mode === 'invalid' ? { extra: true } : {}),
              event: mode === 'changed' && count === 2 ? crypto.randomUUID() : event,
              version: mode === 'stale' ? hash('other') : link.version,
              remote: mode === 'other' ? hash('different') : link.remote,
            },
          ]
    return Response.json(
      { list: mode === 'wrong-list' ? 'another' : 'work', removed },
      { headers: { 'Content-Type': mode === 'wrong-media' ? 'text/html' : 'application/json' } },
    )
  })
  if (mode === 'cancel') overlays.confirmAnswers.push(false)
  await click(byId('dav-evidence-0'))
  const success = mode === 'incoming' || mode === 'pending'
  if (mode === 'abort') await vi.waitFor(() => expect(count).toBe(2))
  else if (mode === 'revoked' || mode === 'privacy')
    await vi.waitFor(() => {
      expect(count).toBe(2)
      expect(top().querySelector('[data-testid=dav-evidence-0]')).toBeNull()
      expect(top().textContent).not.toContain('家庭')
    })
  else if (mode === 'cancel') await ready('dav-evidence-0')
  else
    await vi.waitFor(
      () => expect(top().textContent).toContain(success ? '削除を端末に反映しました' : '照合できません'),
      { timeout: 4000 },
    )
  expect(await db.tasks.count()).toBe(success ? 0 : 1)
  expect(await db.taskLinks.count()).toBe(success ? 0 : 1)
  if (mode === 'edited') expect((await db.tasks.get(local.id))?.title).toBe('変更')
  if (mode === 'missing') expect((await db.taskLinks.get(local.id))?.write).toBeDefined()
  if (success || mode === 'cancel') {
    expect(count).toBe(success ? 2 : 1)
    const message = overlays.confirmMessages.at(-1)
    for (const text of ['確認', '仕事', origin, '家庭', '緊急', '手入力']) expect(message).toContain(text)
    expect(message).not.toContain(password)
  }
  expect(send.mock.calls.every((c) => ['GET', 'REPORT', 'PROPFIND'].includes(c[1]?.method ?? ''))).toBe(true)
})

it.each(['recorded', 'reset', 'moved', 'intervening-delete', 'permission-lost', 'stale-at-delete'])(
  'reconciles an actual lost DELETE through the journal %s',
  async (mode) => {
    const { db, send, local, overlays } = await open()
    let deleted = false
    let reads = 0
    const changed = vi.fn(async () => {
      deleted = true
      return new Response(null, { status: 204 })
    })
    const store = {
      authorize: async (request: Request, list: string) =>
        list === 'work' &&
        request.headers.get('Authorization') === 'Basic ' + btoa('g2:' + password) &&
        !(mode === 'permission-lost' && reads === 2),
      current: async () => ({ uid: 'abc', etag: mode === 'stale-at-delete' ? '"v2"' : '"v1"' }),
      conditionalDelete: changed,
      conditionalPut: async () => new Response(null, { status: 201 }),
    }
    let server = taskJournalHandler(store)
    send.mockImplementation(async (url, init) => {
      if (init?.method === 'PROPFIND') return collection()
      if (init?.method === 'REPORT') return xml(deleted ? '' : entry())
      if (init?.method === 'DELETE') {
        const result = await server(new Request(String(url), init))
        if (result.status !== 204) return result
        throw Error('lost')
      }
      if (String(url) === origin + '/tasks/work/.deleted.json') {
        reads++
        if (reads === 2) {
          if (mode === 'reset') server = taskJournalHandler(store)
          if (mode === 'moved' || mode === 'intervening-delete') {
            const headers = { Authorization: 'Basic ' + btoa('g2:' + password), 'If-Match': '"v1"' }
            await server(
              new Request(origin + '/tasks/work/' + (mode === 'moved' ? 'new' : 'a') + '.ics', {
                method: 'PUT',
                headers,
              }),
            )
            if (mode === 'intervening-delete')
              await server(new Request(origin + '/tasks/work/a.ics', { method: 'DELETE', headers }))
          }
        }
        return server(new Request(String(url), init))
      }
      return body()
    })
    await click(byId('dav-compare-0'))
    await ready('dav-delete')
    await click(byId('dav-delete'))
    await vi.waitFor(() => expect(top().textContent).toContain('照合できません'), { timeout: 4000 })
    expect((await db.taskLinks.get(local.id))?.write?.result).toBe('deleted')
    if (mode === 'stale-at-delete') {
      expect(changed).not.toHaveBeenCalled()
      expect(await db.tasks.count()).toBe(1)
      expect(send.mock.calls.filter((c) => c[1]?.method === 'DELETE')).toHaveLength(1)
      return
    }
    expect(changed).toHaveBeenCalledOnce()
    await ready('dav-evidence-0')
    await click(byId('dav-evidence-0'))
    await vi.waitFor(
      () => {
        expect(reads).toBe(2)
        expect(top().textContent).toContain(mode === 'recorded' ? '削除を端末に反映しました' : '照合できません')
      },
      { timeout: 4000 },
    )
    expect(overlays.confirmMessages.at(-1)).toContain('削除記録')
    expect(await db.tasks.count()).toBe(mode === 'recorded' ? 0 : 1)
    if (mode !== 'recorded') expect((await db.taskLinks.get(local.id))?.write?.result).toBe('deleted')
    expect(send.mock.calls.filter((c) => c[1]?.method === 'DELETE')).toHaveLength(1)
  },
)

it.each([false, true])(
  'does not commit an expired final receipt after an authorization delay, pending=%s',
  async (pending) => {
    const { db, send, local, target } = await open()
    const link = (await db.taskLinks.get(local.id))!
    if (pending)
      await db.taskLinks.put({
        ...link,
        write: { id: crypto.randomUUID(), revision: 1, result: 'deleted', priorVersion: link.version },
      })
    let reads = 0,
      checks = 0
    const event = crypto.randomUUID()
    send.mockImplementation(async (_, init) => {
      if (init?.method === 'PROPFIND') return collection()
      if (init?.method === 'REPORT') return xml('')
      reads++
      return Response.json({ list: 'work', removed: [{ remote: link.remote, version: link.version, event }] })
    })
    const action = await linkedCalDAV(
      db,
      {
        settings: configured({ caldav: { origin, generation: account, apiKey: password } }),
        active: () => true,
        signal: new AbortController().signal,
        verify: async () => {
          if (reads === 2 && ++checks === 2) vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16000)
          return true
        },
      },
      target,
      local.id,
    )
    const preview = await action.deletion()
    await expect(preview.apply()).rejects.toThrow()
    expect(checks).toBe(2)
    expect(await db.tasks.count()).toBe(1)
    expect(!!(await db.taskLinks.get(local.id))?.write).toBe(pending)
  },
)
