import { describe, expect, it } from 'vitest'
import { captionInnerWidth } from '../src/glasses/layout'
import { fits } from '../src/glasses/text'
import {
  applyQuiet,
  type CaptionOptions,
  type CaptionSegment,
  captionLines,
  INITIAL_QUIET,
  noteActivity,
  quietDeadline,
  SELF_PREFIX,
  splitSentences,
} from '../src/glasses/transcript-view'

const W = captionInnerWidth('wide')
const opts = (o: Partial<CaptionOptions> = {}): CaptionOptions => ({
  width: W,
  maxLines: 3,
  hideOwnWords: false,
  clearAfterQuietSec: 0,
  now: 0,
  ...o,
})
const other = (text: string): CaptionSegment => ({ text, speaker: 'other' })
const self = (text: string): CaptionSegment => ({ text, speaker: 'self' })

describe('splitSentences', () => {
  it('splits on ja and Latin terminators, keeps closing quotes', () => {
    expect(splitSentences('こんにちは。元気ですか？「はい。」')).toEqual(['こんにちは。', '元気ですか？', '「はい。」'])
    expect(splitSentences('Hi there. How are you? Pi is 3.14')).toEqual(['Hi there.', 'How are you?', 'Pi is 3.14'])
    expect(splitSentences('')).toEqual([])
  })
})

describe('captionLines', () => {
  it('empty transcript → no lines', () => {
    expect(captionLines({ segments: [], partial: null }, INITIAL_QUIET, opts())).toEqual([])
  })

  it('new line per sentence and per speaker; self prefixed with "> "; unknown drawn as other', () => {
    const lines = captionLines(
      { segments: [other('はい。そうです。'), self('了解'), { text: '誰か', speaker: 'unknown' }], partial: null },
      INITIAL_QUIET,
      opts({ maxLines: 9 }),
    )
    expect(lines).toEqual(['はい。', 'そうです。', `${SELF_PREFIX}了解`, '誰か'])
  })

  it('keeps the newest lines (whole-line scroll) and every line fits', () => {
    const segs = Array.from({ length: 10 }, (_, i) => other(`${i}番目の発言です。`))
    const lines = captionLines({ segments: segs, partial: other('いま話している途中') }, INITIAL_QUIET, opts())
    expect(lines).toEqual(['8番目の発言です。', '9番目の発言です。', 'いま話している途中'])
    for (const l of lines) expect(fits(l, W)).toBe(true)
  })

  it('a growing partial changes only its own lines', () => {
    const segs = [other('最初の文です。'), other('二つ目の文です。')]
    const a = captionLines({ segments: segs, partial: other('途中') }, INITIAL_QUIET, opts({ maxLines: 9 }))
    const b = captionLines(
      { segments: segs, partial: other('途中の言葉が増えた') },
      INITIAL_QUIET,
      opts({ maxLines: 9 }),
    )
    expect(a.slice(0, 2)).toEqual(b.slice(0, 2))
    expect(b[2]).toBe('途中の言葉が増えた')
  })

  it('a very long utterance wraps and shows its tail', () => {
    const long = other('あ'.repeat(500))
    const lines = captionLines({ segments: [long], partial: null }, INITIAL_QUIET, opts({ maxLines: 9 }))
    expect(lines).toHaveLength(9)
    for (const l of lines) expect(fits(l, W)).toBe(true)
  })

  it('自分の発言を隠す hides self (finals and partial) but keeps unknown', () => {
    const src = { segments: [self('私です'), { text: '不明', speaker: 'unknown' as const }], partial: self('話し中') }
    expect(captionLines(src, INITIAL_QUIET, opts({ hideOwnWords: true }))).toEqual(['不明'])
  })

  it('caption width setting narrows the column', () => {
    const narrow = captionInnerWidth('narrow')
    const lines = captionLines(
      { segments: [other('あ'.repeat(40))], partial: null },
      INITIAL_QUIET,
      opts({ width: narrow, maxLines: 9 }),
    )
    for (const l of lines) expect(fits(l, narrow)).toBe(true)
    expect(lines.length).toBeGreaterThan(1)
  })
})

describe('clear after quiet (SPEC §5.3, A27)', () => {
  it('off by default: never blanks', () => {
    const q = noteActivity(INITIAL_QUIET, 0)
    const src = { segments: [other('はい')], partial: null }
    expect(captionLines(src, applyQuiet(q, 999_999, 0, 1), opts({ now: 999_999 }))).toEqual(['はい'])
    expect(quietDeadline(q, 0)).toBeNull()
  })

  it('blanks after 5 s and shows only new speech afterwards, from a fresh line', () => {
    let q = noteActivity(INITIAL_QUIET, 1000)
    const segs = [other('前の発言')]
    expect(quietDeadline(q, 5)).toBe(6000)
    expect(captionLines({ segments: segs, partial: null }, q, opts({ clearAfterQuietSec: 5, now: 5999 }))).toEqual([
      '前の発言',
    ])
    expect(captionLines({ segments: segs, partial: null }, q, opts({ clearAfterQuietSec: 5, now: 6000 }))).toEqual([])
    q = applyQuiet(q, 6000, 5, segs.length)
    expect(q.hiddenCount).toBe(1)
    q = noteActivity(q, 9000)
    expect(
      captionLines({ segments: segs, partial: other('新しい') }, q, opts({ clearAfterQuietSec: 5, now: 9000 })),
    ).toEqual(['新しい'])
    const segs2 = [...segs, other('新しい発言')]
    expect(captionLines({ segments: segs2, partial: null }, q, opts({ clearAfterQuietSec: 5, now: 9500 }))).toEqual([
      '新しい発言',
    ])
  })

  it('applyQuiet before the deadline changes nothing', () => {
    const q = noteActivity(INITIAL_QUIET, 0)
    expect(applyQuiet(q, 4000, 5, 3)).toBe(q)
    expect(applyQuiet(INITIAL_QUIET, 100_000, 5, 3)).toBe(INITIAL_QUIET)
  })
})
it('§109 omits bare links formed in transliterated captions', () => {
  const seg = other('資料 example.שלום/docs 続き')
  for (const src of [
    { segments: [seg], partial: null },
    { segments: [], partial: seg },
  ]) {
    expect(captionLines(src, INITIAL_QUIET, opts())).toEqual(['資料 続き'])
  }
})

it.each([false, true])('marks every visible tab line at each width (translated=%s)', (translated) => {
  for (const size of ['narrow', 'medium', 'wide'] as const) {
    const width = captionInnerWidth(size)
    for (const word of ['遠隔の発言', 'WWW', '1234567890']) {
      const segment: CaptionSegment = { ...other('最初' + word.repeat(90) + '最後'), source: 'tab', translated }
      const lines = captionLines(
        { segments: [segment], partial: null },
        INITIAL_QUIET,
        opts({ width, maxLines: 3, hideOwnWords: true }),
      )
      expect(lines).toHaveLength(3)
      for (const line of lines) {
        expect(line.startsWith('タブ ')).toBe(true)
        expect(fits(line, width)).toBe(true)
      }
      expect(lines.join('')).toContain(translated ? '最初' : '最後')
      if (translated) expect(lines.at(-1)).toMatch(/…$/)
    }
  }
})
