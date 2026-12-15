import { describe, expect, it } from 'vitest'
import { type Segment, splitSentences, TranscriptStore, toSegmentRow } from '../src/transcript/store'

const add = (s: TranscriptStore, text: string, speaker: 'self' | 'other' | 'unknown' = 'other', at = 1000) =>
  s.addFinal(text, speaker, at - 500, at, at)

describe('TranscriptStore basics', () => {
  it('empty transcript', () => {
    const s = new TranscriptStore()
    expect(s.captionLines()).toEqual([])
    expect(s.lastId).toBe(0)
    expect(s.textSince(0)).toBe('')
    expect(s.lastUtterance()).toBeNull()
    expect(s.finalsSince(0)).toEqual({ segments: [], complete: true })
  })

  it('at is strictly increasing: split segments and same-ms finals get +1 ms; kept after a checkpoint', () => {
    const s = new TranscriptStore()
    s.addFinal('あ'.repeat(4500), 'other', 0, 1000, 5000)
    s.addFinal('次', 'self', 1000, 1100, 5000)
    s.addFinal('後', 'self', 1100, 1200, 9000)
    expect(s.all().map((x) => x.at)).toEqual([5000, 5001, 5002, 5003, 9000])
    const r = TranscriptStore.fromJSON(JSON.parse(JSON.stringify(s.toJSON())))
    r.addFinal('同', 'other', 1200, 1300, 9000)
    expect(r.all().at(-1)?.at).toBe(9001)
  })

  it('final clears the partial and is emitted to onFinal', () => {
    const got: Segment[] = []
    const s = new TranscriptStore((x) => got.push(x))
    s.setPartial('こんに', 'other', 0, 10)
    expect(s.partial?.text).toBe('こんに')
    add(s, 'こんにちは。')
    expect(s.partial).toBeNull()
    expect(got.map((g) => [g.id, g.text])).toEqual([[1, 'こんにちは。']])
    expect(toSegmentRow('sess', got[0]!)).toEqual({
      sessionId: 'sess',
      at: 1000,
      text: 'こんにちは。',
      speaker: 'other',
    })
  })

  it('empty final is ignored', () => {
    const s = new TranscriptStore()
    expect(add(s, '   ')).toBeNull()
    expect(s.lastId).toBe(0)
  })

  it('a final longer than maxSegmentChars is split, never cut (persisted and in context whole)', () => {
    const got: Segment[] = []
    const s = new TranscriptStore((x) => got.push(x))
    const text = `${'あ'.repeat(1500)}。${'い'.repeat(608)}`
    expect(text.length).toBe(2109)
    const last = s.addFinal(text, 'other', 1000, 3109, 5000)
    expect(got.map((g) => g.text).join('')).toBe(text)
    expect(got.every((g) => g.text.length <= 2000)).toBe(true)
    expect(got.map((g) => g.text.length)).toEqual([1501, 608])
    expect(last).toBe(got[1])
    const f = s.finalsSince(0)
    expect(f.complete).toBe(true)
    expect(f.segments.map((g) => g.text).join('')).toBe(text)
    expect(s.droppedCount).toBe(0)
    expect(got.map((g) => [g.startMs, g.endMs])).toEqual([
      [1000, 2501],
      [2501, 3109],
    ])
    s.markUtteranceEnd()
    expect(s.lastUtterance()?.text).toBe(text)
  })

  it('long Latin finals split at whitespace and rejoin with a space', () => {
    const s = new TranscriptStore(null, { maxSegments: 10, maxChars: 100_000, maxSegmentChars: 20 })
    add(s, 'alpha beta gamma delta epsilon zeta')
    expect(s.all().map((g) => g.text)).toEqual(['alpha beta gamma', 'delta epsilon zeta'])
    s.markUtteranceEnd()
    expect(s.lastUtterance()?.text).toBe('alpha beta gamma delta epsilon zeta')
    const t = new TranscriptStore(null, { maxSegments: 10, maxChars: 100_000, maxSegmentChars: 50 })
    add(t, 'あ'.repeat(120))
    expect(t.all().map((g) => g.text.length)).toEqual([50, 50, 20])
  })

  it('records lastActivityAt from partials and finals', () => {
    const s = new TranscriptStore()
    s.setPartial('a', 'other', 0, 42)
    expect(s.lastActivityAt).toBe(42)
    add(s, 'b', 'other', 99)
    expect(s.lastActivityAt).toBe(99)
  })
})

describe('caption lines (SPEC §5.5)', () => {
  it('new line per sentence, continues an unfinished sentence of the same speaker', () => {
    const s = new TranscriptStore()
    add(s, '今日は')
    add(s, '晴れです。明日は雨？')
    add(s, 'たぶん')
    expect(s.captionLines().map((l) => l.text)).toEqual(['今日は晴れです。', '明日は雨？', 'たぶん'])
  })

  it('new line per speaker change; unknown shown as other', () => {
    const s = new TranscriptStore()
    add(s, 'えっと', 'unknown')
    add(s, 'はい', 'self')
    add(s, 'それで', 'other')
    expect(s.captionLines().map((l) => [l.speaker, l.text])).toEqual([
      ['other', 'えっと'],
      ['self', 'はい'],
      ['other', 'それで'],
    ])
  })

  it('partial continues its own last line or starts a new one', () => {
    const s = new TranscriptStore()
    add(s, '今日は')
    s.setPartial('いい天気', 'other', 0)
    expect(s.captionLines()).toEqual([{ speaker: 'other', text: '今日は', partial: 'いい天気', gapBefore: false }])
    s.setPartial('はい', 'self', 0)
    expect(s.captionLines().at(-1)).toEqual({ speaker: 'self', text: '', partial: 'はい', gapBefore: false })
    add(s, '終わり。')
    s.setPartial('次', 'other', 0)
    expect(s.captionLines().at(-1)).toEqual({ speaker: 'other', text: '', partial: '次', gapBefore: false })
  })

  it('自分の発言を隠す hides self lines from display only', () => {
    const s = new TranscriptStore()
    add(s, '質問です。', 'other')
    add(s, '私の答え。', 'self')
    add(s, '不明。', 'unknown')
    s.setPartial('私', 'self', 0)
    expect(s.captionLines({ hideSelf: true }).map((l) => l.text)).toEqual(['質問です。', '不明。'])
    expect(s.textSince(0)).toContain('私の答え。')
  })

  it('marks a recording gap before the next line', () => {
    const s = new TranscriptStore()
    add(s, '前の話')
    s.markGap(2000, 60_000)
    expect(s.captionLines().at(-1)?.gapBefore).toBe(true)
    add(s, '後の話')
    expect(s.captionLines().map((l) => [l.text, l.gapBefore])).toEqual([
      ['前の話', false],
      ['後の話', true],
    ])
  })

  it('keeps Latin words spaced when joining', () => {
    const s = new TranscriptStore()
    add(s, 'hello')
    add(s, 'world.')
    expect(s.captionLines()[0]?.text).toBe('hello world.')
  })

  it('limits to maxLines newest', () => {
    const s = new TranscriptStore()
    for (let i = 0; i < 30; i++) add(s, `文${i}。`)
    const lines = s.captionLines({ maxLines: 9 })
    expect(lines).toHaveLength(9)
    expect(lines.at(-1)?.text).toBe('文29。')
  })

  it('splitSentences keeps enders', () => {
    expect(splitSentences('はい。そうですか？ ok!')).toEqual(['はい。', 'そうですか？', 'ok!'])
  })

  it('hidden self speech keeps the boundary between the other-speaker turns around it', () => {
    const s = new TranscriptStore()
    add(s, 'それは', 'other')
    add(s, 'はい', 'self')
    add(s, '違います', 'other')
    expect(s.captionLines({ hideSelf: true }).map((l) => l.text)).toEqual(['それは', '違います'])
    expect(s.captionLines().map((l) => l.text)).toEqual(['それは', 'はい', '違います'])
    s.addFinal('ええ', 'self', 0, 0)
    s.setPartial('でも', 'other', 0)
    expect(s.captionLines({ hideSelf: true }).map((l) => [l.text, l.partial])).toEqual([
      ['それは', ''],
      ['違います', ''],
      ['', 'でも'],
    ])
  })

  it('hidden self finals do not push the visible other line out of the window', () => {
    const s = new TranscriptStore()
    add(s, '相手の発言です。', 'other')
    for (let i = 0; i < 100; i++) add(s, `自分${i}。`, 'self')
    expect(s.captionLines({ hideSelf: true }).map((l) => [l.speaker, l.text])).toEqual([['other', '相手の発言です。']])
    expect(s.captionLines({ hideSelf: true, maxLines: 3 })).toHaveLength(1)
  })

  it('a sentence merged from many finals is never cut at the window start', () => {
    const s = new TranscriptStore()
    for (const t of ['一', '二', '三', '四', '五。']) add(s, t)
    add(s, '次。')
    expect(s.captionLines({ maxLines: 2 }).map((l) => l.text)).toEqual(['一二三四五。', '次。'])
  })

  it('ASCII period and ellipsis end sentences like 。 (one terminator set)', () => {
    const s = new TranscriptStore()
    add(s, 'Hello. How are you?')
    expect(s.captionLines().map((l) => l.text)).toEqual(['Hello.', 'How are you?'])
    add(s, 'えっと…')
    add(s, 'それで')
    expect(
      s
        .captionLines()
        .map((l) => l.text)
        .slice(-2),
    ).toEqual(['えっと…', 'それで'])
  })

  it('splitSentences: decimals and dotted abbreviations stay whole; terminator runs and closers stay attached', () => {
    expect(splitSentences('It costs 3.5 dollars. OK')).toEqual(['It costs 3.5 dollars.', 'OK'])
    expect(splitSentences('U.S.A is big.')).toEqual(['U.S.A is big.'])
    expect(splitSentences('本当？！「はい。」次')).toEqual(['本当？！', '「はい。」', '次'])
    expect(splitSentences('Wait... what')).toEqual(['Wait...', 'what'])
  })
})

describe('cue engine accessors (SPEC §6)', () => {
  it('finalsSince / charsSince / textSince', () => {
    const s = new TranscriptStore()
    add(s, 'あいう', 'other')
    add(s, 'えお', 'self')
    s.setPartial('か', 'other', 0)
    expect(s.finalsSince(1).segments.map((x) => x.text)).toEqual(['えお'])
    expect(s.charsSince(0)).toBe(5)
    expect(s.charsSince(0, true)).toBe(6)
    expect(s.textSince(0, { speakerTags: true, includePartial: true })).toBe('相手: あいう\n自分: えお\n相手: か')
  })

  it('lastUtterance spans the finals since the previous utterance end', () => {
    const s = new TranscriptStore()
    add(s, 'こんにちは。')
    s.markUtteranceEnd()
    add(s, '今')
    add(s, '何時ですか？')
    s.markUtteranceEnd()
    s.markUtteranceEnd()
    expect(s.lastUtterance()).toEqual({ text: '今何時ですか？', speaker: 'other', fromId: 2, toId: 3 })
  })

  it('lastUtterance joins Latin finals with a space', () => {
    const s = new TranscriptStore()
    add(s, 'What')
    add(s, 'time is it?')
    s.markUtteranceEnd()
    expect(s.lastUtterance()?.text).toBe('What time is it?')
  })

  it('bounded memory: drops oldest finals and reports incomplete ranges', () => {
    const s = new TranscriptStore(null, { maxSegments: 3, maxChars: 1000, maxSegmentChars: 100 })
    for (let i = 1; i <= 5; i++) add(s, `s${i}`)
    expect(s.all().map((x) => x.id)).toEqual([3, 4, 5])
    expect(s.droppedCount).toBe(2)
    expect(s.finalsSince(0).complete).toBe(false)
    expect(s.finalsSince(2).complete).toBe(true)
    expect(s.finalsSince(2).segments).toHaveLength(3)
  })

  it('bounded by characters too', () => {
    const s = new TranscriptStore(null, { maxSegments: 100, maxChars: 10, maxSegmentChars: 100 })
    add(s, 'あいうえお')
    add(s, 'かきくけこ')
    add(s, 'さ')
    expect(s.all().map((x) => x.text)).toEqual(['かきくけこ', 'さ'])
  })
})

describe('checkpoint (SPEC §10)', () => {
  it('toJSON/fromJSON round-trips and keeps ids monotonic', () => {
    const s = new TranscriptStore()
    add(s, 'a。')
    s.markUtteranceEnd()
    s.markGap(1, 2)
    add(s, 'b')
    const json = JSON.parse(JSON.stringify(s.toJSON()))
    const r = TranscriptStore.fromJSON(json)
    expect(r.toJSON()).toEqual(s.toJSON())
    expect(r.addFinal('c', 'other', 0, 0, 0)?.id).toBe(3)
  })

  it('invalid snapshots yield an empty store', () => {
    expect(TranscriptStore.fromJSON({ v: 2 }).lastId).toBe(0)
    expect(TranscriptStore.fromJSON('junk').captionLines()).toEqual([])
    expect(TranscriptStore.fromJSON(null).lastId).toBe(0)
  })
})
