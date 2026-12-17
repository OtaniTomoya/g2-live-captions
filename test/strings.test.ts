import { getAdvW } from '@evenrealities/pretext'
import { describe, expect, it } from 'vitest'
import { parseSettings } from '../src/config'
import { composeTriggerLine } from '../src/glasses/cue-view'
import {
  cueInnerWidth,
  endConfirmLayout,
  hintLayout,
  hubLayout,
  hubTaskLayout,
  pagedLayout,
  pausedLayout,
  roleInnerWidth,
  startLayout,
  WIDTHS,
} from '../src/glasses/layout'
import { actionItemText, actionsMenu, LENS_MENU, lensMenuText } from '../src/glasses/screen'
import {
  AUDIENCE,
  bracketLabel,
  droppedText,
  GLYPH,
  HUB,
  LENS_TEXT,
  READER,
  SCRIPT,
  toolLabels,
} from '../src/glasses/strings'
import { fits, pageMarker, wrapLines } from '../src/glasses/text'
import { hubClock } from '../src/lifecycle/hub'
import { BUILTIN_MODES, CUE_LABEL } from '../src/modes'

function glyphsOk(s: string): void {
  for (const ch of s) {
    if (ch === '\n') continue
    expect(getAdvW(ch.codePointAt(0) as number), `glyph ${JSON.stringify(ch)} in "${s}"`).toBeGreaterThan(0)
  }
}

function linesFit(s: string, width: number, maxLines: number): void {
  const parts = s.split('\n')
  expect(parts.length).toBeLessThanOrEqual(maxLines)
  for (const p of parts) expect(fits(p, width), `"${p}" @${width}`).toBe(true)
}

describe('fixed lens strings', () => {
  it('hint glyphs use the primary glyphs (all present in the firmware font)', () => {
    expect(GLYPH).toEqual({ tap: '・', doubleTap: '‥', up: '∧', down: '∨' })
  })

  it('every fixed string has glyphs', () => {
    glyphsOk(
      'ウェブ特定不可　ウェブ要約不可　ウェブ未確認　ウェブ検索中　ウェブ参照　ウェブ該当なし　ウェブ検索不可　回答を準備中　検索の要否を確認中　回答を中止 設定変更　回答を準備できません',
    )
    for (const s of Object.values(HUB)) glyphsOk(s)
    for (const s of Object.values(toolLabels)) glyphsOk(s)
    glyphsOk(
      '● 未完了 読込失敗 読み込めません。タップで再試行 未完了のやることはありません 読み込み中 緊急 期限なし 午前 午後',
    )
    for (const s of Object.values(READER).flat()) glyphsOk(s)
    expect(LENS_TEXT.startHint).toContain('長押し 保存会話')
    for (const s of Object.values(LENS_TEXT)) glyphsOk(s)
    for (const l of Object.values(CUE_LABEL)) glyphsOk(bracketLabel(l))
    glyphsOk(droppedText(99))
    glyphsOk(pageMarker(98, 99))
  })

  it('fits the voice question controls and page counters', () => {
    for (const text of [
      'タップ 停止',
      'マイクを停止中',
      'タップ 送信　上 再入力',
      '回答を待っています',
      '上下 読む　タップ 次の質問',
      'タップ 再入力',
      'タップ 次へ　上 再入力',
      '質問　999/999　2回タップ 閉じる',
      '回答　999/999　2回タップ 閉じる',
    ]) {
      glyphsOk(text)
      linesFit(text, roleInnerWidth(hubTaskLayout(), 'status'), 1)
    }
  })
  it('each fits the box it is drawn in', () => {
    const main = (l: Parameters<typeof roleInnerWidth>[0]) => roleInnerWidth(l, 'main')
    const clock = hubClock(new Date(2026, 11, 31, 12, 59), { ...parseSettings('').hub, hour12: true })
    linesFit(clock, roleInnerWidth(hubLayout('cards'), 'footer') - 4, 1)
    linesFit(HUB.backHint, main(startLayout()), 1)
    linesFit(LENS_TEXT.startHint, main(startLayout()), 1)
    linesFit(LENS_TEXT.hintCard, main(hintLayout()), 6)
    linesFit(LENS_TEXT.paused, main(pausedLayout()), 2)
    expect(wrapLines(LENS_TEXT.endConfirm, main(endConfirmLayout())).length).toBeLessThanOrEqual(3)
    linesFit(LENS_TEXT.historyEmpty, main(pagedLayout('history')), 1)
    const footer = roleInnerWidth(pagedLayout('history'), 'footer')
    linesFit(`${pageMarker(98, 99)}　${LENS_TEXT.historyHint}`, footer, 1)
    linesFit(`${pageMarker(98, 99)}　${LENS_TEXT.prepNext}`, footer, 1)
  })

  it('menu items are single short lines', () => {
    for (const mode of BUILTIN_MODES) {
      for (const item of actionsMenu(mode, 'note')) {
        glyphsOk(actionItemText(item))
        expect(fits(actionItemText(item), 560)).toBe(true)
      }
    }
    for (const item of LENS_MENU) {
      glyphsOk(lensMenuText(item))
      expect(fits(lensMenuText(item), 560)).toBe(true)
    }
  })

  it('trigger line keeps page marker and dropped count at every width', () => {
    for (const w of WIDTHS) {
      const width = cueInnerWidth(w)
      const line = composeTriggerLine(
        pageMarker(8, 9),
        3,
        'とても長い質問のきっかけになった言葉がここに入ります'.repeat(2),
        width,
      )
      expect(line.startsWith(`9/9 ${droppedText(3)}`)).toBe(true)
      expect(fits(line, width)).toBe(true)
    }
  })
})

it('§105 script controls fit the reader including the last page number', () => {
  const width = roleInnerWidth(pagedLayout('reader'), 'footer')
  for (const s of [
    ...Object.values(SCRIPT),
    ...[SCRIPT.reading, SCRIPT.paused].map((label) => [label, '88888/88888', SCRIPT.resume, SCRIPT.exit].join(' ')),
  ]) {
    glyphsOk(s)
    expect(fits(s, width)).toBe(true)
  }
})

it('§113 question prompts and worst-case counters fit the lens footer', () => {
  for (const s of [...Object.values(AUDIENCE), '100/100 500票 99/99 ' + AUDIENCE.answer]) {
    glyphsOk(s)
    expect(fits(s, roleInnerWidth(pagedLayout('reader'), 'footer'))).toBe(true)
  }
})
