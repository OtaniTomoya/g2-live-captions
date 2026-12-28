// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { calculatePKCECodeChallenge } from 'oauth4webapi'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { DRIVE_SCOPE, driveClient } from '../src/calendar-connection'
import { loadSettings, newResetId, redact, withoutKeys } from '../src/config'
import { CALENDAR_WORKERS, DRIVE_WORKERS, driveOrigin } from '../src/providers'
import { $, click, configured, disabled, harness, input, settle, top } from './helpers/ui'

const origin = 'https://drive.invalid'
const workers = DRIVE_WORKERS as Set<string>
const envelope = 'A'.repeat(16) + '.' + 'b'.repeat(32)
const record = { origin, envelope, generation: newResetId() }
const start = () => ({ code: 'A'.repeat(12), expires: Date.now() + 300000 })
const token = { access: 'access-fixture', scope: DRIVE_SCOPE, envelope, expiresIn: 60 }
const response = (value: unknown) => new Response(JSON.stringify(value))
const submit = () => $('[data-testid="drive-submit"]')
const field = () => $('[data-field="driveCode"]')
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
  const h = await harness({ ...configured(), drive: saved ? record : null })
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-drive"]'))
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
  expect(saved.drive).toMatchObject({ origin, envelope })
  for (const secret of [verifier, token.access, envelope]) {
    expect(top().innerHTML).not.toContain(secret)
    expect(JSON.stringify(withoutKeys(saved))).not.toContain(secret)
  }
  expect(redact(envelope, saved)).toBe('***')
  expect(JSON.stringify(h.kv.data)).not.toContain(token.access)
  expect(JSON.stringify(h.kv.data)).not.toContain(verifier)
  expect(await driveClient(h.env.store).token()).toBe(token.access)
  expect(send).toHaveBeenCalledTimes(2)
  send.mockResolvedValueOnce(response({ revoked: true }))
  await click($('[data-testid="drive-remove"]'))
  await vi.waitFor(() => expect(top().textContent).toContain('連携を解除しました'))
  expect(send.mock.calls[2]?.[0]).toBe(origin + '/revoke')
  expect((await loadSettings(h.kv)).drive).toBeNull()
  await expect(driveClient(h.env.store).token()).rejects.toThrow()
})

it('refuses the calendar scope and leaves no Drive connection', async () => {
  const h = await begin()
  await input(field(), 'BBBBBBBB')
  send.mockResolvedValueOnce(
    response({ ...token, scope: 'https://www.googleapis.com/auth/calendar.events.owned.readonly' }),
  )
  await click(submit())
  await vi.waitFor(() => expect(top().textContent).toContain('連携を確認できません'))
  expect((await loadSettings(h.kv)).drive).toBeNull()
})
it('does not refresh from private mode and permits revocation', async () => {
  const h = await page(true)
  await h.store.update((s) => ({ ...s, privateMode: true }))
  await expect(driveClient(h.env.store).token()).rejects.toThrow()
  expect(send).not.toHaveBeenCalled()
  send.mockResolvedValueOnce(response({ revoked: true }))
  await click($('[data-testid="drive-remove"]'))
  await vi.waitFor(() => expect(h.store.get().settings.drive).toBeNull())
  expect(send.mock.calls.map(([url]) => url)).toEqual([origin + '/revoke'])
})
it('rejects the same host for both integrations', async () => {
  const shared = CALENDAR_WORKERS as Set<string>
  shared.add(origin)
  try {
    expect(driveOrigin()).toBeUndefined()
  } finally {
    shared.delete(origin)
  }
})

it('cancels in-flight renewal on privacy change even after returning to normal mode', async () => {
  const h = await page(true)
  send.mockImplementationOnce(() => new Promise(() => {}))
  const pending = expect(driveClient(h.env.store).token()).rejects.toThrow()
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
      drive: record,
      calendar: { ...record, origin: other, envelope: 'Z'.repeat(16) + '.' + 'x'.repeat(32) },
    })
    send.mockImplementation(async (url) =>
      String(url).startsWith(origin) ? new Response('', { status: 403 }) : response({ revoked: true }),
    )
    await h.env.deleteAll()
    await settle()
    expect(send.mock.calls.map(([url]) => url).sort()).toEqual([other + '/revoke', origin + '/revoke'])
    const message = h.overlays.toasts.at(-1)?.message
    expect(message).toContain('ドライブの許可')
    expect(message).not.toContain('カレンダーの許可')
    expect(await loadSettings(h.kv)).toMatchObject({ calendar: null, drive: null })
  } finally {
    shared.delete(other)
  }
})
