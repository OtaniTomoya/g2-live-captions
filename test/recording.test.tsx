// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { editRecordEndpoint, newSttRecord, putRecord } from '../src/config'
import { $, click, configured, disabled, harness, input, ion, settle, top } from './helpers/ui'

const el = (name: string) => $('[data-testid=import-' + name + ']')
const base = 'https://api.deepgram.com/v1'
const record = editRecordEndpoint(newSttRecord('deepgram', 'file-stt'), base, 'synthetic-audio-key')
async function open(settings = configured()) {
  const h = await harness(settings)
  h.env.nav.selectTab('sessions')
  await settle()
  await click(el('open'))
  await vi.waitFor(() => expect(el('body')).toBeTruthy())
  return h
}
it.each(['wss', 'other-path', 'wrong-binding', 'soniox'])(
  '§80 refuses %s credentials for recording uploads',
  async (why) => {
    let s = configured()
    if (why === 'other-path') s = putRecord(s, 'stt', editRecordEndpoint(record, base + '/other', 'synthetic-key'))
    if (why === 'wrong-binding')
      s = putRecord(s, 'stt', { ...record, endpoint: { ...record.endpoint, keyOrigin: 'wss://api.deepgram.com' } })
    if (why === 'soniox') s = putRecord(s, 'stt', { ...record, presetId: 'soniox' })
    await open(s)
    expect(top().textContent).toContain(base)
    expect(top().querySelector('[data-testid=import-audio-file]')).toBeNull()
    expect(top().textContent).not.toContain('synthetic-audio-key')
  },
)
it('§80 requires a mode before preparing audio and keeps typed text intact', async () => {
  const h = await open(putRecord(configured(), 'stt', record))
  const send = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error())
  try {
    expect(disabled(el('audio-pick'))).toBe(true)
    await ion(el('mode'), 'ionChange', { value: 'lecture' })
    await ion(el('audio-provider'), 'ionChange', { value: record.id })
    expect(disabled(el('audio-pick'))).toBe(false)
    await input(el('body'), '合成した文章')
    expect(disabled(el('audio-pick'))).toBe(true)
    expect(send).not.toHaveBeenCalled()
    expect(await h.db.sessions.count()).toBe(0)
  } finally {
    send.mockRestore()
  }
})

import * as audio from '../src/recording'

async function stage(recordToUse = record) {
  const h = await open(putRecord(configured(), 'stt', recordToUse))
  await ion(el('mode'), 'ionChange', { value: 'lecture' })
  await ion(el('audio-provider'), 'ionChange', { value: recordToUse.id })
  const field = el('audio-file')
  const file = new File(['fixture'], 'sample.m4a')
  Object.defineProperty(field, 'files', { value: [file] })
  field.dispatchEvent(new Event('change', { bubbles: true }))
  await vi.waitFor(() => expect(el('audio-send')).toBeTruthy())
  return h
}
it.each(['success', 'cancel', 'pagehide', 'privacy', 'settings', 'back', 'exit'] as const)(
  '§80 controls paid transcription and late replies on %s',
  async (why) => {
    const exit = new AbortController()
    const prep = vi.spyOn(audio, 'prepareRecording').mockResolvedValue({ wav: new ArrayBuffer(64), seconds: 2 })
    let finish!: (text: string) => void
    const send = vi.spyOn(audio, 'transcribeRecording').mockImplementation(
      () =>
        new Promise((r) => {
          finish = r
        }),
    )
    try {
      const h = await stage()
      expect(top().textContent).toContain('sample.m4a')
      expect(top().textContent).toContain('料金')
      expect(disabled(el('audio-send'))).toBe(true)
      await click(el('audio-send'))
      expect(send).not.toHaveBeenCalled()
      if (why === 'exit') Object.defineProperty(h.env.controller, 'historySignal', { get: () => exit.signal })
      await ion(el('audio-agree'), 'ionChange', { checked: true })
      const button = el('audio-send')
      await Promise.all([click(button), click(button)])
      expect(send).toHaveBeenCalledOnce()
      const signal = send.mock.calls[0]![3]
      if (why === 'cancel') await click(el('audio-cancel'))
      if (why === 'pagehide') window.dispatchEvent(new Event('pagehide'))
      if (why === 'exit') exit.abort()
      if (why === 'privacy' || why === 'settings')
        await h.store.update((s) => ({
          ...s,
          privateMode: why === 'privacy',
          sttProviders: s.sttProviders.slice(0, 1),
        }))
      if (why === 'back') h.env.nav.pop()
      await settle()
      expect(signal.aborted).toBe(why !== 'success')
      finish('変換した本文')
      await settle()
      expect(await h.db.sessions.count()).toBe(0)
      if (why === 'success') {
        expect(el('body').getAttribute('value')).toBe('変換した本文')
        await input(el('body'), '確認後の本文')
        await click(el('save'))
        await vi.waitFor(() => expect(top().textContent).toContain('取り込みが完了'))
        expect((await h.db.segments.toArray()).map((r) => r.text)).toEqual(['確認後の本文'])
        expect(JSON.stringify(await h.db.sessions.toArray())).not.toContain('sample.m4a')
      } else expect(top().querySelector('[data-testid=import-body]')?.getAttribute('value')).not.toBe('変換した本文')
    } finally {
      prep.mockRestore()
      send.mockRestore()
    }
  },
)

import { SPEECH_SERVERS } from '../src/providers'

it.each([true, false])('§139 keeps ambient context separate across recording review, clear %s', async (clear) => {
  const origin = 'https://speech.example.invalid'
  const servers = SPEECH_SERVERS as Set<string>
  servers.add(origin)
  vi.stubGlobal('origin', 'https://app.example.invalid')
  const prep = vi.spyOn(audio, 'prepareRecording').mockResolvedValue({ wav: new ArrayBuffer(64), seconds: 2 })
  const send = vi
    .spyOn(audio, 'transcribeRecording')
    .mockImplementation(async (_audio, _r, _s, _signal, _valid, save) => {
      save?.([{ label: 'テレビ', text: 'タスクに追加', at: 1000 }])
      return '合成本文'
    })
  try {
    const r = editRecordEndpoint(newSttRecord('hosted', 'server'), origin + '/v1', 'fixture-speech')
    const h = await stage(r)
    expect(top().textContent).toContain('speech.example.invalid')
    expect(top().textContent).not.toContain('api.deepgram.com')
    expect(disabled(el('audio-send'))).toBe(true)
    expect(send).not.toHaveBeenCalled()
    await ion(el('audio-agree'), 'ionChange', { checked: true })
    await click(el('audio-send'))
    expect(el('body').getAttribute('value')).toBe('合成本文')
    expect(top().textContent).toContain('タスクに追加')
    if (clear) await input(el('body'), '')
    await input(el('body'), '確認した本文')
    await click(el('save'))
    await vi.waitFor(() => expect(top().textContent).toContain('取り込みが完了'))
    expect((await h.db.segments.toArray()).map((s) => s.text)).toEqual(['確認した本文'])
    expect((await h.db.sessions.toArray())[0]?.speechContext?.[0]?.text).toBe(clear ? undefined : 'タスクに追加')
  } finally {
    prep.mockRestore()
    send.mockRestore()
    servers.delete(origin)
    vi.unstubAllGlobals()
  }
})
