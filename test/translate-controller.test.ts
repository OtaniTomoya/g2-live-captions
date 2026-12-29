import 'fake-indexeddb/auto'
import {
  evenHubEventFromJson,
  List_ItemEvent,
  OsEventTypeList,
  StartUpPageCreateResult,
} from '@evenrealities/even_hub_sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  deleteRecord,
  editRecordEndpoint,
  type LlmRecord,
  newLlmRecord,
  parseSettings,
  type Settings,
} from '../src/config'
import { AppDB, localDay, usageOn } from '../src/db'
import { CONTAINER_ID } from '../src/glasses/layout'
import { LENS_TEXT } from '../src/glasses/strings'
import { LLM_FAILURE_MESSAGE, LLM_TEST_OK, testLlmConnection } from '../src/llm/check'
import { LlmError } from '../src/llm/client'
import { STATUS_TEXT } from '../src/status'
import type { testSttConnection } from '../src/stt/deepgram'
import { START_ERROR, TRANSLATE_HINTS, TranslateController, translationSttRecord } from '../src/translate/controller'
import { PAIR_NOTE } from '../src/translate/engine'
import { translationUser } from '../src/translate/prompt'
import { FakeStt, fakeBridge, StubTransport } from './helpers/translate'
import { configured, FAKE_LLM_KEY, ownUseRecord } from './helpers/ui'

const tick = () => new Promise((r) => setTimeout(r, 0))
async function settle(n = 30) {
  for (let i = 0; i < n; i++) await tick()
}

const dbs: AppDB[] = []
afterEach(async () => {
  for (const d of dbs.splice(0)) {
    d.close()
    await d.delete()
  }
})

function setup(
  o: { settings?: Settings; bridge?: boolean; resumeCheckMs?: number; holdPage?: boolean; now?: () => number } = {},
) {
  let settings = o.settings ?? configured()
  const listeners = new Set<() => void>()
  const fb = fakeBridge({ holdPage: o.holdPage ?? false })
  const db = new AppDB(`tr-${Math.random()}`)
  dbs.push(db)
  const stts: FakeStt[] = []
  const transport = new StubTransport()
  const c = new TranslateController({
    bridge: o.bridge === false ? null : fb.bridge,
    getSettings: () => settings,
    subscribeSettings: (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    db,
    transport,
    textIntervalMs: 0,
    ...(o.now ? { now: o.now } : {}),
    ...(o.resumeCheckMs !== undefined ? { resumeCheckMs: o.resumeCheckMs } : {}),
    sttFactory: (record, emit, tuning) => {
      const s = new FakeStt(record, emit, tuning, o.now)
      stts.push(s)
      return s
    },
  })
  const setSettings = (s: Settings) => {
    settings = s
    for (const fn of [...listeners]) fn()
  }
  return { c, fb, db, stts, transport, setSettings, stt: () => stts.at(-1) as FakeStt }
}

describe('TranslateController', () => {
  it('keeps a page failure visible on a phone mic retry until a page actually succeeds', async () => {
    const { c, fb, stts, setSettings } = setup({ settings: configured({ mic: 'glasses' }) })
    vi.useFakeTimers()
    try {
      const create = vi
        .spyOn(fb.bridge, 'createStartUpPageContainer')
        .mockResolvedValue(StartUpPageCreateResult.invalid)
      const start = c.start().catch((e: Error) => e.message)
      await vi.advanceTimersByTimeAsync(5000)
      expect(await start).toMatch(/グラス.*再試行/)
      expect(stts).toHaveLength(0)
      expect(c.getTranslateState().statusLine).toBe(STATUS_TEXT.lensWriteFailed)
      setSettings(configured({ mic: 'phone' }))
      const retry = c.start()
      await vi.advanceTimersByTimeAsync(5000)
      await retry
      expect(fb.audio).toEqual([{ open: true, source: 'phone' }])
      expect(c.getTranslateState().statusLine).toBe(STATUS_TEXT.lensWriteFailed)
      create.mockRestore()
      await vi.advanceTimersByTimeAsync(5010)
      expect(c.getTranslateState().statusLine).not.toBe(STATUS_TEXT.lensWriteFailed)
    } finally {
      vi.useRealTimers()
      await c.dispose()
    }
  })

  it.each(['phone', 'glasses'] as const)(
    'a long press and retry cannot bypass the page wait (%s), and stop cancels capture',
    async (mic) => {
      const { c, fb, stts } = setup({ holdPage: true, settings: configured({ mic }) })
      try {
        const p = c.start('phone')
        await settle(5)
        fb.gesture(OsEventTypeList.LONG_PRESS_EVENT)
        await c.retryMic()
        await settle(5)
        expect(c.getTranslateState()).toMatchObject({ running: true, busy: true })
        expect(fb.audio).toEqual([])
        expect(stts).toHaveLength(0)
        await c.stop()
        fb.releasePage()
        await p
        expect(stts).toHaveLength(0)
        expect(fb.audio).toEqual([])
      } finally {
        await c.dispose()
      }
    },
  )

  it('explains a blocked switch after closing the phone mic and allows a retry after page creation', async () => {
    const { c, fb, stts } = setup({ holdPage: true, settings: configured({ mic: 'phone' }) })
    vi.useFakeTimers()
    try {
      const start = c.start('phone')
      await vi.advanceTimersByTimeAsync(5000)
      await start
      const change = c.setMic('glasses')
      await vi.advanceTimersByTimeAsync(2100)
      await change
      expect(fb.audio.map((a) => a.open)).toEqual([true, false])
      expect(c.getTranslateState().statusLine).toMatch(/画面.*マイク停止/)
      fb.releasePage()
      await vi.advanceTimersByTimeAsync(50)
      expect(fb.audio).toHaveLength(2)
      await c.retryMic()
      expect(fb.audio.at(-1)).toEqual({ open: true, source: 'glasses' })
      expect(c.getTranslateState().statusLine).not.toMatch(/マイク停止/)
      expect(stts).toHaveLength(1)
    } finally {
      vi.useRealTimers()
      await c.dispose()
    }
  })

  it.each(['glasses', 'phone'] as const)('uses the latest mic (%s) at the page deadline', async (mic) => {
    const { c, fb, stts } = setup({
      holdPage: true,
      settings: configured({ mic: mic === 'phone' ? 'glasses' : 'phone' }),
    })
    vi.useFakeTimers()
    try {
      const start = c.start('phone').catch((e: Error) => e.message)
      await c.setMic(mic)
      await vi.advanceTimersByTimeAsync(4999)
      expect(fb.audio).toEqual([])
      expect(stts).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1)
      const result = await start
      if (mic === 'glasses') {
        expect(result).toMatch(/グラス.*再試行.*スマホ/)
        expect(c.active).toBe(false)
        fb.releasePage()
        await vi.advanceTimersByTimeAsync(5)
        expect(fb.audio).toEqual([])
        expect(stts).toHaveLength(0)
        await c.setMic('glasses')
        await c.start('glasses')
      } else {
        expect(result).toBeUndefined()
      }
      expect(fb.audio).toEqual([{ open: true, source: mic }])
      expect(stts).toHaveLength(1)
    } finally {
      vi.useRealTimers()
      fb.releasePage()
      await c.dispose()
    }
  })

  it('start from the phone: page created, STT multi with ja/en hints, phone mic opened', async () => {
    const { c, fb, stt } = setup({ settings: configured({ mic: 'phone' }) })
    await c.start('phone')
    expect(fb.pages[0]).toBe('create')
    expect(stt().record.languageMode).toBe('multi')
    expect(stt().tuning.languageHints).toEqual(TRANSLATE_HINTS)
    expect(stt().tuning.preferWordStart).toBe(true)
    expect(stt().started).toBe(1)
    expect(fb.audio.at(-1)).toMatchObject({ open: true })
    expect(c.getTranslateState()).toMatchObject({ running: true, busy: false, mic: 'phone' })
  })

  it.each(['settings', 'display'])(
    'keeps stopped translation settings and display errors independent when %s recover first',
    async (first) => {
      const before = configured({ mic: 'phone' })
      const { c, fb, stts, setSettings } = setup({ settings: before })
      try {
        await c.start()
        await settle()
        vi.useFakeTimers()
        const rebuild = vi
          .spyOn(fb.bridge, 'rebuildPageContainer')
          .mockResolvedValueOnce(false)
          .mockResolvedValueOnce(false)
        setSettings(deleteRecord(before, 'stt', before.activeSttId ?? ''))
        await vi.advanceTimersByTimeAsync(50)
        expect(rebuild).toHaveBeenCalledTimes(2)
        expect(c.getTranslateState()).toMatchObject({
          running: false,
          statusSeverity: 'error',
          statusLine: STATUS_TEXT.settingsMissing,
        })
        if (first === 'settings') {
          setSettings(before)
          expect(c.getTranslateState().statusLine).toBe(STATUS_TEXT.lensWriteFailed)
        }
        await vi.advanceTimersByTimeAsync(1000)
        expect(rebuild).toHaveBeenCalledTimes(3)
        if (first === 'display') {
          expect(c.getTranslateState().statusLine).toBe(STATUS_TEXT.settingsMissing)
          await expect(c.start()).rejects.toThrow(START_ERROR.settings)
          setSettings(before)
        }
        expect(c.getTranslateState()).toMatchObject({ running: false, statusLine: '' })
        expect(stts).toHaveLength(1)
        expect(fb.audio.at(-1)).toMatchObject({ open: false })
      } finally {
        vi.useRealTimers()
        await c.dispose()
      }
    },
  )

  it('foreground sends the latest translation partial again if its display failed', async () => {
    const { c, fb, stt } = setup({ resumeCheckMs: 50 })
    try {
      await c.start()
      await settle()
      const send = fb.bridge.textContainerUpgrade.bind(fb.bridge)
      const writes = vi
        .spyOn(fb.bridge, 'textContainerUpgrade')
        .mockImplementation(async (p) => (p.containerID === CONTAINER_ID.trPartial ? false : send(p)))
      stt().emit({ type: 'partial', speaker: 'other', text: 'latest', startMs: 1, endMs: 2 })
      await vi.waitFor(() => expect(c.getTranslateState().statusLine).toBe(STATUS_TEXT.lensWriteFailed))
      await settle()
      writes.mockRestore()
      const recovery = c.recover()
      fb.audioFrame()
      await recovery
      await vi.waitFor(() =>
        expect(fb.texts.filter((t) => t.id === CONTAINER_ID.trPartial).at(-1)?.content).toContain('latest'),
      )
      expect(c.getTranslateState().statusLine).not.toBe(STATUS_TEXT.lensWriteFailed)
      expect(fb.audio).toHaveLength(1)
    } finally {
      await c.dispose()
    }
  })

  it('keeps an unresolved lens failure visible when clearing stopped translations', async () => {
    const { c, fb, stt } = setup()
    try {
      await c.start('phone')
      stt().final('Meeting update.', 'en')
      await settle()
      expect(c.getTranslateState().pairs).toHaveLength(1)
      vi.spyOn(fb.bridge, 'rebuildPageContainer').mockResolvedValue(false)
      await c.stop()
      await vi.waitFor(() => expect(c.getTranslateState().statusLine).toBe(STATUS_TEXT.lensWriteFailed))
      c.clearPrivateData()
      expect(c.getTranslateState().pairs).toHaveLength(0)
      expect(c.getTranslateState().statusLine).toBe(STATUS_TEXT.lensWriteFailed)
    } finally {
      await c.dispose()
    }
  })

  it('speech → unit → LLM → pair; japanese goes to english, other languages to japanese', async () => {
    const { c, stt, transport } = setup()
    transport.reply = (call) => (call.system.includes('into English') ? 'Thank you.' : 'ありがとう。')
    await c.start('phone')
    stt().final('Thank you very much.', 'en')
    await settle()
    stt().final('ありがとうございます。', 'ja')
    await settle()
    const pairs = c.getTranslateState().pairs
    expect(pairs.map((p) => [p.direction, p.source, p.translation])).toEqual([
      ['x-ja', 'Thank you very much.', 'ありがとう。'],
      ['ja-en', 'ありがとうございます。', 'Thank you.'],
    ])
    expect(c.getTranslateState().todayCalls).toBe(2)
  })

  it('the lens shows the translation (trText) during a run', async () => {
    const { c, fb, stt } = setup()
    await c.start('phone')
    stt().final('Good morning.', 'en')
    await settle()
    const all = fb.texts.map((t) => t.content).join('\n')
    expect(all).toContain('訳')
  })

  it('stop: discards pending speech, closes mic and STT; no request after stop', async () => {
    const { c, fb, stt, transport } = setup()
    await c.start('phone')
    const s = stt()
    s.final('this is pending without an end', 'en')
    expect(c.getTranslateState().pendingSource).toContain('pending')
    await c.stop()
    await settle()
    expect(transport.calls).toHaveLength(0)
    expect(s.stopped).toBe(1)
    expect(fb.audio.at(-1)).toMatchObject({ open: false })
    expect(c.getTranslateState()).toMatchObject({ running: false, pendingSource: '' })
    s.final('late.', 'en')
    await settle()
    expect(transport.calls).toHaveLength(0)
  })

  it.each(['stop', 'system exit', 'abnormal exit', 'dispose'])(
    'translation %s stops recognition before native mic close returns',
    async (action) => {
      const { c, fb, stt, transport } = setup()
      await c.start()
      const before = stt()
      before.emit({ type: 'status', status: { kind: 'listening' } })
      expect(c.getTranslateState().statusLine).toBe(STATUS_TEXT.listening)
      let release = () => {}
      const blocked = new Promise<boolean>((resolve) => {
        release = () => resolve(true)
      })
      const close = vi.spyOn(fb.bridge, 'audioControl').mockReturnValueOnce(blocked)
      const done =
        action === 'stop'
          ? c.stop()
          : action === 'dispose'
            ? c.dispose()
            : fb.sys(action === 'system exit' ? OsEventTypeList.SYSTEM_EXIT_EVENT : OsEventTypeList.ABNORMAL_EXIT_EVENT)
      const stopped = vi.fn()
      let repeated: Promise<void> | undefined
      try {
        await tick()
        expect(close.mock.calls.map(([open]) => open)).toEqual([false])
        expect(before.stopped).toBe(1)
        expect(c.getTranslateState().statusLine).not.toContain(STATUS_TEXT.listening)
        expect(c.getTranslateState()).toMatchObject({ running: false, busy: true })
        expect(c.active).toBe(true)
        before.final('Late.', 'en')
        fb.audioFrame()
        repeated = c.stop().then(stopped)
        await tick()
        expect(stopped).not.toHaveBeenCalled()
        expect(close).toHaveBeenCalledTimes(1)
        expect(before.stopped).toBe(1)
        expect(before.pushed).toHaveLength(0)
        expect(transport.calls).toHaveLength(0)
      } finally {
        release()
        await Promise.all([done, repeated])
        await tick()
        await c.dispose()
      }
      expect(stopped).toHaveBeenCalledOnce()
      expect(c.active).toBe(false)
    },
  )

  it('a late translation stop does not restore a corrected settings warning', async () => {
    const { c, fb, setSettings } = setup()
    await c.start()
    const s = configured()
    let release = () => {}
    const wait = new Promise<boolean>((resolve) => {
      release = () => resolve(true)
    })
    vi.spyOn(fb.bridge, 'audioControl').mockReturnValueOnce(wait)
    setSettings(deleteRecord(s, 'stt', s.activeSttId ?? ''))
    await tick()
    setSettings(s)
    release()
    await settle(3)
    expect(c.getTranslateState()).toMatchObject({ running: false, busy: false })
    expect(c.getTranslateState().statusLine).not.toContain(STATUS_TEXT.settingsMissing)
    await c.dispose()
  })

  it('a pending STT replacement cannot start after translation stops', async () => {
    const { c, stts, setSettings } = setup()
    await c.start()
    const s = configured()
    const r = s.sttProviders[0]
    if (!r) throw new Error('no stt')
    setSettings({ ...s, sttProviders: [{ ...r, model: 'nova-3-general' }] })
    await c.stop()
    await tick()
    expect(stts[0]?.stopped).toBe(1)
    expect(stts).toHaveLength(1)
    await c.dispose()
  })

  it('a translation restart during a failed close leaves only the close retry available', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const { c, fb, stts } = setup()
      const first = c.start()
      await vi.advanceTimersByTimeAsync(100)
      await first
      fb.setFailClose(true)
      const stop = c.stop()
      await vi.advanceTimersByTimeAsync(100)
      const restart = c.start('glasses')
      await vi.advanceTimersByTimeAsync(4500)
      await Promise.all([stop, restart])
      expect(stts).toHaveLength(1)
      expect(c.getTranslateState()).toMatchObject({ running: false, busy: false, closeError: true })
      expect(c.holdsLens).toBe(true)
      expect(fb.audio.map((a) => a.open)).toEqual([true, false, false, false])
      fb.setFailClose(false)
      await c.start('phone')
      expect(stts).toHaveLength(1)
      fb.gesture(OsEventTypeList.CLICK_EVENT)
      await vi.advanceTimersByTimeAsync(100)
      expect(c.active).toBe(false)
      expect(stts).toHaveLength(1)
      await c.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['stop', 'glasses exit'])(
    'a translation restart waits for native mic close and a later %s cancels that restart',
    async (action) => {
      const { c, fb, stts } = setup()
      await c.start()
      let release = () => {}
      const blocked = new Promise<boolean>((resolve) => {
        release = () => resolve(true)
      })
      vi.spyOn(fb.bridge, 'audioControl').mockReturnValueOnce(blocked)
      const stop = c.stop()
      const restart = c.start()
      await settle(3)
      const last = action === 'stop' ? c.stop() : fb.gesture(OsEventTypeList.DOUBLE_CLICK_EVENT)
      try {
        expect(stts).toHaveLength(1)
        expect(stts[0]?.stopped).toBe(1)
      } finally {
        release()
        await Promise.all([stop, restart, last])
        await c.dispose()
      }
      expect(stts).toHaveLength(1)
      expect(c.active).toBe(false)
    },
  )

  it('glasses: tap starts with the glasses mic, double tap stops, double tap on the start screen exits', async () => {
    const { c, fb, stts } = setup({ settings: configured({ mic: 'phone' }) })
    await settle()
    fb.emit({ listEvent: new List_ItemEvent({ currentSelectItemIndex: 0 }) })
    fb.emit(evenHubEventFromJson(['sys_event', { eventType: 11 }]))
    await settle()
    expect(fb.audio).toEqual([])
    fb.gesture(OsEventTypeList.CLICK_EVENT)
    await settle()
    expect(c.getTranslateState()).toMatchObject({ running: true, mic: 'glasses' })
    expect(stts).toHaveLength(1)
    fb.gesture(OsEventTypeList.LONG_PRESS_EVENT)
    await settle()
    expect(stts[0]?.restarted).toBe(1)
    fb.gesture(OsEventTypeList.DOUBLE_CLICK_EVENT)
    await settle()
    expect(c.getTranslateState().running).toBe(false)
    fb.gesture(OsEventTypeList.DOUBLE_CLICK_EVENT)
    await settle()
    expect(fb.shutdowns()).toBe(1)
  })

  it('system exit stops a run', async () => {
    const { c, fb } = setup()
    await c.start('phone')
    fb.sys(OsEventTypeList.SYSTEM_EXIT_EVENT)
    await settle()
    expect(c.getTranslateState().running).toBe(false)
  })

  it('refuses to start without settings or without the bridge (ja message)', async () => {
    const bare = setup({ settings: parseSettings('') })
    await expect(bare.c.start()).rejects.toThrow(START_ERROR.settings)
    expect(bare.c.getTranslateState()).toMatchObject({ running: false, statusLine: STATUS_TEXT.settingsMissing })
    const nob = setup({ bridge: false })
    await expect(nob.c.start()).rejects.toThrow(START_ERROR.noBridge)
    expect(nob.c.getTranslateState()).toMatchObject({ bridge: false, statusLine: STATUS_TEXT.noBridge })
  })

  it('start validates the translation AI (SPEC §8.1), not the default record', async () => {
    // Dedicated translation record valid, default record deleted: translation starts.
    const own = setup({ settings: ownUseRecord(configured(), 'translate', { dropDefault: true }) })
    await own.c.start('phone')
    expect(own.c.getTranslateState().running).toBe(true)
    // Dedicated translation record without a key, default valid: refused before STT opens.
    const bad = setup({ settings: ownUseRecord(configured(), 'translate', { keyless: true }) })
    await expect(bad.c.start('phone')).rejects.toThrow(START_ERROR.settings)
    expect(bad.stts).toHaveLength(0)
    expect(bad.c.getTranslateState()).toMatchObject({ running: false, statusLine: STATUS_TEXT.settingsMissing })
  })

  it('keeps a pending daily count distinct from an unreadable one', async () => {
    const { c } = setup()
    expect(c.getTranslateState().todayCalls).toBeUndefined()
    await settle()
    expect(c.getTranslateState().todayCalls).toBe(0)
    await c.dispose()
  })

  it('keeps recognizing after 401 without spending calls until the translation key changes', async () => {
    const s = ownUseRecord(configured(), 'translate')
    const { c, stt, db, setSettings, transport } = setup({ settings: s, resumeCheckMs: 1 })
    const writes = vi.spyOn(db.usage, 'put')
    try {
      await c.start()
      transport.reply = () => new LlmError('auth', 401)
      stt().final('Rejected.', 'en')
      stt().final('Also pending', 'en')
      await settle()
      expect(c.getTranslateState()).toMatchObject({
        running: true,
        statusLine: STATUS_TEXT.llmAuthTranslate,
        pendingSource: '',
      })
      transport.reply = () => '新しい訳'
      const other = structuredClone(s)
      other.llmProviders[0]!.model = 'unrelated'
      other.sttProviders[0]!.model = 'nova-3-general'
      setSettings(other)
      await settle()
      await c.recover()
      stt().final('Private', 'en')
      await settle()
      expect(c.getTranslateState().pairs.at(-1)).toMatchObject({ source: 'Private', note: PAIR_NOTE.auth })
      expect(c.getTranslateState().todayCalls).toBe(1)
      expect(writes).toHaveBeenCalledTimes(1)
      const llmProviders = other.llmProviders.map((r) =>
        r.id === other.llmUse.translate.recordId ? editRecordEndpoint(r, r.endpoint.baseUrl, 'replacement-test') : r,
      )
      setSettings({ ...other, llmProviders })
      stt().final('New speech.', 'en')
      await settle()
      expect(transport.calls).toHaveLength(2)
      expect(transport.calls[1]?.user).toBe(translationUser('New speech.', []))
      expect(c.getTranslateState().todayCalls).toBe(2)
      expect(c.getTranslateState().pairs.at(-1)?.translation).toBe('新しい訳')
    } finally {
      await c.dispose()
    }
  })

  it('does not flush words from a 429 pause across the deadline', async () => {
    let now = 5_000
    const { c, stt, db, transport } = setup({ now: () => now })
    try {
      await c.start()
      transport.reply = () => new LlmError('rateLimit', 429)
      stt().final('First.', 'en')
      await settle()
      now += 29_999
      stt().final('Pending fragment', 'en')
      expect(c.getTranslateState()).toMatchObject({ statusLine: STATUS_TEXT.llmRateTranslate, pendingSource: '' })
      expect(c.getTranslateState().pairs.at(-1)?.source).toBe('Pending fragment')
      now++
      transport.reply = () => '新しい訳'
      stt().final('After.', 'en')
      await settle()
      expect(transport.calls[1]?.user).toBe(translationUser('After.', []))
      expect((await usageOn(db, now)).llmCalls).toBe(2)
    } finally {
      await c.dispose()
    }
  })

  it.each(['rateLimit', 'changed'] as const)(
    'keeps late speech that started before the %s boundary out of new speech and context',
    async (reason) => {
      let now = 50_000
      const s = configured()
      const { c, stt, setSettings, transport } = setup({ settings: s, now: () => now, resumeCheckMs: 1 })
      try {
        await c.start()
        transport.reply = () => new LlmError(reason === 'changed' ? 'auth' : 'rateLimit')
        stt().final('First.', 'en')
        await settle()
        now += 29_000
        const old = { speaker: 'other', startMs: now, endMs: now + 500, language: 'en' } as const
        stt().emit({ ...old, type: 'partial', text: 'Late' })
        now += 1000
        if (reason === 'changed') {
          setSettings({ ...s, llmUse: { ...s.llmUse, translate: { ...s.llmUse.translate, model: 'new' } } })
        }
        const boundary = now
        now += 2000
        transport.reply = () => '新しい訳'
        stt().emit({ ...old, type: 'final', text: 'Late.' })
        stt().emit({ ...old, startMs: boundary, endMs: boundary + 400, type: 'final', text: 'New' })
        stt().emit({ ...old, endMs: now, type: 'final', text: 'Spanning the change' })
        expect(c.getTranslateState().pendingSource).toBe('New')
        expect(
          c
            .getTranslateState()
            .pairs.slice(1)
            .map((p) => p.note),
        ).toEqual([PAIR_NOTE[reason], PAIR_NOTE[reason]])
        stt().emit({ ...old, startMs: now, endMs: now, type: 'final', text: 'speech.' })
        await settle()
        stt().emit({ ...old, startMs: now, endMs: now, type: 'final', text: 'Next.' })
        await settle()
        expect(transport.calls.slice(1).map((call) => call.user)).toEqual([
          translationUser('New speech.', []),
          translationUser('Next.', ['New speech.']),
        ])
        expect(c.getTranslateState().todayCalls).toBe(3)
      } finally {
        await c.dispose()
      }
    },
  )

  it('clears the expired 429 status on foreground without sending anything', async () => {
    let now = 50_000
    const { c, stt, transport } = setup({ now: () => now, resumeCheckMs: 1 })
    try {
      await c.start()
      transport.reply = () => new LlmError('rateLimit')
      stt().final('First.', 'en')
      await settle()
      expect(c.getTranslateState().statusLine).toBe(STATUS_TEXT.llmRateTranslate)
      now += 60_000
      await c.recover()
      expect(c.getTranslateState().statusLine).not.toBe(STATUS_TEXT.llmRateTranslate)
      expect(transport.calls).toHaveLength(1)
      expect(c.getTranslateState().todayCalls).toBe(1)
    } finally {
      await c.dispose()
    }
  })

  it.each(['end only', 'end at next start', 'late final and end'] as const)(
    'a stale %s cannot split resumed speech into two paid requests',
    async (notice) => {
      let now = 50_000
      const { c, stt, transport } = setup({ now: () => now })
      try {
        await c.start()
        transport.reply = () => new LlmError('rateLimit')
        stt().final('Rejected.', 'en')
        await settle()
        now += 29_000
        const late = {
          type: 'final',
          text: 'Old',
          speaker: 'other',
          startMs: now,
          endMs: now + (notice === 'end at next start' ? 1000 : 500),
          language: 'en',
        } as const
        if (notice !== 'late final and end') stt().emit(late)
        now += 2000
        transport.reply = () => '新しい訳'
        stt().emit({ ...late, startMs: now - 1000, endMs: now - 200, text: 'The next speaker will' })
        if (notice !== 'late final and end') stt().emit({ type: 'utteranceEnd', at: late.endMs })
        else {
          stt().emit({ ...late, endMs: now + 100 })
          stt().emit({ type: 'utteranceEnd', at: now + 100 })
        }
        expect(c.getTranslateState().pendingSource).toBe('The next speaker will')
        now += 500
        stt().final('present', 'en')
        stt().emit({ type: 'utteranceEnd', at: now + 100 })
        await settle()
        expect(transport.calls.slice(1).map((call) => call.user)).toEqual([
          translationUser('The next speaker will present', []),
        ])
        expect(c.getTranslateState().todayCalls).toBe(2)
      } finally {
        await c.dispose()
      }
    },
  )

  it('ignores a zero-duration boundary but accepts the current last-word end before the result ends', async () => {
    const now = 50_000
    const { c, stt, transport } = setup({ now: () => now })
    try {
      await c.start()
      const startMs = now - 800
      const final = { type: 'final', speaker: 'other', startMs, endMs: startMs, language: 'en' } as const
      stt().emit({ ...final, text: 'The next speaker will' })
      stt().emit({ type: 'utteranceEnd', at: startMs })
      expect(c.getTranslateState().pendingSource).toBe('The next speaker will')
      stt().emit({ ...final, text: 'present', endMs: now })
      stt().emit({ type: 'utteranceEnd', at: now - 100 })
      expect(c.getTranslateState().pendingSource).toBe('')
      await settle()
      expect(transport.calls.map((call) => call.user)).toEqual([translationUser('The next speaker will present', [])])
    } finally {
      await c.dispose()
    }
  })

  it('keeps earlier buffered speech before a late final even when drained at the change time', async () => {
    let now = 50_000
    const s = configured()
    const { c, stt, setSettings, transport } = setup({ settings: s, now: () => now })
    try {
      await c.start()
      stt().final('Earlier', 'en')
      now += 1000
      setSettings({ ...s, llmUse: { ...s.llmUse, translate: { ...s.llmUse.translate, model: 'new' } } })
      stt().final('Newest.', 'en')
      stt().emit({
        type: 'final',
        text: 'Later.',
        speaker: 'other',
        startMs: now - 600,
        endMs: now - 200,
        language: 'en',
      })
      await settle()
      expect(c.getTranslateState().pairs.map((p) => p.source)).toEqual(['Earlier', 'Later.', 'Newest.'])
      expect(transport.calls.map((call) => call.user)).toEqual([translationUser('Newest.', [])])
    } finally {
      await c.dispose()
    }
  })

  it.each(['old', 'unknown'])('never sends %s audio to a replacement translation target', async (kind) => {
    let now = 50000
    const s = configured()
    const { c, fb, stt, setSettings, transport } = setup({ settings: s, now: () => now })
    try {
      await c.start()
      fb.audioFrame()
      const epoch = stt().pushed.at(-1)?.translationEpoch
      expect(epoch).toBeDefined()
      now += 5000
      setSettings({ ...s, llmUse: { ...s.llmUse, translate: { ...s.llmUse.translate, model: 'new' } } })
      now += 1000
      stt().emit({
        type: 'final',
        text: 'Older.',
        speaker: 'other',
        startMs: now,
        endMs: now,
        language: 'en',
        translationEpoch: kind === 'old' ? epoch! : -1,
      })
      await settle()
      expect(transport.calls).toHaveLength(0)
      expect(c.getTranslateState().pairs[0]?.note).toBe(kind === 'old' ? PAIR_NOTE.changed : PAIR_NOTE.uncertain)
    } finally {
      await c.dispose()
    }
  })

  it.each(['retry', 'model'])('retains confirmed speech across STT %s', async (action) => {
    const s = configured()
    const { c, setSettings, stt } = setup({ settings: s })
    try {
      await c.start()
      Object.assign(stt(), {
        takeFinal: vi.fn().mockReturnValueOnce({
          text: 'I disagree',
          language: 'en',
          speaker: 'other',
          startMs: Date.now(),
          endMs: Date.now(),
        }),
      })
      if (action === 'retry') await c.retryStt()
      else setSettings({ ...s, sttProviders: [{ ...s.sttProviders[0]!, model: 'different' }] })
      expect(c.getTranslateState().pendingSource).toBe('I disagree')
    } finally {
      await c.dispose()
    }
  })
  it('keeps the new translation foremost when a prior target final arrives late', async () => {
    let now = 50_000
    const s = configured()
    const { c, fb, stt, setSettings } = setup({ settings: s, now: () => now })
    try {
      await c.start()
      now += 5000
      setSettings({ ...s, llmUse: { ...s.llmUse, translate: { ...s.llmUse.translate, model: 'new' } } })
      now += 1000
      stt().final('Newest.', 'en')
      stt().emit({
        type: 'final',
        text: 'Older.',
        speaker: 'other',
        startMs: now - 2000,
        endMs: now - 1200,
        language: 'en',
      })
      await settle()
      const state = c.getTranslateState()
      expect(state.pairs.map((p) => p.source)).toEqual(['Older.', 'Newest.'])
      expect(state.pairs[0]?.note).toBe(PAIR_NOTE.changed)
      expect(state.pairs[1]?.translation).toBe('訳')
      expect(fb.texts.filter((t) => t.id === CONTAINER_ID.trText).at(-1)?.content).toBe('訳')
      expect(state.todayCalls).toBe(1)
    } finally {
      await c.dispose()
    }
  })

  it('orders delayed originals by capture across two target changes without sending them to either new target', async () => {
    let now = 50_000
    const s = configured()
    const { c, stt, setSettings, transport } = setup({ settings: s, now: () => now })
    const change = (model: string) =>
      setSettings({ ...s, llmUse: { ...s.llmUse, translate: { ...s.llmUse.translate, model } } })
    try {
      await c.start()
      stt().final('Earlier', 'en')
      now += 1000
      change('second')
      stt().final('Second.', 'en')
      await settle()
      now += 1000
      change('third')
      stt().final('Third.', 'en')
      for (const startMs of [now - 500, now - 1500]) {
        stt().emit({
          type: 'final',
          text: `At ${startMs}`,
          speaker: 'other',
          startMs,
          endMs: startMs + 200,
          language: 'en',
        })
      }
      await settle()
      expect(c.getTranslateState().pairs.map((p) => p.source)).toEqual([
        'Earlier',
        'At 50500',
        'Second.',
        'At 51500',
        'Third.',
      ])
      expect(transport.calls.map((call) => call.user)).toEqual([
        translationUser('Second.', []),
        translationUser('Third.', []),
      ])
    } finally {
      await c.dispose()
    }
  })

  it('cancels the daily write on a late auth refusal and permits an explicit restart', async () => {
    const { c, db, stt, transport } = setup()
    try {
      await c.start()
      let refuse = () => {}
      const first = new Promise<string>((_, reject) => {
        refuse = () => reject(new LlmError('auth', 403))
      })
      const stream = vi.spyOn(transport, 'stream').mockReturnValueOnce(first)
      stt().final('Earlier.', 'en')
      await settle()
      const duringWrite = vi.fn(() => refuse())
      db.usage.hook('updating', duringWrite)
      stt().final('Reserving.', 'en')
      await settle()
      db.usage.hook('updating').unsubscribe(duringWrite)
      expect(duringWrite).toHaveBeenCalledTimes(1)
      expect(stream).toHaveBeenCalledTimes(1)
      expect((await usageOn(db, Date.now())).llmCalls).toBe(1)
      expect(c.getTranslateState().pairs.at(-1)?.note).toBe(PAIR_NOTE.auth)
      await c.stop()
      await c.start()
      stt().final('Fresh.', 'en')
      await settle()
      expect(stream.mock.calls[1]?.[0].user).toBe(translationUser('Fresh.', []))
      expect(c.getTranslateState().todayCalls).toBe(2)
    } finally {
      await c.dispose()
    }
  })

  it('shows a missing translation key immediately when a target edit interrupts a reservation', async () => {
    const s = configured()
    const { c, db, stt, transport, setSettings } = setup({ settings: s })
    try {
      await c.start()
      db.usage.hook('creating', () => {
        vi.spyOn(transport, 'preflight').mockReturnValue('noKey')
        setSettings(ownUseRecord(s, 'translate', { keyless: true }))
      })
      stt().final('Pending.', 'en')
      await settle()
      expect(transport.calls).toHaveLength(0)
      expect(c.getTranslateState()).toMatchObject({ todayCalls: 0, statusLine: STATUS_TEXT.keyNeeded })
    } finally {
      await c.dispose()
    }
  })

  it('cancels queued and pending speech on a model change and ignores a late rejection', async () => {
    const s = configured()
    const { c, stt, setSettings, transport } = setup({ settings: s })
    try {
      await c.start()
      stt().final('Translated.', 'en')
      await settle()
      let reject = () => {}
      const late = new Promise<string>((_, fail) => {
        reject = () => fail(new LlmError('auth'))
      })
      const stream = vi.spyOn(transport, 'stream').mockReturnValueOnce(late).mockReturnValueOnce(late)
      stt().final('First.', 'en')
      stt().final('Second.', 'en')
      stt().final('Waiting.', 'en')
      stt().final('Pending', 'en')
      await settle()
      expect(stream).toHaveBeenCalledTimes(2)
      setSettings({ ...s, llmUse: { ...s.llmUse, translate: { ...s.llmUse.translate, model: 'other' } } })
      reject()
      await settle()
      expect(stream.mock.calls[0]?.[1].aborted).toBe(true)
      expect(
        c
          .getTranslateState()
          .pairs.slice(1)
          .map((p) => p.note),
      ).toEqual(Array(4).fill(PAIR_NOTE.changed))
      expect(c.getTranslateState().statusLine).not.toBe(STATUS_TEXT.llmAuthTranslate)
      stt().final('Now.', 'en')
      await settle()
      expect(stream.mock.calls[2]?.[0].user).toBe(translationUser('Now.', []))
      expect(c.getTranslateState().todayCalls).toBe(4)
    } finally {
      await c.dispose()
    }
  })

  it('a deleted translation AI blocks both the pending write and the next queued reservation', async () => {
    const { c, db, stt, transport } = setup()
    await c.start('phone')
    let valid = true
    vi.spyOn(transport, 'preflight').mockImplementation(() => (valid ? null : 'config'))
    db.usage.hook('creating', () => {
      valid = false
    })
    stt().final('One.', 'en')
    stt().final('Two.', 'en')
    await settle()
    expect(valid).toBe(false)
    expect(transport.calls).toHaveLength(0)
    expect((await usageOn(db, Date.now())).llmCalls).toBe(0)
    expect(c.getTranslateState().statusLine).toBe(STATUS_TEXT.settingsMissing)
    expect(c.getTranslateState().pairs.map((p) => p.state)).toEqual(['failed', 'failed'])
    await c.dispose()
  })

  it('uses a lower daily limit saved while the reservation write is pending', async () => {
    const s = configured()
    const { c, db, stt, setSettings, transport } = setup({ settings: { ...s, caps: { ...s.caps, dailyCalls: 2 } } })
    await db.usage.put({ day: localDay(Date.now()), llmCalls: 1, costUsd: null })
    await c.start()
    const lower = vi.fn(() => {
      setSettings({ ...s, caps: { ...s.caps, dailyCalls: 1 } })
    })
    db.usage.hook('updating', lower)
    stt().final('Hello.', 'en')
    await settle()
    expect(lower).toHaveBeenCalledTimes(1)
    expect(transport.calls).toHaveLength(0)
    expect((await usageOn(db, Date.now())).llmCalls).toBe(1)
    expect(c.getTranslateState()).toMatchObject({ statusLine: STATUS_TEXT.llmCapTranslate, todayCalls: 1 })
    await c.dispose()
  })

  it('a prior write error never masks later counts after stop, a provider check, or midnight', async () => {
    const s = configured()
    let now = new Date(2026, 11, 12, 23, 59).getTime()
    const { c, db, stt, transport } = setup({ settings: s, now: () => now })
    await c.start()
    vi.spyOn(db.usage, 'put').mockRejectedValueOnce(new Error('full'))
    stt().final('Hello.', 'en')
    await settle()
    expect(c.getTranslateState().statusLine).toBe(STATUS_TEXT.usageFailed)
    await c.stop()
    const result = await testLlmConnection(s.llmProviders[0]!, s, { db, transport, now: () => now })
    expect(result.ok).toBe(true)
    await settle()
    expect(c.getTranslateState().todayCalls).toBe(1)
    now += 120_000
    await c.recover()
    await settle()
    expect(c.getTranslateState().todayCalls).toBe(0)
    await c.dispose()
  })

  it('does not start a fresh in-memory allowance when usage cannot be read or saved', async () => {
    const s = configured()
    const { c, stt, transport, db } = setup({ settings: { ...s, caps: { ...s.caps, dailyCalls: 1 } } })
    await c.start('phone')
    vi.spyOn(db.usage, 'put').mockRejectedValueOnce(new Error('private usage write error'))
    stt().final('First.', 'en')
    await settle()
    expect(transport.calls).toHaveLength(0)
    expect(c.getTranslateState()).toMatchObject({
      statusLine: STATUS_TEXT.usageFailed,
      running: true,
      todayCalls: 0,
    })
    expect(c.getTranslateState().pairs[0]).toMatchObject({
      state: 'failed',
      source: 'First.',
      note: '利用回数を記録できません',
    })
    stt().final('Second.', 'en')
    await settle()
    expect(transport.calls).toHaveLength(1)
    expect(c.getTranslateState().todayCalls).toBe(1)
    expect(c.getTranslateState().statusLine).not.toBe(STATUS_TEXT.usageFailed)
    const read = vi.spyOn(db.usage, 'get').mockRejectedValue(new Error('private usage read error'))
    stt().final('Third.', 'en')
    await settle()
    expect(c.getTranslateState().statusLine).toBe(STATUS_TEXT.usageFailed)
    expect(JSON.stringify(c.getTranslateState())).not.toContain('private usage')
    expect(c.getTranslateState().todayCalls).toBeNull()
    read.mockRestore()
    stt().final('Fourth.', 'en')
    await settle()
    expect(c.getTranslateState()).toMatchObject({ statusLine: STATUS_TEXT.llmCapTranslate, todayCalls: 1 })
    expect(transport.calls).toHaveLength(1)
  })

  it('daily cap from settings: no request past the cap, status shown', async () => {
    const s = configured()
    const { c, stt, transport, db } = setup({ settings: { ...s, caps: { ...s.caps, dailyCalls: 1 } } })
    await c.start('phone')
    stt().final('One.', 'en')
    await settle()
    stt().final('Two.', 'en')
    await settle()
    expect(transport.calls).toHaveLength(1)
    expect(c.getTranslateState().statusLine).toBe(STATUS_TEXT.llmCapTranslate)
    expect((await usageOn(db, Date.now())).llmCalls).toBe(1)
  })

  it('daily cap raised in settings mid-run: the next unit is translated, cap status cleared', async () => {
    const s = configured()
    const capped = { ...s, caps: { ...s.caps, dailyCalls: 1 } }
    const { c, stt, transport, setSettings } = setup({ settings: capped })
    await c.start('phone')
    stt().final('One.', 'en')
    await settle()
    stt().final('Two.', 'en')
    await settle()
    expect(c.getTranslateState().statusLine).toBe(STATUS_TEXT.llmCapTranslate)
    setSettings({ ...capped, caps: { ...capped.caps, dailyCalls: 10 } })
    await settle()
    stt().final('Three.', 'en')
    await settle()
    expect(transport.calls).toHaveLength(2)
    expect(c.getTranslateState().pairs.at(-1)?.state).toBe('done')
    expect(c.getTranslateState().statusLine).not.toBe(STATUS_TEXT.llmCapTranslate)
  })

  it('daily cap: after the day changes the next unit is translated without a restart', async () => {
    const s = configured()
    let clock = new Date(2026, 11, 14, 23, 59).getTime()
    const { c, stt, transport } = setup({ settings: { ...s, caps: { ...s.caps, dailyCalls: 1 } }, now: () => clock })
    await c.start('phone')
    stt().final('One.', 'en')
    await settle()
    stt().final('Two.', 'en')
    await settle()
    expect(c.getTranslateState().statusLine).toBe(STATUS_TEXT.llmCapTranslate)
    clock = new Date(2026, 11, 15, 0, 1).getTime()
    stt().final('Three.', 'en')
    await settle()
    expect(transport.calls).toHaveLength(2)
    expect(c.getTranslateState().pairs.at(-1)?.state).toBe('done')
    expect(c.getTranslateState().statusLine).not.toBe(STATUS_TEXT.llmCapTranslate)
  })

  it('changing the STT record while running restarts STT; setMic switches the source', async () => {
    const { c, stts, setSettings, fb } = setup()
    await c.start('phone')
    const s = configured()
    const r = s.sttProviders[0]
    if (!r) throw new Error('no stt')
    setSettings({ ...s, sttProviders: [{ ...r, model: 'nova-3-general' }] })
    await settle()
    expect(stts).toHaveLength(2)
    expect(stts[0]?.stopped).toBe(1)
    await c.setMic('phone')
    expect(fb.audio.at(-1)).toMatchObject({ open: true })
  })

  it('replacing translation STT drops only unfinished speech before the old stream closes', async () => {
    const s = configured({ mic: 'glasses' })
    const { c, fb, setSettings, stt, transport } = setup({ settings: s })
    const r = s.sttProviders[0]
    if (!r) throw new Error('missing STT')
    const shown = () => fb.texts.filter((t) => t.id === CONTAINER_ID.trPartial).at(-1)?.content
    let release = () => {}
    const closing = new Promise<void>((resolve) => (release = resolve))
    try {
      await c.start()
      const old = stt()
      const part = { type: 'partial', speaker: 'other', startMs: 1, endMs: 2 } as const
      old.emit({ type: 'status', status: { kind: 'listening' } })
      old.final('First.', 'en')
      await settle()
      old.final('Friday', 'en')
      old.emit({ ...part, text: 'tentative' })
      await c.setMic('phone')
      await settle(5)
      expect(shown()).toContain('tentative')
      vi.spyOn(old, 'stop').mockReturnValueOnce(closing)
      setSettings({ ...s, sttProviders: [{ ...r, model: 'nova-3-general' }] })
      old.emit({ ...part, text: 'stale' })
      expect.soft(c.getTranslateState()).toMatchObject({ partial: '', pendingSource: 'Friday' })
      expect.soft(c.getTranslateState().statusLine).toBe(STATUS_TEXT.connecting)
      await settle(5)
      expect.soft(shown()).toBe('Friday')
      expect(c.getTranslateState().pairs).toHaveLength(1)
      expect(transport.calls).toHaveLength(1)
      release()
      await settle(5)
      stt().emit({ ...part, text: 'new' })
      old.emit({ ...part, text: '' })
      expect(c.getTranslateState().partial).toBe('new')
      stt().final('morning.', 'en')
      await settle()
      expect(transport.calls[1]?.user).toContain('Friday morning.')
      expect(transport.calls[1]?.user).not.toMatch(/tentative|stale/)
    } finally {
      release()
      await c.dispose()
    }
  })

  it('STT record edited while start waits for the glasses page: the run uses the edited record', async () => {
    const { c, fb, stts, setSettings } = setup({ holdPage: true })
    const startP = c.start('phone')
    await settle()
    const s = configured()
    const r = s.sttProviders[0]
    if (!r) throw new Error('no stt')
    setSettings({ ...s, sttProviders: [{ ...r, model: 'nova-3-general' }] })
    await settle()
    fb.releasePage()
    await startP
    await settle()
    const live = stts.filter((x) => x.stopped === 0)
    expect(live).toHaveLength(1)
    expect(live[0]?.record.model).toBe('nova-3-general')
    expect(c.getTranslateState()).toMatchObject({ running: true, busy: false })
    // Pushed audio reaches the edited engine.
    fb.audioFrame()
    expect(live[0]?.pushed.length).toBe(1)
  })

  it('STT record made unusable while start waits for the page: start refused, nothing left running', async () => {
    const { c, fb, stts, setSettings } = setup({ holdPage: true })
    const startP = c.start('phone').catch((e: unknown) => e)
    await settle()
    const cur = configured()
    setSettings(deleteRecord(cur, 'stt', cur.activeSttId ?? ''))
    await settle()
    fb.releasePage()
    await startP
    await settle()
    expect(stts.every((x) => x.stopped >= x.started)).toBe(true)
    expect(fb.audio.filter((a) => a.open)).toHaveLength(0)
    expect(c.getTranslateState()).toMatchObject({ running: false, statusLine: STATUS_TEXT.settingsMissing })
  })

  it('mic changed in settings (音声認識 screen) during a run switches the capture; unrelated saves do not', async () => {
    const { c, fb, setSettings } = setup({ settings: configured({ mic: 'glasses' }) })
    await c.start('phone')
    expect(fb.audio.at(-1)).toMatchObject({ open: true, source: 'glasses' })
    setSettings(configured({ mic: 'phone' }))
    await settle()
    expect(fb.audio.at(-1)).toMatchObject({ open: true, source: 'phone' })
    expect(c.getTranslateState().mic).toBe('phone')
    await c.stop()
    // Glasses-started run keeps the glasses mic when some other setting is saved.
    await c.start('glasses')
    const n = fb.audio.length
    const s = configured({ mic: 'phone' })
    setSettings({ ...s, caps: { ...s.caps, dailyCalls: s.caps.dailyCalls + 1 } })
    await settle()
    expect(fb.audio.length).toBe(n)
    expect(c.getTranslateState().mic).toBe('glasses')
  })

  it('setMic whose close of the old mic fails (closeError) keeps showing the old source', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const { c, fb } = setup({ settings: configured({ mic: 'glasses' }) })
      const startP = c.start('phone')
      await vi.advanceTimersByTimeAsync(10)
      await startP
      fb.setFailClose(true)
      const p = c.setMic('phone')
      await vi.advanceTimersByTimeAsync(3000)
      await p
      expect(fb.audio.filter((a) => a.open && a.source === 'phone')).toHaveLength(0)
      expect(c.getTranslateState()).toMatchObject({ mic: 'glasses', statusLine: STATUS_TEXT.micCloseError })
      fb.setFailClose(false)
      await c.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('a stop during a translation switch shows the unclosed source until the close succeeds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { c, fb } = setup({ settings: configured({ mic: 'phone' }) })
    try {
      const starting = c.start('glasses')
      await vi.advanceTimersByTimeAsync(10)
      await starting
      fb.setFailClose(true)
      const change = c.setMic('phone')
      await vi.advanceTimersByTimeAsync(100)
      const stop = c.stop()
      await vi.advanceTimersByTimeAsync(3000)
      await Promise.all([change, stop])
      expect(fb.audio.filter((a) => a.open)).toEqual([{ open: true, source: 'glasses' }])
      expect(c.getTranslateState()).toMatchObject({ running: false, closeError: true, mic: 'glasses' })
      fb.setFailClose(false)
      await c.stop()
      expect(c.getTranslateState()).toMatchObject({ running: false, closeError: false, mic: 'phone' })
      expect(fb.audio.at(-1)?.open).toBe(false)
    } finally {
      fb.setFailClose(false)
      await c.stop()
      vi.useRealTimers()
    }
  })

  it.each(['false', 'throw'])('tracks a late new mic open after Stop if close returns %s', async (result) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const settings = configured({ mic: 'glasses' })
    const { c, fb, setSettings, stt } = setup({ settings })
    const control = vi.spyOn(fb.bridge, 'audioControl')
    try {
      const starting = c.start('phone')
      await vi.advanceTimersByTimeAsync(10)
      await starting
      fb.holdMicOpen()
      const change = c.setMic('phone')
      await vi.advanceTimersByTimeAsync(10)
      expect(fb.audio.at(-1)).toMatchObject({ open: true, source: 'phone' })
      if (result === 'throw') control.mockRejectedValue(new Error('private close details'))
      else fb.setFailClose(true)
      const stop = c.stop()
      fb.releaseMicOpen()
      await vi.advanceTimersByTimeAsync(3000)
      await Promise.all([change, stop])
      setSettings({ ...settings, lensHintSeen: true })
      expect(c.getTranslateState()).toMatchObject({ running: false, closeError: true, mic: 'phone' })
      fb.audioFrame()
      expect(stt().pushed).toHaveLength(0)
    } finally {
      control.mockRestore()
      fb.releaseMicOpen()
      fb.setFailClose(false)
      await c.stop()
      vi.useRealTimers()
    }
    expect(c.getTranslateState()).toMatchObject({ closeError: false, mic: 'glasses' })
  })

  it('overlapping translation switches report the source actually opened before a failed close', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { c, fb } = setup({ settings: configured({ mic: 'glasses' }) })
    try {
      const initial = c.start('phone')
      await vi.advanceTimersByTimeAsync(10)
      await initial
      fb.holdMicOpen()
      const first = c.setMic('phone')
      await vi.advanceTimersByTimeAsync(5)
      expect(fb.audio.at(-1)).toMatchObject({ open: true, source: 'phone' })
      const second = c.setMic('glasses')
      fb.setFailClose(true)
      fb.releaseMicOpen()
      await vi.advanceTimersByTimeAsync(3000)
      await Promise.all([first, second])
      expect(c.getTranslateState()).toMatchObject({ mic: 'phone', statusLine: STATUS_TEXT.micCloseError })
    } finally {
      fb.releaseMicOpen()
      fb.setFailClose(false)
      await c.stop()
      vi.useRealTimers()
    }
  })

  it('a choice saved while translation STT starts does not open the mic early or twice', async () => {
    const { c, fb, setSettings, stts } = setup({ settings: configured({ mic: 'glasses' }) })
    let release = () => {}
    const wait = new Promise<void>((r) => {
      release = r
    })
    const stt = vi.spyOn(FakeStt.prototype, 'start').mockReturnValueOnce(wait)
    const starting = c.start()
    try {
      await settle()
      setSettings(configured({ mic: 'phone' }))
      await settle()
      expect(fb.audio).toEqual([])
      fb.gesture(OsEventTypeList.LONG_PRESS_EVENT)
      await c.retryMic()
      expect(fb.audio).toEqual([])
      expect(stts[0]?.restarted).toBe(0)
      release()
      await starting
      expect(fb.audio).toEqual([{ open: true, source: 'phone' }])
    } finally {
      release()
      await starting
      stt.mockRestore()
      await c.stop()
    }
  })

  it('overlapping switches glasses → phone → glasses with a failing close roll back to glasses, not phone', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const { c, fb } = setup({ settings: configured({ mic: 'glasses' }) })
      const startP = c.start('phone')
      await vi.advanceTimersByTimeAsync(10)
      await startP
      fb.setFailClose(true)
      const first = c.setMic('phone')
      await vi.advanceTimersByTimeAsync(5)
      const second = c.setMic('glasses')
      await vi.advanceTimersByTimeAsync(3000)
      await Promise.all([first, second])
      expect(fb.audio.filter((a) => a.open && a.source === 'phone')).toHaveLength(0)
      expect(c.getTranslateState()).toMatchObject({ mic: 'glasses', statusLine: STATUS_TEXT.micCloseError })
      fb.setFailClose(false)
      await c.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('foreground: a mic that reads on but gets no frames, or is noAudio, is reopened', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const { c, fb, stt } = setup({ resumeCheckMs: 50 })
      const run = async (ms: number) => vi.advanceTimersByTimeAsync(ms)
      const startP = c.start('phone')
      await run(10)
      await startP
      const opens = () => fb.audio.filter((a) => a.open).length
      const before = opens()
      // Healthy mic: frames keep arriving during the check window → untouched.
      const healthy = c.recover()
      for (let i = 0; i < 5; i++) {
        fb.audioFrame()
        await run(20)
      }
      await healthy
      expect(opens()).toBe(before)
      expect(stt().pushed.length).toBeGreaterThan(0)
      // Capture killed in background, watchdog not yet fired: still `on`, but no frames → reopen.
      const stalled = c.recover()
      await run(60)
      await stalled
      expect(opens()).toBe(before + 1)
      // Watchdog fired (noAudio) → reopen straight away.
      await run(3100)
      expect(c.getTranslateState().statusLine).toBe(STATUS_TEXT.noAudio)
      await c.recover()
      expect(opens()).toBe(before + 2)
      await c.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['利用回数を記録できません', '音声認識の利用上限です'] as const)(
    '§138 does not automatically retry a terminal ledger failure %s',
    async (reason) => {
      const { c, stt } = setup({ resumeCheckMs: 0 })
      await c.start('phone')
      stt().emit({ type: 'status', status: { kind: 'error', reason } })
      await c.recover()
      expect(stt().restarted).toBe(0)
      await c.retryStt()
      expect(stt().restarted).toBe(1)
      await c.stop()
    },
  )

  it('foreground: an STT that gave up in background gets a fresh connection', async () => {
    const { c, stt } = setup({ resumeCheckMs: 0 })
    await c.start('phone')
    stt().emit({ type: 'status', status: { kind: 'gaveUp', reason: 'network' } } as never)
    expect(c.getTranslateState().statusLine).toBe(STATUS_TEXT.sttGaveUp)
    await c.recover()
    expect(stt().restarted).toBe(1)
    // Healthy STT: resume does not reconnect.
    stt().emit({ type: 'status', status: { kind: 'listening' } } as never)
    await c.recover()
    expect(stt().restarted).toBe(1)
    await c.stop()
  })

  it('a stop whose mic close failed is retried by a later stop after the run ended', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const { c, fb } = setup()
      const startP = c.start('phone')
      await vi.advanceTimersByTimeAsync(10)
      await startP
      fb.setFailClose(true)
      const p = c.stop()
      await vi.advanceTimersByTimeAsync(3000)
      await p
      expect(c.getTranslateState()).toMatchObject({ running: false, statusLine: STATUS_TEXT.micCloseError })
      fb.setFailClose(false)
      const closesBefore = fb.audio.filter((a) => !a.open).length
      const p2 = c.dispose()
      await vi.advanceTimersByTimeAsync(3000)
      await p2
      expect(fb.audio.filter((a) => !a.open).length).toBeGreaterThan(closesBefore)
      expect(c.getTranslateState().statusLine).not.toBe(STATUS_TEXT.micCloseError)
    } finally {
      vi.useRealTimers()
    }
  })

  it('an unconfirmed close after stop: closeError state, foreground recovery retries the close only', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const { c, fb } = setup()
      const startP = c.start('phone')
      await vi.advanceTimersByTimeAsync(10)
      await startP
      fb.setFailClose(true)
      const p = c.stop()
      await vi.advanceTimersByTimeAsync(3000)
      await p
      expect(c.getTranslateState()).toMatchObject({ running: false, busy: false, closeError: true })
      expect(c.active).toBe(true)
      expect(c.holdsLens).toBe(true)
      expect(fb.texts.map((t) => t.content).join('\n')).toContain(LENS_TEXT.translateCloseError)
      fb.setFailClose(false)
      const opens = fb.audio.filter((a) => a.open).length
      const closes = fb.audio.filter((a) => !a.open).length
      const r = c.recover()
      await vi.advanceTimersByTimeAsync(10)
      await r
      expect(fb.audio.filter((a) => a.open)).toHaveLength(opens)
      expect(fb.audio.filter((a) => !a.open).length).toBeGreaterThan(closes)
      expect(c.getTranslateState()).toMatchObject({ running: false, closeError: false })
      expect(c.getTranslateState().statusLine).not.toBe(STATUS_TEXT.micCloseError)
      expect(c.active).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('deleting the active STT record mid-run stops STT and mic and shows the settings status', async () => {
    const { c, fb, stt, setSettings } = setup()
    await c.start('phone')
    const s = stt()
    const cur = configured()
    setSettings(deleteRecord(cur, 'stt', cur.activeSttId ?? ''))
    await settle()
    expect(s.stopped).toBe(1)
    expect(fb.audio.at(-1)).toMatchObject({ open: false })
    expect(c.getTranslateState()).toMatchObject({ running: false, statusLine: STATUS_TEXT.settingsMissing })
  })

  it('start → stop while the mic open is pending → start: the stale start leaves the new mic and STT alone', async () => {
    const { c, fb, stts } = setup()
    await settle()
    fb.holdMicOpen()
    const first = c.start('phone')
    await settle()
    expect(fb.audio.at(-1)).toMatchObject({ open: true })
    const stopP = c.stop()
    const second = c.start('phone')
    await settle()
    fb.releaseMicOpen()
    await Promise.all([first, stopP, second])
    await settle()
    expect(c.getTranslateState()).toMatchObject({ running: true, busy: false })
    expect(fb.audio.at(-1)).toMatchObject({ open: true })
    const live = stts.at(-1)
    expect(live?.stopped).toBe(0)
    fb.audioFrame()
    expect(live?.pushed.length).toBe(1)
  })

  it('testStt always tests multi; translationSttRecord keeps the record otherwise', async () => {
    const s = configured()
    const r = s.sttProviders[0]
    if (!r) throw new Error('no stt')
    expect(translationSttRecord(r)).toEqual({ ...r, languageMode: 'multi' })
    const seen: string[] = []
    const fb = fakeBridge()
    const db = new AppDB(`tr-${Math.random()}`)
    dbs.push(db)
    const c = new TranslateController({
      bridge: fb.bridge,
      getSettings: () => s,
      db,
      transport: new StubTransport(),
      textIntervalMs: 0,
      testStt: async (rec) => {
        seen.push(rec.languageMode)
        return { result: 'ok', message: 'OK' } as Awaited<ReturnType<typeof testSttConnection>>
      },
    })
    expect(await c.testStt(r)).toEqual({ ok: true, message: 'OK' })
    expect(seen).toEqual(['multi'])
  })
})

describe('testLlmConnection', () => {
  function usageDB() {
    const db = new AppDB('tr-test-llm')
    dbs.push(db)
    return db
  }
  const settingsWith = (key: string): { s: Settings; r: LlmRecord } => {
    const base = newLlmRecord('openai', 'r1')
    const r: LlmRecord = { ...editRecordEndpoint(base, base.endpoint.baseUrl, key), model: 'test-model' }
    return { s: { ...parseSettings(''), llmProviders: [r], activeLlmId: 'r1' }, r }
  }

  it('one tiny request to the record origin only; ok message', async () => {
    const { s, r } = settingsWith(FAKE_LLM_KEY)
    const urls: string[] = []
    const auth: string[] = []
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      urls.push(String(input instanceof Request ? input.url : input))
      auth.push(new Headers(init?.headers).get('authorization') ?? '')
      return new Response(
        JSON.stringify({
          id: 'x',
          object: 'chat.completion',
          created: 0,
          model: 'm',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    const res = await testLlmConnection(r, s, { db: usageDB(), fetch: fetchFn as unknown as typeof fetch })
    expect(res).toEqual({ ok: true, message: LLM_TEST_OK })
    expect(urls).toHaveLength(1)
    expect(new URL(urls[0] ?? '').origin).toBe(new URL(r.endpoint.baseUrl).origin)
    expect(auth[0]).toBe(`Bearer ${FAKE_LLM_KEY}`)
  })

  it('401 → key message; missing key → no request', async () => {
    const { s, r } = settingsWith(FAKE_LLM_KEY)
    const db = usageDB()
    const f401 = vi.fn(async () => new Response('{"error":{"message":"bad"}}', { status: 401 }))
    expect((await testLlmConnection(r, s, { db, fetch: f401 as unknown as typeof fetch })).message).toBe(
      LLM_FAILURE_MESSAGE.auth,
    )
    const none = settingsWith('')
    const f = vi.fn()
    const res = await testLlmConnection(none.r, none.s, { db, fetch: f as unknown as typeof fetch })
    expect(res.ok).toBe(false)
    expect(f).not.toHaveBeenCalled()
  })
})

it('accounts for translation in the day only', async () => {
  const { c, db, stt, transport } = setup()
  try {
    await c.start()
    stt().final('Good morning.', 'en')
    await settle()
    await transport.calls[0]!.receipt!.settle!(0.02)
    expect(await db.usage.toArray()).toMatchObject([{ llmCalls: 1, costUsd: 0.02 }])
    expect(await db.sessions.count()).toBe(0)
  } finally {
    await c.dispose()
  }
})
it('§101 restarts the delivery interval after foreground exit even with the phone open', async () => {
  const { c, fb } = setup()
  await c.start()
  await settle()
  vi.useFakeTimers()
  try {
    const ack = () => c.reminder('n', '通知 10:00　資料を返す')
    ack()
    await vi.advanceTimersByTimeAsync(3000)
    fb.sys(OsEventTypeList.FOREGROUND_EXIT_EVENT)
    await vi.advanceTimersByTimeAsync(2000)
    expect(ack()).toBe(false)
    fb.sys(OsEventTypeList.FOREGROUND_ENTER_EVENT)
    expect(ack()).toBe(false)
    await vi.advanceTimersByTimeAsync(3000)
    expect(ack()).toBe(false)
    await vi.advanceTimersByTimeAsync(1200)
    expect(ack()).toBe(true)
  } finally {
    vi.useRealTimers()
    await c.dispose()
  }
})

it('keeps local translation input off the cloud on a missing model and a retry', async () => {
  const { c, stts, transport } = setup({ settings: configured({ localSpeech: 'en', mic: 'phone' }) })
  try {
    await c.start()
    await settle()
    expect(c.getTranslateState().statusLine).toContain(STATUS_TEXT.localSpeech)
    await c.retryStt()
    await settle()
    expect(stts).toHaveLength(0)
    expect(transport.calls).toHaveLength(0)
  } finally {
    await c.dispose()
  }
})

it('tries local translation input after a disconnect and keeps one recovery budget (§117)', async () => {
  const { c, stt, stts, transport } = setup({ settings: configured({ mic: 'phone', fallbackSpeech: 'en' }) })
  try {
    await c.start()
    stt().emit({ type: 'status', status: { kind: 'reconnecting', failedCycles: 1 } })
    await settle()
    expect(c.getTranslateState().statusLine).toContain(STATUS_TEXT.localSpeech)
    stt().emit({ type: 'status', status: { kind: 'listening' } })
    expect(c.getTranslateState().statusLine).toContain(STATUS_TEXT.listening)
    expect(stts).toHaveLength(1)
    expect(transport.calls).toHaveLength(0)
  } finally {
    await c.dispose()
  }
})
it('does not retry terminal provider errors on foreground (§117)', async () => {
  const { c, stt } = setup({ resumeCheckMs: 0, settings: configured({ mic: 'phone', fallbackSpeech: 'en' }) })
  try {
    await c.start()
    stt().emit({ type: 'status', status: { kind: 'error', reason: '音声認識の利用上限です' } })
    await c.recover()
    expect(stt().restarted).toBe(0)
  } finally {
    await c.dispose()
  }
})

it.each([true, false])('rejects Todoist credentials before unsaved provider tests, current=%s', async (current) => {
  const settingsCurrent = vi.fn(async () => current)
  const testStt = vi.fn(),
    testLlm = vi.fn()
  const s = configured()
  const db = new AppDB(crypto.randomUUID())
  dbs.push(db)
  const c = new TranslateController({
    bridge: fakeBridge().bridge,
    getSettings: () => s,
    db,
    transport: new StubTransport(),
    textIntervalMs: 0,
    testStt,
    testLlm,
    settingsCurrent,
  })
  const apiKey = 'a'.repeat(40)
  if (current) s.todoist = { apiKey, generation: crypto.randomUUID() }
  const stt = structuredClone(s.sttProviders[0]!)
  const llm = structuredClone(s.llmProviders[0]!)
  stt.endpoint.apiKey = apiKey
  llm.endpoint.apiKey = 'prefix' + apiKey
  expect((await c.testStt(stt)).ok).toBe(false)
  expect((await c.testLlm(llm)).ok).toBe(false)
  expect(testStt).not.toHaveBeenCalled()
  expect(testLlm).not.toHaveBeenCalled()
})
