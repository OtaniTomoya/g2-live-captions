// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { calculatePKCECodeChallenge } from 'oauth4webapi'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { googleTasksClient, TASKS_SCOPE } from '../src/calendar-connection'
import { loadSettings, newResetId, redact, withoutKeys } from '../src/config'
import { CALENDAR_WORKERS, TASKS_WORKERS, tasksOrigin } from '../src/providers'
import { $, click, configured, disabled, harness, input, settle, top } from './helpers/ui'

const origin = 'https://tasks.invalid'
const workers = TASKS_WORKERS as Set<string>
const envelope = 'A'.repeat(16) + '.' + 'b'.repeat(32)
const record = { origin, envelope, generation: newResetId() }
const start = () => ({ code: 'A'.repeat(12), expires: Date.now() + 300000 })
const token = { access: 'access-fixture', scope: TASKS_SCOPE, envelope, expiresIn: 60 }
const response = (value: unknown) => new Response(JSON.stringify(value))
const submit = () => $('[data-testid="googleTasks-submit"]')
const field = () => $('[data-field="googleTasksCode"]')
const send = vi.fn<typeof fetch>()
beforeEach(() => {
  workers.add(origin)
  vi.stubGlobal('origin', 'https://app.invalid')
  vi.stubGlobal('fetch', send.mockReset())
})
afterEach(() => {
  workers.delete(origin)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
async function page(saved = false) {
  const h = await harness({ ...configured(), googleTasks: saved ? record : null })
  if (saved) await h.db.googleTasksEpoch.put({ id: 'current', revision: record.generation })
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-googleTasks"]'))
  return h
}
async function begin() {
  const h = await page()
  send.mockResolvedValueOnce(response(start()))
  await click(submit())
  await vi.waitFor(() => expect(top().textContent).toContain(start().code))
  return h
}
it('pairs by S256 with a single explicit exchange and saves only the bound envelope', async () => {
  const h = await begin()
  expect(top().textContent).toContain('すべてのリスト')
  expect(top().textContent).toContain(origin + '/connect')
  await input(field(), '11111111')
  expect(disabled(submit())).toBe(true)
  await input(field(), 'bbbbbbbb')
  send.mockResolvedValueOnce(response(token))
  submit().click()
  submit().click()
  await vi.waitFor(() => expect(top().textContent).toContain('連携しました'))
  expect(send.mock.calls.map((c) => c[0])).toEqual([origin + '/start', origin + '/finish'])
  for (const [, options] of send.mock.calls)
    expect(options).toMatchObject({
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      cache: 'no-store',
      method: 'POST',
      headers: { 'X-G2-Pair': '1' },
    })
  const fields = send.mock.calls[1]?.[1]?.body as URLSearchParams
  const verifier = fields.get('verifier')!
  expect(verifier).toHaveLength(43)
  expect(Object.fromEntries(fields)).toEqual({ code: start().code, confirmation: 'BBBBBBBB', verifier })
  expect(Object.fromEntries(send.mock.calls[0]![1]!.body as URLSearchParams)).toEqual({
    challenge: await calculatePKCECodeChallenge(verifier),
  })
  const saved = await loadSettings(h.kv)
  expect(saved.googleTasks).toMatchObject({ origin, envelope })
  for (const secret of [verifier, token.access, envelope]) {
    expect(top().innerHTML).not.toContain(secret)
    expect(JSON.stringify(withoutKeys(saved))).not.toContain(secret)
  }
  expect(redact(envelope, saved)).toBe('***')
  expect(JSON.stringify(h.kv.data)).not.toContain(token.access)
  expect(JSON.stringify(h.kv.data)).not.toContain(verifier)
  expect(await googleTasksClient(h.env.store).token()).toBe(token.access)
  expect(send).toHaveBeenCalledTimes(2)
  send.mockResolvedValueOnce(response({ revoked: true }))
  await click($('[data-testid="googleTasks-remove"]'))
  await vi.waitFor(() => expect(top().textContent).toContain('連携を解除しました'))
  expect(send.mock.calls[2]?.[0]).toBe(origin + '/revoke')
  expect((await loadSettings(h.kv)).googleTasks).toBeNull()
  await expect(googleTasksClient(h.env.store).token()).rejects.toThrow()
})

it('refuses the calendar scope and leaves no Tasks connection', async () => {
  const h = await begin()
  expect(top().textContent).toContain('すべてのリスト')
  await input(field(), 'BBBBBBBB')
  send.mockResolvedValueOnce(
    response({ ...token, scope: 'https://www.googleapis.com/auth/calendar.events.owned.readonly' }),
  )
  await click(submit())
  await vi.waitFor(() => expect(top().textContent).toContain('連携を確認できません'))
  expect((await loadSettings(h.kv)).googleTasks).toBeNull()
})
it('does not refresh from private mode and permits revocation', async () => {
  const h = await page(true)
  await h.store.update((s) => ({ ...s, privateMode: true }))
  await expect(googleTasksClient(h.env.store).token()).rejects.toThrow()
  expect(send).not.toHaveBeenCalled()
  send.mockResolvedValueOnce(response({ revoked: true }))
  await click($('[data-testid="googleTasks-remove"]'))
  await vi.waitFor(() => expect(h.store.get().settings.googleTasks).toBeNull())
  expect(send.mock.calls.map(([url]) => url)).toEqual([origin + '/revoke'])
})
it('rejects the same host for both integrations', async () => {
  const shared = CALENDAR_WORKERS as Set<string>
  shared.add(origin)
  try {
    expect(tasksOrigin()).toBeUndefined()
  } finally {
    shared.delete(origin)
  }
})

it('cancels in-flight renewal on privacy change even after returning to normal mode', async () => {
  const h = await page(true)
  send.mockImplementationOnce(() => new Promise(() => {}))
  const pending = expect(googleTasksClient(h.env.store).token()).rejects.toThrow()
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
  const signal = send.mock.calls[0]![1]!.signal!
  await h.store.update((s) => ({ ...s, privateMode: true }))
  expect(signal.aborted).toBe(true)
  await h.store.update((s) => ({ ...s, privateMode: false }))
  await pending
})
it('revokes both services on erase, and reports the one that failed', async () => {
  const other = 'https://calendar.invalid'
  const shared = CALENDAR_WORKERS as Set<string>
  shared.add(other)
  try {
    const h = await harness({
      ...configured(),
      googleTasks: record,
      calendar: { ...record, origin: other, envelope: 'Z'.repeat(16) + '.' + 'x'.repeat(32) },
    })
    send.mockImplementation(async (url) =>
      String(url).startsWith(origin) ? new Response('', { status: 403 }) : response({ revoked: true }),
    )
    await h.env.deleteAll()
    await settle()
    expect(send.mock.calls.map(([url]) => url).sort()).toEqual([other + '/revoke', origin + '/revoke'])
    const message = h.overlays.toasts.at(-1)?.message
    expect(message).toContain('Google Tasksの許可')
    expect(message).not.toContain('カレンダーの許可')
    expect(await loadSettings(h.kv)).toMatchObject({ calendar: null, googleTasks: null })
  } finally {
    shared.delete(other)
  }
})
it.each([false, true])('rejects a late renewal after disconnection, reconnect=%s', async (reconnect) => {
  const h = await page(true)
  let release!: (r: Response) => void
  send.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        release = resolve
      }),
  )
  const pending = expect(googleTasksClient(h.env.store).token()).rejects.toThrow()
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
  await h.store.update((s) => ({ ...s, googleTasks: null }))
  const next = reconnect ? { origin, envelope: 'C'.repeat(16) + '.' + 'd'.repeat(32), generation: newResetId() } : null
  if (next) await h.store.update((s) => ({ ...s, googleTasks: next }))
  const before = structuredClone(h.kv.data)
  const epoch = await h.db.googleTasksEpoch.toArray()
  release(response({ ...token, envelope: 'E'.repeat(16) + '.' + 'f'.repeat(32) }))
  await pending
  expect(h.kv.data).toEqual(before)
  expect(await h.db.googleTasksEpoch.toArray()).toEqual(epoch)
  expect(h.store.get().settings.googleTasks).toEqual(next)
  expect(googleTasksClient(h.env.store).validAccess(token.access)).toBe(false)
})

import { selectGoogleTaskList } from '../src/google-task-account'
import { googleTaskLists } from '../src/google-task-lists'

it('binds the selected list only after renewing the separate Tasks grant', async () => {
  const h = await page(true)
  const client = googleTasksClient(h.env.store)
  const entry = { id: 'inbox', title: '仕事' }
  send
    .mockResolvedValueOnce(response(token))
    .mockResolvedValueOnce(response({ kind: 'tasks#taskLists', items: [entry] }))
    .mockResolvedValueOnce(response(entry))
  const access = await client.token()
  const settings = h.store.get().settings
  const current = (account: string) =>
    account === h.store.get().settings.googleTasks?.generation && client.validAccess(access)
  const result = await googleTaskLists({
    account: record.generation,
    token: access,
    settings,
    signal: new AbortController().signal,
    current,
  })()
  if ('error' in result) throw Error(result.error)
  const target = await result.items[0]!.confirm()
  if ('error' in target) throw Error(target.error)
  const saved = await selectGoogleTaskList(h.db, undefined, target, () => current(target.account))
  expect(saved).toMatchObject({ account: record.generation, list: entry.id })
  expect(send.mock.calls.map(([url]) => url)).toEqual([
    origin + '/refresh',
    'https://tasks.googleapis.com/tasks/v1/users/@me/lists?maxResults=100',
    'https://tasks.googleapis.com/tasks/v1/users/@me/lists/inbox',
  ])
  for (const [, init] of send.mock.calls.slice(1)) expect(init?.headers).toEqual({ Authorization: 'Bearer ' + access })
  for (const secret of [entry.title, access, envelope]) expect(JSON.stringify(saved)).not.toContain(secret)
})
it.each(['refresh', 'save'])('rejects renewal when another instance invalidates the grant during %s', async (stage) => {
  const h = await page(true)
  const client = googleTasksClient(h.env.store)
  const invalidate = () => h.db.googleTasksEpoch.put({ id: 'current', revision: null })
  const before = structuredClone(h.kv.data)
  const save = h.kv.set
  vi.spyOn(h.kv, 'set').mockImplementationOnce(async (k, v) => {
    const result = await save(k, v)
    if (stage === 'save') await invalidate()
    return result
  })
  send.mockImplementationOnce(async () => {
    if (stage === 'refresh') await invalidate()
    return response({ ...token, envelope: 'E'.repeat(16) + '.' + 'f'.repeat(32) })
  })
  await expect(client.token()).rejects.toThrow()
  if (stage === 'refresh') expect(h.kv.data).toEqual(before)
  expect(client.validAccess(token.access)).toBe(false)
})
