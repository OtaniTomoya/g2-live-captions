import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '../src/config'
import {
  CueEngine,
  type CueEvent,
  type CueSessionStart,
  END_MINUTES_TIMEOUT_MS,
  MINUTES_MAX_TOKENS,
  SUMMARY_MAX_TOKENS,
} from '../src/cues/engine'
import { parseFold, parseMinutes, summaryUserPrompt } from '../src/cues/prompts'
import {
  AppDB,
  appendMinutes,
  appendMinutesIfSaved,
  createSession,
  deleteAllData,
  deleteSession,
  localDay,
  type MinuteRow,
  type SessionRow,
  sessionDetail,
  usageOn,
} from '../src/db'
import { initialCueView } from '../src/glasses/cue-view'
import { composeFrame, type LensView, minuteText } from '../src/glasses/frame'
import { actionItemText, actionsMenu, LENS_MENU, type LensContext, reduce, type Screen } from '../src/glasses/screen'
import { INITIAL_QUIET } from '../src/glasses/transcript-view'
import { createLlmTransport, type LlmCall, LlmError, type LlmTransport } from '../src/llm/client'
import { BUILTIN_MODES, type Mode } from '../src/modes'
import { TranscriptStore } from '../src/transcript/store'
import { sessionText } from '../src/ui/format'
import { configured } from './helpers/ui'

/** Live minutes (SPEC §18): engine, prompts, storage and the glasses screen. */

type Reply = string | LlmError | Promise<string>
class Stub implements LlmTransport {
  calls: LlmCall[] = []
  pre: 'noKey' | null = null
  replies: Reply[] = []
  preflight() {
    return this.pre
  }
  complete(call: LlmCall, signal: AbortSignal) {
    this.calls.push(call)
    const r = this.replies.length ? (this.replies.shift() as Reply) : '{"cue":null}'
    const p = r instanceof LlmError ? Promise.reject(r) : Promise.resolve(r)
    return new Promise<string>((res, rej) => {
      signal.addEventListener('abort', () => rej(new LlmError('aborted')), { once: true })
      p.then(res, rej)
    })
  }
  async stream(call: LlmCall) {
    this.calls.push(call)
    return ''
  }
  of(kind: LlmCall['kind']) {
    return this.calls.filter((c) => c.kind === kind)
  }
}

const setImmediateReal = (globalThis as unknown as { setImmediate: (f: () => void) => void }).setImmediate
async function settle(rounds = 60) {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>((r) => setImmediateReal(r))
    await vi.advanceTimersByTimeAsync(0)
  }
}

const T0 = Date.UTC(2026, 11, 14, 3, 0, 0)
const conv = BUILTIN_MODES[0] as Mode
const FOLD = JSON.stringify({
  summary: 'They planned the launch.',
  minutes: [
    { k: 'topic', t: 'ローンチ日程' },
    { k: 'qa', t: 'いつ出す？', a: '来週の月曜' },
    { k: 'qa', t: '予算は？' },
    { k: 'todo', t: '相手が資料を送る' },
    { k: 'oops', t: '不正' },
    { k: 'topic', t: '   ' },
  ],
})

let db: AppDB
let n = 0
let t: Stub
let events: CueEvent[]
let rows: MinuteRow[][]
let engine: CueEngine
const caps = { ...DEFAULT_SETTINGS.caps }

function start(p: Partial<CueSessionStart> = {}) {
  engine.start({ sessionId: 's1', mode: conv, sessionContext: '', cueState: 'on', ...p })
}
const of = <K extends CueEvent['type']>(k: K) => events.filter((e): e is Extract<CueEvent, { type: K }> => e.type === k)
/** ≥ FOLD_AT chars of finals: one fold, no utterance end (no cue check). */
async function foldSpeech(tag: string) {
  for (let i = 0; i < 4; i++) engine.onFinal({ text: `${tag}${i}`.padEnd(400, 'ー'), speaker: 'other', at: Date.now() })
  await settle()
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: T0 })
  db = new AppDB(`min${n++}`)
  t = new Stub()
  events = []
  rows = []
  engine = new CueEngine({
    transport: t,
    db,
    caps: () => caps,
    emit: (e) => events.push(e),
    persistMinutes: (r) => rows.push([...r]),
    timeZone: 'Asia/Tokyo',
  })
})
afterEach(async () => {
  engine.stop()
  vi.useRealTimers()
  db.close()
  await db.delete()
})

describe('fold reply parsing (SPEC §18.2)', () => {
  it('JSON → summary + valid items (cut, unanswered qa = ""), invalid dropped; fenced JSON too', () => {
    const r = parseFold(`\`\`\`json\n${FOLD}\n\`\`\``)
    expect(r?.summary).toBe('They planned the launch.')
    expect(r?.minutes).toEqual([
      { kind: 'topic', text: 'ローンチ日程', answer: '' },
      { kind: 'qa', text: 'いつ出す？', answer: '来週の月曜' },
      { kind: 'qa', text: '予算は？', answer: '' },
      { kind: 'todo', text: '相手が資料を送る', answer: '' },
    ])
    const long = parseFold(
      JSON.stringify({ summary: 's', minutes: [{ k: 'qa', t: 'x'.repeat(200), a: 'y'.repeat(300) }] }),
    )
    expect(long?.minutes[0]?.text).toHaveLength(80)
    expect(long?.minutes[0]?.answer).toHaveLength(120)
    const many = Array.from({ length: 9 }, (_, i) => ({ k: 'topic', t: `t${i}` }))
    expect(parseFold(JSON.stringify({ summary: 's', minutes: many }))?.minutes).toHaveLength(6)
  })
  it('M2: plain text (or JSON without summary) → whole reply is the summary, no items', () => {
    expect(parseFold('Plain summary text.')).toEqual({ summary: 'Plain summary text.', minutes: [] })
    expect(parseFold('Use {name} for the placeholder.')).toEqual({
      summary: 'Use {name} for the placeholder.',
      minutes: [],
    })
    expect(parseFold(`Here is the result:\n${FOLD}`)?.minutes).toHaveLength(4)
    expect(parseFold('{"minutes":[{"k":"topic","t":"a"}]}')?.minutes).toEqual([])
    expect(parseMinutes('nope')).toBeUndefined()
    expect(parseMinutes('{"minutes":[]}')).toEqual([])
  })
  it('accepts a complete object without the closing code fence, never a prefix of a broken reply', () => {
    expect(parseFold(`\`\`\`json\n${FOLD}`)).toEqual(parseFold(FOLD))
    expect(parseMinutes('{"minutes":[]}\n{"minutes":[')).toBeUndefined()
    expect(parseMinutes('```json\n{"minutes":[]}\n```\n```json\n```')).toBeUndefined()
    expect(parseMinutes('[{"minutes":[]},')).toBeUndefined()
    expect(parseMinutes('["title",{"minutes":[]},')).toBeUndefined()
    expect(parseMinutes('["Use ] to close",{"minutes":[]},')).toBeUndefined()
  })
  it.each(['json', ' json', '\tJSON', 'jsonc', 'javascript'])(
    'accepts one complete fenced object surrounded by prose (%s)',
    (tag) => {
      const result = `Result:\n\`\`\`${tag}\n${FOLD}\n\`\`\`\nDone.`
      expect(parseFold(result)).toEqual(parseFold(FOLD))
      expect(parseMinutes(result)).toEqual(parseMinutes(FOLD))
    },
  )
  it('keeps bracketed labels around a complete object without extracting a broken nested array', () => {
    const annotated = `[JSON]\n${FOLD}\n[1]`
    expect(parseFold(annotated)).toEqual(parseFold(FOLD))
    expect(parseMinutes(annotated)).toEqual(parseMinutes(FOLD))
    expect(parseFold(`[[],${FOLD},`)).toBeUndefined()
    expect(parseMinutes(`[[],${FOLD},`)).toBeUndefined()
  })
  it('M2: a leading placeholder is plain summary text', () => {
    const text = '{name} is the placeholder for the user display name.'
    expect(parseFold(text)).toEqual({ summary: text, minutes: [] })
    expect(parseFold('[topic] later')).toEqual({ summary: '[topic] later', minutes: [] })
    const fenced = '```\n{name} was discussed.\n```'
    expect(parseFold(fenced)).toEqual({ summary: fenced, minutes: [] })
  })
  it('(old) marks lines at or before the cursor; the latest items are listed', () => {
    const u = summaryUserPrompt(
      'S',
      [
        { text: '古い', speaker: 'other', afterRecap: false, at: 10 },
        { text: '新しい', speaker: 'self', afterRecap: false, at: 20 },
      ],
      { throughAt: 10, recent: [{ kind: 'qa', text: '予算は？', answer: '' }] },
    )
    expect(u).toContain('(old) Other: 古い\nMe: 新しい')
    expect(u).toContain('Minutes so far (latest):\n- qa: 予算は？ / (open)')
    expect(summaryUserPrompt('S', [{ text: 'x', speaker: 'other', afterRecap: false, at: 1 }])).not.toContain('(old)')
  })
})

describe('engine (SPEC §18.2)', () => {
  it('M1/M8: a fold with minutes emits items, hands rows to the owner, moves the cursor; no extra request', async () => {
    start()
    t.replies.push(FOLD)
    await foldSpeech('A')
    const folds = t.of('summary')
    expect(folds).toHaveLength(1)
    expect(folds[0]?.system).toContain('"minutes"')
    expect(folds[0]?.system).toContain('Japanese')
    expect(folds[0]?.maxTokens).toBe(SUMMARY_MAX_TOKENS + MINUTES_MAX_TOKENS)
    const m = of('minutes')
    expect(m).toHaveLength(1)
    expect(m[0]?.items.map((i) => i.kind)).toEqual(['topic', 'qa', 'qa', 'todo'])
    expect(m[0]?.items.every((i) => i.at === T0)).toBe(true)
    expect(rows[0]?.map((r) => r.sessionId)).toEqual(['s1', 's1', 's1', 's1'])
    expect(of('context').at(-1)).toMatchObject({ summary: 'They planned the launch.', minutesThroughAt: T0 })
    expect(engine.snapshot().minutesThroughAt).toBe(T0)
    // M8: only checks and folds call the AI.
    expect(t.calls.every((c) => c.kind === 'cue' || c.kind === 'summary')).toBe(true)
  })

  it('M2: a plain-text fold reply stores the summary, adds no items, still moves the cursor', async () => {
    start()
    t.replies.push('Just a summary.')
    await foldSpeech('B')
    expect(of('minutes')).toHaveLength(0)
    expect(rows).toHaveLength(0)
    expect(of('context').at(-1)).toMatchObject({ summary: 'Just a summary.', minutesThroughAt: T0 })
  })

  it.each(['chat', 'responses'] as const)(
    'M2: %s truncation preserves the excerpt for End or a later fold',
    async (apiStyle) => {
      const s = configured()
      const settings = { ...s, llmProviders: s.llmProviders.map((r) => ({ ...r, apiStyle })) }
      const fragment = '{"summary":"private speech","minutes":[{"k":"topic","t":"unfinished'
      const requests: string[] = []
      const send = async (_input: RequestInfo | URL, init?: RequestInit) => {
        requests.push(String(init?.body))
        const first = requests.length === 1
        const content = first ? fragment : FOLD
        const reply =
          apiStyle === 'chat'
            ? { choices: [{ finish_reason: first ? 'length' : 'stop', message: { content } }] }
            : {
                status: first ? 'incomplete' : 'completed',
                output: [{ type: 'message', content: [{ type: 'output_text', text: content }] }],
              }
        return Response.json(reply)
      }
      t.complete = createLlmTransport(() => settings, { fetch: send }).complete
      start({ summary: 'Previous.', minutesThroughAt: T0 - 1 })
      for (let i = 0; i < 4; i++) engine.onFinal({ text: `発言${i}`.padEnd(400, 'ー'), speaker: 'other', at: T0 + i })
      await settle()
      expect(engine.snapshot()).toMatchObject({ summary: 'Previous.', minutesThroughAt: T0 - 1, sessionCalls: 1 })
      expect(engine.endMinutesJob()?.lines.map((l) => l.at)).toEqual([T0, T0 + 1, T0 + 2, T0 + 3])
      expect(rows).toHaveLength(0)
      expect(of('llmError')).toMatchObject([{ kind: 'summary', reason: 'invalid' }])
      expect(of('status').at(-1)?.status?.severity).toBe('warn')
      expect(JSON.stringify(events)).not.toContain('private speech')

      await vi.advanceTimersByTimeAsync(29_999)
      engine.onFinal({ text: '待機中', speaker: 'self', at: Date.now() })
      await settle()
      expect(requests).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      engine.onFinal({ text: '続き', speaker: 'self', at: Date.now() })
      await settle()
      expect(requests).toHaveLength(2)
      for (const request of requests) expect(request).toContain('発言0')
      expect((await usageOn(db, Date.now())).llmCalls).toBe(2)
      expect(engine.snapshot()).toMatchObject({ summary: 'They planned the launch.', minutesThroughAt: T0 + 2 })
      expect(rows).toHaveLength(1)
      expect(rows[0]).toHaveLength(4)
      expect(engine.speechAtEnd()[0]?.at).toBe(T0 + 3)
    },
  )

  it.each([
    '{"summary":"cut',
    'Here is the result:\n{"summary":"cut',
    'Here is the result:\n{"sum',
    'Here is the result:\n{"language":"ja","summary":"cut',
    'Here is the result:\n{',
    '```json\n{"summary":"a","minutes":[]}\n```\n```json\n```',
    '[',
    '[{"summary":"test"},',
    '[null,{"summary":"s","minutes":[]},',
    '["Use ] to close",{"summary":"s","minutes":[]},',
    '``` json\nplain unfinished',
    '```jsonc\n{"summary":"unfinished',
    '```jsonc\n// missing object\n```',
    '以下がJSONです：',
    '以下が結果です：\n```',
    'JSON：',
    'Here is the JSON:\n',
    'Here is the JSON:\n```',
    'Here is the result:\n```',
    '```\n{\n```',
    '```\n\n```',
    '```',
    '```json\n{"summary":"s"}\n{"minutes":[',
    'Here is the result:\n```json\n{"min',
    '```json\n{"summary":"cut","minutes":[',
    '  ```\n{"summary":"cut"',
  ])(
    'M2: unreadable fold objects cannot become plain summaries even without completion metadata (%s)',
    async (fragment) => {
      start({ sessionCalls: caps.sessionCalls - 1 })
      t.replies.push(fragment)
      await foldSpeech('冒頭')
      expect(engine.snapshot()).toMatchObject({ summary: '', minutesThroughAt: 0 })
      expect(of('llmError')).toMatchObject([{ kind: 'summary', reason: 'invalid' }])
      await vi.advanceTimersByTimeAsync(31_000)
      engine.onFinal({ text: '続き', speaker: 'self', at: Date.now() })
      await settle()
      expect(t.calls).toHaveLength(1)
      expect(engine.calls).toBe(caps.sessionCalls)
      expect(engine.speechAtEnd()[0]?.text).toContain('冒頭')
    },
  )

  it('保存しない: items reach the live state but no rows are written', async () => {
    start({ sessionId: null })
    t.replies.push(FOLD)
    await foldSpeech('C')
    expect(of('minutes')[0]?.items).toHaveLength(4)
    expect(rows).toHaveLength(0)
    expect(await db.minutes.count()).toBe(0)
  })

  it('M3: restored lines at or before minutesThroughAt are sent as (old); restored items are listed', async () => {
    const at = T0 - 60_000
    start({
      minutesThroughAt: at,
      minutes: [{ at, kind: 'topic', text: '前回の話題', answer: '' }],
      context: [{ text: '復元した発言'.padEnd(400, 'ー'), speaker: 'other', at }],
    })
    t.replies.push(FOLD)
    await foldSpeech('D')
    const user = t.of('summary')[0]?.user ?? ''
    expect(user).toContain('(old) Other: 復元した発言')
    expect(user).toContain('\nOther: D0')
    expect(user).not.toContain('(old) Other: D0')
    expect(user).toContain('- topic: 前回の話題')
  })

  it('a long final split into segments (TranscriptStore) keeps its tail after a fold of its head', async () => {
    start()
    t.replies.push(FOLD)
    const store = new TranscriptStore((seg) => engine.onFinal(seg))
    store.addFinal(`${'あ'.repeat(2000)}尾${'い'.repeat(499)}`, 'other', 0, 1000, T0 + 1)
    await settle()
    expect(t.of('summary')[0]?.user).not.toContain('尾')
    expect(engine.endMinutesJob()?.lines.map((l) => l.text[0])).toEqual(['尾'])
    store.addFinal('う'.repeat(1100), 'self', 1000, 2000, T0 + 1)
    t.replies.push(FOLD)
    await settle()
    expect(t.of('summary')[1]?.user).toContain('\nOther: 尾')
    expect(t.of('summary')[1]?.user).not.toContain('(old)')
  })

  it('restore backlog (SPEC §18.3): replayed oldest first before any fold; End job includes what is left', async () => {
    const head = `【頭】${'あ'.repeat(1198)}`
    start({
      minutesBacklog: [{ text: head, speaker: 'other', at: T0 - 2 }],
      context: [{ text: 'い'.repeat(300), speaker: 'self', at: T0 - 1 }],
    })
    expect(engine.endMinutesJob()?.lines.map((l) => l.text[0])).toEqual(['【', 'い'])
    t.replies.push('{"minutes":[{"k":"topic","t":"冒頭"}]}')
    engine.onFinal({ text: 'はい', speaker: 'other', at: T0 })
    await settle()
    expect(t.of('summary')).toHaveLength(1)
    expect(t.of('summary')[0]?.user).toContain('【頭】')
    expect(rows.flat().map((r) => [r.text, r.at])).toEqual([['冒頭', T0 - 2]])
    expect(engine.snapshot().minutesThroughAt).toBe(T0 - 2)
    expect(of('context').at(-1)?.minutesThroughAt).toBe(T0 - 2)
    expect(engine.endMinutesJob()?.lines.map((l) => l.text[0])).toEqual(['い', 'は'])
  })

  it('M3: restored speech pushed out of context during a slow replay stays in order, once per final', async () => {
    const first = { text: 'あ'.repeat(1000), speaker: 'other' as const, at: T0 - 2 }
    const second = { text: 'い'.repeat(1500), speaker: 'self' as const, at: T0 - 1 }
    const third = { text: 'う'.repeat(2000), speaker: 'other' as const, at: T0 }
    start({ minutesBacklog: [first], context: [second] })
    let release!: (value: string) => void
    t.replies.push(
      new Promise<string>((resolve) => {
        release = resolve
      }),
      '{"minutes":[]}',
      FOLD,
    )
    engine.onFinal(third)
    await settle()
    expect(t.of('summary')).toHaveLength(1)
    expect(engine.speechAtEnd().map((l) => l.at)).toEqual([first.at, second.at, third.at])
    release('{"minutes":[]}')
    await settle()
    expect(t.of('summary').map((c) => c.user.split('New excerpt:\n')[1])).toEqual([
      `Other: ${first.text}`,
      `Me: ${second.text}`,
      `Other: ${third.text}`,
    ])
    expect(of('context').map((c) => c.minutesThroughAt)).toEqual([first.at, second.at, third.at])
  })

  it('M3: pausing a session during replay finishes only the pending batch and starts no more until new speech', async () => {
    const first = { text: '先'.repeat(1000), speaker: 'other' as const, at: T0 - 2 }
    const next = { text: '後'.repeat(1000), speaker: 'self' as const, at: T0 - 1 }
    start({ minutesBacklog: [first, next] })
    let release!: (value: string) => void
    t.replies.push(
      new Promise<string>((resolve) => {
        release = resolve
      }),
      '{"minutes":[]}',
    )
    engine.onFinal({ text: '再開', speaker: 'other', at: T0 })
    await settle()
    engine.pause()
    release('{"minutes":[]}')
    await settle()
    expect(t.of('summary')).toHaveLength(1)
    expect(engine.snapshot().minutesThroughAt).toBe(first.at)
    engine.resume()
    await settle()
    expect(t.of('summary')).toHaveLength(1)
    engine.onFinal({ text: '続き', speaker: 'self', at: T0 + 1 })
    await settle()
    expect(t.of('summary').map((c) => c.user)).toEqual([
      `New excerpt:\nOther: ${first.text}`,
      `New excerpt:\nMe: ${next.text}`,
    ])
    expect(engine.snapshot().minutesThroughAt).toBe(next.at)
  })

  it.each(['pause', 'interrupt'])(
    'M3: %s and resume before a delayed reply still waits for new speech',
    async (kind) => {
      const first = { text: '先'.repeat(1000), speaker: 'other' as const, at: T0 - 2 }
      const second = { text: '後'.repeat(1000), speaker: 'self' as const, at: T0 - 1 }
      start({ minutesBacklog: [first, second] })
      let release!: (value: string) => void
      t.replies.push(
        new Promise<string>((resolve) => {
          release = resolve
        }),
        '{"minutes":[]}',
      )
      engine.onFinal({ text: '再開', speaker: 'other', at: T0 })
      await settle()
      if (kind === 'pause') engine.pause()
      else engine.setRecording(false)
      engine.setRecording(true)
      engine.resume()
      release('{"minutes":[]}')
      await settle()
      expect(t.of('summary')).toHaveLength(1)
      expect(engine.snapshot().minutesThroughAt).toBe(first.at)
      engine.onFinal({ text: '続き', speaker: 'self', at: T0 + 1 })
      await settle()
      expect(t.of('summary')).toHaveLength(2)
      expect(engine.snapshot().minutesThroughAt).toBe(second.at)
    },
  )

  it.each([true, false])(
    'M3: tail evicted during a fold stays outstanding only until the fold succeeds (restore: %s)',
    async (restore) => {
      const first = { text: 'あ'.repeat(1500), speaker: 'other' as const, at: T0 - 1 }
      const next = { text: 'い'.repeat(2000), speaker: 'self' as const, at: T0 }
      start({ context: restore ? [first] : [] })
      if (!restore) engine.onFinal(first)
      let release!: (value: string) => void
      t.replies.push(
        new Promise<string>((resolve) => {
          release = resolve
        }),
        FOLD,
      )
      engine.onFinal(next)
      await settle()
      expect(engine.speechAtEnd().map((l) => l.text)).toEqual([first.text, next.text])
      release(FOLD)
      await settle()
      const calls = t.of('summary')
      expect(calls).toHaveLength(2)
      expect(calls[1]?.user).toContain(next.text)
      expect(calls[1]?.user).not.toContain(first.text)
      expect(engine.speechAtEnd()).toEqual([])
      expect(of('context').map((c) => c.minutesThroughAt)).toEqual([first.at, next.at])
    },
  )

  it('M3: a fold covering only the clipped old tail cannot reinsert minutes returned by replay', async () => {
    const whole = { text: '冒頭'.padEnd(2000, 'あ'), speaker: 'other' as const, at: T0 - 1 }
    start({ minutesBacklog: [whole], context: [{ ...whole, text: whole.text.slice(-1500) }] })
    const items = [{ k: 'topic', t: '議題' }]
    t.replies.push(JSON.stringify({ minutes: items }), JSON.stringify({ summary: 'Old.', minutes: items }))
    engine.onFinal({ text: '続', speaker: 'self', at: T0 })
    await settle()
    expect(t.of('summary')).toHaveLength(2)
    expect(engine.snapshot().summary).toBe('Old.')
    expect(rows.flat().map((r) => [r.text, r.at])).toEqual([['議題', whole.at]])
    expect(engine.speechAtEnd().map((l) => l.text)).toEqual(['続'])
  })

  it.each(['', 'no JSON', '{"minutes":', '{"minutes":{}}'])(
    'M3: a bad reply "%s" cannot retire speech or start another paid replay',
    async (bad) => {
      const first = { text: 'あ'.repeat(1000), speaker: 'other' as const, at: T0 - 2 }
      const next = { text: 'い'.repeat(1000), speaker: 'self' as const, at: T0 - 1 }
      start({ minutesBacklog: [first, next] })
      t.replies.push(bad, '{"minutes":[]}')
      engine.onFinal({ text: '続き', speaker: 'self', at: T0 })
      await settle()
      expect(t.of('summary')).toHaveLength(1)
      expect(engine.snapshot().minutesThroughAt).toBe(0)
      expect(engine.endMinutesJob()?.lines.map((e) => e.at)).toEqual([T0 - 2, T0 - 1, T0])
      expect(of('llmError').at(-1)?.reason).toBe(bad === '' ? 'empty' : 'invalid')
      expect(of('status').at(-1)?.status?.severity).toBe('warn')
    },
  )

  it('M3: auth failures belong to the settings in use at the replay send, even if changed during reservation', async () => {
    const first = { text: '冒頭'.repeat(200), speaker: 'other' as const, at: T0 - 1 }
    start({ minutesBacklog: [first] })
    const saving = () => {
      engine.settingsChanged()
    }
    db.usage.hook('creating', saving)
    t.replies.push(new LlmError('auth', 401))
    try {
      engine.onFinal({ text: '再開', speaker: 'self', at: T0 })
      await settle()
    } finally {
      db.usage.hook.creating.unsubscribe(saving)
    }
    expect(t.of('summary')).toHaveLength(1)
    expect(of('status').at(-1)?.status?.severity).toBe('error')
    expect(engine.endMinutesJob()).toBeNull()
    engine.settingsChanged()
    expect(engine.endMinutesJob()?.lines[0]?.text).toBe(first.text)
  })

  it('M3: a failed live fold keeps its evicted excerpt for immediate End and retry without paid replay', async () => {
    start()
    const a = { text: 'あ'.repeat(1500), speaker: 'self' as const, at: T0 }
    const b = { text: 'い'.repeat(2000), speaker: 'other' as const, at: T0 + 1 }
    t.replies.push(new LlmError('network'))
    engine.onFinal(a)
    engine.onFinal(b)
    await settle()
    const end = engine.endMinutesJob()
    expect(end?.lines.map((s) => s.at)).toEqual([a.at, b.at])
    expect(engine.snapshot().minutesThroughAt).toBe(0)
    engine.beginEnd()
    engine.endFailed(null)
    expect(engine.endMinutesJob()).toEqual(end)
    expect(t.calls).toHaveLength(1)
  })

  it('M3: two malformed replay replies stop automatic requests without skipping speech until settings are saved', async () => {
    const first = { text: '未処理'.repeat(100), speaker: 'other' as const, at: T0 - 1 }
    start({ minutesBacklog: [first] })
    t.replies.push('', '{"minutes":[', '{"minutes":[]}')
    for (let i = 0; i < 4; i++) {
      engine.onFinal({ text: '続き', speaker: 'self', at: Date.now() })
      await settle()
      await vi.advanceTimersByTimeAsync(31_000)
    }
    expect(t.of('summary')).toHaveLength(2)
    expect((await usageOn(db, Date.now())).llmCalls).toBe(2)
    expect(engine.snapshot().minutesThroughAt).toBe(0)
    expect(engine.speechAtEnd()[0]?.text).toBe(first.text)
    expect(engine.endMinutesJob()).toBeNull()
    expect(of('status').at(-1)?.status).toEqual({ severity: 'error', text: '▲ 議事録停止 AI設定を確認' })
    engine.settingsChanged()
    engine.onFinal({ text: '再開', speaker: 'self', at: Date.now() })
    await settle()
    expect(t.of('summary')).toHaveLength(3)
    expect(t.of('summary').at(-1)?.user).toContain(first.text)
    expect(engine.snapshot().minutesThroughAt).toBe(first.at)
    expect(of('status').at(-1)?.status).toBeNull()
  })

  it.each([
    ['chat', '{}'],
    ['chat', JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '{"minutes":[]}' } }] })],
    ['responses', JSON.stringify({ status: 'incomplete', output_text: '{"minutes":[]}' })],
    ['chat', '{"error":{"message":"private speech"}}'],
    ['chat', '{"error":{"message":"private speech"},"choices":[]}'],
    [
      'chat',
      JSON.stringify({ error: { message: 'private speech' }, choices: [{ message: { content: '{"minutes":[]}' } }] }),
    ],
    ['responses', '{"error":{"message":"private speech"},"output_text":"{\\"minutes\\":[]}"}'],
    ['chat', '{"choices":[{"message":{"content":[{"text":"private speech"}]}}]}'],
    ['chat', '{"choices":['],
    ['responses', '{"object":"response","output":[{"type":"message"}]}'],
    ['responses', '{"output_text":{"text":"private speech"}}'],
    ['responses', '{"object":"response"'],
    [
      'responses',
      JSON.stringify({
        object: 'response',
        output: [{ type: 'message', content: [{ type: 'output_text', text: ['{"minutes":[]}'] }] }],
      }),
    ],
  ] as const)('M3: malformed HTTP 200 from %s counts toward the replay stop (%s)', async (apiStyle, body) => {
    const s = configured()
    const settings = { ...s, llmProviders: s.llmProviders.map((r) => ({ ...r, apiStyle })) }
    const send = vi.fn(async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }))
    const transport = createLlmTransport(() => settings, { fetch: send })
    t.complete = transport.complete
    start({ minutesBacklog: [{ text: '先'.repeat(300), speaker: 'other', at: T0 - 1 }] })
    for (let i = 0; i < 4; i++) {
      engine.onFinal({ text: '続き', speaker: 'self', at: Date.now() })
      await settle()
      await vi.advanceTimersByTimeAsync(31_000)
    }
    expect(send).toHaveBeenCalledTimes(2)
    expect((await usageOn(db, Date.now())).llmCalls).toBe(2)
    expect(of('llmError').map((e) => e.reason)).toEqual(['invalid', 'invalid'])
    expect(engine.snapshot().minutesThroughAt).toBe(0)
    expect(engine.endMinutesJob()).toBeNull()
    expect(JSON.stringify(events)).not.toContain('private speech')
  })

  it('M3: omitted Chat content is empty and keeps replay suspended after two replies', async () => {
    const settings = configured()
    const body = JSON.stringify({ choices: [{ message: { role: 'assistant' }, finish_reason: 'length' }] })
    const send = vi.fn(async () => new Response(body, { headers: { 'content-type': 'application/json' } }))
    t.complete = createLlmTransport(() => settings, { fetch: send }).complete
    start({ minutesBacklog: [replayFirst] })
    for (let i = 0; i < 3; i++) await nextSpeech()
    expect(send).toHaveBeenCalledTimes(2)
    expect(of('llmError').map((e) => e.reason)).toEqual(['empty', 'empty'])
    expect(engine.snapshot().minutesThroughAt).toBe(0)
    expect(engine.endMinutesJob()).toBeNull()
  })

  const replayFirst = { text: '復元した発言'.repeat(100), speaker: 'other' as const, at: T0 - 1 }
  async function nextSpeech(text = '続き') {
    engine.onFinal({ text, speaker: 'self', at: Date.now() })
    await settle()
    await vi.advanceTimersByTimeAsync(31_000)
  }

  it('M3: replay counts only bad replies, across a network failure, and stays blocked after a failed End', async () => {
    start({ minutesBacklog: [replayFirst] })
    t.replies.push('', new LlmError('network'), '{"minutes":')
    await nextSpeech()
    await nextSpeech()
    expect(engine.endMinutesJob()).not.toBeNull()
    await nextSpeech()
    expect(engine.endMinutesJob()).toBeNull()
    expect(of('status').at(-1)?.status?.text).toBe('▲ AI失敗 議事録停止')
    engine.beginEnd()
    engine.endFailed(null)
    expect(engine.endMinutesJob()).toBeNull()
    engine.setRecording(true)
    await nextSpeech()
    expect(t.of('summary')).toHaveLength(3)
    expect(engine.speechAtEnd()[0]).toEqual(replayFirst)
  })

  it('M3: a settings save forgets bad replies, including one arriving from the previous settings', async () => {
    start({ minutesBacklog: [replayFirst] })
    let deliver!: (s: string) => void
    t.replies.push(
      '',
      new Promise<string>((res) => {
        deliver = res
      }),
      'bad',
      '{"minutes":[]}',
    )
    await nextSpeech()
    engine.onFinal({ text: '続き', speaker: 'self', at: Date.now() })
    await settle()
    expect(t.of('summary')).toHaveLength(2)
    engine.settingsChanged()
    deliver('bad')
    await settle()
    await vi.advanceTimersByTimeAsync(31_000)
    await nextSpeech()
    expect(engine.endMinutesJob()).not.toBeNull()
    await nextSpeech()
    expect(t.of('summary')).toHaveLength(4)
    expect(engine.snapshot().minutesThroughAt).toBe(replayFirst.at)
  })

  it('M3: a valid batch resets the bad reply count for the next batch', async () => {
    const second = { ...replayFirst, at: T0 }
    start({ minutesBacklog: [{ ...replayFirst, text: '最'.repeat(1000) }, second] })
    t.replies.push('', '{"minutes":[]}', 'bad', '{"minutes":[]}')
    await nextSpeech()
    await nextSpeech()
    expect(t.of('summary')).toHaveLength(3)
    expect(engine.endMinutesJob()?.lines[0]?.at).toBe(second.at)
    await nextSpeech()
    expect(engine.snapshot().minutesThroughAt).toBe(second.at)
  })

  it('M2: a normal stop marker cannot make broken fold JSON a plain summary', async () => {
    const reply = { choices: [{ finish_reason: 'stop', message: { content: '{"summary":"unfinished' } }] }
    t.complete = createLlmTransport(() => configured(), { fetch: async () => Response.json(reply) }).complete
    start()
    await foldSpeech('先頭')
    expect(of('llmError')).toMatchObject([{ kind: 'summary', reason: 'invalid' }])
    expect(engine.snapshot()).toMatchObject({ summary: '', minutesThroughAt: 0 })
  })

  it('M2: interrupted plain-text merge after recap keeps both parts and the original coverage', async () => {
    const mode = BUILTIN_MODES.find((m) => m.id === 'lecture')!
    const through = T0 - 1
    start({ mode, summary: 'First.\n-- last recap --\nSecond.', lastRecapAt: T0 - 60_000, minutesThroughAt: through })
    await vi.advanceTimersByTimeAsync(mode.recapIntervalMin * 60_000)
    await settle()
    expect(engine.snapshot().summary).toBe('First.\nSecond.')
    const reply = { choices: [{ finish_reason: 'insufficient_system_resource', message: { content: 'Part' } }] }
    const transport = createLlmTransport(() => configured(), { fetch: async () => Response.json(reply) })
    t.complete = (call, signal) => {
      t.calls.push(call)
      return transport.complete(call, signal)
    }
    await foldSpeech('次')
    expect(t.of('summary')).toHaveLength(1)
    expect(t.of('summary')[0]?.user).toContain('(summary) Second.')
    expect(engine.snapshot()).toMatchObject({ summary: 'First.\nSecond.', minutesThroughAt: through })
    expect(of('llmError')).toMatchObject([{ kind: 'summary', reason: 'invalid' }])
    expect(rows).toHaveLength(0)
  })

  it('M2: repeatedly truncated folds warn, wait for speech and honor the remaining call budget', async () => {
    const reply = { choices: [{ finish_reason: 'length', message: { content: 'not a complete summary' } }] }
    const send = vi.fn(async () => Response.json(reply))
    t.complete = createLlmTransport(() => configured(), { fetch: send }).complete
    start({ sessionCalls: caps.sessionCalls - 3 })
    await foldSpeech('未処理')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(send).toHaveBeenCalledTimes(1)
    for (let i = 0; i < 4; i++) await nextSpeech()
    expect(send).toHaveBeenCalledTimes(3)
    expect((await usageOn(db, Date.now())).llmCalls).toBe(3)
    expect(of('llmError').map((e) => e.reason)).toEqual(['invalid', 'invalid', 'invalid'])
    expect(of('status').at(-1)?.status?.severity).toBe('error')
    expect(engine.snapshot()).toMatchObject({ summary: '', minutesThroughAt: 0 })
  })

  it('M3: two empty regular folds do not suspend minutes', async () => {
    start()
    t.replies.push('', '', FOLD)
    await nextSpeech('あ'.repeat(1501))
    await nextSpeech()
    expect(engine.endMinutesJob()).not.toBeNull()
    await nextSpeech()
    expect(t.of('summary')).toHaveLength(3)
    expect(engine.snapshot().summary).toBe('They planned the launch.')
  })

  it('M3: blocked replay warns of context loss, keeps the restored text and honors the live limit', async () => {
    start({ minutesBacklog: [replayFirst] })
    t.replies.push('', 'bad')
    await nextSpeech()
    await nextSpeech()
    await nextSpeech('あ'.repeat(1800))
    await nextSpeech('い'.repeat(1800))
    expect(t.of('summary')).toHaveLength(2)
    expect(engine.speechAtEnd().map((e) => e.text)).toEqual([replayFirst.text, 'い'.repeat(1800)])
    expect(of('status').at(-1)?.status).toEqual({ severity: 'error', text: '▲ 議事録停止 古い文脈を破棄' })
  })

  it.each(['cap', 'usage'] as const)(
    'M3: blocked minutes do not hide %s failures on other requests',
    async (reason) => {
      start({ minutesBacklog: [replayFirst] })
      t.replies.push('', 'bad')
      await nextSpeech()
      await nextSpeech()
      const old = caps.sessionCalls
      if (reason === 'cap') caps.sessionCalls = 2
      else vi.spyOn(db.usage, 'put').mockRejectedValueOnce(new Error('full'))
      try {
        const request = engine.runSummary()
        await settle()
        await request
        expect(t.calls).toHaveLength(2)
        expect(of('status').at(-1)?.status?.text).toBe(
          reason === 'cap' ? '▲ AI 上限到達 字幕は継続' : '▲ AI利用回数を記録できません',
        )
        expect(engine.endMinutesJob()).toBeNull()
      } finally {
        caps.sessionCalls = old
        vi.restoreAllMocks()
      }
    },
  )

  it('M3: after a failed replay a new session can process its own first batch immediately', async () => {
    const first = { text: '前の会話'.repeat(30), speaker: 'other' as const, at: T0 - 1 }
    start({ minutesBacklog: [first] })
    t.replies.push(new LlmError('network'), '{"minutes":[]}')
    engine.onFinal({ text: '一回目', speaker: 'self', at: T0 })
    await settle()
    expect(engine.snapshot().minutesThroughAt).toBe(0)
    const next = { ...first, text: '別の会話'.repeat(30) }
    start({ sessionId: 's2', minutesBacklog: [next] })
    engine.onFinal({ text: '二回目', speaker: 'self', at: T0 + 1 })
    await settle()
    expect(t.of('summary').map((c) => c.user)).toEqual([
      `New excerpt:\nOther: ${first.text}`,
      `New excerpt:\nOther: ${next.text}`,
    ])
  })

  it('M3: a failed replay followed by context eviction keeps the uncovered restored finals for a retry', async () => {
    const first = { text: '先'.repeat(1000), speaker: 'other' as const, at: T0 - 2 }
    const second = { text: '次'.repeat(1500), speaker: 'self' as const, at: T0 - 1 }
    start({ minutesBacklog: [first], context: [second] })
    t.replies.push(new LlmError('network'))
    engine.onFinal({ text: '待ち', speaker: 'other', at: T0 })
    await settle()
    engine.onFinal({ text: '新'.repeat(2000), speaker: 'other', at: T0 + 1 })
    expect(t.of('summary')).toHaveLength(1)
    expect(engine.speechAtEnd().map((f) => f.at)).toEqual([first.at, second.at, T0, T0 + 1])
    expect(engine.snapshot().minutesThroughAt).toBe(0)
  })

  it('M8: a long live burst while a fold is pending cannot create minutes-only calls', async () => {
    start()
    t.replies.push(FOLD, FOLD, FOLD)
    for (let i = 0; i < 5; i++) engine.onFinal({ text: String(i).repeat(1500), speaker: 'self', at: T0 + i })
    await settle()
    expect(t.of('summary').length).toBeGreaterThan(0)
    expect(t.of('summary').every((call) => call.system.includes('{"summary":'))).toBe(true)
  })

  it.each(['off', 'pause', 'failed End'])(
    'M8: canceling a live fold via %s never converts it to replay',
    async (reason) => {
      start()
      const first = { text: '先'.repeat(1500), speaker: 'self' as const, at: T0 }
      const second = { text: '後'.repeat(2000), speaker: 'other' as const, at: T0 + 1 }
      if (reason !== 'pause') t.replies.push(new Promise<string>(() => {}))
      t.replies.push(FOLD, FOLD)
      engine.onFinal(first)
      engine.onFinal(second)
      if (reason === 'pause') {
        engine.pause()
        engine.resume()
      } else {
        await settle()
        if (reason === 'off') {
          engine.setCueState('off')
          engine.setCueState('on')
        } else {
          engine.beginEnd()
          engine.endFailed(null)
          engine.setRecording(true)
          engine.resume()
        }
      }
      expect(engine.speechAtEnd().map((s) => s.at)).toEqual([first.at, second.at])
      engine.onFinal({ text: '再開', speaker: 'self', at: T0 + 2 })
      await settle()
      expect(t.of('summary').some((call) => call.user.includes(second.text))).toBe(true)
      expect(t.of('summary').every((call) => call.system.includes('{"summary":'))).toBe(true)
      expect(engine.speechAtEnd().map((s) => s.text)).toEqual(['再開'])
    },
  )

  it('M8: live speech overflowing during replay cannot become another minutes-only request', async () => {
    const a = { text: 'あ'.repeat(1000), speaker: 'other' as const, at: T0 - 2 }
    const b = { text: 'い'.repeat(1500), speaker: 'other' as const, at: T0 - 1 }
    start({ minutesBacklog: [a], context: [b] })
    t.replies.push('{"minutes":[]}', '{"minutes":[]}', FOLD, FOLD)
    engine.onFinal({ text: 'う'.repeat(2000), speaker: 'self', at: T0 })
    engine.onFinal({ text: 'え'.repeat(2000), speaker: 'self', at: T0 + 1 })
    await settle()
    const calls = t.of('summary')
    expect(calls.filter((call) => call.system.includes('{"minutes":[...]}')).map((call) => call.user)).toEqual([
      `New excerpt:\nOther: ${a.text}`,
      `New excerpt:\nOther: ${b.text}`,
    ])
    expect(calls.at(-1)?.system).toContain('{"summary":')
    expect(calls.at(-1)?.user).toContain('え'.repeat(2000))
  })

  it('M5/M8: after consecutive cancellations, End and its save retry cover the same speech', async () => {
    start()
    t.replies.push(new Promise<string>(() => {}), new Promise<string>(() => {}))
    const utter = (char: string, count: number, at: number) =>
      engine.onFinal({ text: char.repeat(count), speaker: 'self', at })
    utter('あ', 1500, T0)
    utter('い', 2000, T0 + 1)
    await settle()
    engine.setCueState('off')
    engine.setCueState('on')
    expect(engine.speechAtEnd().map((s) => s.at)).toEqual([T0, T0 + 1])
    utter('う', 2000, T0 + 2)
    await settle()
    const before = engine.endMinutesJob()
    engine.beginEnd()
    engine.endFailed(null)
    expect(engine.endMinutesJob()).toEqual(before)
    expect(before?.lines.map((s) => s.at)).toEqual([T0 + 1, T0 + 2])
    expect(t.calls).toHaveLength(2)
  })

  it('M3: pausing before the replay reservation settles sends nothing until a new final', async () => {
    const first = { text: '冒頭'.repeat(100), speaker: 'other' as const, at: T0 - 1 }
    start({ minutesBacklog: [first] })
    t.replies.push('{"minutes":[]}')
    engine.onFinal({ text: 'もう一度', speaker: 'other', at: T0 })
    engine.pause()
    engine.resume()
    await settle()
    expect(t.calls).toHaveLength(0)
    expect(engine.calls).toBe(0)
    engine.onFinal({ text: '新しい発言', speaker: 'other', at: T0 + 1 })
    await settle()
    expect(t.of('summary')).toHaveLength(1)
    expect(engine.snapshot().minutesThroughAt).toBe(first.at)
  })

  it('End run and a cue request with one daily call left: only one reaches the provider', async () => {
    start()
    engine.onFinal({ text: 'あ'.repeat(120), speaker: 'self', at: T0 })
    const job = engine.endMinutesJob()!
    engine.stop()
    await db.usage.put({ day: localDay(Date.now()), llmCalls: caps.dailyCalls - 1, costUsd: null })
    start({ sessionId: 's2' })
    t.replies.push('{"minutes":[]}', '{"cue":null}')
    const r = engine.runEndMinutes(job).catch((e: unknown) => e)
    engine.onFinal({ text: '明日は何時に集合しますか？', speaker: 'other', at: T0 + 10 })
    engine.onUtteranceEnd(T0 + 10)
    await settle()
    await r
    expect(t.calls).toHaveLength(1)
    expect((await usageOn(db, Date.now())).llmCalls).toBe(caps.dailyCalls)
  })

  it.each(['short', 'restored'])(
    'M9: first summary on %s End reaches a model rejecting effort in one request',
    async (kind) => {
      const send = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        if ('reasoning_effort' in body || 'reasoning' in body) {
          return Response.json({ error: { message: 'Unsupported reasoning effort' } }, { status: 400 })
        }
        return Response.json({ choices: [{ message: { content: '{"minutes":[{"k":"topic","t":"次回の会議"}]}' } }] })
      })
      t.complete = createLlmTransport(() => configured(), { fetch: send }).complete
      const final = { text: '次回の会議'.repeat(40), speaker: 'other' as const, at: T0 }
      if (kind === 'short') {
        start()
        engine.onFinal(final)
      } else start({ recording: false, minutesBacklog: [final] })
      const job = engine.endMinutesJob()!
      engine.stop()
      expect(await engine.runEndMinutes(job)).toMatchObject([{ kind: 'topic', text: '次回の会議' }])
      expect(send).toHaveBeenCalledTimes(1)
      expect((await usageOn(db, Date.now())).llmCalls).toBe(1)
    },
  )

  it.each(['minimal', 'low'] as const)(
    'M9: retain %s effort on the first End without raising the output cap',
    async (effort) => {
      const base = configured()
      const settings = { ...base, llmUse: { ...base.llmUse, summary: { ...base.llmUse.summary, effort } } }
      const send = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        if (body.reasoning_effort !== effort)
          return Response.json({ choices: [{ finish_reason: 'length', message: { content: '' } }] })
        return Response.json({ choices: [{ message: { content: '{"minutes":[{"k":"topic","t":"発表日"}]}' } }] })
      })
      t.complete = createLlmTransport(() => settings, { fetch: send }).complete
      const final = { text: '発表日'.repeat(70), speaker: 'self' as const, at: T0 }
      if (effort === 'minimal') {
        start()
        engine.onFinal(final)
      } else start({ recording: false, minutesBacklog: [final] })
      const job = engine.endMinutesJob()!
      engine.stop()
      expect(await engine.runEndMinutes(job)).toMatchObject([{ kind: 'topic', text: '発表日' }])
      expect(send).toHaveBeenCalledTimes(1)
      const body = JSON.parse(String(send.mock.calls[0]?.[1]?.body))
      expect(body.max_completion_tokens).toBe(500)
      expect((await usageOn(db, Date.now())).llmCalls).toBe(1)
    },
  )

  it('M9: one huge final is clipped at a safe boundary without duplicating its context tail', () => {
    const last = '末'.repeat(2999)
    const huge = { text: `${'冒'.repeat(20_000)}😀${last}`, at: T0, speaker: 'self' as const }
    start({ minutesBacklog: [huge], context: [{ ...huge, text: last.slice(-1500) }] })
    expect(engine.endMinutesJob()?.lines).toEqual([{ text: last, at: T0, speaker: 'self', afterRecap: false }])
    expect(engine.endMinutesLimited).toBe(true)
    expect(engine.speechAtEnd()[0]?.text).toBe(huge.text)
    engine.setCueState('off')
    expect(engine.endMinutesLimited).toBe(false)
    expect(engine.endMinutesJob()).toBeNull()
    start({ minutesBacklog: [huge], sessionCalls: caps.sessionCalls })
    expect(engine.endMinutesLimited).toBe(false)
    expect(engine.endMinutesJob()).toBeNull()
  })

  it('M9: the limit applies across an evicted in-flight excerpt and the live context', async () => {
    start()
    t.replies.push(new Promise<string>(() => {}))
    engine.onFinal({ text: '前'.repeat(1400), speaker: 'other', at: T0 })
    engine.onFinal({ text: '後'.repeat(1900), speaker: 'self', at: T0 + 1 })
    await settle()
    expect(engine.endMinutesLimited).toBe(true)
    expect(engine.endMinutesJob()?.lines.map((l) => l.text)).toEqual(['前'.repeat(1100), '後'.repeat(1900)])
  })

  it('End job: only for a persisted AI session with ≥ 100 new unfolded chars, cue state not off', () => {
    start()
    engine.onFinal({ text: '短い', speaker: 'other', at: Date.now() })
    expect(engine.endMinutesJob()).toBeNull()
    engine.onFinal({ text: 'あ'.repeat(120), speaker: 'self', at: Date.now() })
    expect(engine.endMinutesJob()).toMatchObject({ sessionId: 's1', outputLanguage: 'ja' })
    expect(engine.endMinutesJob()?.lines.map((l) => l.speaker)).toEqual(['other', 'self'])
    engine.setCueState('off')
    expect(engine.endMinutesJob()).toBeNull()
    start({ sessionId: null })
    engine.onFinal({ text: 'あ'.repeat(120), speaker: 'self', at: Date.now() })
    expect(engine.endMinutesJob()).toBeNull()
    start({ minutesThroughAt: Date.now() })
    engine.onFinal({ text: 'あ'.repeat(120), speaker: 'self', at: Date.now() })
    expect(engine.endMinutesJob()).toBeNull()
  })

  it('End run: detached (works after stop), one counted call, rows at the last line; cap/preflight → rejects without a call', async () => {
    start()
    engine.onFinal({ text: 'あ'.repeat(120), speaker: 'self', at: T0 + 5 })
    const job = engine.endMinutesJob()
    expect(job).not.toBeNull()
    engine.stop()
    t.replies.push('{"minutes":[{"k":"todo","t":"自分が見積もりを出す"}]}')
    const r = engine.runEndMinutes(job!)
    await settle()
    expect(await r).toEqual([{ sessionId: 's1', at: T0 + 5, kind: 'todo', text: '自分が見積もりを出す', answer: '' }])
    expect(t.calls.at(-1)?.system).toContain('{"minutes":[...]}')
    expect((await usageOn(db, Date.now())).llmCalls).toBe(1)
    const calls = t.calls.length
    t.pre = 'noKey'
    await expect(engine.runEndMinutes(job!)).rejects.toThrow()
    t.pre = null
    await db.usage.put({ day: localDay(Date.now()), llmCalls: caps.dailyCalls, costUsd: null })
    await expect(engine.runEndMinutes(job!)).rejects.toThrow('cap')
    expect(t.calls).toHaveLength(calls)
  })

  it('End run: a parseable but incomplete reply cannot add rows, costs one call and is never retried', async () => {
    const reply = { choices: [{ finish_reason: 'length', message: { content: FOLD } }] }
    const send = vi.fn(async () => Response.json(reply))
    t.complete = createLlmTransport(() => configured(), { fetch: send }).complete
    start()
    engine.onFinal({ text: 'あ'.repeat(120), speaker: 'self', at: T0 })
    const job = engine.endMinutesJob()!
    engine.stop()
    await expect(engine.runEndMinutes(job)).rejects.toMatchObject({ reason: 'invalid', message: 'invalid' })
    expect(send).toHaveBeenCalledTimes(1)
    expect((await usageOn(db, Date.now())).llmCalls).toBe(1)
  })

  it('End run gives up after the timeout', async () => {
    start()
    engine.onFinal({ text: 'あ'.repeat(120), speaker: 'self', at: T0 })
    const job = engine.endMinutesJob()!
    t.replies.push(new Promise<string>(() => {}))
    const r = engine.runEndMinutes(job).catch((e: unknown) => e)
    await settle()
    await vi.advanceTimersByTimeAsync(END_MINUTES_TIMEOUT_MS)
    expect(await r).toBeInstanceOf(LlmError)
  })
})

const session = (id: string): SessionRow => ({
  id,
  modeId: 'conversation',
  modeName: '会話',
  startedAt: 0,
  endedAt: null,
  lastActiveAt: 0,
  state: {
    cueState: 'on',
    cuePausedUntil: null,
    summary: '',
    summarizedThrough: 0,
    recordingDesired: true,
    lastRecapAt: null,
    prepNote: '',
  },
  gaps: [],
  llmCalls: 0,
  costUsd: 0,
})
const row = (sessionId: string, at: number, kind: MinuteRow['kind'], text: string, answer = ''): MinuteRow => ({
  sessionId,
  at,
  kind,
  text,
  answer,
})

describe('storage and export (SPEC §18.3, M7)', () => {
  it('M4: a middle insert failure rolls back the whole batch before an ordered retry', async () => {
    const existing = row('other', 1, 'topic', '既存')
    const id = await db.minutes.add({ ...existing })
    const batch = [row('a', 10, 'topic', '話題'), row('a', 10, 'qa', '質問'), row('a', 10, 'todo', '次の作業')]
    // Force a real IndexedDB key conflict on just the middle row, without changing the queued data.
    const collide = (_key: unknown, item: MinuteRow) => (item.kind === 'qa' ? id : undefined)
    db.minutes.hook('creating', collide)
    try {
      await expect(appendMinutes(db, batch)).rejects.toMatchObject({ name: 'BulkError' })
    } finally {
      db.minutes.hook.creating.unsubscribe(collide)
    }
    expect(await db.minutes.toArray()).toEqual([{ ...existing, id }])
    expect(batch.every((item) => item.id === undefined)).toBe(true)

    await appendMinutes(db, batch)
    const saved = await db.minutes.toArray()
    expect(saved).toMatchObject([{ ...existing, id }, ...batch])
    expect(batch.every((item) => item.id === undefined)).toBe(true)
  })

  it('detail lists rows in time order; append only while the row exists; delete / データ削除 remove them', async () => {
    await createSession(db, session('a'))
    expect(await appendMinutesIfSaved(db, [row('a', 20, 'qa', 'Q2'), row('a', 10, 'topic', 'T1')])).toBe(true)
    expect(await appendMinutesIfSaved(db, [row('gone', 1, 'topic', 'x')])).toBe(false)
    expect((await sessionDetail(db, 'a'))?.minutes.map((m) => m.text)).toEqual(['T1', 'Q2'])
    await deleteSession(db, 'a')
    expect(await db.minutes.count()).toBe(0)
    await createSession(db, session('b'))
    await appendMinutesIfSaved(db, [row('b', 1, 'todo', 'D')])
    await deleteAllData(db)
    expect(await db.minutes.count()).toBe(0)
  })
  it('export has a 議事録 section with Q/A and （未回答）', () => {
    const s = { modeName: '会話', startedAt: 0, endedAt: 60_000, costUsd: 0, gaps: [] } as unknown as SessionRow
    const txt = sessionText(
      s,
      [],
      [],
      [row('x', 0, 'topic', '日程'), row('x', 0, 'qa', '予算は？'), row('x', 0, 'qa', 'いつ？', '月曜')],
    )
    expect(txt).toContain('■ 議事録')
    expect(txt).toMatch(/話題: 日程/)
    expect(txt).toContain('Q: 予算は？\n　A: （未回答）')
    expect(txt).toContain('A: 月曜')
    expect(sessionText(s, [], [])).toContain('■ 議事録\n（なし）')
  })
})

describe('glasses 議事録 (SPEC §18.5, M6)', () => {
  const ctx = (o: Partial<LensContext> = {}): LensContext => ({
    modes: [conv],
    sttGaveUp: false,
    cueVisible: false,
    cueLastPage: true,
    historyCount: 0,
    minutesCount: 3,
    prepPages: 0,
    actions: actionsMenu(conv, ''),
    lensMenu: LENS_MENU,
    hintPending: false,
    now: 0,
    ...o,
  })
  const at = (screen: Screen) => ({ screen, modeIndex: 0 })
  it('menu item after 準備メモ, before 要約; CLICK opens the newest item; scroll pages; CLICK/DOUBLE back', () => {
    const names = actionsMenu(conv, 'メモ').map(actionItemText)
    expect(names.slice(names.indexOf('準備メモ'), names.indexOf('要約') + 1)).toEqual(['準備メモ', '議事録', '要約'])
    const items = ctx().actions
    const i = items.findIndex((a) => a.kind === 'minutes')
    expect(reduce(at({ kind: 'menu' }), { kind: 'click', listIndex: i }, ctx()).state.screen).toEqual({
      kind: 'minutes',
      index: 0,
    })
    const m = at({ kind: 'minutes', index: 0 })
    expect(reduce(m, { kind: 'scrollDown' }, ctx()).state.screen).toEqual({ kind: 'minutes', index: 1 })
    expect(reduce(at({ kind: 'minutes', index: 2 }), { kind: 'scrollDown' }, ctx()).state.screen).toEqual({
      kind: 'minutes',
      index: 2,
    })
    expect(reduce(m, { kind: 'scrollUp' }, ctx()).state.screen).toEqual({ kind: 'minutes', index: 0 })
    expect(reduce(m, { kind: 'click' }, ctx()).state.screen).toEqual({ kind: 'session' })
    expect(reduce(m, { kind: 'doubleClick' }, ctx()).state.screen).toEqual({ kind: 'session' })
  })
  it('page texts, footer and empty text', () => {
    expect(minuteText({ kind: 'topic', text: '日程', answer: '' })).toBe('［話題］日程')
    expect(minuteText({ kind: 'qa', text: '予算は？', answer: '' })).toBe('［質問］予算は？\n［答え］未回答')
    expect(minuteText({ kind: 'qa', text: 'いつ？', answer: '月曜' })).toBe('［質問］いつ？\n［答え］月曜')
    expect(minuteText({ kind: 'todo', text: '資料を送る', answer: '' })).toBe('［決定］資料を送る')
    const view = (screen: Screen, minutes: LensView['minutes']): LensView => ({
      lens: at(screen),
      modes: [conv],
      activeModeName: conv.name,
      status: null,
      display: DEFAULT_SETTINGS.display,
      cue: initialCueView(DEFAULT_SETTINGS.display.cueWidth),
      transcript: { segments: [], partial: null },
      quiet: INITIAL_QUIET,
      now: 0,
      aperture: 'silent',
      apertureFrame: 0,
      history: [],
      minutes,
      prepNote: '',
      actions: [],
      lensMenu: LENS_MENU,
    })
    const f = composeFrame(
      view({ kind: 'minutes', index: 1 }, [
        { kind: 'todo', text: '新', answer: '' },
        { kind: 'topic', text: '旧', answer: '' },
      ]),
    )
    expect(f.text.main).toBe('［話題］旧')
    expect(f.text.footer).toBe('2/2　スクロールで前後')
    expect(composeFrame(view({ kind: 'minutes', index: 0 }, [])).text.main).toBe('まだ議事録はありません')
  })
})
