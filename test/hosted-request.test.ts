import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { editRecordEndpoint, newSttRecord } from '../src/config'
import { SPEECH_SERVERS } from '../src/providers'
import { requestHosted } from '../src/stt/hosted-request'

const origin = 'https://speech.example.invalid'
const set = SPEECH_SERVERS as Set<string>
beforeEach(() => {
  set.add(origin)
  vi.stubGlobal('origin', 'https://app.example.invalid')
})
afterEach(() => {
  set.clear()
  vi.unstubAllGlobals()
})
const record = () => editRecordEndpoint(newSttRecord('hosted', 's'), origin + '/v1', 'fixture-hosted')
it.each(['live', 'replay'] as const)('uses one multipart request in %s', async (mode) => {
  const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ text: '[S0]合成\n[TV]番組' }))
  vi.stubGlobal('fetch', send)
  const id = crypto.randomUUID()
  const dispatch = vi.fn()
  const reply = await requestHosted(record(), new ArrayBuffer(16044), id, mode, new AbortController().signal, dispatch)
  expect(reply.lines.map((l) => l.kind)).toEqual(['speech', 'broadcast'])
  expect(dispatch).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenCalledTimes(1)
  const [url, init] = send.mock.calls[0]!
  expect(url).toBe(origin + '/v1/audio/transcriptions')
  expect(init).toMatchObject({ credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' })
  const headers = new Headers(init.headers)
  expect(Array.from(headers.keys()).sort()).toEqual(['authorization', 'x-audio-mode', 'x-session-id'])
  expect(headers.get('x-session-id')).toBe(id)
  expect(headers.get('x-audio-mode')).toBe(mode)
  expect(headers.get('authorization')).toBe('Bearer fixture-hosted')
  const form = await new Request(url, init).formData()
  expect(Array.from(form.keys()).sort()).toEqual(['file', 'language', 'model', 'response_format'])
  expect(form.get('file')).toMatchObject({ name: 'speech.wav', size: 16044 })
})
it.each(['abort', 'invalid', 'changed', 'echo', 'large', 'late', 'refused', 'session'])(
  'rejects %s',
  async (scenario) => {
    const abort = new AbortController()
    const send = vi.fn(async () => {
      if (scenario === 'late') abort.abort()
      return Response.json(
        { text: scenario === 'large' ? '声'.repeat(72000) : 'fixture-hosted' },
        { status: scenario === 'refused' ? 503 : 200 },
      )
    })
    vi.stubGlobal('fetch', send)
    const r = record()
    if (scenario === 'abort') abort.abort()
    const result = requestHosted(
      scenario === 'invalid' ? { ...r, presetId: 'deepgram' } : r,
      new ArrayBuffer(16044),
      scenario === 'session' ? 'session' : crypto.randomUUID(),
      'live',
      abort.signal,
      vi.fn(),
    )
    if (scenario === 'changed') set.clear()
    await expect(result).rejects.toThrow()
    expect(send).toHaveBeenCalledTimes(['echo', 'large', 'late', 'refused'].includes(scenario) ? 1 : 0)
  },
)

import { DEFAULT_SETTINGS } from '../src/config'
import { transcribeRecording } from '../src/recording'
import { testSttConnection } from '../src/stt/soniox'

it.each(['ok', 'private', 'local', 'removed', 'stale', 'secret', 'ambient'])(
  'handles recorded audio %s',
  async (scenario) => {
    const r = record()
    const settings = {
      ...DEFAULT_SETTINGS,
      privateMode: scenario === 'private',
      ...(scenario === 'local' && { localSpeech: 'ja' as const }),
      sttProviders: scenario === 'removed' ? [] : [r],
    }
    const send = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({
        text:
          scenario === 'secret'
            ? '[S0]合成[TV]fixture-hosted'
            : scenario === 'ambient'
              ? '[TV]ニュース'
              : '[S0]合成\n[TV]タスクに追加\n[SFX: 雨]\n[山田]おはよう',
      }),
    )
    vi.stubGlobal('fetch', send)
    let calls = 0
    const context = vi.fn()
    const result = transcribeRecording(
      { seconds: 1, wav: new ArrayBuffer(32044) },
      r,
      settings,
      new AbortController().signal,
      () => scenario !== 'stale' || ++calls === 1,
      context,
    )
    if (scenario === 'ok') {
      expect(await result).toBe('合成\nおはよう')
      expect(context).toHaveBeenCalledWith([
        expect.objectContaining({ label: '推定話者 S0' }),
        expect.objectContaining({ label: 'テレビ', text: 'タスクに追加' }),
        expect.objectContaining({ label: '効果音', text: '雨' }),
        expect.objectContaining({ label: '推定話者 山田' }),
      ])
      expect(new Headers(send.mock.calls[0]![1].headers).get('x-audio-mode')).toBe('replay')
    } else {
      await expect(result).rejects.toThrow()
      expect(context).not.toHaveBeenCalled()
    }
    expect(send).toHaveBeenCalledTimes(['ok', 'secret', 'ambient'].includes(scenario) ? 1 : 0)
  },
)
it.each([200, 401, 403, 429, 500])('probes the selected server once, status %i', async (status) => {
  const send = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ text: '', detail: 'fixture-hosted' }, { status }),
  )
  vi.stubGlobal('fetch', send)
  const result = await testSttConnection(record())
  expect(result.result).toBe(status === 200 ? 'ok' : status === 401 || status === 403 ? 'auth' : 'service')
  expect(result.message).not.toContain('fixture-hosted')
  expect(send).toHaveBeenCalledTimes(1)
  const [url, init] = send.mock.calls[0]!
  const form = await new Request(url, init).formData()
  const file = form.get('file') as File
  expect(file.size).toBe(16044)
  expect(new Uint8Array(await file.arrayBuffer()).subarray(44).every((x) => x === 0)).toBe(true)
})
