import { describe, expect, it } from 'vitest'
import type { Gesture } from '../src/glasses/input'
import {
  actionItemText,
  actionMenuLabels,
  actionsMenu,
  END_CONFIRM_MS,
  enterLive,
  enterPaused,
  INITIAL_LENS,
  LENS_MENU,
  type LensContext,
  type LensEvent,
  type LensState,
  lensDeadline,
  liveOf,
  reduce,
  resolveListIndex,
  type Screen,
  toStart,
} from '../src/glasses/screen'
import {
  BUILTIN_MODES,
  CAPTIONS_ONLY,
  CAPTIONS_ONLY_ID,
  ModeSchema,
  newCustomMode,
  type QuickAction,
} from '../src/modes'

const MODES = [...BUILTIN_MODES, CAPTIONS_ONLY]
const conv = BUILTIN_MODES[0] as (typeof BUILTIN_MODES)[number]

const ctx = (o: Partial<LensContext> = {}): LensContext => ({
  modes: MODES,
  sttGaveUp: false,
  cueVisible: false,
  cueLastPage: true,
  historyCount: 3,
  minutesCount: 3,
  prepPages: 2,
  actions: actionsMenu(conv, '準備メモの本文'),
  lensMenu: LENS_MENU,
  hintPending: false,
  now: 1000,
  ...o,
})
const at = (screen: Screen, modeIndex = 0): LensState => ({ screen, modeIndex })
const CLICK: Gesture = { kind: 'click' }
const UP: Gesture = { kind: 'scrollUp' }
const DOWN: Gesture = { kind: 'scrollDown' }
const DBL: Gesture = { kind: 'doubleClick' }
const LONG: Gesture = { kind: 'longPress' }
const ALL: LensEvent[] = [CLICK, UP, DOWN, DBL, LONG, { kind: 'tick' }]

function step(s: LensState, ev: LensEvent, c: LensContext = ctx()) {
  const r = reduce(s, ev, c)
  return { screen: r.state.screen, modeIndex: r.state.modeIndex, effects: r.effects }
}

describe('Start (SPEC §5.4 row Start)', () => {
  it('CLICK starts the current mode', () => {
    expect(step(INITIAL_LENS, CLICK)).toEqual({
      screen: { kind: 'session' },
      modeIndex: 0,
      effects: [{ kind: 'startSession', modeId: 'conversation' }],
    })
  })
  it('first session ever: hint card over the session; CLICK dismisses', () => {
    const r = step(INITIAL_LENS, CLICK, ctx({ hintPending: true }))
    expect(r.screen).toEqual({ kind: 'hint' })
    expect(step(at({ kind: 'hint' }), CLICK)).toMatchObject({
      screen: { kind: 'session' },
      effects: [{ kind: 'hintSeen' }],
    })
    for (const ev of [UP, DOWN, DBL, LONG]) expect(step(at({ kind: 'hint' }), ev).screen).toEqual({ kind: 'hint' })
  })
  it('SCROLL cycles modes incl. 字幕のみ, wrapping both ways', () => {
    expect(step(INITIAL_LENS, DOWN).modeIndex).toBe(1)
    expect(step(INITIAL_LENS, UP).modeIndex).toBe(MODES.length - 1)
    expect(MODES[MODES.length - 1]?.id).toBe(CAPTIONS_ONLY_ID)
    expect(step(at({ kind: 'start' }, MODES.length - 1), DOWN).modeIndex).toBe(0)
    expect(step(INITIAL_LENS, DOWN).effects).toEqual([])
  })
  it('CLICK on 字幕のみ opens captions-only (no hint card)', () => {
    const r = step(at({ kind: 'start' }, MODES.length - 1), CLICK, ctx({ hintPending: true }))
    expect(r.screen).toEqual({ kind: 'captions' })
    expect(r.effects).toEqual([{ kind: 'startSession', modeId: CAPTIONS_ONLY_ID }])
  })
  it('DOUBLE_CLICK exits the app via the OS confirm; LONG_PRESS does nothing', () => {
    expect(step(INITIAL_LENS, DBL)).toEqual({ screen: { kind: 'start' }, modeIndex: 0, effects: [{ kind: 'exitApp' }] })
    expect(step(INITIAL_LENS, LONG).effects).toEqual([])
  })
  it('no modes: nothing happens', () => {
    for (const ev of [CLICK, UP, DOWN]) expect(step(INITIAL_LENS, ev, ctx({ modes: [] })).effects).toEqual([])
  })
})

describe('Session (row Session)', () => {
  const S = at({ kind: 'session' })
  it('CLICK: next page, dismiss on last page, nothing without a cue', () => {
    expect(step(S, CLICK, ctx({ cueVisible: true, cueLastPage: false })).effects).toEqual([{ kind: 'cueNextPage' }])
    expect(step(S, CLICK, ctx({ cueVisible: true, cueLastPage: true })).effects).toEqual([{ kind: 'cueDismiss' }])
    expect(step(S, CLICK, ctx({ cueVisible: false })).effects).toEqual([])
  })
  it('SCROLL up → actions menu, down → history (newest)', () => {
    expect(step(S, UP).screen).toEqual({ kind: 'menu' })
    expect(step(S, DOWN).screen).toEqual({ kind: 'history', index: 0 })
  })
  it('DOUBLE_CLICK → end confirm', () => {
    expect(step(S, DBL).screen).toEqual({ kind: 'endConfirm', back: { kind: 'session' }, until: 1000 + END_CONFIRM_MS })
  })
  it('LONG_PRESS: retry STT if it gave up, else lens menu', () => {
    expect(step(S, LONG, ctx({ sttGaveUp: true }))).toMatchObject({
      screen: { kind: 'session' },
      effects: [{ kind: 'retryStt' }],
    })
    expect(step(S, LONG).screen).toEqual({ kind: 'lensMenu' })
  })
})

describe('Captions (row Captions)', () => {
  const C = at({ kind: 'captions' })
  it('only DOUBLE_CLICK and LONG_PRESS (gave up) do something', () => {
    for (const ev of [CLICK, UP, DOWN, { kind: 'tick' } as LensEvent])
      expect(step(C, ev)).toMatchObject({ screen: { kind: 'captions' }, effects: [] })
    expect(step(C, DBL).screen).toMatchObject({ kind: 'endConfirm', back: { kind: 'captions' } })
    expect(step(C, LONG, ctx({ sttGaveUp: true })).effects).toEqual([{ kind: 'retryStt' }])
    expect(step(C, LONG).effects).toEqual([])
  })
})

describe('Actions menu (row Actions menu)', () => {
  const M = at({ kind: 'menu' })
  const names = ctx().actions.map(actionItemText)
  it('items: quick actions, 準備メモ (only with a session context), 議事録, 要約, 一時停止, セッション終了', () => {
    expect(names).toEqual([
      '直前の質問に答える',
      '準備メモ',
      '議事録',
      '要約',
      'フォローアップの下書き',
      '一時停止',
      'セッション終了',
    ])
    expect(actionsMenu(conv, '  ').map(actionItemText)).toEqual([
      '直前の質問に答える',
      '議事録',
      '要約',
      'フォローアップの下書き',
      '一時停止',
      'セッション終了',
    ])
  })
  it('§97 only offers a readable prep note', () => {
    for (const note of ['https://example.invalid/a', '** **'])
      expect(actionsMenu(conv, note).map(actionItemText)).not.toContain('準備メモ')
    expect(actionsMenu(conv, '会議 https://example.invalid/a').map(actionItemText)).toContain('準備メモ')
  })
  it('uses the saved quick-action label for both the display and name-only taps, including prompt-only edits', () => {
    const mode = newCustomMode('custom', 4)
    const menu = (patch: Partial<QuickAction>) => {
      const saved = ModeSchema.parse({ ...mode, quickActions: mode.quickActions.map((q) => ({ ...q, ...patch })) })
      return actionsMenu(saved, '')
    }
    const prompt = '次にすることを一つ挙げてください。'
    const label = '次の手順'
    for (const edit of [{ label }, { label, prompt }, { prompt }]) {
      const actions = menu(edit)
      const shown = 'label' in edit ? label : '回答'
      expect(actionMenuLabels(actions)[0]).toBe(shown)
      expect(actions[0]).toEqual({ kind: 'quickAction', id: 'qa-answer', label: shown })
      const choose = (listName: string) => step(M, { kind: 'click', listName }, ctx({ actions })).effects
      expect(choose(shown)).toEqual([{ kind: 'runQuickAction', id: 'qa-answer' }])
      expect(choose('直前の質問に答える')).toEqual([])
    }
    expect(actionMenuLabels(menu({}))[0]).toBe('直前の質問に答える')
    expect(actionMenuLabels(menu({ id: 'copy' }))[0]).toBe('回答')
  })
  it('treats inherited property names as ordinary action IDs', () => {
    const actions = actionsMenu({ quickActions: [{ id: 'constructor', label: '次の手順', prompt: 'p' }] }, '')
    expect(actionMenuLabels(actions)[0]).toBe('次の手順')
  })
  it('keeps menu rows nonempty and single-line after filtering, ignoring ambiguous taps by name', () => {
    const quickActions = ['次の\n手順', '\u200b', '要約'].map((label, i) => ({ id: String(i), label, prompt: 'p' }))
    const actions = actionsMenu({ quickActions }, '')
    expect(actionMenuLabels(actions).slice(0, 3)).toEqual(['次の 手順', '?', '要約'])
    expect(step(M, { kind: 'click', listName: '次の 手順' }, ctx({ actions })).effects).toEqual([
      { kind: 'runQuickAction', id: '0' },
    ])
    expect(step(M, { kind: 'click', listName: '要約' }, ctx({ actions })).effects).toEqual([])
  })
  it('CLICK runs the selected item', () => {
    expect(step(M, { kind: 'click', listIndex: 0 })).toMatchObject({
      screen: { kind: 'session' },
      effects: [{ kind: 'runQuickAction', id: 'qa-answer' }],
    })
    expect(step(M, { kind: 'click', listIndex: 1 }).screen).toEqual({ kind: 'prepNote', page: 0 })
    expect(step(M, { kind: 'click', listIndex: 2 })).toMatchObject({
      screen: { kind: 'minutes', index: 0 },
      effects: [],
    })
    expect(step(M, { kind: 'click', listIndex: 3 })).toMatchObject({
      screen: { kind: 'session' },
      effects: [{ kind: 'runSummary' }],
    })
    expect(step(M, { kind: 'click', listIndex: 4 }).effects).toEqual([{ kind: 'liveDraft' }])
    expect(step(M, { kind: 'click', listIndex: 5 })).toMatchObject({
      screen: { kind: 'paused', live: 'session' },
      effects: [{ kind: 'pause' }],
    })
    expect(step(M, { kind: 'click', listIndex: 6 }).screen).toMatchObject({
      kind: 'endConfirm',
      back: { kind: 'session' },
    })
  })
  it('empty session context (this build): no 準備メモ item, index 2 is 要約', () => {
    const c = ctx({ actions: actionsMenu(conv, ''), prepPages: 0 })
    expect(step(M, { kind: 'click', listIndex: 2 }, c)).toMatchObject({
      screen: { kind: 'session' },
      effects: [{ kind: 'runSummary' }],
    })
  })
  it('missing index → by name, else first item (host omits zero values); out of range → nothing', () => {
    expect(resolveListIndex({ kind: 'click', listName: '要約' }, names)).toBe(3)
    expect(resolveListIndex({ kind: 'click' }, names)).toBe(0)
    expect(resolveListIndex({ kind: 'click', listIndex: 99 }, names)).toBe(-1)
    expect(step(M, { kind: 'click', listIndex: 99 }).effects).toEqual([])
    for (const listIndex of [-1, 0.5, names.length, NaN, Infinity]) {
      expect(resolveListIndex({ kind: 'click', listIndex, listName: '要約' }, names)).toBe(-1)
    }
  })
  it('name events match the displayed (sanitized) labels; unmatched or ambiguous name → nothing', () => {
    const mode = {
      quickActions: [
        { id: 'qa-a', label: '要点', prompt: 'p' },
        { id: 'qa-b', label: '注意⚠', prompt: 'p' },
      ],
    }
    const c = ctx({ actions: actionsMenu(mode, '') })
    const shown = actionMenuLabels(c.actions)
    expect(shown[1]).toBe('注意?')
    expect(step(M, { kind: 'click', listName: '注意?' }, c).effects).toEqual([{ kind: 'runQuickAction', id: 'qa-b' }])
    expect(step(M, { kind: 'click', listName: 'ない項目' }, c).effects).toEqual([])
    expect(resolveListIndex({ kind: 'click', listName: 'x' }, ['x', 'x'])).toBe(-1)
  })
  it('SCROLL is native (stays), DOUBLE_CLICK closes, LONG_PRESS nothing', () => {
    expect(step(M, UP).screen).toEqual({ kind: 'menu' })
    expect(step(M, DOWN).screen).toEqual({ kind: 'menu' })
    expect(step(M, DBL).screen).toEqual({ kind: 'session' })
    expect(step(M, LONG)).toMatchObject({ screen: { kind: 'menu' }, effects: [] })
  })
})

describe('Lens menu (Session LONG_PRESS)', () => {
  const L = at({ kind: 'lensMenu' })
  it('items set the cue state or reconnect STT, then back to live', () => {
    expect(step(L, { kind: 'click', listIndex: 0 }).effects).toEqual([{ kind: 'setCueState', state: 'paused' }])
    expect(step(L, { kind: 'click', listIndex: 1 }).effects).toEqual([{ kind: 'setCueState', state: 'quiet' }])
    expect(step(L, { kind: 'click', listIndex: 2 }).effects).toEqual([{ kind: 'setCueState', state: 'off' }])
    expect(step(L, { kind: 'click', listIndex: 3 }).effects).toEqual([{ kind: 'setCueState', state: 'on' }])
    expect(step(L, { kind: 'click', listIndex: 4 })).toMatchObject({
      screen: { kind: 'session' },
      effects: [{ kind: 'retryStt' }],
    })
    expect(step(L, DBL).screen).toEqual({ kind: 'session' })
    expect(step(L, UP).screen).toEqual({ kind: 'lensMenu' })
  })
})

describe('History (row History)', () => {
  it('CLICK / DOUBLE_CLICK back to live; up newer, down older (clamped)', () => {
    const H = (i: number) => at({ kind: 'history', index: i })
    expect(step(H(1), CLICK).screen).toEqual({ kind: 'session' })
    expect(step(H(1), DBL).screen).toEqual({ kind: 'session' })
    expect(step(H(1), UP).screen).toEqual({ kind: 'history', index: 0 })
    expect(step(H(0), UP).screen).toEqual({ kind: 'history', index: 0 })
    expect(step(H(1), DOWN).screen).toEqual({ kind: 'history', index: 2 })
    expect(step(H(2), DOWN).screen).toEqual({ kind: 'history', index: 2 })
    expect(step(H(0), DOWN, ctx({ historyCount: 0 })).screen).toEqual({ kind: 'history', index: 0 })
    expect(step(H(0), LONG).effects).toEqual([])
  })
})

describe('Prep note (SPEC §5.1, A34)', () => {
  it('CLICK next page, last page CLICK back to live, DOUBLE_CLICK back', () => {
    expect(step(at({ kind: 'prepNote', page: 0 }), CLICK).screen).toEqual({ kind: 'prepNote', page: 1 })
    expect(step(at({ kind: 'prepNote', page: 1 }), CLICK).screen).toEqual({ kind: 'session' })
    expect(step(at({ kind: 'prepNote', page: 0 }), DBL).screen).toEqual({ kind: 'session' })
    expect(step(at({ kind: 'prepNote', page: 0 }), UP).screen).toEqual({ kind: 'prepNote', page: 0 })
  })
})

describe('Paused (row Paused)', () => {
  it('CLICK asks the controller to resume and stays paused until accepted; DOUBLE_CLICK → end confirm', () => {
    expect(step(at({ kind: 'paused', live: 'session' }), CLICK)).toMatchObject({
      screen: { kind: 'paused', live: 'session' },
      effects: [{ kind: 'resume' }],
    })
    expect(step(at({ kind: 'paused', live: 'captions' }), CLICK).screen).toEqual({ kind: 'paused', live: 'captions' })
    expect(step(at({ kind: 'paused', live: 'session' }), DBL).screen).toMatchObject({
      kind: 'endConfirm',
      back: { kind: 'paused', live: 'session' },
    })
    for (const ev of [UP, DOWN, LONG]) expect(step(at({ kind: 'paused', live: 'session' }), ev).effects).toEqual([])
  })
})

describe('End confirm (I-044, I-045, A37)', () => {
  const E = at({ kind: 'endConfirm', back: { kind: 'session' }, until: 6000 })
  it('second DOUBLE_CLICK within 5 s ends the session', () => {
    expect(step(E, DBL, ctx({ now: 5999 }))).toMatchObject({
      screen: { kind: 'start' },
      effects: [{ kind: 'endSession' }],
    })
  })
  it('CLICK returns unchanged; timeout returns', () => {
    expect(step(E, CLICK)).toMatchObject({ screen: { kind: 'session' }, effects: [] })
    expect(step(E, { kind: 'tick' }, ctx({ now: 5999 })).screen).toEqual(E.screen)
    expect(step(E, { kind: 'tick' }, ctx({ now: 6000 })).screen).toEqual({ kind: 'session' })
  })
  it('a DOUBLE_CLICK after the timeout is a new first double-click', () => {
    expect(step(E, DBL, ctx({ now: 7000 }))).toMatchObject({
      screen: { kind: 'endConfirm', until: 7000 + END_CONFIRM_MS },
      effects: [],
    })
  })
  it('returns to paused when it came from paused', () => {
    const P = at({ kind: 'endConfirm', back: { kind: 'paused', live: 'captions' }, until: 6000 })
    expect(step(P, CLICK).screen).toEqual({ kind: 'paused', live: 'captions' })
  })
  it('scroll / long press ignored; deadline exposed for the tick timer', () => {
    for (const ev of [UP, DOWN, LONG]) expect(step(E, ev).screen).toEqual(E.screen)
    expect(lensDeadline(E)).toBe(6000)
    expect(lensDeadline(INITIAL_LENS)).toBeNull()
  })
})

describe('external transitions', () => {
  it('enterLive / enterPaused / toStart / liveOf', () => {
    expect(enterLive(INITIAL_LENS, 'captions').screen).toEqual({ kind: 'captions' })
    expect(enterPaused(INITIAL_LENS, 'session').screen).toEqual({ kind: 'paused', live: 'session' })
    expect(toStart(at({ kind: 'menu' }, 2))).toEqual({ screen: { kind: 'start' }, modeIndex: 2 })
    expect(liveOf({ kind: 'start' })).toBeNull()
    expect(liveOf({ kind: 'history', index: 0 })).toBe('session')
    expect(liveOf({ kind: 'endConfirm', back: { kind: 'paused', live: 'captions' }, until: 0 })).toBe('captions')
  })

  it('tick is a no-op on every screen but end confirm', () => {
    const screens: Screen[] = [
      { kind: 'start' },
      { kind: 'hint' },
      { kind: 'session' },
      { kind: 'captions' },
      { kind: 'menu' },
      { kind: 'lensMenu' },
      { kind: 'history', index: 0 },
      { kind: 'prepNote', page: 0 },
      { kind: 'paused', live: 'session' },
    ]
    for (const sc of screens) expect(step(at(sc), { kind: 'tick' })).toMatchObject({ screen: sc, effects: [] })
    expect(ALL).toHaveLength(6)
  })
})
it('§109 suppresses a transliterated link in a native menu item', () => {
  expect(actionMenuLabels([{ kind: 'quickAction', id: 'a', label: 'a.ש/x' }])).toEqual(['?'])
})
