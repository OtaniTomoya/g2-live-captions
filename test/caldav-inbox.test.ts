// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { account, allowed, body, collection, entry, origin, password, source, xml } from './helpers/caldav'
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
  await ready('tasks-inbox')
  await click(byId('tasks-inbox'))
  expect(send).not.toHaveBeenCalled()
  async function preview(raw = source) {
    send
      .mockResolvedValueOnce(collection())
      .mockResolvedValueOnce(
        xml(entry('a', raw) + entry('b', source.replace('SUMMARY:', 'RRULE:FREQ=DAILY\r\nSUMMARY:'))),
      )
    await ready('tasks-load')
    await click(byId('tasks-load'))
    await ready('task-incoming-0')
    expect(top().textContent).toContain('対象外は1件')
    expect(top().textContent).not.toMatch(/非表示|a\.ics|v1|Google|Todoist/)
    await click(byId('task-incoming-0'))
    await ready('tasks-apply')
    expect(top().textContent).toContain('表示中の1件目')
  }
  async function approve(raw = source) {
    send.mockResolvedValueOnce(collection()).mockResolvedValueOnce(body(raw))
    await click(byId('tasks-apply'))
    await vi.waitFor(() => expect(top().textContent).toContain('端末に反映しました'))
  }
  return { ...h, send, preview, approve }
}
it('creates, completes and reopens one approved CalDAV task', async () => {
  const { db, preview, approve, overlays, send } = await open()
  await preview()
  overlays.confirmAnswers.push(false)
  await click(byId('tasks-apply'))
  await ready('tasks-apply')
  expect(send).toHaveBeenCalledTimes(2)
  expect(await db.tasks.count()).toBe(0)
  await approve()
  const original = (await db.tasks.toArray())[0]!
  expect(original).toMatchObject({ title: '確認', status: 'open', category: '個人', imported: true })
  const done = source.replace('SUMMARY:確認', 'SUMMARY:改訂\r\nSTATUS:COMPLETED')
  await preview(done)
  expect(top().textContent).toContain('外部から取り込み')
  await approve(done)
  expect(await db.tasks.get(original.id)).toMatchObject({ status: 'done', title: '改訂' })
  await preview()
  await approve()
  expect(await db.tasks.get(original.id)).toMatchObject({ status: 'open', title: '確認' })
  expect(await db.taskLinks.count()).toBe(1)
  expect(
    send.mock.calls.every(
      ([url, options]) =>
        String(url).startsWith(origin + '/tasks/work/') && ['GET', 'REPORT', 'PROPFIND'].includes(options!.method!),
    ),
  ).toBe(true)
})
it('does not create after a stale approval', async () => {
  const { db, preview, send } = await open()
  await preview()
  send.mockResolvedValueOnce(collection()).mockResolvedValueOnce(body(source, '"v2"'))
  await click(byId('tasks-apply'))
  await vi.waitFor(() => expect(top().textContent).toContain('反映できませんでした'))
  expect(await db.tasks.count()).toBe(0)
})
it.each(['disconnect', 'hide', 'replace', 'privacy'])('stops approval on %s', async (reason) => {
  const { overlays, db, send, preview } = await open()
  await preview()
  const prompt = vi
    .spyOn(overlays, 'confirm')
    .mockImplementationOnce(
      ({ signal }) => new Promise((resolve) => signal?.addEventListener('abort', () => resolve(true), { once: true })),
    )
  await click(byId('tasks-apply'))
  if (reason === 'hide') window.dispatchEvent(new Event('pagehide'))
  else if (reason === 'privacy') await db.deletion.put({ scope: 'privacy', id: crypto.randomUUID() })
  else if (reason === 'disconnect') await db.caldavEpoch.put({ id: 'current', revision: null })
  else await db.taskSelections.update('caldav', { generation: crypto.randomUUID() })
  await vi.waitFor(() => expect(prompt.mock.calls[0]?.[0].signal?.aborted).toBe(true))
  expect(top().querySelector('[data-testid="tasks-apply"]')).toBeNull()
  expect(await db.tasks.count()).toBe(0)
  expect(send).toHaveBeenCalledTimes(2)
})
it('discards a late task response when disconnected during the confirmation fetch', async () => {
  const { db, send, preview } = await open()
  await preview()
  let release!: (response: Response) => void
  const result = new Promise<Response>((resolve) => {
    release = resolve
  })
  send.mockResolvedValueOnce(collection()).mockReturnValueOnce(result)
  await click(byId('tasks-apply'))
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(4))
  const request = send.mock.calls[3]?.[1]?.signal
  await db.caldavEpoch.put({ id: 'current', revision: null })
  await vi.waitFor(() => expect(request?.aborted).toBe(true))
  release(body())
  await settle()
  expect(top().querySelector('[data-testid="tasks-apply"]')).toBeNull()
  expect(send).toHaveBeenCalledTimes(4)
  expect(await db.tasks.count()).toBe(0)
  expect(await db.taskLinks.count()).toBe(0)
})

it.each([
  [source, '端末からの送信が必要です'],
  [source.replace('SUMMARY:確認', 'SUMMARY:別の変更'), '変更が競合しています'],
  [source.replace('SUMMARY:確認', 'SUMMARY:確認\r\nDUE;VALUE=DATE:20280229'), '端末からの送信が必要です'],
])('shows a blocked comparison without overwriting the local revision %#', async (raw, notice) => {
  const { db, preview, approve, send } = await open()
  await preview()
  await approve()
  const original = (await db.tasks.toArray())[0]!
  await db.tasks.update(original.id, { title: '端末の編集', revision: original.revision + 1 })
  send.mockResolvedValueOnce(collection()).mockResolvedValueOnce(xml(entry('a', raw)))
  await click(byId('tasks-load'))
  await ready('task-incoming-0')
  await click(byId('task-incoming-0'))
  await vi.waitFor(() => expect(top().textContent).toContain(notice))
  expect(top().textContent).toContain('端末の編集')
  expect(top().querySelector('[data-testid="tasks-apply"]')).toBeNull()
  expect(await db.tasks.get(original.id)).toMatchObject({ title: '端末の編集' })
  expect(send).toHaveBeenCalledTimes(6)
})
it('rejects a local edit after preview and keeps the previous baseline', async () => {
  const { db, preview, approve, send } = await open()
  await preview()
  await approve()
  const original = (await db.tasks.toArray())[0]!
  const before = await db.taskLinks.toArray()
  const raw = source.replace('SUMMARY:確認', 'SUMMARY:別の変更')
  await preview(raw)
  await db.tasks.update(original.id, { title: '承認後の編集', revision: original.revision + 1 })
  send.mockResolvedValueOnce(collection()).mockResolvedValueOnce(body(raw))
  await click(byId('tasks-apply'))
  await vi.waitFor(() => expect(top().textContent).toContain('反映できません'))
  expect(await db.tasks.get(original.id)).toMatchObject({ title: '承認後の編集' })
  expect(await db.taskLinks.toArray()).toEqual(before)
})
it('keeps the selected position when two tasks have identical titles', async () => {
  const { db, preview, approve, send, overlays } = await open()
  await preview()
  await approve()
  const other = source.replace('UID:abc', 'UID:def')
  send.mockResolvedValueOnce(collection()).mockResolvedValueOnce(xml(entry() + entry('second', other)))
  await click(byId('tasks-load'))
  await ready('task-incoming-1')
  await click(byId('task-incoming-1'))
  await ready('tasks-apply')
  expect(top().textContent).toContain('表示中の2件目')
  const prompt = vi.spyOn(overlays, 'confirm')
  await approve(other)
  expect(prompt.mock.calls[0]?.[0].message).toContain('表示中の2件目')
  expect(send.mock.calls.at(-1)?.[0]).toBe(origin + '/tasks/work/second.ics')
  expect(await db.taskLinks.count()).toBe(2)
  expect(await db.tasks.count()).toBe(2)
})
it('treats an empty collection as no observations, never as a removal', async () => {
  const { db, preview, approve, send } = await open()
  await preview()
  await approve()
  const before = await db.taskLinks.toArray()
  send.mockResolvedValueOnce(collection()).mockResolvedValueOnce(xml(''))
  await click(byId('tasks-load'))
  await vi.waitFor(() => expect(top().textContent).toContain('表示は0件、対象外は0件'))
  expect(await db.tasks.count()).toBe(1)
  expect(await db.taskLinks.toArray()).toEqual(before)
})
it('rejects a linked import if another import rotates the selection stamp after the final GET', async () => {
  const {
    db,
    preview,
    approve,
    send,
    env: { store },
  } = await open()
  await preview()
  await approve()
  const before = await db.taskLinks.toArray()
  const changed = source.replace('SUMMARY:確認', 'SUMMARY:別版')
  await preview(changed)
  const verify = store.verifyCaldav
  let rotated = false
  vi.spyOn(store, 'verifyCaldav').mockImplementation(async (settings, review) => {
    const ok = await verify(settings, review)
    if (ok && !review && send.mock.calls.length === 8 && !rotated) {
      rotated = true
      await db.taskSelections.update('caldav', { importStamp: crypto.randomUUID() })
    }
    return ok
  })
  send.mockResolvedValueOnce(collection()).mockResolvedValueOnce(body(changed))
  await click(byId('tasks-apply'))
  await vi.waitFor(() => expect(top().textContent).toContain('反映できませんでした'))
  expect(rotated).toBe(true)
  expect(await db.taskLinks.toArray()).toEqual(before)
  expect((await db.tasks.toArray())[0]?.title).toBe('確認')
})
