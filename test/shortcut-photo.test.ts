import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as photos from '../src/chat-photo'
import { isAllowedOrigin, networkWhitelist, PHOTO_WORKERS, SCRIPT_WORKERS, shortcutOrigin } from '../src/providers'
import { receiveShortcut } from '../src/shortcut-photo'
import { jpeg } from './browser-jpeg'

const site = 'https://photo.invalid'
const origins = PHOTO_WORKERS as Set<string>
const other = SCRIPT_WORKERS as Set<string>
const fake = vi.fn<typeof fetch>()
const raw = new Uint8Array(32).fill(1)
const receipt = 'g2pr_' + btoa(String.fromCharCode(...raw)).slice(0, -1)
async function encrypted() {
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, jpeg())
  return Uint8Array.of(...iv, ...new Uint8Array(ciphertext))
}
const reply = (body: Uint8Array<ArrayBuffer>) =>
  new Response(body, { headers: { 'Content-Type': 'application/octet-stream' } })
const get = (code = receipt, discard = false, signal = new AbortController().signal) =>
  receiveShortcut(site, code, discard, signal, () => true)
beforeEach(() => {
  vi.stubGlobal('origin', 'https://app.invalid')
  vi.stubGlobal('fetch', fake.mockReset())
  origins.add(site)
})
afterEach(() => {
  origins.delete(site)
  other.delete(site)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
it('separates the configured service and refuses changed or overlapping hosts', async () => {
  expect(shortcutOrigin()).toBe(site)
  expect(networkWhitelist()).toContain(site)
  expect(isAllowedOrigin(site, 'llm')).toBe(false)
  expect(isAllowedOrigin(site, 'stt')).toBe(false)
  other.add(site)
  expect(shortcutOrigin()).toBeUndefined()
  await get()
  other.delete(site)
  origins.delete(site)
  expect(shortcutOrigin()).toBeUndefined()
  await get()
  expect(fake).not.toHaveBeenCalled()
})
it('sends only the receipt, re-encodes before deletion, and warns on failed deletion', async () => {
  fake.mockResolvedValueOnce(reply(await encrypted())).mockRejectedValueOnce(Error(receipt))
  const prepare = vi.spyOn(photos, 'preparePhoto').mockImplementation(async (file) => {
    expect(await file.arrayBuffer()).toEqual(jpeg())
    expect(fake).toHaveBeenCalledOnce()
    return 'redrawn'
  })
  expect(await get()).toEqual({ photo: 'redrawn', warning: expect.stringContaining('削除') })
  expect(prepare).toHaveBeenCalledOnce()
  expect(fake).toHaveBeenCalledTimes(2)
  for (const [i, method] of ['GET', 'DELETE'].entries()) {
    expect(fake).toHaveBeenNthCalledWith(
      i + 1,
      site + '/photo',
      expect.objectContaining({
        method,
        headers: { 'x-photo-receipt': receipt },
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
      }),
    )
  }
})
it('discards by receipt without downloading', async () => {
  fake.mockResolvedValueOnce(new Response(null, { status: 204 }))
  expect(await get(receipt, true)).toEqual({ deleted: true })
  expect(fake).toHaveBeenCalledOnce()
  expect(fake.mock.calls[0]?.[1]?.method).toBe('DELETE')
})
it('refuses malformed, wrong-purpose and noncanonical secrets', async () => {
  for (const code of ['', receipt + 'a', receipt.slice(0, -1) + 'B', receipt.replace('g2pr', 'g2pw')])
    expect(await get(code)).toHaveProperty('error')
  expect(fake).not.toHaveBeenCalled()
})
it('refuses tampered or oversized bodies before decode and never deletes on failure', async () => {
  const bad = await encrypted()
  bad[0] = (bad[0] ?? 0) ^ 1
  const prepare = vi.spyOn(photos, 'preparePhoto')
  for (const body of [bad, new Uint8Array(1048576 + 29)]) {
    fake.mockResolvedValueOnce(reply(body))
    expect(await get()).toHaveProperty('error')
  }
  expect(fake).toHaveBeenCalledTimes(2)
  expect(prepare).not.toHaveBeenCalled()
})
it('does not delete or attach after leaving during preparation', async () => {
  const c = new AbortController()
  fake.mockResolvedValueOnce(reply(await encrypted()))
  vi.spyOn(photos, 'preparePhoto').mockImplementation(async () => {
    c.abort()
    return 'late'
  })
  expect(await get(receipt, false, c.signal)).toHaveProperty('error')
  expect(fake).toHaveBeenCalledOnce()
})
it.each([
  'https://api.openai.com',
  'https://api.deepgram.com',
  'https://www.googleapis.com',
  'https://app.invalid',
  'https://127.0.0.1',
  'https://device.localhost',
  'http://photo.invalid',
  'https://user@photo.invalid',
  'https://photo.invalid:8443',
  site + '/photo',
  site + '?a=1',
  site + '#receipt',
])('never sends a receipt to %s', async (value) => {
  origins.delete(site)
  origins.add(value)
  try {
    expect(shortcutOrigin()).toBeUndefined()
    expect(await receiveShortcut(value, receipt, false, new AbortController().signal, () => true)).toHaveProperty(
      'error',
    )
    expect(fake).not.toHaveBeenCalled()
  } finally {
    origins.delete(value)
  }
})
it.each([404, 429, 503])('shows a fixed message without copying the response for %i', async (status) => {
  fake.mockResolvedValueOnce(new Response(receipt, { status }))
  const result = await get()
  expect(result).toHaveProperty('error')
  expect(JSON.stringify(result)).not.toContain(receipt)
  expect(fake).toHaveBeenCalledOnce()
})
it('never acknowledges failed preparation', async () => {
  fake.mockResolvedValueOnce(reply(await encrypted()))
  vi.spyOn(photos, 'preparePhoto').mockRejectedValueOnce(Error(receipt))
  const result = await get()
  expect(result).toHaveProperty('error')
  expect(JSON.stringify(result)).not.toContain(receipt)
  expect(fake).toHaveBeenCalledOnce()
})
it('bounds a stalled key import and permits a fresh attempt', async () => {
  const bytes = await encrypted()
  fake
    .mockResolvedValueOnce(reply(bytes))
    .mockResolvedValueOnce(reply(bytes))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  const timeout = new AbortController()
  const clock = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal)
  const stalled = vi.spyOn(crypto.subtle, 'importKey').mockImplementationOnce(() => new Promise(() => {}))
  const task = get()
  await vi.waitFor(() => expect(stalled).toHaveBeenCalledOnce())
  expect(clock).toHaveBeenCalledWith(15000)
  timeout.abort()
  await expect(task).resolves.toHaveProperty('error')
  expect(fake).toHaveBeenCalledOnce()
  vi.spyOn(photos, 'preparePhoto').mockResolvedValue('ready')
  await expect(get()).resolves.toEqual({ photo: 'ready' })
})
