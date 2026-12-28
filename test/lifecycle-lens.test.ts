import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type Settings } from '../src/config'
import type { LensCue } from '../src/glasses/cue-view'
import type { Frame } from '../src/glasses/frame'
import { actionsMenu } from '../src/glasses/screen'
import { APERTURE_FRAME_MS, LensDriver, type LensSession, SPEECH_WINDOW_MS } from '../src/lifecycle/lens'
import { BUILTIN_MODES, type Mode } from '../src/modes'

const T0 = Date.UTC(2026, 11, 14, 3, 0, 0)
const mode = BUILTIN_MODES[0] as Mode
const session: LensSession = {
  kind: 'session',
  modeName: mode.name,
  sessionContext: '',
  actions: actionsMenu(mode, ''),
}

let frames: Frame[]
let display: Settings['display']
let lens: LensDriver
const text = () => Object.values(frames.at(-1)?.text ?? {}).join('\n')
const cue = (id: string, body: string, streaming = false): LensCue =>
  ({ id, kind: 'cue', type: 'answer', label: '回答', text: body, trigger: '', streaming }) as LensCue

beforeEach(() => {
  vi.useFakeTimers({ now: T0 })
  frames = []
  display = { ...DEFAULT_SETTINGS.display }
  lens = new LensDriver({ show: (f) => frames.push(f), display: () => display, onEffect: () => {}, now: Date.now })
  lens.setModes(BUILTIN_MODES, mode.id)
})
afterEach(() => {
  lens.dispose()
  vi.useRealTimers()
})

describe('LensDriver', () => {
  it('history follows the selected cue across arrivals, including identical replies (I-010/011)', () => {
    const a = { id: 1, label: '回答', text: '同じ答え', trigger: '質問' }
    const b = { ...a, id: 2 }
    const c = { ...a, id: 3, text: '新しい答え' }
    lens.live(session)
    lens.setHistory([b, a])
    lens.input({ kind: 'scrollDown' })
    lens.input({ kind: 'scrollDown' })
    expect(text()).toContain('2/2')
    lens.setHistory([c, { ...b }, { ...a }])
    expect(lens.screen).toEqual({ kind: 'history', index: 2 })
    expect(text()).toContain('3/3')
    lens.input({ kind: 'scrollUp' })
    expect(text()).toContain('2/3')
    lens.setHistory([c, b, a])
    expect(text()).toContain('2/3')
    lens.input({ kind: 'click' })
    lens.input({ kind: 'scrollDown' })
    expect(text()).toContain('新しい答え')
    expect(text()).toContain('1/3')
  })

  it('empty history shows the first arrival and resets if the selected cue disappears', () => {
    const a = { id: 1, label: '回答', text: '最初', trigger: '' }
    const b = { ...a, id: 2, text: '次' }
    lens.live(session)
    lens.input({ kind: 'scrollDown' })
    expect(text()).toContain('まだありません')
    lens.setHistory([b, a])
    expect(text()).toContain('1/2')
    expect(text()).toContain('次')
    lens.input({ kind: 'scrollDown' })
    lens.setHistory([b])
    expect(lens.screen).toEqual({ kind: 'history', index: 0 })
    lens.setHistory([])
    expect(text()).toContain('まだありません')
    lens.setHistory([a])
    expect(text()).toContain('最初')
    lens.setHistory([b, a])
    expect(text()).toContain('最初')
    expect(text()).toContain('2/2')
  })

  it('議事録 screen (SPEC §18.5): opens on the newest item; new items keep the shown one', () => {
    lens.live(session)
    lens.setMinutes([{ kind: 'topic', text: '最初の話題', answer: '' }])
    lens.input({ kind: 'scrollUp' })
    lens.input({ kind: 'click', listIndex: session.actions.findIndex((a) => a.kind === 'minutes') })
    expect(lens.screen).toEqual({ kind: 'minutes', index: 0 })
    expect(text()).toContain('［話題］最初の話題')
    lens.setMinutes([
      { kind: 'topic', text: '最初の話題', answer: '' },
      { kind: 'qa', text: '次の質問', answer: '' },
    ])
    expect(lens.screen).toEqual({ kind: 'minutes', index: 1 })
    expect(text()).toContain('［話題］最初の話題')
    expect(text()).toContain('2/2')
    lens.input({ kind: 'scrollUp' })
    expect(text()).toContain('［質問］次の質問\n［答え］未回答')
    lens.input({ kind: 'click' })
    expect(lens.screen.kind).toBe('session')
  })

  it('議事録 screen opened empty: the first batch opens on its newest item, index in range', () => {
    lens.live(session)
    lens.input({ kind: 'scrollUp' })
    lens.input({ kind: 'click', listIndex: session.actions.findIndex((a) => a.kind === 'minutes') })
    expect(text()).toContain('まだ議事録はありません')
    lens.setMinutes([
      { kind: 'topic', text: '最初の話題', answer: '' },
      { kind: 'qa', text: '次の質問', answer: '' },
    ])
    expect(lens.screen).toEqual({ kind: 'minutes', index: 0 })
    expect(text()).toContain('［質問］次の質問')
    expect(text()).toContain('1/2')
    lens.input({ kind: 'scrollDown' })
    expect(text()).toContain('［話題］最初の話題')
  })

  it('captions show finals and the partial; 字幕を消す clears them after the quiet time', () => {
    display = { ...display, clearAfterQuietSec: 5 }
    lens.live(session)
    lens.final('こんにちは', 'other', T0, T0)
    lens.partial('元気ですか', 'other', T0)
    expect(text()).toContain('こんにちは')
    expect(text()).toContain('元気ですか')
    vi.advanceTimersByTime(5000)
    expect(text()).not.toContain('こんにちは')
  })

  it('speech aperture animates at APERTURE_FRAME_MS only while speech is recent', () => {
    lens.live(session)
    lens.final('はい', 'other', T0, T0)
    const n = frames.length
    vi.advanceTimersByTime(SPEECH_WINDOW_MS)
    const during = frames.length - n
    expect(during).toBe(SPEECH_WINDOW_MS / APERTURE_FRAME_MS)
    const m = frames.length
    vi.advanceTimersByTime(10_000)
    expect(frames.length - m).toBeLessThanOrEqual(1)
  })

  it('a phone start shows the first-session hint; resume leaves the paused screen and its end confirm', () => {
    lens.setFlags({ hintPending: true })
    lens.live(session)
    expect(lens.screen.kind).toBe('hint')
    lens.paused(session)
    expect(lens.screen.kind).toBe('paused')
    lens.input({ kind: 'doubleClick' })
    expect(lens.screen.kind).toBe('endConfirm')
    lens.paused(session) // a repeated paused() keeps the confirm
    expect(lens.screen.kind).toBe('endConfirm')
    lens.live(session)
    expect(lens.screen.kind).toBe('session')
  })

  it('pausing (or an abnormal exit) under an open end confirm makes cancel and timeout land on the paused screen', () => {
    const effects: string[] = []
    lens.dispose()
    lens = new LensDriver({
      show: (f) => frames.push(f),
      display: () => display,
      onEffect: (e) => effects.push(e.kind),
      now: Date.now,
    })
    lens.setModes(BUILTIN_MODES, mode.id)
    lens.live(session)
    lens.input({ kind: 'doubleClick' })
    lens.paused(session) // paused from the phone while confirming
    expect(lens.screen.kind).toBe('endConfirm')
    lens.input({ kind: 'click' }) // cancel
    expect(lens.screen).toEqual({ kind: 'paused', live: 'session' })
    lens.live(session)
    lens.input({ kind: 'doubleClick' })
    lens.paused(session)
    vi.advanceTimersByTime(5000) // timeout
    expect(lens.screen).toEqual({ kind: 'paused', live: 'session' })
    lens.input({ kind: 'click' })
    expect(effects).toEqual(['resume'])
  })

  it.each([true, false])(
    'a minutes suspension change to %s requires a fresh End confirmation, never resumes the mic',
    (blocked) => {
      lens.paused(session)
      lens.setStatus(null, blocked ? null : 'blocked')
      lens.input({ kind: 'doubleClick' })
      vi.advanceTimersByTime(4000)
      lens.setStatus(null, blocked ? 'blocked' : null)
      expect(text()).toContain('終了の確認へ')
      lens.input({ kind: 'doubleClick' })
      vi.advanceTimersByTime(2000)
      expect(lens.screen.kind).toBe('endConfirm')
      expect(text()).toContain('終了しますか')
      expect(text().includes('残りの議事録は作成されません')).toBe(blocked)
      lens.input({ kind: 'click' })
      expect(lens.screen).toEqual({ kind: 'paused', live: 'session' })
      lens.input({ kind: 'doubleClick' })
      lens.setStatus(null, blocked ? null : 'blocked')
      vi.advanceTimersByTime(5000)
      expect(lens.screen).toEqual({ kind: 'paused', live: 'session' })
    },
  )

  it('a renewed prompt must be renewed again if the minutes warning changes again', () => {
    const effects: string[] = []
    const driver = new LensDriver({
      show: (frame) => frames.push(frame),
      display: () => display,
      onEffect: (effect) => effects.push(effect.kind),
      now: Date.now,
    })
    driver.live(session)
    driver.input({ kind: 'doubleClick' })
    for (const warning of ['blocked', 'limited', null, 'limited', 'blocked'] as const) {
      driver.setStatus(null, warning)
      expect(text()).toContain('終了の確認へ')
      driver.input({ kind: 'doubleClick' })
      expect(text()).toContain('終了しますか')
      expect(effects).toEqual([])
    }
    driver.input({ kind: 'doubleClick' })
    expect(effects).toEqual(['endSession'])
    driver.dispose()
  })

  it('automatic cues follow the cue state; explicit actions show in every state', () => {
    lens.live(session)
    lens.pushCue(cue('c1', '自動の答え'), 'quiet')
    expect(text()).not.toContain('自動の答え')
    lens.action(cue('a1', '途中', true))
    lens.action(cue('a1', '頼んだ答え'))
    expect(text()).toContain('頼んだ答え')
    lens.actionFailed('a1')
    expect(text()).not.toContain('頼んだ答え')
  })

  it('a dismissed, cleared or session-ended streaming action stays off the lens when more tokens arrive', () => {
    lens.live(session)
    lens.action(cue('a1', '途中の答え', true))
    expect(text()).toContain('途中の答え')
    lens.input({ kind: 'click' }) // dismiss while streaming
    expect(text()).not.toContain('途中の答え')
    lens.action(cue('a1', '途中の答えの続き', true))
    lens.action(cue('a1', '途中の答えの続きです'))
    expect(text()).not.toContain('途中の答え')
    lens.action(cue('a2', '二つ目', true))
    lens.clearCues() // cue state left `on`
    lens.action(cue('a2', '二つ目の続き'))
    expect(text()).not.toContain('二つ目')
    lens.idle()
    lens.live(session)
    lens.action(cue('a1', '次のセッション'))
    expect(text()).toContain('次のセッション')
  })
})
it('§109 masks translated action labels and resolves the displayed item', () => {
  const settings = structuredClone(DEFAULT_SETTINGS)
  settings.search.tavily.apiKey = 'shlvmshlvm'
  const effects = vi.fn()
  const driver = new LensDriver({
    settings: () => settings,
    show: (f) => frames.push(f),
    display: () => display,
    onEffect: effects,
    now: Date.now,
  })
  driver.live({ ...session, actions: [{ kind: 'quickAction', id: 'qa', label: 'שלוםשלום' }] })
  driver.input({ kind: 'scrollUp' })
  const menu = frames.at(-1)?.layout.boxes.find((b) => b.kind === 'list')
  expect(menu?.items).toEqual(['非表示'])
  driver.input({ kind: 'click', listName: '非表示' })
  expect(effects).toHaveBeenCalledWith(expect.objectContaining({ id: 'qa' }))
  driver.dispose()
})
it('§109 selects each masked action by name despite a user label collision', () => {
  const settings = structuredClone(DEFAULT_SETTINGS)
  settings.search.tavily.apiKey = 'shlvm'
  const effects = vi.fn()
  const driver = new LensDriver({
    settings: () => settings,
    show: (f) => frames.push(f),
    display: () => display,
    onEffect: effects,
    now: Date.now,
  })
  driver.live({
    ...session,
    actions: ['שלום', 'שלום説明', '非表示', '非表示1', 'a.ש/x', 'b.ש/x'].map((label, i) => ({
      kind: 'quickAction',
      id: String(i),
      label,
    })),
  })
  for (let i = 0; i < 6; i++) {
    driver.input({ kind: 'scrollUp' })
    const items = frames.at(-1)?.layout.boxes.find((b) => b.kind === 'list')?.items ?? []
    expect(new Set(items).size).toBe(6)
    expect(items.join('')).not.toContain('shlvm')
    expect(items.slice(2, 4)).toEqual(['非表示', '非表示1'])
    driver.input({ kind: 'click', listName: items[i]! })
    expect(effects).toHaveBeenLastCalledWith({ kind: 'runQuickAction', id: String(i) })
  }
  driver.dispose()
})
it.each(['example.שלום/docs?ticket=123', 'example.שלום?ticket=123'])(
  '§109 removes the entire link before final sentence splitting %s',
  (link) => {
    lens.live(session)
    const source = '資料 ' + link + ' 続き'
    lens.partial(source, 'other', T0)
    expect(text()).not.toMatch(/ticket|example/)
    lens.final(source, 'other', T0, T0 + 10)
    expect(text()).not.toMatch(/ticket|example/)
    expect(text()).toContain('続き')
  },
)

describe('tab audio on the lens', () => {
  it('distinguishes remote and local speech and clears the correct partial', () => {
    lens.live(session)
    lens.partial('会場', 'other', T0)
    lens.partial('音声', 'other', T0, undefined, T0, 'tab')
    expect(text()).toContain('タブ 音声')
    expect(text()).toContain('会場')
    lens.final('遠隔', 'other', T0, T0 + 40, undefined, 'tab')
    expect(text()).toContain('タブ 遠隔')
    expect(text()).toContain('会場')
    expect(text()).not.toContain('音声')
    const retry = lens.captionsForRetry()
    lens.idle()
    retry()
    lens.live(session)
    expect(text()).not.toContain('会場')
    expect(text()).toContain('タブ 遠隔')
  })
  it('removes a standalone tab partial after quiet and on failed end', () => {
    display = { ...display, clearAfterQuietSec: 5, hideOwnWords: true }
    lens.live(session)
    lens.partial('過去', 'other', T0, undefined, T0, 'tab')
    expect(text()).toContain('タブ 過去')
    vi.advanceTimersByTime(5000)
    expect(text()).not.toContain('過去')
    lens.partial('途中', 'other', T0 + 5000, undefined, T0 + 5000, 'tab')
    const retry = lens.captionsForRetry()
    lens.idle()
    retry()
    lens.live(session)
    expect(text()).not.toContain('途中')
  })
})

import { LiveTranslation } from '../src/translate/live'

it('keeps tab originals visible across the microphone translation boundary without tab consent', () => {
  const translation = new LiveTranslation(
    () => ({ ...DEFAULT_SETTINGS, display: { ...display, liveLanguage: 'all' } }),
    Date.now,
    { preflight: () => null, stream: vi.fn(), complete: vi.fn() },
    { reserveTranslation: async () => null },
    () => {},
  )
  translation.configure(true)
  lens.dispose()
  lens = new LensDriver({
    show: (f) => frames.push(f),
    display: () => display,
    onEffect: () => {},
    now: Date.now,
    translation: () => translation,
  })
  lens.setModes(BUILTIN_MODES, mode.id)
  lens.live(session)
  lens.final('会場', 'other', T0, T0, 'ja')
  lens.partial('Remote', 'other', T0 - 1000, 'en', T0 - 1000, 'tab')
  expect(text()).toContain('タブ Remote')
  lens.final('Remote final', 'other', T0 - 1000, T0, 'en', 'tab')
  expect(text()).toContain('タブ Remote final')
  const consent = translation.allowTab()
  lens.partial('保留', 'other', T0)
  lens.partial('Pending', 'other', T0, 'en', T0, 'tab')
  expect(text()).toContain('タブ Pending')
  lens.final('Late final', 'other', T0 - 1000, T0, 'en', 'tab')
  expect(text()).not.toContain('Late final')
  expect(text()).toContain('保留')
  consent.stop()
  lens.final('After stop', 'other', T0 - 1000, T0, 'en', 'tab')
  expect(text()).toMatch(/タブ .*After stop/)
  translation.configure(false)
})
