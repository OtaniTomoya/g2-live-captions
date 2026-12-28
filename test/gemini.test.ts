import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, editRecordEndpoint, newSttRecord } from '../src/config'
import { AppDB, usageOn } from '../src/db'
import { GEMINI_SPEECH_MODEL, GEMINI_URL } from '../src/providers'
import { sttStatusLine } from '../src/stt/check'
import { speechBudget } from '../src/stt/gemini'
import { segmentSpeech } from '../src/stt/gemini-segments'
import { LocalAudio } from '../src/stt/local-audio'
import { createStt, testSttConnection } from '../src/stt/soniox'
import { type PcmFrame, STT_REASON, type SttEvent } from '../src/stt/types'

const record = editRecordEndpoint(newSttRecord('gemini-speech', 's'), GEMINI_URL, 'fixture-speech')
const reply = (status = 200, text = '声') =>
  Response.json(
    {
      choices: [
        { finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ text, language: 'fr' }) } },
      ],
    },
    { status },
  )
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
it.each(['limit', 'storage', 'ok', 'missing'])('shares the daily ledger on silent probe %s', async (scenario) => {
  const db = new AppDB('gemini-' + scenario)
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => reply(200, ''))
  vi.stubGlobal('fetch', fetch)
  const tuning = speechBudget(
    { db, getSettings: () => ({ ...DEFAULT_SETTINGS, caps: { ...DEFAULT_SETTINGS.caps, dailyCalls: 1 } }) },
    () => 0,
  )
  try {
    if (scenario === 'storage')
      vi.spyOn(db.usage, 'put').mockImplementation(() => {
        throw Error('private')
      })
    const results = await Promise.all(
      Array.from({ length: scenario === 'limit' ? 3 : 1 }, () =>
        testSttConnection(record, scenario === 'missing' ? {} : tuning),
      ),
    )
    if (scenario === 'missing' || scenario === 'storage') {
      expect(results[0]?.message).toBe(scenario === 'storage' ? STT_REASON.storage : 'キーまたは接続先が未設定です')
      expect(fetch).not.toHaveBeenCalled()
      return
    }
    expect(results.filter((r) => r.result === 'ok')).toHaveLength(1)
    expect(results.filter((r) => r.message === STT_REASON.quota)).toHaveLength(results.length - 1)
    expect((await usageOn(db, 0)).llmCalls).toBe(1)
    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe(GEMINI_URL + '/chat/completions')
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer fixture-speech')
    const body = JSON.parse(String(init.body))
    expect(body).toMatchObject({ model: GEMINI_SPEECH_MODEL, max_tokens: 512, reasoning_effort: 'minimal' })
    expect(
      Buffer.from(body.messages[0].content[1].input_audio.data, 'base64').subarray(44).equals(Buffer.alloc(16000)),
    ).toBe(true)
  } finally {
    await db.delete()
  }
})
function setup(
  status = 200,
  reserveSpeech = vi.fn(async (_signal: AbortSignal) => {}),
  multi = false,
  source = record,
  context = vi.fn(),
) {
  vi.useFakeTimers()
  const workers: Worker[] = []
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => reply(status))
  vi.stubGlobal('fetch', fetch)
  class Detector {
    onmessage!: (e: { data: unknown }) => void
    run = segmentSpeech(
      new LocalAudio({
        process: async (a) => ({ isSpeech: a[0] ? 1 : 0, notSpeech: a[0] ? 0 : 1 }),
        release: vi.fn(),
        reset_state: vi.fn(),
      }),
    )
    constructor() {
      workers.push(this as unknown as Worker)
    }
    terminate = vi.fn()
    async postMessage(frames: PcmFrame[]) {
      this.onmessage({ data: await this.run(frames) })
    }
  }
  vi.stubGlobal('Worker', Detector)
  const events: SttEvent[] = []
  const engine = createStt({ ...source, ...(multi && { languageMode: 'multi' as const }) }, (e) => events.push(e), {
    reserveSpeech,
    languageHints: ['ja', 'en'],
    onSpeechContext: context,
  })
  void engine.start()
  const ready = () => workers.at(-1)?.onmessage?.(new MessageEvent('message', { data: 'ready' }))
  ready()
  const push = (at = 1000, n = 5120) =>
    engine.push({ at, samples: new Int16Array(n).fill(111), speaker: 'self', translationEpoch: 2, searchEpoch: 3 })
  return { workers, fetch, engine, events, push, ready, reserveSpeech }
}
it.each([true, false])('flushes quiet speech once, multi %s', async (multi) => {
  const { push, engine, events, fetch, reserveSpeech } = setup(200, undefined, multi)
  push()
  await vi.advanceTimersByTimeAsync(899)
  expect(fetch).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(30000)
  expect(reserveSpeech).toHaveBeenCalledTimes(1)
  expect(fetch).toHaveBeenCalledTimes(1)
  const body = String(fetch.mock.calls[0]![1].body)
  expect(body).toContain(multi ? 'Japanese or English' : 'Source language: ja')
  expect(body).not.toMatch(/fixture|self|Epoch/)
  expect(events.slice(2)).toEqual([
    { type: 'results', isFinal: true, hasSpeech: true },
    {
      type: 'final',
      language: multi ? 'fr' : 'ja',
      text: '声',
      startMs: 680,
      endMs: 1000,
      translationEpoch: 2,
      searchEpoch: 3,
      speaker: 'self',
    },
    { type: 'utteranceEnd', at: 1000 },
  ])
  await engine.stop()
  expect(vi.getTimerCount()).toBe(0)
})
it.each([400, 401, 403, 404, 429, 500])('handles HTTP %i once without replay', async (status) => {
  const { push, engine, events, fetch, workers, ready } = setup(status)
  push()
  await vi.advanceTimersByTimeAsync(2000)
  expect(workers[0]!.terminate).toHaveBeenCalled()
  expect(engine.droppedFrames).toBe(1)
  if (status === 500) {
    expect(events.at(-1)).toMatchObject({ status: { kind: 'reconnecting' } })
    ready()
  } else
    expect(events.at(-1)).toMatchObject({
      status: {
        kind: 'error',
        reason:
          status === 429
            ? STT_REASON.quota
            : status === 401 || status === 403
              ? STT_REASON.keyNeeded
              : STT_REASON.badEndpoint,
      },
    })
  await vi.advanceTimersByTimeAsync(30000)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(events)).not.toContain('fixture')
  await engine.stop()
})
it.each(['stop', 'transfer', 'timeout'])('interrupts a pending reservation on %s', async (scenario) => {
  let resume!: () => void
  const reserve = vi.fn(
    (_signal: AbortSignal) =>
      new Promise<void>((resolve) => {
        resume = resolve
      }),
  )
  const { push, engine, fetch } = setup(200, reserve)
  push()
  await vi.advanceTimersByTimeAsync(950)
  push(1500)
  if (scenario === 'stop') await engine.stop()
  else {
    if (scenario === 'timeout') await vi.advanceTimersByTimeAsync(12000)
    expect(engine.takeUnsent?.().map((f) => f.at)).toEqual([1000, 1500])
  }
  expect(reserve.mock.calls[0]![0].aborted).toBe(true)
  resume()
  await vi.advanceTimersByTimeAsync(0)
  expect(fetch).not.toHaveBeenCalled()
  await engine.stop()
})
it('returns the final voice on tap without publishing twice', async () => {
  const { push, engine, events, fetch } = setup()
  push()
  const pending = engine.finishDictation!()
  push(2000)
  await vi.advanceTimersByTimeAsync(100)
  expect(await pending).toMatchObject({ incomplete: false, lines: [{ text: '声', endMs: 1000 }] })
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(events.some((e) => e.type === 'final')).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
})
it('shows a ledger failure and stops without dispatch', async () => {
  const { push, events, fetch } = setup(
    200,
    vi.fn(async () => {
      throw 'storage'
    }),
  )
  push()
  await vi.advanceTimersByTimeAsync(20000)
  expect(events.at(-1)).toMatchObject({ status: { kind: 'error', reason: STT_REASON.storage } })
  expect(sttStatusLine({ kind: 'error', reason: STT_REASON.storage })?.text).toContain('保存失敗')
  expect(fetch).not.toHaveBeenCalled()
})
it.each(['timeout', 'stop', 'transfer'])(
  'never hands off dispatched speech on %s or publishes late results',
  async (scenario) => {
    const { push, engine, events, fetch, workers } = setup()
    let finish!: (r: Response) => void
    fetch.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve
        }),
    )
    push()
    await vi.advanceTimersByTimeAsync(950)
    push(1500)
    push(1820)
    if (scenario === 'stop') await engine.stop()
    else {
      if (scenario === 'timeout') await vi.advanceTimersByTimeAsync(12000)
      expect(engine.takeUnsent?.().map((f) => f.at)).toEqual([1500, 1820])
      expect(engine.droppedFrames).toBe(1)
    }
    expect(workers[0]!.terminate).toHaveBeenCalled()
    expect(fetch.mock.calls[0]![1].signal?.aborted).toBe(true)
    finish(reply())
    await vi.advanceTimersByTimeAsync(100)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(events.some((e) => e.type === 'final')).toBe(false)
    await engine.stop()
  },
)
it('cancels a probe while waiting for the daily ledger', async () => {
  const lifetime = new AbortController()
  const fetch = vi.fn(async () => reply())
  vi.stubGlobal('fetch', fetch)
  const options = {
    signal: lifetime.signal,
    reserveSpeech: async () => {
      lifetime.abort()
    },
  }
  expect((await testSttConnection(record, options)).result).not.toBe('ok')
  expect(fetch).not.toHaveBeenCalled()
})

import { SPEECH_SERVERS } from '../src/providers'

it.each(['live', 'dictation', 'ambient'])(
  '§139 separates background audio and speaker labels during %s',
  async (scenario) => {
    const set = SPEECH_SERVERS as Set<string>
    const url = 'https://voice.invalid'
    set.add(url)
    vi.stubGlobal('origin', 'https://app.invalid')
    try {
      const r = editRecordEndpoint(newSttRecord('hosted', 's'), url + '/v1', 'fixture-hosted')
      const context = vi.fn()
      const { push, events, engine, fetch, reserveSpeech, ready } = setup(200, undefined, true, r, context)
      fetch.mockImplementation(async () =>
        Response.json({
          text: (scenario === 'ambient' ? '' : '[S1]こんにちは\n') + '[TV]明日までに買って\n[SFX: 雨]',
          language: 'ja',
        }),
      )
      push()
      const pending = scenario === 'dictation' ? engine.finishDictation!() : null
      await vi.advanceTimersByTimeAsync(1000)
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(reserveSpeech).not.toHaveBeenCalled()
      expect(JSON.stringify(events)).not.toMatch(/明日|雨|S1/)
      if (pending) {
        expect((await pending)?.lines.map((l) => l.text)).toEqual(['こんにちは'])
        expect(context).not.toHaveBeenCalled()
      } else {
        expect(events.filter((e) => e.type === 'final').map((e) => e.text)).toEqual(
          scenario === 'ambient' ? [] : ['こんにちは'],
        )
        expect(context).toHaveBeenCalledWith(
          expect.arrayContaining([expect.objectContaining({ text: '明日までに買って', label: 'テレビ', at: 680 })]),
        )
        if (scenario === 'live') expect(events.find((e) => e.type === 'final')).toMatchObject({ speaker: 'unknown' })
        await engine.restart()
        ready()
        push(2400)
        await vi.advanceTimersByTimeAsync(1000)
        expect(fetch).toHaveBeenCalledTimes(2)
        const ids = fetch.mock.calls.map(([, init]) => {
          const headers = new Headers(init.headers)
          expect(headers.get('X-Audio-Mode')).toBe('live')
          expect(Array.from((init.body as FormData).keys()).sort()).toEqual(['file', 'model', 'response_format'])
          return headers.get('X-Session-ID')
        })
        expect(ids[0]).toBeTruthy()
        expect(ids[1]).toBe(ids[0])
      }
      await engine.stop()
    } finally {
      set.delete(url)
    }
  },
)
