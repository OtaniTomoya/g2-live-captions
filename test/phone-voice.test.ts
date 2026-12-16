import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { AppDB, localDay, takeDailyCall } from '../src/db'
import { greetOnce, morning, playVoice, sentences, voiceReady } from '../src/phone-voice'
import { configured } from './helpers/ui'

const at = new Date(2026, 11, 17, 7).getTime()
const signal = new AbortController().signal
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('reserves the greeting once per local morning without changing daily calls', async () => {
  const db = new AppDB(crypto.randomUUID())
  try {
    const greet = () => greetOnce(db, () => at, signal)
    expect(await Promise.all([greet(), greet()])).toEqual([true, false])
    await takeDailyCall(
      db,
      () => at,
      () => 3,
    )
    expect(await greet()).toBe(false)
    expect(await db.usage.get(localDay(at))).toMatchObject({ greeted: true, llmCalls: 1 })
    expect(await greetOnce(db, () => at + 86400000, signal)).toBe(true)
    await db.deletion.put({ scope: 'all', id: 'test' })
    expect(await greetOnce(db, () => at + 2 * 86400000, signal)).toBe(false)
  } finally {
    await db.delete()
  }
})

it('does not mark a greeting across noon or after cancellation', async () => {
  const db = new AppDB(crypto.randomUUID())
  try {
    const noon = new Date(2026, 11, 17, 12).getTime()
    expect(morning(noon - 1)).toBe(true)
    expect(morning(noon)).toBe(false)
    expect(morning(noon - 7 * 3600000)).toBe(true)
    expect(morning(noon - 7 * 3600000 - 1)).toBe(false)
    expect(await greetOnce(db, () => at, AbortSignal.abort())).toBe(false)
    const now = vi.fn().mockReturnValueOnce(at).mockReturnValueOnce(at).mockReturnValue(noon)
    await expect(greetOnce(db, now, signal)).rejects.toThrow()
    expect(await db.usage.count()).toBe(0)
  } finally {
    await db.delete()
  }
})

it('keeps graphemes, omits code and destinations and refuses parser fallback and keys', () => {
  const s = configured()
  const long = 'あ'.repeat(159) + '😀' + 'い'.repeat(60)
  const chunks = sentences(long, s)
  expect(chunks.join('')).toBe(long)
  expect(chunks[0]).toHaveLength(159)
  expect(sentences('[表示](https://example.invalid)\n\n    hidden', s)).toEqual(['表示'])
  expect(sentences('a\n'.repeat(520) + '    hidden', s)).toEqual([])
  expect(sentences(s.llmProviders[0]!.endpoint.apiKey, s)).toEqual([])
})

it('does not use remote voices, missing synthesis or another active owner', async () => {
  vi.stubGlobal('speechSynthesis', undefined)
  expect(await voiceReady(signal)).toBe(false)
  vi.useFakeTimers()
  const synth = Object.assign(new EventTarget(), {
    getVoices: () => [{ lang: 'ja', localService: false }],
    cancel: vi.fn(),
  })
  vi.stubGlobal('speechSynthesis', synth)
  vi.stubGlobal('SpeechSynthesisUtterance', class {})
  const ready = voiceReady(signal)
  await vi.advanceTimersByTimeAsync(1500)
  expect(await ready).toBe(false)
  Object.assign(synth, { speaking: true, getVoices: () => [{ lang: 'ja', localService: true }] })
  expect(await voiceReady(signal)).toBe(false)
  await expect(playVoice(['例'], signal)).rejects.toThrow()
  expect(synth.cancel).not.toHaveBeenCalled()
})

it.each([true, false])('bounds missing playback callbacks after start=%s', async (started) => {
  vi.useFakeTimers()
  const synth = {
    getVoices: () => [{ lang: 'ja', localService: true }],
    speak: vi.fn((u) => {
      if (started) u.onstart()
    }),
    cancel: vi.fn(),
  }
  vi.stubGlobal('speechSynthesis', synth)
  vi.stubGlobal('SpeechSynthesisUtterance', class {})
  const failed = expect(playVoice(['例', '続き'], signal)).rejects.toThrow()
  await vi.advanceTimersByTimeAsync(started ? 60000 : 5000)
  await failed
  expect(synth.cancel).toHaveBeenCalledOnce()
  expect(synth.speak).toHaveBeenCalledOnce()
})

it('leaves an existing speech queue intact between chunks', async () => {
  vi.useFakeTimers()
  const synth = {
    pending: false,
    getVoices: () => [{ lang: 'ja', localService: true }],
    speak: vi.fn((u: SpeechSynthesisUtterance) => {
      synth.pending = true
      u.onend?.call(u, {} as SpeechSynthesisEvent)
    }),
    cancel: vi.fn(),
  }
  vi.stubGlobal('speechSynthesis', synth)
  vi.stubGlobal('SpeechSynthesisUtterance', class {})
  await expect(playVoice(['例', '続き'], signal)).rejects.toThrow()
  expect(synth.speak).toHaveBeenCalledOnce()
  expect(synth.cancel).not.toHaveBeenCalled()
})
