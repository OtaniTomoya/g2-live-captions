import { getTextWidth, measureTextWrap } from '@evenrealities/pretext'
import { describe, expect, it } from 'vitest'
import { cueInnerWidth, statusInnerWidth, WIDTHS } from '../src/glasses/layout'
import {
  chooseCueWidth,
  composeStatus,
  ELLIPSIS,
  ellipsize,
  fitLine,
  fits,
  headLines,
  pageMarker,
  paginate,
  prepareCueText,
  sanitizeGlyphs,
  stripMarkdown,
  tailLines,
  wrapLines,
} from '../src/glasses/text'
import { STATUS_TEXT } from '../src/status'

const oneLine = (line: string, w: number) => line === '' || measureTextWrap(line, w).lineCount === 1

function expectAllFit(lines: string[], w: number): void {
  for (const l of lines) expect(oneLine(l, w), `"${l}" @${w}`).toBe(true)
  // Joined with \n they give exactly that many lines on the firmware.
  if (lines.length > 0 && lines.every((l) => l !== '')) {
    expect(measureTextWrap(lines.join('\n'), w).lineCount).toBe(lines.length)
  }
}

describe('wrapLines', () => {
  const samples = [
    'これは日本語の長い文章で、いくつかの行に分かれて表示されるはずです。句読点の位置も確認します。',
    'The quick brown fox jumps over the lazy dog and keeps running far away.',
    'Supercalifragilisticexpialidociousnessandmoreletters in one word',
    '日本語とEnglishが混ざったmixed文章、Appleの新製品は2026年に発表された。',
    'a\n\nb',
    '「はい」と言った。そうですね！本当ですか？',
    '１２３４５６７８９０１２３４５６７８９０１２３４５６７８９０',
  ]
  for (const w of [60, 150, 300, 420, 508, 568]) {
    it(`every line fits at ${w}px`, () => {
      for (const s of samples) expectAllFit(wrapLines(s, w), w)
    })
  }

  it('empty / whitespace text gives no lines', () => {
    expect(wrapLines('', 300)).toEqual([])
    expect(wrapLines('   \n  ', 300)).toEqual([])
  })

  it('keeps explicit newlines and blank lines, drops trailing newlines', () => {
    expect(wrapLines('a\n\nb\n', 300)).toEqual(['a', '', 'b'])
  })

  it('breaks Latin at spaces, never inside a word that fits', () => {
    const lines = wrapLines('hello world again', getTextWidth('hello world') + 1)
    expect(lines).toEqual(['hello world', 'again'])
  })

  it('hard-breaks a word longer than the width', () => {
    const lines = wrapLines('x'.repeat(200), 100)
    expect(lines.length).toBeGreaterThan(1)
    expect(lines.join('')).toBe('x'.repeat(200))
  })

  it('CJK breaks anywhere and keeps every character', () => {
    const s = 'あ'.repeat(40)
    const lines = wrapLines(s, 300)
    expect(lines.join('')).toBe(s)
    expect(lines[0]).toBe('あ'.repeat(15))
  })

  it('kinsoku: a line never starts with 。、」', () => {
    for (let n = 1; n < 40; n++) {
      const s = `${'あ'.repeat(n)}。${'い'.repeat(20)}、「う」`
      for (const l of wrapLines(s, 300).slice(1)) expect(['。', '、', '」']).not.toContain(l[0])
    }
  })
})

describe('glyphs and markdown', () => {
  it('replaces characters missing from the firmware font with ?', () => {
    expect(sanitizeGlyphs('注意⚠です')).toBe('注意?です')
    expect(sanitizeGlyphs('a\tb\r\nc​d')).toBe('a b\ncd')
  })

  it('strips markdown markers and URLs', () => {
    expect(stripMarkdown('**太字** と `code`')).toBe('太字 と code')
    expect(stripMarkdown('# 見出し\n- 項目1\n- 項目2')).toBe('見出し\n項目1\n項目2')
    expect(stripMarkdown('[リンク](https://example.com) 参照 https://example.com/x?key=1')).toBe('リンク 参照')
    expect(stripMarkdown('1. 一つ目\n2. 二つ目')).toBe('一つ目\n二つ目')
    expect(prepareCueText('*強調*⚠')).toBe('強調?')
  })
})

describe('fitting helpers', () => {
  it('fitLine/ellipsize cut with … and fit', () => {
    const s = 'あ'.repeat(50)
    const f = fitLine(s, 300)
    expect(f.endsWith(ELLIPSIS)).toBe(true)
    expect(fits(f, 300)).toBe(true)
    expect(fitLine('short', 300)).toBe('short')
    expect(ellipsize('abc', 300)).toBe(`abc${ELLIPSIS}`)
    expect(fitLine('abc', 1)).toBe('')
  })

  it('headLines marks a cut with …', () => {
    const lines = wrapLines('あ'.repeat(100), 300)
    const h = headLines(lines, 3, 300)
    expect(h).toHaveLength(3)
    expect(h[2]?.endsWith(ELLIPSIS)).toBe(true)
    expect(headLines(['a'], 3, 300)).toEqual(['a'])
  })

  it('paginate head-first with n/m marker; tailLines keeps the newest', () => {
    expect(paginate(['1', '2', '3', '4'], 3)).toEqual([['1', '2', '3'], ['4']])
    expect(paginate([], 3)).toEqual([[]])
    expect(pageMarker(0, 2)).toBe('1/2')
    expect(tailLines(['a', 'b', 'c'], 2)).toEqual(['b', 'c'])
    expect(tailLines(['a'], 0)).toEqual([])
  })
})

describe('composeStatus (SPEC §5.2, A25)', () => {
  const longest = Object.values(STATUS_TEXT).reduce((a, b) => (getTextWidth(b) > getTextWidth(a) ? b : a))
  const mode16 = '長いカスタムモード名前テストです１６'.slice(0, 16)

  for (const w of WIDTHS) {
    it(`never cuts the status at ${w}`, () => {
      const width = statusInnerWidth(w)
      for (const st of Object.values(STATUS_TEXT)) {
        for (const mode of [mode16, 'x'.repeat(30), '会話', '']) {
          const out = composeStatus(st, mode, width)
          expect(out.startsWith(st)).toBe(true)
          expect(fits(out, width), out).toBe(true)
          const rest = out.slice(st.length)
          if (rest !== '') {
            const shown = Array.from(rest.trim().replace(ELLIPSIS, ''))
            expect(shown.length).toBeGreaterThanOrEqual(2)
          }
        }
      }
      expect(composeStatus(longest, mode16, width).startsWith(longest)).toBe(true)
    })
  }

  it('mode gets the rest with …, omitted when < 2 chars fit', () => {
    const st = '● 認識中'
    const w = getTextWidth(`${st}　会話`)
    expect(composeStatus(st, '会話', w)).toBe(`${st}　会話`)
    const cut = composeStatus(st, 'あいうえおかきくけこ', statusInnerWidth('narrow') - 150)
    expect(cut.endsWith(ELLIPSIS)).toBe(true)
    expect(composeStatus(st, 'あいうえお', getTextWidth(`${st}　あ…`))).toBe(st)
    expect(composeStatus(null, '会話', 300)).toBe('会話')
    expect(composeStatus(null, '', 300)).toBe('')
  })
})

describe('chooseCueWidth (SPEC §5.2, A38)', () => {
  it('a 2-line cue keeps the selected narrow width', () => {
    const body = 'あ'.repeat(25)
    expect(wrapLines(body, cueInnerWidth('narrow'))).toHaveLength(2)
    expect(chooseCueWidth(body, 'narrow').width).toBe('narrow')
  })

  it('a cue needing 5 lines at narrow but 3 at medium shows at medium on 1 page', () => {
    const body = 'い'.repeat(62)
    expect(wrapLines(body, cueInnerWidth('narrow'))).toHaveLength(5)
    expect(wrapLines(body, cueInnerWidth('medium'))).toHaveLength(3)
    const fit = chooseCueWidth(body, 'narrow')
    expect(fit.width).toBe('medium')
    expect(fit.lines).toHaveLength(3)
  })

  it('a cue needing > 3 lines at wide shows at wide (paged)', () => {
    const body = 'う'.repeat(90)
    const fit = chooseCueWidth(body, 'narrow')
    expect(fit.width).toBe('wide')
    expect(paginate(fit.lines, 3).length).toBe(2)
    for (const l of fit.lines) expect(fits(l, cueInnerWidth('wide'))).toBe(true)
  })

  it('never goes below the selected width', () => {
    expect(chooseCueWidth('短い', 'medium').width).toBe('medium')
    expect(chooseCueWidth('短い', 'wide').width).toBe('wide')
  })
})
it('§109 transliterates Arabic forms and suppresses reconstructed links', () => {
  expect(sanitizeGlyphs('ﻣﺮﺣﺒﺎ')).toBe('mrHba')
  expect(prepareCueText('資料 ووو.example.com/docs')).toBe('資料 ')
})
it('§109 omits inherited Arabic vowel marks without inserting question marks', () => {
  expect(sanitizeGlyphs('مَرْحَبًا')).toBe('mrHba')
})
it('§109 removes transliterated bare links before missing glyph substitution', () => {
  expect(prepareCueText('資料 example.שלום/docs。続き')).toBe('資料 。続き')
  expect(prepareCueText('Node.js/Deno example.com𠮷続き')).toBe('Node.js/Deno example.com?続き')
})
