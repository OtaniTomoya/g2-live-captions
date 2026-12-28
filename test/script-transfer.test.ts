import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { parseSettings } from '../src/config'
import {
  AGENT_ORIGINS,
  AUDIENCE_WORKERS,
  CALENDAR_WORKERS,
  REMINDER_WORKERS,
  scriptOrigin as resolve,
  SCRIPT_WORKERS as roots,
  SEARXNG_ORIGINS,
  SPEECH_SERVERS,
} from '../src/providers'
import { transfer, uncertain } from '../src/script-transfer'

it('excludes shared hosts even on different ports, current app and public origins', () => {
  vi.stubGlobal('origin', 'https://app.invalid')
  const active = roots as Set<string>
  active.clear()
  const target = 'https://transfer.invalid'
  try {
    for (const url of [
      'https://app.invalid:444',
      'https://api.openai.com:444',
      target + '.',
      target + '/script',
      'http://transfer.invalid',
    ]) {
      active.add(url)
      expect(resolve()).toBeUndefined()
      active.clear()
    }
    active.add(target)
    expect(resolve()).toBe(target)
    for (const set of [
      AUDIENCE_WORKERS,
      CALENDAR_WORKERS,
      REMINDER_WORKERS,
      SEARXNG_ORIGINS,
      SPEECH_SERVERS,
      ...Object.values(AGENT_ORIGINS),
    ]) {
      const sibling = set as Set<string>
      sibling.add(target + ':8443')
      try {
        expect(resolve()).toBeUndefined()
      } finally {
        sibling.delete(target + ':8443')
      }
    }
  } finally {
    active.clear()
    vi.unstubAllGlobals()
  }
})
const service = { origin: 'https://transfer.invalid', apiKey: 'g2sc_' + 's'.repeat(43) }
const s = { ...parseSettings(''), scriptService: service }
const tag = '"' + crypto.randomUUID() + '"'
const send = vi.fn<typeof fetch>()
const request = (signal = new AbortController().signal) => transfer(service, () => s, signal)
const headers = { 'Content-Type': 'text/markdown', ETag: tag, 'Content-Length': '1' }
beforeEach(() => {
  vi.stubGlobal('origin', 'https://phone.invalid')
  vi.stubGlobal('fetch', send.mockReset())
  ;(roots as Set<string>).add(service.origin)
})
afterEach(() => {
  ;(roots as Set<string>).clear()
  vi.unstubAllGlobals()
})
it('refuses stale credentials before any network access', async () => {
  const signal = new AbortController().signal
  await transfer({ ...service }, () => s, signal)
  ;(roots as Set<string>).clear()
  await request()
  expect(send).not.toHaveBeenCalled()
})
it.each([
  ['x'.repeat(60001), headers],
  ['🌸'.repeat(60000) + 'a', headers],
  [new Uint8Array([0xff]), headers],
  ['abc', { ...headers, ETag: '*' }],
  ['abc', { ...headers, 'Content-Type': 'text/html' }],
  [service.apiKey, headers],
  ['\u202e本文', headers],
] as const)('rejects unsafe data %#', async (text, h) => {
  send.mockResolvedValueOnce(new Response(text, { headers: h }))
  const result = await request()
  expect(typeof result).toBe('string')
  expect(result).not.toContain(service.apiKey)
})
it('preserves the full Unicode byte limit and normalizes newlines', async () => {
  for (const body of ['🌸'.repeat(60000), '# 見出し\r\n本文']) {
    send.mockResolvedValueOnce(new Response(body, { headers }))
    expect(await request()).toEqual({ tag, body: body.replace('\r\n', '\n') })
  }
})
it('aborts an ongoing response stream', async () => {
  const cancel = vi.fn()
  const ac = new AbortController()
  const stream = new ReadableStream<Uint8Array>({ cancel })
  send.mockResolvedValueOnce(new Response(stream, { headers }))
  const result = request(ac.signal)
  await vi.waitFor(() => expect(stream.locked).toBe(true))
  ac.abort()
  expect(typeof (await result)).toBe('string')
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce())
})
it('never retries a deletion after a lost receipt', async () => {
  send.mockRejectedValueOnce(new Error(service.apiKey))
  expect(await transfer(service, () => s, new AbortController().signal, { tag, body: '原稿' })).toBe(uncertain)
  expect(send).toHaveBeenCalledOnce()
})
it.each([
  [403, '専用キー'],
  [404, 'ありません'],
  [429, '上限'],
  [500, '取得できません'],
] as const)('explains status %i without echoing server output', async (status, expected) => {
  send.mockResolvedValueOnce(new Response(service.apiKey, { status }))
  const result = await request()
  expect(result).toContain(expected)
  expect(result).not.toContain(service.apiKey)
})
