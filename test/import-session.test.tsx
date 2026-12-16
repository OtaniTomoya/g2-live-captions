// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { deleteAllData, saveTranscript, sessionDetail } from '../src/db'
import { lookup } from '../src/history'
import { importTranscript, transcriptInput as parseInput } from '../src/import-session'
import { BUILTIN_MODES, CAPTIONS_ONLY_ID } from '../src/modes'
import { epoch } from '../src/notes'
import { sessionDocument, sessionText } from '../src/ui/format'
import { $, click, configured, disabled, FAKE_STT_KEY, harness, input, ion, settle, top } from './helpers/ui'

const el = (name: string) => $('[data-testid=import-' + name + ']')
async function open() {
  const h = await harness()
  h.env.nav.selectTab('sessions')
  await settle()
  await click(el('open'))
  await vi.waitFor(() => expect(el('body')).toBeTruthy())
  return h
}
async function stage(text = '一行目。\r\n\r\n二行目。') {
  await ion(el('mode'), 'ionChange', { value: 'lecture' })
  await input(el('body'), text)
  await vi.waitFor(() => expect(disabled(el('save'))).toBe(false))
}

it('§79 saves reviewed text in order as an ended conversation, without AI or invented speaker or duration', async () => {
  const h = await open()
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
  try {
    expect(top().querySelector('[value="' + CAPTIONS_ONLY_ID + '"]')).toBeNull()
    await stage()
    expect(await h.db.sessions.count()).toBe(0)
    const button = el('save')
    await Promise.all([click(button), click(button)])
    await vi.waitFor(() => expect(top().textContent).toContain('取り込みが完了しました'))
    expect($('ion-button[expand=block]')).not.toBe(button)
    await vi.waitFor(async () => expect(await h.db.sessions.count()).toBe(1))
    const [row] = await h.db.sessions.toArray()
    expect(row).toMatchObject({
      modeId: 'lecture',
      llmCalls: 0,
      state: { recordingDesired: false, ai: { showSupport: false, showMinutes: false } },
    })
    expect(row!.post).toBeUndefined()
    expect(row!.endedAt).toBe(row!.startedAt)
    const detail = await sessionDetail(h.db, row!.id)
    expect(detail!.segments.map((s) => [s.speaker, s.at, s.text])).toEqual([
      ['unknown', row!.startedAt, '一行目。'],
      ['unknown', row!.startedAt, '二行目。'],
    ])
    for (const output of [
      sessionText(row!, detail!.segments, [], []),
      JSON.stringify(sessionDocument(row!, detail!.segments, [], [], false)),
    ]) {
      expect(output).toContain('取り込み')
      expect(output).toContain('話者不明')
      expect(output).not.toContain('1分未満')
    }
    expect(fetchSpy).not.toHaveBeenCalled()
  } finally {
    fetchSpy.mockRestore()
  }
})

it('§79 prevents new imports in private mode', async () => {
  const h = await harness(configured({ privateMode: true }))
  h.env.nav.selectTab('sessions')
  await settle()
  expect(disabled(el('open'))).toBe(true)
  await click(el('open'))
  expect(top().querySelector('[data-testid=import-body]')).toBeNull()
})

it.each(['mode', 'reset', 'privacy'] as const)('§79 rejects a staged import after %s changes', async (why) => {
  const h = await open()
  await stage()
  const button = el('save')
  if (why === 'reset') await deleteAllData(h.db, BUILTIN_MODES)
  if (why === 'mode') await h.db.modes.update('lecture', { noSave: true })
  if (why === 'privacy') await h.store.update((s) => ({ ...s, privateMode: true }))
  await click(button)
  await settle()
  expect(await h.db.sessions.count()).toBe(0)
  expect(await h.db.segments.count()).toBe(0)
})

it('§79 rejects invisible, control and overlong lines instead of silently trimming them', async () => {
  await open()
  await stage()
  for (const text of ['\u200b', '名前\u202e誤り', 'あ'.repeat(2001)]) {
    await input(el('body'), text)
    expect(disabled(el('save'))).toBe(true)
  }
})

function pick(file: File) {
  const field = el('file')
  Object.defineProperty(field, 'files', { configurable: true, value: [file] })
  field.dispatchEvent(new Event('change', { bubbles: true }))
}
it('reviews a file received while hidden, then stores edited text without its filename', async () => {
  const h = await open()
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  const file = new File(['本文の確認'], '端末名.txt')
  const read = vi.spyOn(file, 'arrayBuffer')
  try {
    document.dispatchEvent(new Event('visibilitychange'))
    await settle()
    pick(file)
    await settle()
    expect(read).not.toHaveBeenCalled()
    hidden.mockReturnValue(false)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.waitFor(() => expect(el('body').getAttribute('value')).toBe('本文の確認'))
    expect(await h.db.sessions.count()).toBe(0)
    await stage('変更後の本文')
    await click(el('save'))
    await vi.waitFor(() => expect(top().textContent).toContain('取り込みが完了'))
    const [s] = await h.db.sessions.toArray()
    const detail = await sessionDetail(h.db, s!.id)
    expect(JSON.stringify(detail)).not.toContain('端末名')
    expect(detail!.segments.map((x) => x.text)).toEqual(['変更後の本文'])
    expect((await lookup(h.db, '変更後の本文', new AbortController().signal)).hits[0]?.source.id).toBe(s!.id)
    expect(
      await saveTranscript(
        h.db,
        s!.id,
        0,
        [],
        [{ id: detail!.segments[0]!.id!, editedText: '訂正済み本文' }],
        () => true,
      ),
    ).toBe('saved')
    expect((await lookup(h.db, '訂正済み本文', new AbortController().signal)).hits[0]?.source.id).toBe(s!.id)
    await h.store.deleteSession(s!.id)
    expect(await h.db.segments.count()).toBe(0)
  } finally {
    hidden.mockRestore()
  }
})
it.each(['tab', 'hide'] as const)('ignores a file read completed after %s departure', async (why) => {
  const h = await open()
  const file = new File(['late'], 'sample.txt')
  let resolve!: (bytes: ArrayBuffer) => void
  const read = vi.spyOn(file, 'arrayBuffer').mockReturnValue(
    new Promise((r) => {
      resolve = r
    }),
  )
  pick(file)
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce())
  if (why === 'tab') h.env.nav.selectTab('today')
  else window.dispatchEvent(new Event('pagehide'))
  await settle()
  resolve(new TextEncoder().encode('late').buffer)
  if (why === 'tab') h.env.nav.selectTab('sessions')
  else window.dispatchEvent(new Event('pageshow'))
  await vi.waitFor(() => expect(disabled(el('body'))).toBe(false))
  expect(el('body').getAttribute('value')).not.toBe('late')
  expect(await h.db.sessions.count()).toBe(0)
})
it('rolls back the session after a segment write fails and permits manual recovery', async () => {
  const h = await open()
  await stage()
  vi.spyOn(h.db.segments, 'bulkAdd').mockRejectedValueOnce(new Error('private failure'))
  await click(el('save'))
  await vi.waitFor(() => expect(h.overlays.toasts.at(-1)?.message).toContain('空き容量'))
  expect(await h.db.sessions.count()).toBe(0)
  expect(await h.db.segments.count()).toBe(0)
  await click(el('save'))
  await vi.waitFor(() => expect(top().textContent).toContain('取り込みが完了'))
  expect(await h.db.sessions.count()).toBe(1)
})
it('validates whole lines and exact Unicode bounds before writing', () => {
  const transcriptInput = (body: string) => parseInput(body, configured())
  expect(transcriptInput(' あ\tい\rう\u2028え\n\n')).toEqual({ lines: ['あ い', 'う', 'え'] })
  expect(transcriptInput(('😀'.repeat(1999) + '\n').repeat(50)).lines).toHaveLength(50)
  expect(transcriptInput(('😀'.repeat(1999) + '\n').repeat(50) + 'x').error).toContain('10万')
  expect(transcriptInput('行\n'.repeat(5000)).lines).toHaveLength(5000)
  expect(transcriptInput('行\n'.repeat(5001)).error).toContain('5,000')
})
it('rolls back both tables if the editor expires during the write', async () => {
  const { db } = await harness()
  const settings = configured()
  const configuredGetter = () => settings
  let checks = 0
  await expect(
    importTranscript(db, await epoch(db), BUILTIN_MODES[0]!, '試験', configuredGetter, () => ++checks === 1),
  ).rejects.toThrow()
  expect(checks).toBe(2)
  expect(await db.sessions.count()).toBe(0)
  expect(await db.segments.count()).toBe(0)
})

it.each(['', '\uFE0F'])('§79 rejects a credential in saved input from file or clipboard %#', async (separator) => {
  const h = await open()
  const text = '合成案件 ' + FAKE_STT_KEY.slice(0, 2) + separator + FAKE_STT_KEY.slice(2)
  pick(new File([text], 'sample.txt'))
  await vi.waitFor(() => expect(top().textContent).toContain('キー'))
  expect(el('body').getAttribute('value')).not.toContain(FAKE_STT_KEY)
  await stage()
  await input(el('body'), text)
  expect(disabled(el('save'))).toBe(true)
  await click(el('save'))
  expect(await h.db.sessions.count()).toBe(0)
})
