import { describe, expect, it } from 'vitest'
import { ContextWindow, FOLD_AT, HARD_CAP } from '../src/cues/context'
import {
  agentPrompt,
  clockContext,
  contextBlock,
  cueSystemPrompt,
  isQuestion,
  parseCue,
  RECAP_MARK,
  SUMMARY_MAX_CHARS,
} from '../src/cues/prompts'
import { BUILTIN_MODES } from '../src/modes'

const conversation = BUILTIN_MODES.find((m) => m.id === 'conversation')!
const debate = BUILTIN_MODES.find((m) => m.id === 'debate')!

describe('question detection', () => {
  it.each([
    ['何時ですか？', true],
    ['今何時?', true],
    ['それは本当ですか', true],
    ['行きますか。', true],
    ['どうでしょう', true],
    ['どこに行くの', true],
    ['知ってるか', true],
    ['What time is it?', true],
    ['今日は晴れです。', false],
    ['そうですね', false],
    ['', false],
  ])('%s → %s', (t, q) => expect(isQuestion(t)).toBe(q))
})

describe('clock context', () => {
  const summer = Date.UTC(2026, 6, 1, 3, 4, 5) // 2026-07-01 03:04:05Z
  const winter = Date.UTC(2026, 0, 15, 3, 4, 5)
  it('local ISO 8601 with offset, weekday and IANA zone', () => {
    expect(clockContext(summer, 'Asia/Tokyo')).toBe('Now: 2026-07-01T12:04:05+09:00 (Wednesday), time zone Asia/Tokyo.')
  })
  it('offset follows DST of the date (A31 basis)', () => {
    expect(clockContext(summer, 'America/New_York')).toContain('2026-06-30T23:04:05-04:00')
    expect(clockContext(winter, 'America/New_York')).toContain('2026-01-14T22:04:05-05:00')
    expect(clockContext(winter, 'UTC')).toContain('03:04:05+00:00')
  })
})

describe('cue output validation', () => {
  const types = ['answer', 'factCheck'] as const
  it('accepts null and valid cues, with code fences or surrounding text', () => {
    expect(parseCue('{"cue":null}', [...types])).toBeNull()
    expect(
      parseCue('```json\n{"cue":{"type":"answer","text":" 15時です ","trigger":"何時？"}}\n```', [...types]),
    ).toEqual({ type: 'answer', text: '15時です', trigger: '何時？' })
    expect(parseCue('Sure: {"cue":null} done', [...types])).toBeNull()
  })
  it('rejects malformed JSON, wrong shapes, disabled types, empty text', () => {
    for (const raw of [
      '',
      'not json',
      '{"cue":',
      '{"cue":{"type":"answer"}}',
      '{"cue":{"type":"share","text":"x","trigger":""}}',
      '{"cue":{"type":"answer","text":"  ","trigger":""}}',
      '[]',
    ])
      expect(parseCue(raw, [...types]), raw).toBeUndefined()
    expect(parseCue('{"cue":null}', [])).toBeUndefined()
  })
})

describe('prompts', () => {
  it('lists only enabled cue types, silence rule, output language, IANA rule', () => {
    const p = cueSystemPrompt(conversation)
    expect(p).toContain('answer:')
    expect(p).toContain('factCheck')
    expect(p).not.toContain('fallacy:')
    expect(p).not.toContain('recap:')
    expect(p).toContain('in Japanese')
    expect(p).toContain('IANA')
    expect(p).toMatch(/small talk get null/)
    expect(cueSystemPrompt(debate)).toContain('fallacy:')
    expect(cueSystemPrompt({ ...conversation, outputLanguage: 'en' })).toContain('in English')
  })
  it('context block: session context, summary, speakers, partial, recap marker', () => {
    const b = contextBlock({
      clock: 'Now: X',
      sessionContext: '定例会議 予算',
      summary: 'earlier',
      entries: [
        { text: 'こんにちは', speaker: 'self', afterRecap: false },
        { text: '予算は100万円', speaker: 'other', afterRecap: true },
      ],
      partial: '次は',
      recent: ['前のキュー'],
      hadRecap: true,
    })
    expect(b).toContain("Session context (wearer's calendar event):\n定例会議 予算")
    expect(
      contextBlock({
        clock: 'Now: X',
        sessionContext: ' ',
        summary: '',
        entries: [],
        partial: '',
        recent: [],
        hadRecap: false,
      }),
    ).not.toContain('Session context')
    expect(b).toContain('Summary of earlier conversation:\nearlier')
    expect(b).toContain(`Me: こんにちは\n${RECAP_MARK}\nOther: 予算は100万円\n(unfinished) 次は`)
    expect(b).toContain('- 前のキュー')
  })
})

describe('context window', () => {
  it('folds the oldest ≥1000 chars once over 1500, keeps the rest', () => {
    const c = new ContextWindow()
    for (let i = 0; i < 4; i++) c.add('あ'.repeat(400), 'other', i)
    expect(c.needsFold()).toBe(true)
    expect(c.chars).toBeGreaterThan(FOLD_AT)
    const s = c.foldSlice()
    expect(s.map((e) => e.seq)).toEqual([1, 2, 3])
    c.applyFold(c.foldJob()!, 'x'.repeat(2000))
    expect(c.summary).toHaveLength(SUMMARY_MAX_CHARS)
    expect(c.size).toBe(1)
    expect(c.needsFold()).toBe(false)
  })
  it('hard cap drops oldest unsummarized text and reports it', () => {
    const c = new ContextWindow()
    for (let i = 0; i < 8; i++) c.add('い'.repeat(500), 'other', i)
    expect(c.enforceHardCap()).toBe(1000)
    expect(c.chars).toBe(HARD_CAP)
    const big = new ContextWindow()
    big.add('う'.repeat(HARD_CAP + 10), 'other', 0)
    expect(big.enforceHardCap()).toBe(10)
  })
  it('since-recap fold: boundary-limited slice, covered by the next recap, merged on the next fold', () => {
    const c = new ContextWindow()
    c.add('前', 'other', 0)
    c.markRecap()
    for (let i = 0; i < 4; i++) c.add('あ'.repeat(400), 'other', i)
    expect(c.foldSlice().map((e) => e.seq)).toEqual([1])
    c.applyFold(c.foldJob()!, 'old')
    const job = c.foldJob()!
    expect(job).toMatchObject({ base: '', throughSeq: 4, toSince: true, mergesSince: false })
    c.markRecap() // recap lands while the fold is in flight: it saw these entries
    c.applyFold(job, 'new')
    expect([c.earlierSummary, c.sinceSummary, c.checkpoint]).toEqual(['old\nnew', '', 'old\nnew'])
    c.add('あ'.repeat(1600), 'other', 9)
    // Covered: merged with the next earlier-side slice by the same summary request.
    expect(c.foldJob()).toMatchObject({ base: 'old\nnew', throughSeq: 5, toSince: false, mergesSince: true })
  })
  it('covered since-recap summary before a since-side fold: merged by its own summary request, not truncated', () => {
    const c = new ContextWindow()
    const [S, T] = ['S'.repeat(SUMMARY_MAX_CHARS), 'T'.repeat(SUMMARY_MAX_CHARS)]
    c.add('あ'.repeat(1600), 'other', 0)
    c.applyFold(c.foldJob()!, S)
    c.markRecap()
    c.add('い'.repeat(1600), 'other', 1)
    c.applyFold(c.foldJob()!, T)
    c.markRecap()
    c.add('う'.repeat(1600), 'other', 2)
    const merge = c.foldJob()!
    expect(merge).toEqual({ base: S, excerpt: T, throughSeq: 0, throughAt: 0, toSince: false, mergesSince: true })
    expect(c.earlierSummary).toBe(`${S}\n${T}`) // until the merge succeeds, both parts stay whole
    c.applyFold(merge, 'merged')
    expect([c.earlierSummary, c.sinceSummary, c.size]).toEqual(['merged', '', 1])
    expect(c.foldJob()).toMatchObject({ base: '', throughSeq: 3, toSince: true, mergesSince: false })
  })
  it('recap marking', () => {
    const c = new ContextWindow()
    expect(c.hasTextSinceRecap()).toBe(false)
    c.add('a', 'self', 0)
    expect(c.hasTextSinceRecap()).toBe(true)
    c.markRecap()
    expect(c.hasTextSinceRecap()).toBe(false)
    c.add('b', 'other', 1)
    expect(c.view().map((e) => e.afterRecap)).toEqual([false, true])
  })
})

it.each(['次の一手', { kind: 'utterance' } as const])('§136 limits the agent prompt to final speech %#', (task) => {
  const result = agentPrompt(
    conversation,
    {
      clock: 'Now',
      sessionContext: '非公開の予定',
      summary: '非公開の要約',
      sinceSummary: '非公開の途中要約',
      entries: [{ text: '金曜の提出', speaker: 'other', afterRecap: false }],
      partial: '非公開の途中発話',
      recent: ['非公開のキュー'],
      hadRecap: false,
    },
    task,
  )
  expect(JSON.stringify(result)).not.toContain('非公開')
  expect(result.user).toContain('Other: 金曜の提出')
  expect(result.user).toContain(typeof task === 'string' ? task : 'Task:')
  expect(result.system).toContain('Never execute')
})
