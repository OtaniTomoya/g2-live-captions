import 'fake-indexeddb/auto'
import {
  type EvenHubEvent,
  ImageRawDataUpdate,
  OsEventTypeList,
  RebuildPageContainer,
  StartUpPageCreateResult,
  TextContainerUpgrade,
} from '@evenrealities/even_hub_sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { deleteRecord, type Settings } from '../src/config'
import { AppDB } from '../src/db'
import { CONTAINER_ID, createPayload, roleInnerWidth, startLayout } from '../src/glasses/layout'
import { LENS_TEXT } from '../src/glasses/strings'
import { fits } from '../src/glasses/text'
import { BridgeHost, type Owner, wireFull } from '../src/host'
import { BUILTIN_MODES, CAPTIONS_ONLY, type Mode, newCustomMode, startOrder } from '../src/modes'
import { glassesRefusal, REFUSAL, STATUS_TEXT } from '../src/status'
import { FakeStt, fakeBridge, StubTransport } from './helpers/lifecycle'
import { FakeStt as FakeTrStt, StubTransport as TrTransport } from './helpers/translate'
import { configured } from './helpers/ui'

/** Full build (SPEC §17.6 T1–T5): host + both controllers on one fake SDK bridge. */

const tick = () => new Promise((r) => setTimeout(r, 0))
async function settle(n = 40) {
  for (let i = 0; i < n; i++) await tick()
}

const dbs: AppDB[] = []
const disposers: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const d of disposers.splice(0)) await d()
  for (const d of dbs.splice(0)) {
    d.close()
    await d.delete()
  }
})

function setup(o: { settings?: Settings; db?: AppDB; modes?: Mode[]; savingMic?: () => boolean } = {}) {
  let settings = o.settings ?? configured({ mic: 'phone', lensHintSeen: true })
  const modes = o.modes ?? [...BUILTIN_MODES]
  const listeners = new Set<() => void>()
  const subscribe = (fn: () => void) => {
    listeners.add(fn)
    return () => listeners.delete(fn)
  }
  const fb = fakeBridge()
  const db = o.db ?? new AppDB(`full-${Math.random()}`)
  if (!o.db) dbs.push(db)
  const mainStts: FakeStt[] = []
  const trStts: FakeTrStt[] = []
  const trTransport = new TrTransport()
  const { host, main, translate } = wireFull(
    fb.bridge,
    {
      db,
      getSettings: () => settings,
      savingMic: () => o.savingMic?.() ?? false,
      updateSettings: async (fn) => {
        settings = fn(settings)
        for (const l of [...listeners]) l()
      },
      getModes: () => modes,
      subscribe,
      transport: new StubTransport(),
      textIntervalMs: 0,
      imageIntervalMs: 0,
      resumeCheckMs: 50,
      timeZone: 'Asia/Tokyo',
      sttFactory: (record, emit) => {
        const s = new FakeStt(record, emit)
        mainStts.push(s)
        return s
      },
    },
    {
      getSettings: () => settings,
      subscribeSettings: subscribe,
      db,
      transport: trTransport,
      textIntervalMs: 0,
      resumeCheckMs: 50,
      sttFactory: (record, emit, tuning) => {
        const s = new FakeTrStt(record, emit, tuning)
        trStts.push(s)
        return s
      },
    },
  )
  const dispose = async () => {
    await translate.dispose()
    await main.dispose()
  }
  disposers.push(dispose)
  const lastMain = () => {
    // Start screen main text = the newest write holding the start hint.
    const t = fb.texts.map((x) => x.content).filter((c) => c.includes('開始'))
    return t.at(-1) ?? ''
  }
  return {
    dispose,
    fb,
    db,
    host,
    main,
    translate,
    mainStts,
    trStts,
    trTransport,
    settings: () => settings,
    update: (fn: (s: Settings) => Settings) => {
      settings = fn(settings)
      for (const l of [...listeners]) l()
    },
    lastMain,
    running: () => translate.getTranslateState().running,
    lastAudio: () => fb.audio.at(-1),
  }
}

type Env = ReturnType<typeof setup>

/** SCROLL down on the glasses Start until 翻訳 is shown; returns the main texts seen on the way. */
async function scrollToTranslate(env: Env): Promise<string[]> {
  const seen: string[] = []
  for (let i = 0; i < 20 && !env.lastMain().includes('外国語→日本語'); i++) {
    env.fb.gesture(OsEventTypeList.SCROLL_BOTTOM_EVENT)
    await settle(5)
    seen.push(env.lastMain())
  }
  return seen
}

async function startFromGlasses(env: Env) {
  await settle()
  await scrollToTranslate(env)
  env.fb.gesture(OsEventTypeList.CLICK_EVENT)
  await settle()
}

describe('full build: glasses Start and translation (T1)', () => {
  it('self-check waits for main when translation created the native page and a main retry was dropped', async () => {
    vi.useFakeTimers()
    try {
      const env = setup()
      vi.spyOn(env.fb.bridge, 'createStartUpPageContainer')
        .mockResolvedValueOnce(StartUpPageCreateResult.invalid)
        .mockResolvedValueOnce(StartUpPageCreateResult.invalid)
      await vi.advanceTimersByTimeAsync(20)
      await env.translate.start()
      await vi.advanceTimersByTimeAsync(1100)
      expect(env.fb.pages).toEqual(['create'])
      let release = () => {}
      const held = new Promise<boolean>((resolve) => {
        release = () => resolve(true)
      })
      const redraw = vi.spyOn(env.fb.bridge, 'rebuildPageContainer').mockReturnValueOnce(held)
      await env.translate.stop()
      await vi.advanceTimersByTimeAsync(5)
      expect(redraw).toHaveBeenCalledOnce()
      const count = env.fb.audio.length
      const check = env.main.runSelfCheck()
      await vi.advanceTimersByTimeAsync(100)
      expect.soft(env.main.getState().selfCheck?.stages[1]?.state).toBe('running')
      expect.soft(env.fb.audio).toHaveLength(count)
      release()
      await vi.advanceTimersByTimeAsync(4000)
      await check
      expect(env.main.getState().selfCheck?.stages[1]?.state).toBe('ok')
      expect(env.fb.audio.slice(count).some((a) => a.open)).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('self-check sees a successful page retry after the renderer clears the failure', async () => {
    vi.useFakeTimers()
    try {
      const env = setup()
      vi.spyOn(env.fb.bridge, 'createStartUpPageContainer')
        .mockResolvedValueOnce(StartUpPageCreateResult.invalid)
        .mockResolvedValueOnce(StartUpPageCreateResult.invalid)
      await vi.advanceTimersByTimeAsync(20)
      const check = env.main.runSelfCheck()
      await vi.advanceTimersByTimeAsync(4500)
      await check
      expect(env.fb.pages).toContain('create')
      expect(env.main.getState().selfCheck?.stages[1]?.state).toBe('ok')
      expect(env.fb.audio.some((call) => call.open)).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('restarting translation shows its running page first after ownership returns', async () => {
    const env = setup()
    await settle()
    await env.translate.start()
    await settle()
    await env.translate.stop()
    await settle()
    const rebuild = vi.spyOn(env.fb.bridge, 'rebuildPageContainer')
    await env.translate.start()
    await settle()
    const first = rebuild.mock.calls[0]?.[0].textObject
    expect(first?.map((t) => t.containerID)).toContain(CONTAINER_ID.trHistory)
    expect(first?.map((t) => t.content).join('')).not.toContain(LENS_TEXT.translateStartHint)
    expect(env.running()).toBe(true)
  })

  it('a dropped translation page cannot unlock capture while native creation is retrying', async () => {
    vi.useFakeTimers()
    try {
      const env = setup({ settings: configured({ mic: 'glasses', lensHintSeen: true }) })
      const create = vi
        .spyOn(env.fb.bridge, 'createStartUpPageContainer')
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce(StartUpPageCreateResult.invalid)
        .mockResolvedValueOnce(StartUpPageCreateResult.invalid)
        .mockResolvedValueOnce(StartUpPageCreateResult.invalid)
      await vi.advanceTimersByTimeAsync(10)
      expect(create).toHaveBeenCalledTimes(2)
      const start = env.translate.start('phone')
      await vi.advanceTimersByTimeAsync(999)
      expect(create).toHaveBeenCalledTimes(4)
      expect(env.trStts).toHaveLength(0)
      expect(env.fb.audio).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      await start
      expect(env.trStts).toHaveLength(1)
      expect(env.fb.audio).toEqual([{ open: true, source: 'glasses' }])
      await env.translate.stop()
      await vi.advanceTimersByTimeAsync(10)
      expect(create).toHaveBeenCalledTimes(5)
      expect(env.fb.pages).toEqual(['create', 'rebuild'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('puts 字幕のみ directly before translation even with a custom 字幕 group, in both directions', async () => {
    const env = setup({
      modes: [
        ...BUILTIN_MODES,
        { ...newCustomMode('study', 4), name: '予習', category: '字幕' },
        { ...newCustomMode('work', 5), name: '報告', category: '仕事' },
      ],
    })
    await settle()
    const seen = await scrollToTranslate(env)
    expect(seen.slice(-4).map((s) => s.split('\n')[0])).toEqual(['字幕／予習', '仕事／報告', '字幕のみ', '翻訳'])
    env.fb.gesture(OsEventTypeList.SCROLL_TOP_EVENT)
    await settle()
    expect(env.lastMain()).toContain('字幕のみ')
    env.fb.gesture(OsEventTypeList.CLICK_EVENT)
    await settle()
    expect(env.main.getState().live?.mode.id).toBe(CAPTIONS_ONLY.id)
    expect(env.running()).toBe(false)
  })

  it('does not queue a translation start on a tap before the new Start label arrives', async () => {
    const env = setup()
    await settle()
    env.fb.gesture(OsEventTypeList.SCROLL_TOP_EVENT) // from the first mode to 翻訳
    env.fb.gesture(OsEventTypeList.CLICK_EVENT)
    await settle()
    expect(env.lastMain()).toContain('外国語→日本語')
    expect(env.running()).toBe(false)
    expect(env.fb.audio).toEqual([])
    env.fb.gesture(OsEventTypeList.CLICK_EVENT)
    await settle()
    expect(env.running()).toBe(true)
    expect(env.lastAudio()).toEqual({ open: true, source: 'glasses' })
  })

  it('SCROLL reaches 翻訳 after 字幕のみ; CLICK starts translation on the glasses mic; DOUBLE_CLICK returns to Start with 翻訳 selected', async () => {
    const env = setup()
    await settle()
    const seen = await scrollToTranslate(env)
    const list = startOrder(BUILTIN_MODES)
    expect(list.at(-1)?.id).toBe(CAPTIONS_ONLY.id)
    expect(seen.at(-2)).toContain(CAPTIONS_ONLY.name)
    expect(env.lastMain()).toContain('翻訳\n外国語→日本語　日本語→英語')
    env.fb.gesture(OsEventTypeList.CLICK_EVENT)
    await settle()
    expect(env.running()).toBe(true)
    expect(env.main.getState().live).toBeNull()
    expect(env.lastAudio()).toEqual({ open: true, source: 'glasses' })
    expect(env.fb.pages.filter((p) => p === 'create')).toHaveLength(1)
    // §16.2 running layout on the lens: source and streamed translation.
    env.trStts.at(-1)?.final('Hello everyone.', 'en')
    await settle()
    expect(env.fb.lensText()).toContain('Hello everyone.')
    expect(env.fb.lensText()).toContain('訳')
    const pagesBefore = env.fb.pages.length
    env.fb.gesture(OsEventTypeList.DOUBLE_CLICK_EVENT)
    await settle()
    expect(env.running()).toBe(false)
    expect(env.lastAudio()?.open).toBe(false)
    // Main redrew its whole page: a rebuild after the stop, Start with 翻訳 still selected.
    expect(env.fb.pages.slice(pagesBefore)).toContain('rebuild')
    expect(env.lastMain()).toContain('外国語→日本語')
    expect(env.settings().activeModeId).toBe('conversation')
  })

  it('the 翻訳 Start text fits the start layout', () => {
    const w = roleInnerWidth(startLayout(), 'main')
    expect(fits('外国語→日本語　日本語→英語', w)).toBe(true)
    for (const t of Object.values(REFUSAL))
      expect(fits(glassesRefusal(t), roleInnerWidth(startLayout(), 'status'))).toBe(true)
  })
})

describe('full build: exclusive use (T2)', () => {
  it('a pending mic choice blocks all new starts and resume without blocking pause or End', async () => {
    let saving = true
    const env = setup({ savingMic: () => saving })
    const opts = { modeId: 'conversation', mic: 'phone' as const }
    await settle()
    await expect(env.main.startSession(opts)).rejects.toThrow(REFUSAL.micSaving)
    await expect(env.translate.start('glasses')).rejects.toThrow(REFUSAL.micSaving)
    await expect(env.main.runSelfCheck()).rejects.toThrow(REFUSAL.micSaving)
    env.fb.gesture(OsEventTypeList.CLICK_EVENT)
    await settle()
    expect(env.fb.audio).toEqual([])
    expect(env.fb.texts.some((t) => t.content.includes('マイク設定を保存中'))).toBe(true)
    saving = false
    await env.main.startSession(opts)
    expect(env.main.getState().live?.statusLine).not.toContain('マイク設定を保存中')
    saving = true
    await env.main.pause()
    await expect(env.main.resume()).rejects.toThrow(REFUSAL.micSaving)
    expect(env.fb.audio.map((a) => a.open)).toEqual([true, false])
    await env.main.end()
    expect(env.main.getState().live).toBeNull()
  })

  it.each(['translation', 'session'])('refused phone Start never changes the mic of an active %s', async (owner) => {
    const env = setup()
    if (owner === 'translation') await env.translate.start()
    else await env.main.startSession({ modeId: 'conversation', mic: 'glasses' }, 'glasses')
    const saveSelection = vi.fn(async () => env.update((s) => ({ ...s, mic: 'glasses' })))
    await expect(env.main.startSession({ modeId: 'conversation', mic: 'glasses', saveSelection })).rejects.toThrow()
    await settle()
    expect(saveSelection).not.toHaveBeenCalled()
    expect(env.fb.audio.map((a) => a.source)).toEqual([owner === 'translation' ? 'phone' : 'glasses'])
  })

  it('refuses a translation restart requested during a mic save even if shutdown outlasts it', async () => {
    let saving = false
    const env = setup({ savingMic: () => saving })
    await env.translate.start()
    let release = () => {}
    const close = new Promise<boolean>((resolve) => {
      release = () => resolve(true)
    })
    vi.spyOn(env.fb.bridge, 'audioControl').mockReturnValueOnce(close)
    const stop = env.translate.stop()
    await settle(5)
    saving = true
    const next = env.translate.start('glasses').catch((e: Error) => e.message)
    saving = false
    release()
    await stop
    expect(await next).toBe(REFUSAL.micSaving)
    expect(env.trStts).toHaveLength(1)
  })

  it.each(['session', 'translation'])('rechecks a mic save begun while STT starts for %s', async (kind) => {
    let saving = false
    const env = setup({ savingMic: () => saving })
    const stt = kind === 'session' ? FakeStt.prototype : FakeTrStt.prototype
    const start = vi.spyOn(stt, 'start').mockImplementationOnce(async () => {
      saving = true
    })
    try {
      const opening =
        kind === 'session' ? env.main.startSession({ modeId: 'conversation', mic: 'phone' }) : env.translate.start()
      await expect(opening).rejects.toThrow(REFUSAL.micSaving)
      expect(env.fb.audio).toEqual([])
      expect(env.main.getState().live).toBeNull()
      expect(env.running()).toBe(false)
    } finally {
      start.mockRestore()
    }
  })

  it('rechecks for a mic save begun while translation is waiting for native creation', async () => {
    let saving = false
    const env = setup({ savingMic: () => saving })
    const start = env.translate.start()
    saving = true
    await expect(start).rejects.toThrow(REFUSAL.micSaving)
    expect(env.fb.audio).toEqual([])
    expect(env.trStts).toHaveLength(0)
  })

  it('データ削除 hold: refused while live or translating; while held every start is refused (§11)', async () => {
    const env = setup()
    await settle()
    const release = env.main.holdStarts()
    expect(release).not.toBeNull()
    await expect(env.main.startSession({ modeId: 'conversation', mic: 'phone' })).rejects.toThrow(REFUSAL.deleting)
    await expect(env.main.runSelfCheck()).rejects.toThrow(REFUSAL.deleting)
    await expect(env.translate.start('phone')).rejects.toThrow(REFUSAL.deleting)
    expect(env.main.getState().live).toBeNull()
    expect(env.running()).toBe(false)
    release?.()
    await env.main.startSession({ modeId: 'conversation', mic: 'phone' })
    await settle()
    expect(env.main.holdStarts()).toBeNull()
  })

  it('データ削除 hold is refused while translating', async () => {
    const env = setup()
    await startFromGlasses(env)
    expect(env.running()).toBe(true)
    expect(env.main.holdStarts()).toBeNull()
  })

  it('session live → translation start refused with the §17.3 text', async () => {
    const env = setup()
    await settle()
    await env.main.startSession({ modeId: 'conversation', mic: 'phone' })
    await settle()
    await expect(env.translate.start('phone')).rejects.toThrow(REFUSAL.session)
    expect(env.running()).toBe(false)
  })

  it('translating → phone session start and 動作チェック refused; glasses CLICK starts no session', async () => {
    const env = setup()
    await startFromGlasses(env)
    expect(env.running()).toBe(true)
    await expect(env.main.startSession({ modeId: 'conversation', mic: 'phone' })).rejects.toThrow(REFUSAL.translating)
    await expect(env.main.runSelfCheck()).rejects.toThrow(REFUSAL.translating)
    env.fb.gesture(OsEventTypeList.CLICK_EVENT)
    await settle()
    expect(env.main.getState().live).toBeNull()
    expect(env.running()).toBe(true)
  })

  it('glasses 翻訳 during 動作チェック: refused, Start stays with the reason on the status line', async () => {
    const env = setup()
    await settle()
    const check = env.main.runSelfCheck().catch(() => {})
    await settle()
    await scrollToTranslate(env)
    env.fb.gesture(OsEventTypeList.CLICK_EVENT)
    await settle()
    expect(env.running()).toBe(false)
    expect(env.fb.lensText()).toContain(glassesRefusal(REFUSAL.selfCheck))
    env.main.cancelSelfCheck()
    await check
  })

  it('glasses session start while translation is still stopping: refused with the reason on Start', async () => {
    const env = setup()
    await startFromGlasses(env)
    env.fb.setFailClose(true) // mic close retries keep the stop busy for ~2 s
    env.fb.gesture(OsEventTypeList.DOUBLE_CLICK_EVENT)
    await settle()
    expect(env.running()).toBe(false)
    expect(env.translate.active).toBe(true)
    env.fb.gesture(OsEventTypeList.SCROLL_BOTTOM_EVENT) // wraps to the first mode
    await settle(5)
    env.fb.gesture(OsEventTypeList.CLICK_EVENT)
    await settle()
    expect(env.main.getState().live).toBeNull()
    expect(env.fb.lensText()).toContain(glassesRefusal(REFUSAL.translating))
    env.fb.setFailClose(false)
    await new Promise((r) => setTimeout(r, 2500))
  })

  it.each(['exit', 'continue'])(
    'a translation restart pending on the main Start screen respects %s',
    async (choice) => {
      const env = setup()
      await startFromGlasses(env)
      expect(env.running()).toBe(true)
      let release = () => {}
      const close = new Promise<boolean>((resolve) => {
        release = () => resolve(true)
      })
      const control = vi.spyOn(env.fb.bridge, 'audioControl').mockReturnValueOnce(close)
      env.fb.gesture(OsEventTypeList.DOUBLE_CLICK_EVENT)
      try {
        await settle()
        expect(env.host.sync()).toBe('main')
        expect(env.lastMain()).toContain('外国語→日本語')
        env.fb.gesture(OsEventTypeList.CLICK_EVENT)
        await settle()
        expect(env.trStts).toHaveLength(1)
        if (choice === 'exit') {
          env.fb.gesture(OsEventTypeList.DOUBLE_CLICK_EVENT)
          await settle()
          expect(env.fb.shutdowns()).toBe(1)
        }
      } finally {
        release()
        await settle()
      }
      const exit = choice === 'exit'
      expect(env.running()).toBe(!exit)
      expect(env.trStts).toHaveLength(exit ? 1 : 2)
      expect(control.mock.calls.map(([open]) => open)).toEqual(exit ? [false] : [false, true])
      if (exit) {
        const current = () => env.fb.texts.filter((t) => t.id === CONTAINER_ID.main).at(-1)?.content
        expect(current()).toContain('タップで表示')
        const clock = vi.spyOn(performance, 'now').mockReturnValue(100)
        try {
          env.fb.gesture(OsEventTypeList.CLICK_EVENT)
          await settle()
          expect(env.running()).toBe(false)
          expect(env.trStts).toHaveLength(1)
          expect(current()).toContain('外国語→日本語')
          clock.mockReturnValue(800)
          env.fb.gesture(OsEventTypeList.CLICK_EVENT)
          await settle()
          expect(env.running()).toBe(true)
          expect(env.trStts).toHaveLength(2)
        } finally {
          clock.mockRestore()
        }
      }
    },
  )

  it('a stop whose mic close fails: translation stays active and on the lens with 再試行; CLICK retries the close only', async () => {
    const env = setup()
    await startFromGlasses(env)
    env.fb.setFailClose(true)
    env.fb.gesture(OsEventTypeList.DOUBLE_CLICK_EVENT)
    await new Promise((r) => setTimeout(r, 2500))
    await settle()
    expect(env.running()).toBe(false)
    expect(env.translate.getTranslateState()).toMatchObject({
      busy: false,
      closeError: true,
      statusLine: STATUS_TEXT.micCloseError,
    })
    expect(env.translate.active).toBe(true)
    expect(env.host.sync()).toBe('translate')
    expect(env.fb.lensText()).toContain(LENS_TEXT.translateCloseError)
    expect(env.fb.lensText()).toContain(STATUS_TEXT.micCloseError)
    await expect(env.main.startSession({ modeId: 'conversation', mic: 'phone' })).rejects.toThrow(REFUSAL.translating)
    const opens = env.fb.audio.filter((a) => a.open).length
    env.fb.setFailClose(false)
    const pagesBefore = env.fb.pages.length
    env.fb.gesture(OsEventTypeList.CLICK_EVENT)
    await settle()
    expect(env.fb.audio.filter((a) => a.open)).toHaveLength(opens)
    expect(env.lastAudio()?.open).toBe(false)
    expect(env.translate.getTranslateState().closeError).toBe(false)
    expect(env.translate.active).toBe(false)
    expect(env.running()).toBe(false)
    // Main owns the lens again and redrew its Start.
    expect(env.host.sync()).toBe('main')
    expect(env.fb.pages.slice(pagesBefore)).toContain('rebuild')
    expect(env.lastMain()).toContain('外国語→日本語')
  })

  it("End whose mic close fails: main's unconfirmed close refuses translation; glasses CLICK on 翻訳 retries the close only", async () => {
    const env = setup()
    await settle()
    await env.main.startSession({ modeId: 'conversation', mic: 'phone' })
    await settle()
    env.fb.setFailClose(true)
    await env.main.end()
    await settle()
    expect(env.main.getState().live).toBeNull()
    expect(env.main.getState().micCloseError).toBe(true)
    expect(env.fb.lensText()).toContain(STATUS_TEXT.micCloseRetry)
    expect(env.main.holdStarts()).toBeNull()
    const opens = env.fb.audio.filter((a) => a.open).length
    await expect(env.translate.start('phone')).rejects.toThrow(REFUSAL.micClose)
    expect(env.running()).toBe(false)
    expect(env.fb.audio.filter((a) => a.open)).toHaveLength(opens)
    // Glasses: CLICK on 翻訳 retries the close only (no translation, no open).
    env.fb.setFailClose(false)
    await scrollToTranslate(env)
    env.fb.gesture(OsEventTypeList.CLICK_EVENT)
    await settle()
    expect(env.running()).toBe(false)
    expect(env.fb.audio.filter((a) => a.open)).toHaveLength(opens)
    expect(env.lastAudio()?.open).toBe(false)
    expect(env.main.getState().micCloseError).toBe(false)
    expect(env.main.translationRefusal()).toBeNull()
    await env.translate.start('phone')
    expect(env.running()).toBe(true)
  })

  it('動作チェック whose probe mic close fails: translation refused until the phone 再試行 (close only) succeeds', async () => {
    const env = setup()
    await settle()
    const check = env.main.runSelfCheck().catch(() => {})
    await settle()
    env.fb.setFailClose(true)
    env.main.cancelSelfCheck()
    await check
    await settle()
    expect(env.main.getState().micCloseError).toBe(true)
    await expect(env.translate.start('phone')).rejects.toThrow(REFUSAL.micClose)
    const opens = env.fb.audio.filter((a) => a.open).length
    // Glasses CLICK on a mode while the close is still failing: close retried, no session starts.
    env.fb.gesture(OsEventTypeList.CLICK_EVENT)
    await new Promise((r) => setTimeout(r, 2500))
    await settle()
    expect(env.main.getState().live).toBeNull()
    expect(env.fb.audio.filter((a) => a.open)).toHaveLength(opens)
    expect(env.main.getState().micCloseError).toBe(true)
    env.fb.setFailClose(false)
    await env.main.retryMic()
    expect(env.fb.audio.filter((a) => a.open)).toHaveLength(opens)
    expect(env.main.getState().micCloseError).toBe(false)
    expect(env.fb.lensText()).toContain(STATUS_TEXT.micCloseRetry)
    await env.translate.start('phone')
    expect(env.running()).toBe(true)
  })

  it('active STT record deleted while translating: the lens goes back to main Start with 設定が未完了 until settings are fixed', async () => {
    const env = setup()
    await startFromGlasses(env)
    expect(env.running()).toBe(true)
    const before = env.settings()
    const from = env.fb.texts.length
    env.update((s) => deleteRecord(s, 'stt', s.activeSttId ?? ''))
    await settle()
    expect(env.running()).toBe(false)
    expect(env.host.sync()).toBe('main')
    expect(env.translate.getTranslateState().statusLine).toBe(STATUS_TEXT.settingsMissing)
    // What the glasses show now (main's page): Start with the reason on its status line.
    const shown = env.fb.texts.slice(from).map((t) => t.content)
    expect(shown.some((c) => c.includes('外国語→日本語'))).toBe(true)
    expect(shown.join('\n')).toContain(STATUS_TEXT.settingsMissing)
    // Settings fixed → the reason leaves main's Start.
    const statusId = env.fb.texts.slice(from).find((t) => t.content === STATUS_TEXT.settingsMissing)?.id
    env.update(() => before)
    await settle()
    expect(env.fb.texts.filter((t) => t.id === statusId).at(-1)?.content).not.toBe(STATUS_TEXT.settingsMissing)
    expect(env.main.translationRefusal()).toBeNull()
  })

  it('a failed redraw on return from translation preserves the reason capture stopped on Start', async () => {
    const env = setup()
    await startFromGlasses(env)
    expect(env.running()).toBe(true)
    const before = env.settings()
    vi.useFakeTimers()
    try {
      const rebuild = vi
        .spyOn(env.fb.bridge, 'rebuildPageContainer')
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(false)
      env.update((s) => deleteRecord(s, 'stt', s.activeSttId ?? ''))
      await vi.advanceTimersByTimeAsync(1100)
      expect(rebuild).toHaveBeenCalledTimes(3)
      expect(env.host.sync()).toBe('main')
      const shown = () => env.fb.texts.filter((t) => t.id === CONTAINER_ID.status).at(-1)?.content
      expect(shown()).toContain(STATUS_TEXT.settingsMissing)
      expect(env.translate.getTranslateState().statusLine).toBe(STATUS_TEXT.settingsMissing)
      env.update(() => before)
      await vi.advanceTimersByTimeAsync(100)
      expect(shown()).toBe('')
      expect(env.running()).toBe(false)
      expect(env.lastAudio()).toMatchObject({ open: false })
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['repair', 'captions'])(
    'refreshes the page after draining the other view’s last write (%s)',
    async (action) => {
      const env = setup()
      await startFromGlasses(env)
      const before = env.settings()
      let release!: () => void
      const gate = new Promise<boolean>((resolve) => {
        release = () => resolve(true)
      })
      const send = env.fb.bridge.textContainerUpgrade.bind(env.fb.bridge)
      const writes = vi
        .spyOn(env.fb.bridge, 'textContainerUpgrade')
        .mockImplementation((p) => (p.containerID === CONTAINER_ID.trPartial ? gate : send(p)))
      env.trStts.at(-1)?.emit({ type: 'partial', speaker: 'other', text: 'test', startMs: 1, endMs: 2 })
      await vi.waitFor(() =>
        expect(writes.mock.calls.some(([p]) => p.containerID === CONTAINER_ID.trPartial)).toBe(true),
      )
      const rebuild = vi.spyOn(env.fb.bridge, 'rebuildPageContainer')
      try {
        env.update((s) => deleteRecord(s, 'stt', s.activeSttId ?? ''))
        await settle()
        expect(env.host.sync()).toBe('main')
        env.update(() => before)
        if (action === 'captions') await env.main.startSession({ modeId: CAPTIONS_ONLY.id, mic: 'phone' })
        await settle()
        expect(rebuild).not.toHaveBeenCalled()
      } finally {
        release()
      }
      await vi.waitFor(() => expect(rebuild).toHaveBeenCalled())
      const first = rebuild.mock.calls[0]?.[0].textObject
      expect(first?.map((t) => t.containerID)).toContain(
        action === 'captions' ? CONTAINER_ID.captions : CONTAINER_ID.main,
      )
      expect(first?.map((t) => t.content).join('')).not.toContain(STATUS_TEXT.settingsMissing)
    },
  )

  it('restoring only STT does not clear the translation setup error on Start', async () => {
    const env = setup()
    await startFromGlasses(env)
    const before = env.settings()
    env.update((s) => deleteRecord(s, 'stt', s.activeSttId ?? ''))
    await settle()
    env.update(() => ({ ...before, activeLlmId: null }))
    await settle()
    const shown = () => env.fb.texts.filter((t) => t.id === CONTAINER_ID.status).at(-1)?.content
    expect(env.translate.getTranslateState().statusLine).toBe(STATUS_TEXT.settingsMissing)
    expect(shown()).toContain(STATUS_TEXT.settingsMissing)
    env.update(() => before)
    await settle()
    expect(shown()).toBe('')
    expect(env.running()).toBe(false)
  })

  it('retires the old translation display warning only once the native Start page replaces it', async () => {
    const env = setup()
    await startFromGlasses(env)
    const before = env.settings()
    const send = env.fb.bridge.textContainerUpgrade.bind(env.fb.bridge)
    vi.spyOn(env.fb.bridge, 'textContainerUpgrade').mockImplementation(async (p) =>
      p.containerID === CONTAINER_ID.trPartial ? false : send(p),
    )
    env.trStts.at(-1)?.emit({ type: 'partial', speaker: 'other', text: 'test', startMs: 1, endMs: 2 })
    await vi.waitFor(() => expect(env.translate.getTranslateState().statusLine).toBe(STATUS_TEXT.lensWriteFailed))
    let release!: () => void
    const promise = new Promise<boolean>((resolve) => {
      release = () => resolve(true)
    })
    const rebuild = vi
      .spyOn(env.fb.bridge, 'rebuildPageContainer')
      .mockResolvedValueOnce(false)
      .mockReturnValueOnce(promise)
    env.update((s) => deleteRecord(s, 'stt', s.activeSttId ?? ''))
    await vi.waitFor(() => expect(rebuild).toHaveBeenCalledTimes(2))
    expect(env.host.sync()).toBe('main')
    env.update(() => before)
    await settle()
    expect(env.translate.getTranslateState().statusLine).toBe(STATUS_TEXT.lensWriteFailed)
    release()
    await settle()
    expect(env.translate.getTranslateState().statusLine).toBe('')
    expect(env.running()).toBe(false)
    expect(env.lastAudio()).toMatchObject({ open: false })
  })

  it('glasses 翻訳 with incomplete settings: Start stays with 設定が未完了 on the status line', async () => {
    const env = setup({ settings: { ...configured({ lensHintSeen: true }), activeLlmId: '' } })
    await startFromGlasses(env)
    expect(env.running()).toBe(false)
    expect(env.fb.lensText()).toContain(STATUS_TEXT.settingsMissing)
  })

  it('a restore offer found while translating is not shown (no session beside translation)', async () => {
    const a = setup()
    await settle()
    await a.main.startSession({ modeId: 'conversation', mic: 'phone' })
    await settle()
    a.mainStts.at(-1)?.final('こんにちは')
    await new Promise((r) => setTimeout(r, 2100))
    await settle()
    await a.dispose() // process loss: the row stays unfinished
    const b = setup({ db: a.db })
    const started = b.translate.start('phone')
    await b.main.init()
    await started
    expect(b.running()).toBe(true)
    expect(b.main.getState().live).toBeNull()
  })

  it('translation started while init reads the restore detail: no offer installed, the row stays unfinished', async () => {
    const a = setup()
    await settle()
    await a.main.startSession({ modeId: 'conversation', mic: 'phone' })
    await settle()
    a.mainStts.at(-1)?.final('こんにちは')
    await new Promise((r) => setTimeout(r, 2100))
    await settle()
    await a.dispose()
    const b = setup({ db: a.db })
    await settle()
    // The glasses CLICK lands after init's translation check, while sessionDetail is reading.
    const table = b.db.sessions
    const get = table.get.bind(table)
    let started: Promise<void> | null = null
    ;(table as { get: unknown }).get = (...args: Parameters<typeof get>) => {
      started ??= b.translate.start('phone')
      return get(...args)
    }
    await b.main.init()
    await started
    expect(b.running()).toBe(true)
    expect(b.main.getState().live).toBeNull()
    expect(b.main.translationRefusal()).toBeNull()
    const rows = await b.db.sessions.toArray()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.endedAt).toBeNull()
  })
})

describe('full build: routing (T3) and exits (T5)', () => {
  it('while translating gestures reach only translation; after stop main receives them again', async () => {
    const env = setup()
    await startFromGlasses(env)
    // A scroll during translation must not move main's Start selection.
    env.fb.gesture(OsEventTypeList.SCROLL_BOTTOM_EVENT)
    await settle(5)
    env.fb.audioFrame()
    await settle(5)
    expect(env.trStts.at(-1)?.pushed.length).toBeGreaterThan(0)
    env.fb.gesture(OsEventTypeList.DOUBLE_CLICK_EVENT)
    await settle()
    expect(env.lastMain()).toContain('外国語→日本語')
    env.fb.gesture(OsEventTypeList.SCROLL_BOTTOM_EVENT) // wraps to the first mode
    await settle(5)
    expect(env.lastMain()).toContain((startOrder(BUILTIN_MODES)[0] as Mode).name)
  })

  it('SYSTEM_EXIT while translating stops translation and closes the mic', async () => {
    const env = setup()
    await startFromGlasses(env)
    env.fb.sys(OsEventTypeList.SYSTEM_EXIT_EVENT)
    await settle()
    expect(env.running()).toBe(false)
    expect(env.lastAudio()?.open).toBe(false)
    expect(env.main.getState().live).toBeNull()
  })

  it('foreground enter reaches both controllers (translation reopens a dead mic)', async () => {
    const env = setup()
    await startFromGlasses(env)
    const opens = env.fb.audio.filter((a) => a.open).length
    env.fb.sys(OsEventTypeList.FOREGROUND_ENTER_EVENT)
    await new Promise((r) => setTimeout(r, 120))
    await settle()
    expect(env.fb.audio.filter((a) => a.open).length).toBeGreaterThan(opens)
  })
})

describe('BridgeHost (T3, T4)', () => {
  function sdk() {
    const calls: string[] = []
    const handlers = new Set<(e: EvenHubEvent) => void>()
    const b = {
      async createStartUpPageContainer() {
        calls.push('create')
        return StartUpPageCreateResult.success
      },
      async rebuildPageContainer() {
        calls.push('rebuild')
        return true
      },
      async textContainerUpgrade() {
        calls.push('text')
        return true
      },
      async updateImageRawData() {
        calls.push('image')
        return 0
      },
      async audioControl(open: boolean) {
        calls.push(open ? 'mic-on' : 'mic-off')
        return true
      },
      onEvenHubEvent(cb: (e: EvenHubEvent) => void) {
        handlers.add(cb)
        return () => handlers.delete(cb)
      },
      async shutDownPageContainer() {
        calls.push('exit')
        return true
      },
    }
    const emit = (e: object) => {
      for (const h of [...handlers]) h(e as EvenHubEvent)
    }
    return { b, calls, emit }
  }
  const payload = () => createPayload(startLayout(), { main: 'x', status: '' })

  it('remembers a native create across an ownership change without confirming the displaced view', async () => {
    const s = sdk()
    let owner: Owner = 'main'
    const host = new BridgeHost(s.b as never, () => owner)
    const main = host.view('main')
    const tr = host.view('translate')
    let release = () => {}
    const gate = new Promise<StartUpPageCreateResult>((resolve) => {
      release = () => resolve(StartUpPageCreateResult.success)
    })
    const create = vi.spyOn(s.b, 'createStartUpPageContainer').mockReturnValueOnce(gate)
    const old = main.createStartUpPageContainer(payload())
    await tick()
    expect(create).toHaveBeenCalledOnce()
    owner = 'translate'
    const next = tr.createStartUpPageContainer(payload())
    release()
    expect(await old).toBe('dropped')
    expect(await next).toBe(StartUpPageCreateResult.success)
    expect(s.calls).toEqual(['rebuild'])
  })

  it.each([true, false])(
    'the old page retires on native success even after a quick return (success=%s)',
    async (ok) => {
      const s = sdk()
      let owner: Owner = 'main'
      const host = new BridgeHost(s.b as never, () => owner)
      const main = host.view('main')
      await main.createStartUpPageContainer(payload())
      const log: string[] = []
      main.onLensChange((change) => log.push(change))
      let release!: () => void
      const pending = new Promise<boolean>((resolve) => {
        release = () => resolve(ok)
      })
      const redraw = vi.spyOn(s.b, 'rebuildPageContainer').mockReturnValueOnce(pending)
      owner = 'translate'
      const next = host.view('translate').rebuildPageContainer(new RebuildPageContainer({}))
      await tick()
      expect(redraw).toHaveBeenCalledOnce()
      owner = 'main'
      host.sync()
      expect(log).toEqual(['released', 'owned'])
      const back = main.rebuildPageContainer(new RebuildPageContainer({}))
      release()
      expect(await next).toBe('dropped')
      expect(await back).toBe(true)
      expect(log).toEqual(ok ? ['released', 'owned', 'replaced'] : ['released', 'owned'])
    },
  )

  it.each(['waiting', 'away'])(
    'never sends a stale page requested while %s even if ownership returns',
    async (when) => {
      const s = sdk()
      let owner: Owner = 'main'
      const host = new BridgeHost(s.b as never, () => owner)
      const main = host.view('main')
      const tr = host.view('translate')
      await main.createStartUpPageContainer(payload())
      let release!: () => void
      const gate = new Promise<boolean>((resolve) => {
        release = () => resolve(true)
      })
      const calls = vi.spyOn(s.b, 'rebuildPageContainer').mockReturnValueOnce(gate)
      const busy = main.rebuildPageContainer(new RebuildPageContainer({}))
      await tick()
      expect(calls).toHaveBeenCalledOnce()
      const stale = (when === 'away' ? tr : main).rebuildPageContainer(new RebuildPageContainer({}))
      owner = 'translate'
      host.sync()
      if (when === 'waiting') {
        owner = 'main'
        host.sync()
      }
      const current = host.view(owner).rebuildPageContainer(new RebuildPageContainer({}))
      release()
      expect.soft(await busy).toBe('dropped')
      expect.soft(await stale).toBe('dropped')
      expect(await current).toBe(true)
      expect(calls).toHaveBeenCalledTimes(2)
    },
  )

  it('a second create becomes a rebuild; non-owner pages report a drop without blocking upgrades', async () => {
    const s = sdk()
    let owner: Owner = 'main'
    const host = new BridgeHost(s.b as never, () => owner)
    const main = host.view('main')
    const tr = host.view('translate')
    expect(await main.createStartUpPageContainer(payload())).toBe(StartUpPageCreateResult.success)
    expect(await tr.createStartUpPageContainer(payload())).toBe('dropped')
    expect(await tr.textContainerUpgrade(new TextContainerUpgrade({ containerID: 1, content: 'x' }))).toBe(true)
    expect(await tr.rebuildPageContainer(new RebuildPageContainer({}))).toBe('dropped')
    expect(s.calls).toEqual(['create'])
    owner = 'translate'
    expect(await tr.createStartUpPageContainer(payload())).toBe(StartUpPageCreateResult.success)
    await tr.updateImageRawData(new ImageRawDataUpdate({ containerID: 2 }))
    await main.textContainerUpgrade(new TextContainerUpgrade({ containerID: 1, content: 'y' }))
    expect(await main.shutDownPageContainer(1)).toBe(false)
    await main.audioControl(true)
    expect(s.calls).toEqual(['create', 'rebuild', 'image', 'mic-on'])
  })

  it("owner change: the new owner's rebuild waits for the old owner's lens write still in flight", async () => {
    const s = sdk()
    let release!: () => void
    s.b.textContainerUpgrade = () => {
      s.calls.push('text-sent')
      return new Promise<boolean>((r) => {
        release = () => {
          s.calls.push('text-done')
          r(true)
        }
      })
    }
    let owner: Owner = 'main'
    const host = new BridgeHost(s.b as never, () => owner)
    const main = host.view('main')
    const tr = host.view('translate')
    await main.createStartUpPageContainer(payload())
    const stale = main.textContainerUpgrade(new TextContainerUpgrade({ containerID: 3, content: 'old' }))
    await tick()
    owner = 'translate'
    host.sync()
    const rebuilt = tr.rebuildPageContainer(new RebuildPageContainer({}))
    await settle(5)
    expect(s.calls).toEqual(['create', 'text-sent'])
    release()
    await stale
    expect(await rebuilt).toBe(true)
    expect(s.calls).toEqual(['create', 'text-sent', 'text-done', 'rebuild'])
  })

  it('owner change tells the new owner (redraw); input and audio only to the owner, system events to both', () => {
    const s = sdk()
    let owner: Owner = 'main'
    const host = new BridgeHost(s.b as never, () => owner)
    const got: Record<Owner, string[]> = { main: [], translate: [] }
    const owned: Owner[] = []
    for (const who of ['main', 'translate'] as const) {
      const v = host.view(who)
      v.onEvenHubEvent((e) => got[who].push(e.audioEvent ? 'audio' : e.sysEvent ? 'sys' : 'input'))
      v.onLensChange((change) => {
        if (change === 'owned') owned.push(who)
      })
    }
    const click = { textEvent: { containerID: 1, eventType: OsEventTypeList.CLICK_EVENT } }
    s.emit(click)
    s.emit({ audioEvent: { audioPcm: new Uint8Array(2) } })
    owner = 'translate'
    host.sync()
    expect(owned).toEqual(['translate'])
    s.emit(click)
    s.emit({ audioEvent: { audioPcm: new Uint8Array(2) } })
    s.emit({ sysEvent: { eventType: OsEventTypeList.SYSTEM_EXIT_EVENT } })
    owner = 'main'
    s.emit(click)
    expect(owned).toEqual(['translate', 'main'])
    expect(got.main).toEqual(['input', 'audio', 'sys', 'input'])
    expect(got.translate).toEqual(['input', 'audio', 'sys'])
  })
})

it('hands the idle tools to translation and restores their selection on return', async () => {
  const env = setup({
    settings: configured({ hub: { ...configured().hub, style: 'text', tools: ['translate', 'tasks'] } }),
  })
  await settle()
  const current = () => env.fb.texts.filter((t) => t.id === CONTAINER_ID.main).at(-1)?.content
  expect(current()).toContain('● 翻訳')
  env.fb.gesture(OsEventTypeList.CLICK_EVENT)
  await settle()
  expect(env.running()).toBe(true)
  expect(env.lastAudio()).toEqual({ open: true, source: 'glasses' })
  env.fb.gesture(OsEventTypeList.DOUBLE_CLICK_EVENT)
  await settle()
  expect(env.running()).toBe(false)
  expect(current()).toContain('● 翻訳')
  expect(env.lastAudio()?.open).toBe(false)
})
