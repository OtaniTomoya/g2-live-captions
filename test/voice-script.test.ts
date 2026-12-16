import { expect, it } from 'vitest'
import { fits } from '../src/glasses/text'
import { indexScript, ReadingPosition } from '../src/voice-script'

it.each([
  '次の説明です。新しい資料を読みます。',
  'Take the next train then change at the station.',
  '오늘은 날씨가 아주 좋습니다.',
  'नमस्ते दुनिया आज आपका स्वागत है।',
  '𠮷田の資料を開きます。',
  'Re\u0301sume\u0301 de clôture, voilà.',
])('§107 follows original words across display rows %s', (phrase) => {
  const script = indexScript(phrase + '\n次の行')
  const cursor = new ReadingPosition(script)
  cursor.hear(phrase, 'self', 1)
  expect(cursor.line).toBe(script.rows.length - 1)
  expect(script.rows.every((row) => fits('▶ ' + row, 568))).toBe(true)
})
it('§107 joins fragments but holds on speaker changes, breaks, interruptions and late results', () => {
  const cursor = new ReadingPosition(indexScript('年度末に報告します。\n最後のご案内です。'))
  cursor.hear('年度末に', 'self', 0)
  cursor.hear('報告します', 'self', 2500)
  cursor.hear('年度末に', 'self', 2700)
  cursor.hear('報告します', 'unknown', 2800)
  cursor.hear('年度末に報告します', 'other', 2900)
  cursor.hear('年度末に報告します', 'self', 2850)
  cursor.hear('年度末に', 'self', 3100)
  cursor.interrupt()
  cursor.hear('報告します', 'self', 3200)
  expect(cursor.line).toBe(0)
  cursor.hear('年度末に', 'self', 3300)
  cursor.hear('報告します', 'self', 3500)
  expect(cursor.line).toBe(1)
})
it('§107 holds on a repeated quote, honors explicit alignment and never rewinds automatically', () => {
  const line = '以上で説明を終わります'
  const cursor = new ReadingPosition(indexScript([line, line, '次の章です'].join('\n')))
  cursor.hear('質問です' + line, 'unknown', 0)
  expect(cursor.line).toBe(0)
  cursor.select(1)
  cursor.hear(line, 'self', 1)
  expect(cursor.line).toBe(2)
  cursor.hear(line, 'self', 2)
  expect(cursor.line).toBe(2)
})
it('§107 rejects distant matches and resumes after realignment', () => {
  const line = '年末までに最終報告をお届けします'
  const cursor = new ReadingPosition(indexScript('前'.repeat(300) + '\n' + line + '\n結び'))
  cursor.hear(line, 'unknown', 1)
  expect(cursor.line).toBe(0)
  cursor.select(cursor.script.rows.length - 2)
  cursor.hear(line, 'unknown', 2)
  expect(cursor.line).toBe(cursor.script.rows.length - 1)
})
it('§107 measures silence before a long second fragment, not the duration of that fragment', () => {
  const cursor = new ReadingPosition(indexScript('年度末に報告します。\n次の予定です。'))
  cursor.hear('年度末に', 'self', 1000, 0)
  cursor.hear('報告します', 'self', 3500, 1000)
  expect(cursor.line).toBe(1)
})
