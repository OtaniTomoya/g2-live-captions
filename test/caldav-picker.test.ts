// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { $, click, configured, disabled, harness, input, ion, settle, top } from './helpers/ui'

const account = crypto.randomUUID()

import { CALDAV_ORIGINS } from '../src/providers'

const origin = 'https://tasks.example.invalid'
const allowed = CALDAV_ORIGINS as Set<string>
const record = { origin, generation: account, apiKey: 'g2cal_' + 'A'.repeat(43) }
const entry = { id: 'one', name: '仕事', component: 'VTODO' }
function row({ id, name, component } = entry) {
  return (
    '<d:response><d:href>/tasks/' +
    (id ? id + '/' : '') +
    '</d:href><d:propstat><d:prop><d:displayname>' +
    name +
    '</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><c:supported-calendar-component-set><c:comp name="' +
    component +
    '"/></c:supported-calendar-component-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>'
  )
}
const root = row({ ...entry, id: '' })
const xml = (body: string) =>
  new Response('<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">' + body + '</d:multistatus>', {
    status: 207,
    headers: { 'Content-Type': 'text/xml' },
  })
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
  const h = await harness(configured({ caldav: record }))
  const send = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', send)
  await h.db.caldavEpoch.put({ id: 'current', revision: account })
  h.env.nav.selectTab('settings')
  await settle()
  await click(byId('nav-caldav'))
  await ready('lists-open')
  await click(byId('lists-open'))
  expect(send).not.toHaveBeenCalled()
  return { ...h, send }
}
it('excludes event lists, verifies the chosen same-name list and clears offline', async () => {
  const { db, send, overlays } = await open()
  const second = row({ ...entry, id: 'two' })
  send
    .mockResolvedValueOnce(
      xml(root + row() + row({ ...entry, id: 'events', name: '予定名', component: 'VEVENT' }) + second),
    )
    .mockResolvedValueOnce(xml(second))
  await click(byId('lists-load'))
  await ready('list-2')
  expect(top().textContent).not.toContain('予定名')
  overlays.confirmAnswers.push(false)
  await click(byId('list-2'))
  expect(send).toHaveBeenCalledOnce()
  await click(byId('list-2'))
  await ready('lists-open')
  expect(await db.taskSelections.get('caldav')).toMatchObject({ list: 'two', account })
  expect(send.mock.calls.map(([url]) => url)).toEqual([origin + '/tasks/', origin + '/tasks/two/'])
  expect(top().textContent).not.toContain(entry.name)
  await click(byId('lists-open'))
  await click(byId('lists-clear'))
  await ready('lists-open')
  expect(await db.taskSelections.count()).toBe(0)
  expect(send).toHaveBeenCalledTimes(2)
})
it.each([{ component: 'VEVENT' }, { name: '変更' }, { id: 'different' }])(
  'preserves the previous collection after %j',
  async (patch) => {
    const { db, send } = await open()
    const initial = {
      service: 'caldav' as const,
      account,
      list: 'old',
      generation: crypto.randomUUID(),
      importStamp: crypto.randomUUID(),
    }
    await db.taskSelections.put(initial)
    await ready('lists-clear')
    send.mockResolvedValueOnce(xml(root + row())).mockResolvedValueOnce(xml(row({ ...entry, ...patch })))
    await click(byId('lists-load'))
    await ready('list-1')
    await click(byId('list-1'))
    await vi.waitFor(() => expect(top().textContent).toContain('リストが変わりました'))
    expect(await db.taskSelections.get('caldav')).toEqual(initial)
    expect(top().textContent).not.toContain(entry.name)
  },
)
it.each(['hide', 'revoke', 'private'])('discards collection names and pending confirmation on %s', async (reason) => {
  const { db, send, overlays, store } = await open()
  send.mockResolvedValueOnce(xml(root + row()))
  await click(byId('lists-load'))
  await ready('list-1')
  const prompt = vi
    .spyOn(overlays, 'confirm')
    .mockImplementationOnce(
      ({ signal }) => new Promise((resolve) => signal?.addEventListener('abort', () => resolve(true), { once: true })),
    )
  await click(byId('list-1'))
  if (reason === 'hide') window.dispatchEvent(new Event('pagehide'))
  else if (reason === 'revoke') await db.caldavEpoch.put({ id: 'current', revision: null })
  else await store.update((s) => ({ ...s, privateMode: true }))
  await vi.waitFor(() => expect(prompt.mock.calls[0]?.[0].signal?.aborted).toBe(true))
  expect(top().textContent).not.toContain(entry.name)
  expect(await db.taskSelections.count()).toBe(0)
  expect(send).toHaveBeenCalledOnce()
})

import { commitChoice, reviewChoice } from '../src/task-choice'
import { TaskExpired } from '../src/tasks'

it('checks the approved selection and connection at commit and leaves Google alone', async () => {
  const { db } = await open()
  const active = () => true
  const target = { account, list: 'one' }
  const review = () => reviewChoice(db, account, 'caldav')
  await commitChoice(db, await review(), target, active)
  const approved = await review()
  const pending = { id: crypto.randomUUID(), local: 'task', revision: 1 }
  await db.taskSelections.update('caldav', { pending })
  const current = await review()
  expect(current.unresolved).toBe(1)
  await commitChoice(db, current, target, active)
  for (const next of [null, { account, list: 'two' }]) {
    await expect(commitChoice(db, approved, next, active)).rejects.toThrow(TaskExpired)
  }
  await db.caldavEpoch.put({ id: 'current', revision: null })
  await expect(commitChoice(db, current, null, active)).rejects.toThrow(TaskExpired)
  expect((await db.taskSelections.get('caldav'))?.pending).toEqual(pending)
  expect(await db.taskSelections.get('google')).toBeUndefined()
})

import { SETTINGS_STORAGE_KEY } from '../src/config'

it('keeps the selection when native settings change during offline removal confirmation', async () => {
  const { db, kv, overlays, send } = await open()
  const initial = {
    service: 'caldav' as const,
    account,
    list: 'old',
    generation: crypto.randomUUID(),
    importStamp: crypto.randomUUID(),
  }
  await db.taskSelections.put(initial)
  await ready('lists-clear')
  vi.spyOn(overlays, 'confirm').mockImplementationOnce(async () => {
    await kv.set(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({ ...JSON.parse(kv.data[SETTINGS_STORAGE_KEY]!), privateMode: true }),
    )
    return true
  })
  await click(byId('lists-clear'))
  await vi.waitFor(() => expect(top().textContent).toMatch(/処理できません|選択を解除しました/))
  expect(await db.taskSelections.get('caldav')).toEqual(initial)
  expect(send).not.toHaveBeenCalled()
})

it('connects and selects, then forgets the list offline without revealing its name after closing', async () => {
  allowed.add(origin)
  vi.stubGlobal('origin', 'https://app.example.org')
  const h = await harness(configured())
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(xml(root + row()))
    .mockResolvedValueOnce(xml(root + row()))
    .mockResolvedValueOnce(xml(row()))
  vi.stubGlobal('fetch', send)
  h.env.nav.selectTab('settings')
  await settle()
  await click(byId('nav-caldav'))
  await click($('[data-caldav=setup]'))
  await input($('[data-caldav=token]'), record.apiKey)
  await ion($('[data-caldav=consent]'), 'ionChange', { checked: true })
  await click($('[data-caldav=connect]'))
  await ready('lists-open')
  expect(top().textContent).not.toContain(entry.name)
  await click(byId('lists-open'))
  await click(byId('lists-load'))
  await ready('list-1')
  await click(byId('list-1'))
  await ready('lists-open')
  expect(await h.db.taskSelections.get('caldav')).toMatchObject({
    list: entry.id,
    account: h.store.get().settings.caldav?.generation,
  })
  expect(top().textContent).not.toContain(entry.name)
  expect(top().textContent).not.toContain(record.apiKey)
  await click($('[data-caldav=disconnect]'))
  await click($('[data-caldav=forget]'))
  await vi.waitFor(() => expect(h.store.get().settings.caldav).toBeNull())
  expect(await h.db.taskSelections.get('caldav')).toBeUndefined()
  expect(send).toHaveBeenCalledTimes(3)
})

it.each(['during listing', 'during confirmation'] as const)(
  'rejects stale list results and approval %s',
  async (reason) => {
    const { db, send, overlays } = await open()
    const change = () =>
      db.taskSelections.put({
        service: 'caldav',
        account,
        list: 'other',
        generation: crypto.randomUUID(),
        importStamp: crypto.randomUUID(),
      })
    send
      .mockImplementationOnce(async () => {
        if (reason === 'during listing') await change()
        return xml(root + row())
      })
      .mockResolvedValueOnce(xml(row()))
    await click(byId('lists-load'))
    if (reason === 'during confirmation') {
      await ready('list-1')
      vi.spyOn(overlays, 'confirm').mockImplementationOnce(async () => {
        await change()
        return true
      })
      await click(byId('list-1'))
    }
    await ready('lists-clear')
    await ready('lists-load')
    expect(top().textContent).not.toContain(entry.name)
    expect(send).toHaveBeenCalledOnce()
    expect((await db.taskSelections.get('caldav'))?.list).toBe('other')
  },
)
