import { describe, expect, it } from 'vitest'
import { MicCheck } from '../src/audio/input'
import { SttCheck, sttStatusLine } from '../src/stt/check'
import type { SttEvent } from '../src/stt/types'

const listening: SttEvent = { type: 'status', status: { kind: 'listening' } }

describe('動作チェック stages 3–4 (SPEC §8, A26)', () => {
  it('WS opens but no audio frames → stage 3 (mic) fails', () => {
    const mic = new MicCheck(0)
    const stt = new SttCheck(0)
    stt.feed(listening)
    expect(mic.result(3000)).toMatchObject({ ok: false, cause: 'noFrames' })
  })

  it('frames but no Results → stage 4 fails with 音声が届いていない', () => {
    const stt = new SttCheck(0)
    stt.feed(listening)
    expect(stt.result(9999)).toBeNull()
    expect(stt.result(10_000)).toMatchObject({ ok: false, cause: 'noResults' })
  })

  it('Results without speech → language/model hint', () => {
    const stt = new SttCheck(0)
    stt.feed(listening)
    stt.feed({ type: 'results', isFinal: true, hasSpeech: false })
    expect(stt.result(10_000)).toMatchObject({ ok: false, cause: 'noSpeech' })
  })

  it('a final with speech passes immediately', () => {
    const stt = new SttCheck(0)
    stt.feed(listening)
    stt.feed({ type: 'final', text: 'テストです', speaker: 'self', startMs: 0, endMs: 1 })
    expect(stt.result(1)).toEqual({ ok: true, text: 'テストです' })
  })

  it('never connected (gave up / no key) → key/endpoint hint', () => {
    const stt = new SttCheck(0)
    stt.feed({ type: 'status', status: { kind: 'error', reason: 'キーを入れ直してください' } })
    expect(stt.result(1)).toMatchObject({ ok: false, cause: 'notConnected' })
    const stt2 = new SttCheck(0)
    expect(stt2.result(10_000)).toMatchObject({ ok: false, cause: 'notConnected' })
  })
})

describe('stt status line', () => {
  it('maps to STATUS_TEXT', () => {
    expect(sttStatusLine({ kind: 'idle' })).toBeNull()
    expect(sttStatusLine({ kind: 'gaveUp', reason: '音声認識に接続できません' })).toEqual({
      severity: 'error',
      text: '▲ 認識できず 長押しで再試行',
    })
    expect(sttStatusLine({ kind: 'reconnecting', failedCycles: 2 })?.severity).toBe('warn')
    expect(sttStatusLine({ kind: 'error', reason: 'キーを入れ直してください' })?.text).toBe(
      '▲ キーを入れ直してください',
    )
  })
})

it('reports terminal provider errors after socket open', () => {
  const stt = new SttCheck(0)
  stt.feed(listening)
  stt.feed({ type: 'final', text: '例', startMs: 0, endMs: 1, speaker: 'other' })
  stt.feed({ type: 'status', status: { kind: 'error', reason: '音声認識の利用上限です' } })
  expect(stt.result(1)).toMatchObject({ ok: false, message: expect.stringContaining('利用上限') })
})
it('allows time for local model initialization without suggesting API keys', () => {
  const check = new SttCheck(0, true)
  expect(check.result(11000)).toBeNull()
  expect(check.result(30000)).toMatchObject({ message: expect.stringContaining('端末内') })
})
