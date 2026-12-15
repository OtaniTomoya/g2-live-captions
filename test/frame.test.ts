import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type Settings } from '../src/config'
import { emptyBitmap, iconBitmap } from '../src/glasses/aperture'
import { initialCueView, type LensCue, pushCue } from '../src/glasses/cue-view'
import { composeFrame, type Frame, historyText, type LensView, prepNotePages } from '../src/glasses/frame'
import { COLUMN, innerWidth, LIMITS, type TextBox, WIDTHS } from '../src/glasses/layout'
import { actionsMenu, LENS_MENU, type Screen } from '../src/glasses/screen'
import { LENS_TEXT } from '../src/glasses/strings'
import { fits } from '../src/glasses/text'
import { INITIAL_QUIET, noteActivity, SELF_PREFIX } from '../src/glasses/transcript-view'
import { BUILTIN_MODES, CAPTIONS_ONLY } from '../src/modes'
import { STATUS_TEXT } from '../src/status'

const conv = BUILTIN_MODES[0] as (typeof BUILTIN_MODES)[number]
const LONG_NOTE = Array.from({ length: 30 }, (_, i) => `準備メモ${i}行目の内容です。`).join('\n')

function view(screen: Screen, o: Partial<LensView> = {}, display: Partial<Settings['display']> = {}): LensView {
  return {
    lens: { screen, modeIndex: 0 },
    modes: [...BUILTIN_MODES, CAPTIONS_ONLY],
    activeModeName: conv.name,
    status: STATUS_TEXT.listening,
    display: { ...DEFAULT_SETTINGS.display, ...display },
    cue: initialCueView(display.cueWidth ?? DEFAULT_SETTINGS.display.cueWidth),
    transcript: {
      segments: [
        { text: '今日の会議は三時からです。資料は共有済みです。', speaker: 'other' },
        { text: 'ありがとうございます', speaker: 'self' },
      ],
      partial: { text: '次の議題は', speaker: 'other' },
    },
    quiet: noteActivity(INITIAL_QUIET, 0),
    now: 1000,
    aperture: 'silent',
    apertureFrame: 0,
    history: [
      { label: '回答', text: '三時からです。', trigger: '会議は何時から？' },
      { label: '補足', text: 'あ'.repeat(300), trigger: '' },
    ],
    minutes: [],
    prepNote: LONG_NOTE,
    actions: actionsMenu(conv, LONG_NOTE),
    lensMenu: LENS_MENU,
    ...o,
  }
}

/** Every text container's content fits its box (line count + width) and the char limits. */
function expectFrameFits(f: Frame): void {
  for (const b of f.layout.boxes) {
    if (b.kind === 'text') {
      const content = f.text[b.role] ?? ''
      expect(content.length).toBeLessThanOrEqual(LIMITS.upgradeChars)
      const lines = content === '' ? [] : content.split('\n')
      expect(lines.length, `${f.layout.screen}.${b.role}: ${content}`).toBeLessThanOrEqual((b as TextBox).lines)
      for (const l of lines) expect(fits(l, innerWidth(b)), `${f.layout.screen}.${b.role}: "${l}"`).toBe(true)
    } else if (b.kind === 'image') {
      const img = f.images[b.role]
      expect(img, `${f.layout.screen}.${b.role}`).toBeDefined()
      expect(img?.w).toBe(b.w)
      expect(img?.h).toBe(b.h)
    }
  }
  for (const role of Object.keys(f.text))
    expect(
      f.layout.boxes.some((b) => b.role === role),
      role,
    ).toBe(true)
}

const ALL_SCREENS: Screen[] = [
  { kind: 'start' },
  { kind: 'hint' },
  { kind: 'session' },
  { kind: 'captions' },
  { kind: 'menu' },
  { kind: 'lensMenu' },
  { kind: 'history', index: 0 },
  { kind: 'history', index: 1 },
  { kind: 'prepNote', page: 0 },
  { kind: 'paused', live: 'session' },
  { kind: 'endConfirm', back: { kind: 'session' }, until: 0 },
]

describe('composeFrame', () => {
  for (const w of WIDTHS) {
    it(`every screen fits its boxes (widths ${w})`, () => {
      for (const sc of ALL_SCREENS) {
        expectFrameFits(composeFrame(view(sc, {}, { cueWidth: w, captionWidth: w })))
        expectFrameFits(
          composeFrame(
            view(sc, { status: STATUS_TEXT.settingsMissing, activeModeName: 'x'.repeat(16) }, { cueWidth: w }),
          ),
        )
      }
    })
  }

  it('start shows the mode with its category and the glyph hints', () => {
    const f = composeFrame(view({ kind: 'start' }))
    expect(f.text.main).toBe(`基本／会話\n\n${LENS_TEXT.startHint}`)
    const cap = composeFrame({ ...view({ kind: 'start' }), lens: { screen: { kind: 'start' }, modeIndex: 4 } })
    expect(cap.text.main?.startsWith('字幕のみ')).toBe(true)
  })

  it('reserves the second Start line for the fixed modes, even with a matching custom name', () => {
    const fixed = composeFrame(view({ kind: 'start' }, { modes: [CAPTIONS_ONLY] }))
    expect(fixed.text.main).toBe(`字幕のみ\nAI回答なし　アプリに保存しません\n${LENS_TEXT.startHint}`)
    expectFrameFits(fixed)
    for (const name of ['字幕のみ', '字幕のみ\nAI回答なし', '翻訳']) {
      const custom = composeFrame(view({ kind: 'start' }, { modes: [{ id: 'custom', name, category: '' }] }))
      expect(custom.text.main?.split('\n')).toEqual([name.replace('\n', ' '), '', LENS_TEXT.startHint])
      expectFrameFits(custom)
    }
  })

  it('session with a cue: icon replaces the aperture, trigger line below', () => {
    const c: LensCue = {
      id: 'a',
      kind: 'cue',
      type: 'factCheck',
      label: '訂正',
      text: '富士山は日本で一番高い山です。',
      trigger: '富士山は日本で2番目に高い山',
      streaming: false,
    }
    const cue = pushCue(initialCueView('narrow'), c, 0, 'narrow', 'on')
    const f = composeFrame(view({ kind: 'session' }, { cue }, { cueWidth: 'narrow' }))
    expect(f.text.cue).toContain('富士山は')
    expect(f.text.trigger?.startsWith('「富士山は')).toBe(true)
    expect(composeFrame(view({ kind: 'session' }, { cue }, { transcriptStrip: false })).text.trigger).toBe('')
    const hidden = composeFrame(view({ kind: 'history', index: 0 }, {}, { transcriptStrip: false }))
    expect(hidden.text.main).toBe('［回答］三時からです。')
    expect(f.images.icon).toEqual(iconBitmap('factCheck'))
    expect(f.images.aperture).toEqual(emptyBitmap(28, 28))
    expectFrameFits(f)
  })

  it('A21: a quick-action result shows its label on the lens; history carries labels', () => {
    const c: LensCue = { id: 'q', kind: 'action', label: '反論', text: '反対の根拠です', trigger: '', streaming: false }
    const cue = pushCue(initialCueView('wide'), c, 0, 'wide', 'on')
    expect(composeFrame(view({ kind: 'session' }, { cue })).text.cue).toBe('［反論］反対の根拠です')
    expect(historyText({ label: '回答', text: '三時です', trigger: '何時？' })).toBe('［回答］三時です\n「何時？」')
  })

  it('A16: quiet cues never reach the lens; the aperture stays', () => {
    const c: LensCue = { id: 'a', kind: 'cue', type: 'answer', label: '回答', text: 'x', trigger: '', streaming: false }
    const cue = pushCue(initialCueView('wide'), c, 0, 'wide', 'quiet')
    const f = composeFrame(view({ kind: 'session' }, { cue }))
    expect(f.text.cue).toBe('')
    expect(f.images.icon).toEqual(emptyBitmap(24, 24))
  })

  it('session strip: dim 3 lines with "> " for self; off removes the strip container', () => {
    const f = composeFrame(view({ kind: 'session' }))
    expect(f.text.strip?.split('\n')).toEqual([
      '資料は共有済みです。',
      `${SELF_PREFIX}ありがとうございます`,
      '次の議題は',
    ])
    const off = composeFrame(view({ kind: 'session' }, {}, { transcriptStrip: false }))
    expect(off.text.strip).toBeUndefined()
    expect(off.layout.boxes.some((b) => b.role === 'strip')).toBe(false)
  })

  it('A1/A33: captions-only shows speaker marks; 自分の発言を隠す hides own words', () => {
    const f = composeFrame(view({ kind: 'captions' }))
    expect(f.text.captions).toContain(`${SELF_PREFIX}ありがとうございます`)
    const hidden = composeFrame(view({ kind: 'captions' }, {}, { hideOwnWords: true }))
    expect(hidden.text.captions).not.toContain('ありがとうございます')
  })

  it('A32: 字幕の幅=狭い narrows strip and captions, cue width unchanged', () => {
    const f = composeFrame(view({ kind: 'captions' }, {}, { captionWidth: 'narrow' }))
    const cap = f.layout.boxes.find((b) => b.role === 'captions')
    expect(cap?.w).toBe(COLUMN.narrow.w)
    const s = composeFrame(view({ kind: 'session' }, {}, { captionWidth: 'narrow', cueWidth: 'wide' }))
    expect(s.layout.boxes.find((b) => b.role === 'strip')?.w).toBe(COLUMN.narrow.w)
    expect(s.layout.boxes.find((b) => b.role === 'status')?.w).toBe(COLUMN.wide.w)
  })

  it('A27: 字幕を消す=5秒 blanks strip and captions-only after 5 s of quiet', () => {
    const v = view({ kind: 'captions' }, { now: 6000 }, { clearAfterQuietSec: 5 })
    expect(composeFrame(v).text.captions).toBe('')
    expect(composeFrame({ ...v, now: 4999 }).text.captions).not.toBe('')
  })

  it('A35: no-input aperture is the solid circle in session and captions-only', () => {
    const s = composeFrame(view({ kind: 'session' }, { aperture: 'noInput' }))
    const c = composeFrame(view({ kind: 'captions' }, { aperture: 'noInput' }))
    expect(s.images.aperture).toEqual(c.images.aperture)
  })

  it('A34: prep note is paged with n/m; empty note → no pages', () => {
    const pages = prepNotePages(LONG_NOTE)
    expect(pages.length).toBeGreaterThan(1)
    const f = composeFrame(view({ kind: 'prepNote', page: pages.length - 1 }))
    expect(f.text.footer).toBe(`${pages.length}/${pages.length}　${LENS_TEXT.prepLast}`)
    expect(composeFrame(view({ kind: 'prepNote', page: 0 })).text.footer?.endsWith(LENS_TEXT.prepNext)).toBe(true)
    expect(prepNotePages('  ')).toEqual([])
  })

  it('history: newest first, position marker, empty state', () => {
    const f = composeFrame(view({ kind: 'history', index: 0 }))
    expect(f.text.main?.startsWith('［回答］')).toBe(true)
    expect(f.text.footer?.startsWith('1/2')).toBe(true)
    const e = composeFrame(view({ kind: 'history', index: 0 }, { history: [] }))
    expect(e.text.main).toBe(LENS_TEXT.historyEmpty)
  })

  it('identifies the default mode in the first hint even when the session has no quick actions', () => {
    const hint = composeFrame(
      view({ kind: 'hint' }, { activeModeName: '練習', actions: actionsMenu({ quickActions: [] }, '') }),
    )
    expect(hint.text.main).toContain('標準の「会話」')
  })

  it('menus use the native list with the SPEC items', () => {
    const f = composeFrame(view({ kind: 'menu' }))
    const list = f.layout.boxes.find((b) => b.kind === 'list')
    expect(list?.kind === 'list' && list.items).toEqual([
      '直前の質問に答える',
      '準備メモ',
      '議事録',
      '要約',
      'フォローアップの下書き',
      '一時停止',
      'セッション終了',
    ])
    const l = composeFrame(view({ kind: 'lensMenu' }))
    expect(l.layout.boxes.find((b) => b.kind === 'list')).toBeDefined()
  })

  it('A37: suspended minutes warn in the End confirmation even behind a higher status', () => {
    const f = composeFrame(
      view(
        { kind: 'endConfirm', back: { kind: 'session' }, until: 0 },
        { endWarning: 'blocked', status: STATUS_TEXT.usageFailed },
      ),
    )
    expect(f.text.main).toContain('残りの議事録は作成されません')
    expect(f.text.main).toContain(LENS_TEXT.endConfirm)
    expect(f.text.status).toContain(STATUS_TEXT.usageFailed)
    expectFrameFits(f)
  })

  it('M9: glasses size warnings and controls fit, independently of the status', () => {
    for (const change of [{}, { recheck: 'required' as const }]) {
      const f = composeFrame(
        view(
          { kind: 'endConfirm', back: { kind: 'session' }, until: 0, ...change },
          { endWarning: 'limited', status: STATUS_TEXT.usageFailed },
        ),
      )
      expect(f.text.main).toContain('直近3,000字')
      expect(f.text.main).toContain(change.recheck ? LENS_TEXT.endRecheck : LENS_TEXT.endConfirm)
      expect(f.text.status).toContain(STATUS_TEXT.usageFailed)
      expectFrameFits(f)
    }
  })

  it('A37: end confirm shows the confirm text; paused shows the closed aperture', () => {
    const e = composeFrame(view({ kind: 'endConfirm', back: { kind: 'session' }, until: 0 }))
    expect(e.text.main).toBe(LENS_TEXT.endConfirm)
    const p = composeFrame(view({ kind: 'paused', live: 'session' }))
    expect(p.text.main).toBe(LENS_TEXT.paused)
  })

  it('status line shows status then the mode name on every in-session screen', () => {
    for (const sc of ALL_SCREENS.filter((s) => s.kind !== 'start')) {
      expect(composeFrame(view(sc)).text.status).toBe(`${STATUS_TEXT.listening}　会話`)
    }
    expect(composeFrame(view({ kind: 'start' })).text.status).toBe(STATUS_TEXT.listening)
  })
})
