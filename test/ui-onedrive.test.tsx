// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { calculatePKCECodeChallenge } from 'oauth4webapi'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { ONEDRIVE_SCOPE, oneDriveClient } from '../src/calendar-connection'
import { loadSettings, newResetId, redact, withoutKeys } from '../src/config'
import { CALENDAR_WORKERS, ONEDRIVE_WORKERS, oneDriveOrigin } from '../src/providers'
import { $, click, configured, disabled, harness, input, settle, top } from './helpers/ui'

const origin = 'https://onedrive.invalid'
const workers = ONEDRIVE_WORKERS as Set<string>
const envelope = 'A'.repeat(16) + '.' + 'b'.repeat(32)
const record = { origin, envelope, generation: newResetId() }
const start = () => ({ code: 'A'.repeat(12), expires: Date.now() + 300000 })
const token = { access: 'access-fixture', scope: ONEDRIVE_SCOPE, envelope, expiresIn: 60 }
const response = (value: unknown) => new Response(JSON.stringify(value))
const submit = () => $('[data-testid="onedrive-submit"]')
const field = () => $('[data-field="onedriveCode"]')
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
  const h = await harness({ ...configured(), onedrive: saved ? record : null })
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-onedrive"]'))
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
  expect(top().textContent).not.toContain('Google')
  expect(top().textContent).toContain('Microsoft')
  expect(top().textContent).toContain('ブラウザで保存先のアカウントを確認')
  expect(top().textContent).toContain('許可後55秒以内')
  expect(top().textContent).toContain('管理者の承認')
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
  expect(top().textContent).toContain('許可が失効した場合')
  expect(saved.onedrive).toMatchObject({ origin, envelope })
  for (const secret of [verifier, token.access, envelope]) {
    expect(top().innerHTML).not.toContain(secret)
    expect(JSON.stringify(withoutKeys(saved))).not.toContain(secret)
  }
  expect(redact(envelope, saved)).toBe('***')
  expect(JSON.stringify(h.kv.data)).not.toContain(token.access)
  expect(JSON.stringify(h.kv.data)).not.toContain(verifier)
  expect(await oneDriveClient(h.env.store).token()).toBe(token.access)
  expect(send).toHaveBeenCalledTimes(2)

  await click($('[data-testid="onedrive-remove"]'))
  await vi.waitFor(() => expect(top().textContent).toContain('連携を解除しました'))
  expect(send).toHaveBeenCalledTimes(2)
  expect((await loadSettings(h.kv)).onedrive).toBeNull()
  await expect(oneDriveClient(h.env.store).token()).rejects.toThrow()
})

it.each([
  'https://www.googleapis.com/auth/calendar.events.owned.readonly',
  'https://www.googleapis.com/auth/drive.file',
  'Files.ReadWrite.All',
])('refuses unrelated authorization %s', async (scope) => {
  const h = await begin()
  await input(field(), 'BBBBBBBB')
  send.mockResolvedValueOnce(response({ ...token, scope }))
  await click(submit())
  await vi.waitFor(() => expect(top().textContent).toContain('連携を確認できません'))
  expect((await loadSettings(h.kv)).onedrive).toBeNull()
})
it('does not refresh from private mode and permits revocation', async () => {
  const h = await page(true)
  await h.store.update((s) => ({ ...s, privateMode: true }))
  await expect(oneDriveClient(h.env.store).token()).rejects.toThrow()
  expect(send).not.toHaveBeenCalled()

  await click($('[data-testid="onedrive-remove"]'))
  await vi.waitFor(() => expect(h.store.get().settings.onedrive).toBeNull())
  expect(send).not.toHaveBeenCalled()
})
it('rejects the same host for both integrations', async () => {
  const shared = CALENDAR_WORKERS as Set<string>
  shared.add(origin)
  try {
    expect(oneDriveOrigin()).toBeUndefined()
  } finally {
    shared.delete(origin)
  }
})

it('cancels in-flight renewal on privacy change even after returning to normal mode', async () => {
  const h = await page(true)
  send.mockImplementationOnce(() => new Promise(() => {}))
  const pending = expect(oneDriveClient(h.env.store).token()).rejects.toThrow()
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
  const signal = send.mock.calls[0]![1]!.signal!
  await h.store.update((s) => ({ ...s, privateMode: true }))
  expect(signal.aborted).toBe(true)
  await h.store.update((s) => ({ ...s, privateMode: false }))
  await pending
})

it('erases local grants and explains Microsoft removal without calling a revoke endpoint', async () => {
  const h = await page(true)
  await h.env.deleteAll()
  await settle()
  expect(send).not.toHaveBeenCalled()
  expect((await loadSettings(h.kv)).onedrive).toBeNull()
  expect(h.overlays.toasts.at(-1)?.message).toContain('MicrosoftアカウントでOneDriveの許可')
})
function defer<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
it('rejects renewal queued behind a replacement and keeps the new connection', async () => {
  const h = await page(true)
  const gate = defer<boolean>()
  const updated = { ...record, generation: newResetId() }
  const set = h.kv.set
  vi.spyOn(h.kv, 'set').mockImplementationOnce(async (k, v) => {
    await gate.promise
    return set(k, v)
  })
  const write = h.store.update((s) => ({ ...s, onedrive: updated }))
  send.mockResolvedValueOnce(response(token))
  const queued = vi.spyOn(h.env.store, 'rotateCalendar')
  const pending = expect(oneDriveClient(h.env.store).token()).rejects.toThrow()
  await vi.waitFor(() => expect(queued).toHaveBeenCalled())
  gate.resolve(true)
  await write
  await pending
  expect((await loadSettings(h.kv)).onedrive).toEqual(updated)
})
it('does not publish a token after a failed native write', async () => {
  const h = await begin()
  vi.spyOn(h.kv, 'set').mockResolvedValueOnce(false)
  send.mockResolvedValueOnce(response(token))
  await input(field(), 'BBBBBBBB')
  await click(submit())
  await vi.waitFor(() => expect(top().textContent).toContain('連携を確認できません'))
  expect(h.store.get().settings.onedrive).toBeNull()
  await expect(oneDriveClient(h.env.store).token()).rejects.toThrow()
})

it('keeps the generation and stores only the rotated OneDrive envelope on refresh', async () => {
  const h = await page(true)
  const rotated = envelope + 'dddd'
  send.mockResolvedValueOnce(response({ ...token, envelope: rotated }))
  const client = oneDriveClient(h.env.store)
  expect(await Promise.all([client.token(), client.token()])).toEqual([token.access, token.access])
  expect(send.mock.calls.map(([url]) => url)).toEqual([origin + '/refresh'])
  expect((send.mock.calls[0]![1]!.body as URLSearchParams).get('envelope')).toBe(envelope)
  expect(await loadSettings(h.kv)).toMatchObject({
    calendar: null,
    drive: null,
    onedrive: { ...record, envelope: rotated },
  })
  expect(redact(rotated, h.store.get().settings)).toBe('***')
})
it('discards a pending confirmation when privacy changes even if the response succeeds later', async () => {
  const h = await begin()
  const pending = defer<Response>()
  send.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(response({}))
  await input(field(), 'BBBBBBBB')
  await click(submit())
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
  await h.store.update((s) => ({ ...s, privateMode: true }))
  expect(send.mock.calls[1]![1]!.signal!.aborted).toBe(true)
  await h.store.update((s) => ({ ...s, privateMode: false }))
  pending.resolve(response(token))
  await settle()
  expect((await loadSettings(h.kv)).onedrive).toBeNull()
  await expect(oneDriveClient(h.env.store).token()).rejects.toThrow()
})

it('announces manual Microsoft removal before starting an irreversible erase', async () => {
  const h = await harness({ ...configured(), onedrive: record })
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-data"]'))
  h.overlays.confirmAnswers.push(false)
  await click($('[data-testid="delete-all"]'))
  for (const message of [top().textContent, h.overlays.confirmMessages.at(-1)])
    expect(message).toContain('MicrosoftアカウントでOneDriveの許可')
  expect(send).not.toHaveBeenCalled()
})
