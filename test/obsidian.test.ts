import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import {
  HINDSIGHT_ORIGINS,
  hindsightOrigin,
  networkWhitelist,
  OBSIDIAN_ORIGINS,
  obsidianOrigin,
} from '../src/providers'
import { vaultFilename, vaultMarkdown } from '../src/vault'
import { obsidian } from '../src/webdav'

const origin = 'https://dav.example.org'
const hosts = OBSIDIAN_ORIGINS as Set<string>
const other = HINDSIGHT_ORIGINS as Set<string>
const password = 'g2obs_' + 'x'.repeat(43)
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
  settings: { ...settings, obsidian: { origin, apiKey: password, revision: crypto.randomUUID() } },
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
  expect(obsidianOrigin()).toBeUndefined()
  expect(hindsightOrigin()).toBeUndefined()
  await obsidian(probe)
  other.clear()
  vi.stubGlobal('origin', origin)
  await obsidian(send)
  hosts.clear()
  vi.stubGlobal('origin', 'https://app.example.org')
  await obsidian(probe)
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
    await obsidian(input)
  }
  expect(network).not.toHaveBeenCalled()
})
it.each([412, 200, 204, 201, 500])('checks enforcement of conditional writes (%d)', async (status) => {
  network
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(new Response(null, { status }))
    .mockImplementationOnce(async () => new Response(network.mock.calls[0]![1].body))
  expect(await obsidian(probe)).toBe(status === 412 ? 'verified' : 'unsafe')
  const url = network.mock.calls[0]![0]
  expect(url).toBe(origin + '/vault/G2/check-' + probe.id + '.md')
  expect(network.mock.calls.every(([u]) => u === url)).toBe(true)
  expect(network.mock.calls.map(([, i]) => i.method)).toEqual(status === 412 ? ['PUT', 'PUT', 'GET'] : ['PUT', 'PUT'])
  expect(network.mock.calls[0]![1].body).not.toEqual(network.mock.calls[1]![1].body)
})
it('sends the approved bytes once and verifies them', async () => {
  network.mockResolvedValueOnce(new Response(null, { status: 204 })).mockResolvedValueOnce(new Response(markdown))
  expect(await obsidian(send)).toBe('verified')
  expect(network.mock.calls.map(([, i]) => i.method)).toEqual(['PUT', 'GET'])
  for (const [url, i] of network.mock.calls) {
    expect(url).toBe(origin + '/vault/G2/' + vaultFilename(note))
    expect(i).toMatchObject({
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      headers: { Authorization: 'Bearer ' + password },
    })
    if (i.method === 'PUT') {
      expect(i.headers).toMatchObject({ 'If-None-Match': '*' })
      expect(i.body).toEqual(new TextEncoder().encode(markdown))
    } else expect(i.body).toBeUndefined()
  }
})

it.each([401, 403, 412, 201, 500])('does not retry or read after rejected or uncertain creation %d', async (status) => {
  network.mockResolvedValueOnce(new Response(null, { status }))
  expect(await obsidian(send)).toBe(
    status === 412 ? 'conflict' : status === 401 || status === 403 ? 'access' : 'unknown',
  )
  expect(network).toHaveBeenCalledTimes(1)
})
it('never uses a WebDAV credential or sends a reconstructed token', async () => {
  await obsidian({ ...probe, password: 'g2dav_' + 'x'.repeat(43) })
  const injected = { ...note, speech: password.slice(0, 14) + '\u2800' + password.slice(14) }
  await obsidian({ ...send, note: injected, markdown: vaultMarkdown(injected, send.settings) ?? '' })
  expect(network).not.toHaveBeenCalled()
})

it.each(['same', 'different', 'missing', 'oversize', 'stale'] as const)(
  'checks uncertain Obsidian creation without writing again %s',
  async (kind) => {
    network.mockRejectedValueOnce(new Error())
    expect(await obsidian(send)).toBe('unknown')
    let valid = true
    network.mockImplementationOnce(async () => {
      if (kind === 'stale') valid = false
      return kind === 'missing'
        ? new Response(null, { status: 404 })
        : new Response(kind === 'oversize' ? 'x'.repeat(150000) : kind === 'different' ? 'other' : markdown)
    })
    expect(await obsidian({ ...send, readOnly: true, current: async () => valid })).toBe(
      kind === 'same' ? 'verified' : kind === 'missing' ? 'missingFile' : kind === 'stale' ? 'unknown' : 'different',
    )
    expect(network.mock.calls.map(([, init]) => init.method)).toEqual(['PUT', 'GET'])
  },
)
