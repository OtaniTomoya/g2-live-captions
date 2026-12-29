import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { HINDSIGHT_ORIGINS, hindsightOrigin, networkWhitelist, WEBDAV_ORIGINS, webdavOrigin } from '../src/providers'
import { vaultFilename, vaultMarkdown } from '../src/vault'
import { webdav } from '../src/webdav'

const origin = 'https://dav.example.org'
const hosts = WEBDAV_ORIGINS as Set<string>
const other = HINDSIGHT_ORIGINS as Set<string>
const password = 'g2dav_' + 'x'.repeat(43)
const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const note = {
  id: crypto.randomUUID(),
  created: 100,
  sessionId: crypto.randomUUID(),
  incomplete: false,
  speech: '架空の会話',
}
const markdown = vaultMarkdown(note, settings)!
const access = { origin, password, settings, active: () => true, signal: new AbortController().signal }
const probe = { ...access, kind: 'probe' as const, current: async () => true, approved: true, id: crypto.randomUUID() }
const send = {
  ...access,
  settings: { ...settings, webdav: { origin, apiKey: password, revision: crypto.randomUUID() } },
  kind: 'note' as const,
  note,
  markdown,
  current: async () => true,
}
const network = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
beforeEach(() => {
  hosts.add(origin)
  vi.stubGlobal('origin', 'https://app.example.org')
  vi.stubGlobal('fetch', network)
})
afterEach(() => {
  hosts.clear()
  other.clear()
  network.mockReset()
  vi.unstubAllGlobals()
})
it('isolates the exact private origin and refuses the default build', async () => {
  expect(networkWhitelist()).toContain(origin)
  other.add(origin)
  expect(webdavOrigin()).toBeUndefined()
  expect(hindsightOrigin()).toBeUndefined()
  await webdav(probe)
  other.clear()
  vi.stubGlobal('origin', origin)
  await webdav(send)
  hosts.clear()
  vi.stubGlobal('origin', 'https://app.example.org')
  await webdav(probe)
  expect(network).not.toHaveBeenCalled()
})
it('blocks stale consent, credentials, alternate origins and imports', async () => {
  for (const input of [
    { ...probe, id: '../path' },
    { ...probe, approved: false },
    { ...probe, origin: origin + '/path' },
    { ...send, active: () => false },
    { ...send, settings: { ...settings, privateMode: true } },
    { ...send, password: 'bad' },
    { ...send, current: async () => false },
    { ...send, markdown: 'changed' },
    { ...send, note: { ...note, source: 'markdown' as const } },
  ]) {
    await webdav(input)
  }
  expect(network).not.toHaveBeenCalled()
})
it.each([412, 200, 204, 201, 500])('checks enforcement of conditional writes (%d)', async (status) => {
  network
    .mockResolvedValueOnce(new Response(null, { status: 201 }))
    .mockResolvedValueOnce(new Response(null, { status }))
    .mockImplementationOnce(async () => new Response(network.mock.calls[0]![1].body))
  expect(await webdav(probe)).toBe(status === 412 ? 'verified' : 'unsafe')
  const url = network.mock.calls[0]![0]
  expect(url).toBe(origin + '/vault/check-' + probe.id + '.md')
  expect(network.mock.calls.every(([u]) => u === url)).toBe(true)
  expect(network.mock.calls.map(([, i]) => i.method)).toEqual(status === 412 ? ['PUT', 'PUT', 'GET'] : ['PUT', 'PUT'])
  expect(network.mock.calls[0]![1].body).not.toEqual(network.mock.calls[1]![1].body)
})
it('sends the approved bytes once and verifies them', async () => {
  network
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 201 }))
    .mockResolvedValueOnce(new Response(markdown))
  expect(await webdav(send)).toBe('verified')
  expect(network.mock.calls.map(([, i]) => i.method)).toEqual(['HEAD', 'PUT', 'GET'])
  for (const [url, i] of network.mock.calls) {
    expect(url).toBe(origin + '/vault/' + vaultFilename(note))
    expect(i).toMatchObject({
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      headers: { Authorization: 'Basic ' + btoa('g2:' + password) },
    })
    if (i.method === 'PUT') {
      expect(i.headers).toMatchObject({ 'If-None-Match': '*' })
      expect(i.body).toEqual(new TextEncoder().encode(markdown))
    } else expect(i.body).toBeUndefined()
  }
})
it.each([
  [401, 'access'],
  [403, 'access'],
  [409, 'missing'],
  [507, 'full'],
  [412, 'conflict'],
  [204, 'unknown'],
  [500, 'unknown'],
] as const)('never retries PUT %d', async (status, expected) => {
  network
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status }))
  expect(await webdav(send)).toBe(expected)
  expect(network).toHaveBeenCalledTimes(2)
})
it.each(['changed', 'long', 'truncated', 'offline', 'redirect', 'cancel'] as const)(
  'does not claim creation without a receipt %s',
  async (kind) => {
    const controller = new AbortController()
    network
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockImplementationOnce(async () => {
        if (kind === 'offline') throw Error(password)
        if (kind === 'cancel') controller.abort()
        const response = new Response(null, { status: 201 })
        if (kind === 'redirect') Object.defineProperty(response, 'redirected', { value: true })
        return response
      })
      .mockResolvedValueOnce(
        new Response(
          kind === 'long' ? markdown + 'a' : kind === 'truncated' ? markdown.slice(1) : '!' + markdown.slice(1),
        ),
      )
    expect(await webdav({ ...send, signal: controller.signal })).toBe('unknown')
    expect(network.mock.calls.filter(([, i]) => i.method === 'PUT')).toHaveLength(1)
  },
)
it.each([200, 401, 403, 404, 500])('checks absence and rechecks approval after HEAD %d', async (status) => {
  network.mockResolvedValueOnce(new Response(null, { status }))
  const current = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  expect(await webdav({ ...send, current })).toBe(
    status === 200 ? 'conflict' : status === 404 ? 'cancelled' : status === 500 ? 'failed' : 'access',
  )
  expect(network).toHaveBeenCalledTimes(1)
})
it('times out a stalled verification body without retry', async () => {
  const timeout = new AbortController()
  const timer = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal)
  try {
    network
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
      .mockImplementationOnce(
        async () =>
          new Response(
            new ReadableStream({
              pull() {
                timeout.abort()
              },
            }),
          ),
      )
    expect(await webdav(send)).toBe('unknown')
    expect(timer).toHaveBeenCalledWith(30000)
    expect(network).toHaveBeenCalledTimes(3)
  } finally {
    timer.mockRestore()
  }
})
it('does not send another provider credential as part of a password', async () => {
  const apiKey = 'fake-secret-value'
  const stt = settings.sttProviders[0]!
  const configured = { ...settings, sttProviders: [{ ...stt, endpoint: { ...stt.endpoint, apiKey } }] }
  expect(await webdav({ ...probe, settings: configured, password: 'g2dav_' + apiKey.padEnd(43, 'x') })).toBe('unsafe')
  expect(network).not.toHaveBeenCalled()
})

import { redact, unsafeModelLabel } from '../src/config'

it('recognizes WebDAV credentials outside of the configured connection', () => {
  expect(redact('例' + password + 'です', settings)).not.toContain(password)
  expect(unsafeModelLabel(password)).toBe(true)
})
it('refuses a server which writes the second probe despite a 412 response', async () => {
  network
    .mockResolvedValueOnce(new Response(null, { status: 201 }))
    .mockResolvedValueOnce(new Response(null, { status: 412 }))
    .mockImplementationOnce(async () => new Response(network.mock.calls[1]![1].body))
  expect(await webdav(probe)).toBe('unknown')
  expect(network).toHaveBeenCalledTimes(3)
})
