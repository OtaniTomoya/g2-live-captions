import { validateEvenHubPageContainer } from '@evenrealities/even_hub_sdk'
import { describe, expect, it, vi } from 'vitest'
import type { LlmUse } from '../src/config'
import { createPayload, LIMITS, rebuildPayload, TR_LINES } from '../src/glasses/layout'
import { LENS_TEXT } from '../src/glasses/strings'
import { fits } from '../src/glasses/text'
import { type LlmCall, LlmError, type LlmFailure, type LlmTransport } from '../src/llm/client'
import type { Status } from '../src/status'
import { STATUS_TEXT } from '../src/status'
import {
  cleanTranslation,
  MAX_PAIRS,
  MAX_QUEUED,
  PAIR_NOTE,
  type Pair,
  SKIP_WARN_MS,
  TranslationEngine,
} from '../src/translate/engine'
import { composeTranslateFrame, fitTail, shownIndex } from '../src/translate/lens'
import { translationSystem, translationUser } from '../src/translate/prompt'
import {
  cutIndex,
  directionOf,
  endsSentence,
  IDLE_FLUSH_MS,
  joinText,
  langClass,
  scriptLang,
  UNIT_CAP,
  type Unit,
  UnitBuilder,
  weight,
} from '../src/translate/units'
import { interruptedStream } from './helpers/lifecycle'

describe('units', () => {
  it('weights, sentence ends, script heuristic, direction', () => {
    expect(weight('日本')).toBe(2)
    expect(weight('ab')).toBe(1)
    expect(endsSentence('こんにちは。')).toBe(true)
    expect(endsSentence('He said "yes."')).toBe(true)
    expect(endsSentence('so we')).toBe(false)
    expect(scriptLang('これはペンです')).toBe('ja')
    expect(scriptLang('This is a pen')).toBe('other')
    expect(langClass('ja', 'abc')).toBe('ja')
    expect(langClass('en', 'これは')).toBe('other')
    expect(langClass(undefined, 'これは')).toBe('ja')
    expect(directionOf('ja')).toBe('ja-en')
    expect(directionOf('other')).toBe('x-ja')
    expect(joinText('hello', 'world')).toBe('hello world')
    expect(joinText('今日は', '晴れ')).toBe('今日は晴れ')
    expect(joinText('', 'x')).toBe('x')
  })

  it('a long punctuated final is size-cut like an unpunctuated one', () => {
    const b = new UnitBuilder()
    const out = b.final(`${'あ'.repeat(500)}。`, 'ja', 0)
    expect(out).toHaveLength(10)
    for (const u of out) expect(weight(u.text)).toBeLessThanOrEqual(UNIT_CAP.ja + 1)
    expect(out.map((u) => u.text).join('')).toBe(`${'あ'.repeat(500)}。`)
    expect(out[9]?.text.endsWith('。')).toBe(true)
    expect(b.pendingText).toBe('')
    const b2 = new UnitBuilder()
    const en = b2.final(`${'word '.repeat(60).trim()}. Next part.`, 'en', 0)
    for (const u of en) expect(weight(u.text)).toBeLessThanOrEqual(UNIT_CAP.other + 1)
    expect(en.length).toBeGreaterThan(1)
    expect(b2.pendingText).toBe('')
  })

  it('a sentence end flushes one unit with the right direction', () => {
    const b = new UnitBuilder()
    expect(b.final('So the main result', 'en', 0)).toEqual([])
    expect(b.pendingText).toBe('So the main result')
    const out = b.final('is significant.', 'en', 100)
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ text: 'So the main result is significant.', lang: 'other', direction: 'x-ja' })
    expect(b.pendingText).toBe('')
  })

  it('a language switch flushes the pending unit first', () => {
    const b = new UnitBuilder()
    b.final('Thank you very much', 'en', 0)
    const out = b.final('質問があります', 'ja', 10)
    expect(out.map((u) => u.direction)).toEqual(['x-ja'])
    expect(out[0]?.text).toBe('Thank you very much')
    expect(b.pendingText).toBe('質問があります')
    const end = b.final('。', 'ja', 20)
    expect(end[0]).toMatchObject({ text: '質問があります。', direction: 'ja-en' })
  })

  it('utterance end flushes only units of at least the minimum weight; idle tick flushes the rest', () => {
    const b = new UnitBuilder()
    b.final('はい', 'ja', 1000)
    expect(b.utteranceEnd()).toEqual([])
    expect(b.deadline()).toBe(1000 + IDLE_FLUSH_MS)
    expect(b.tick(1000 + IDLE_FLUSH_MS - 1)).toEqual([])
    expect(b.tick(1000 + IDLE_FLUSH_MS)).toHaveLength(1)
    expect(b.deadline()).toBeNull()
    b.final('this is long enough to flush', 'en', 0)
    expect(b.utteranceEnd()).toHaveLength(1)
  })

  it('long talk without punctuation is cut near the cap at a boundary; nothing is lost', () => {
    const b = new UnitBuilder()
    const words = Array.from({ length: 60 }, (_, i) => `word${i}`)
    const units: Unit[] = []
    for (const w of words) units.push(...b.final(w, 'en', 0))
    units.push(...b.flush())
    expect(units.length).toBeGreaterThan(1)
    for (const u of units.slice(0, -1)) expect(weight(u.text)).toBeLessThanOrEqual(UNIT_CAP.other)
    expect(units.map((u) => u.text).join(' ')).toBe(words.join(' '))
    // Japanese: cap 50, cut after 、 past 60 %
    const ja = new UnitBuilder()
    const t = `${'あ'.repeat(35)}、${'い'.repeat(30)}`
    const out = ja.final(t, 'ja', 0)
    expect(out[0]?.text).toBe(`${'あ'.repeat(35)}、`)
    expect(ja.pendingText).toBe('い'.repeat(30))
    expect(cutIndex('あ'.repeat(80), 50)).toBe(50)
  })

  it('keeps the earlier capture time while a size cut leaves part of the previous final', () => {
    const b = new UnitBuilder()
    b.final(`${'あ'.repeat(35)}、${'い'.repeat(10)}`, 'ja', 500, 100)
    const units = [...b.final('う'.repeat(100), 'ja', 700, 600), ...b.flush()]
    expect(units.map((u) => u.startMs)).toEqual([100, 100, 600, 600])
  })

  it('reset discards pending text; empty finals are ignored; ids increase', () => {
    const b = new UnitBuilder()
    expect(b.final('   ', 'en', 0)).toEqual([])
    b.final('pending words', 'en', 0)
    b.reset()
    expect(b.pendingText).toBe('')
    const [a] = b.final('One.', 'en', 0)
    const [c] = b.final('Two.', 'en', 0)
    expect((c?.id ?? 0) > (a?.id ?? 0)).toBe(true)
  })
})

describe('prompt', () => {
  it('system prompt names the direction; user prompt carries context then the text', () => {
    expect(translationSystem('x-ja')).toMatch(/Japanese/)
    expect(translationSystem('ja-en')).toMatch(/English/)
    const u = translationUser('Hello there.', ['a', 'b'])
    expect(u).toContain('- a')
    expect(u.indexOf('- b')).toBeLessThan(u.indexOf('Hello there.'))
    expect(translationUser('x', [])).not.toContain('Context')
  })
})

type Reply = string | LlmError | Promise<string>

class StubTransport implements LlmTransport {
  calls: { call: LlmCall; signal: AbortSignal }[] = []
  replies: Reply[] = []
  fallback: Reply = '翻訳'
  pre: LlmFailure | null = null
  preUses: (LlmUse | undefined)[] = []
  preflight(use?: LlmUse) {
    this.preUses.push(use)
    return this.pre
  }
  async complete(call: LlmCall, signal: AbortSignal) {
    return this.stream(call, signal, () => {})
  }
  async stream(call: LlmCall, signal: AbortSignal, onText: (t: string) => void) {
    this.calls.push({ call, signal })
    const r = this.replies.length ? (this.replies.shift() as Reply) : this.fallback
    if (r instanceof LlmError) throw r
    const full = await new Promise<string>((res, rej) => {
      signal.addEventListener('abort', () => rej(new LlmError('aborted')), { once: true })
      Promise.resolve(r).then(res, rej)
    })
    onText(full.slice(0, 1))
    return full
  }
}

function deferred() {
  let resolve!: (s: string) => void
  const promise = new Promise<string>((a) => {
    resolve = a
  })
  return { promise, resolve }
}

const tick = () => new Promise((r) => setTimeout(r, 0))
async function settle(n = 10) {
  for (let i = 0; i < n; i++) await tick()
}

function engine(o: { cap?: number | (() => number); now?: () => number } = {}) {
  const t = new StubTransport()
  const statuses: (Status | null)[] = []
  let used = 0
  let changes = 0
  const e = new TranslationEngine({
    transport: t,
    reserveCall: async () => {
      const cap = typeof o.cap === 'function' ? o.cap() : (o.cap ?? 1000)
      if (used >= cap) return false
      used++
      return true
    },
    maxTokens: () => 400,
    onChange: () => {
      changes++
    },
    onStatus: (s) => statuses.push(s),
    now: o.now ?? (() => 0),
  })
  return { e, t, statuses, used: () => used, changes: () => changes }
}

const unit = (id: number, text: string, direction: Unit['direction'] = 'x-ja'): Unit => ({
  id,
  text,
  lang: direction === 'ja-en' ? 'ja' : 'other',
  direction,
})

describe('TranslationEngine', () => {
  it('translates a unit with context of earlier units; kind action, maxTokens from caps, no temperature', async () => {
    const { e, t } = engine()
    t.replies = ['こんにちは', 'お元気ですか']
    e.enqueue(unit(1, 'Hello.'))
    await settle()
    e.enqueue(unit(2, 'How are you?'))
    await settle()
    expect(e.pairs.map((p) => [p.state, p.translation])).toEqual([
      ['done', 'こんにちは'],
      ['done', 'お元気ですか'],
    ])
    const call = t.calls[1]?.call
    expect(call?.kind).toBe('action')
    expect(call?.maxTokens).toBe(400)
    expect(call?.user).toContain('- Hello.')
    expect(call?.system).toMatch(/Japanese/)
    expect(Object.keys(call ?? {})).not.toContain('temperature')
  })

  it('at most 2 requests in flight; a backlog of the same direction is merged', async () => {
    const { e, t } = engine()
    const d1 = deferred()
    const d2 = deferred()
    t.replies = [d1.promise, d2.promise, 'まとめ']
    e.enqueue(unit(1, 'One.'))
    e.enqueue(unit(2, 'Two.'))
    e.enqueue(unit(3, 'Three.'))
    e.enqueue(unit(4, 'Four.'))
    await settle()
    expect(t.calls).toHaveLength(2)
    expect(e.inFlightCount).toBe(2)
    d1.resolve('一')
    await settle()
    expect(t.calls).toHaveLength(3)
    expect(t.calls[2]?.call.user).toContain('Three. Four.')
    d2.resolve('二')
    await settle()
    expect(e.pairs.map((p) => p.source)).toEqual(['One.', 'Two.', 'Three. Four.'])
    expect(e.pairs.every((p) => p.state === 'done')).toBe(true)
  })

  it('uses the preceding source while it is streaming but excludes a failed source', async () => {
    const { e, t } = engine()
    const first = deferred()
    t.replies = [first.promise, new LlmError('network')]
    e.enqueue(unit(1, 'Our new method'))
    e.enqueue(unit(2, 'reduces errors.'))
    await settle()
    expect(t.calls[1]?.call.user).toBe(translationUser('reduces errors.', ['Our new method']))
    e.enqueue(unit(3, 'By how much?'))
    await settle()
    expect(t.calls[2]?.call.user).toBe(translationUser('By how much?', ['Our new method']))
    first.resolve('新しい手法')
    await settle()
  })

  it('a local config failure (LLM record deleted) reserves no daily call and sends nothing', async () => {
    const { e, t, statuses, used } = engine()
    t.pre = 'config'
    e.enqueue(unit(1, 'One.'))
    await settle()
    expect(used()).toBe(0)
    expect(t.calls).toHaveLength(0)
    expect(e.pairs[0]).toMatchObject({ state: 'failed', note: PAIR_NOTE.failed })
    expect(statuses.at(-1)).toEqual({ severity: 'error', text: STATUS_TEXT.settingsMissing })
    t.pre = null
    e.enqueue(unit(2, 'Two.'))
    await settle()
    expect(used()).toBe(1)
    expect(e.pairs[1]).toMatchObject({ state: 'done' })
    // Translation runs on the translate use's AI (SPEC §8.1).
    expect(t.preUses).toEqual(['translate', 'translate'])
    expect(t.calls[0]?.call.use).toBe('translate')
  })

  it('daily cap: no request, pair marked, warn status; later units are not sent', async () => {
    const { e, t, statuses } = engine({ cap: 1 })
    e.enqueue(unit(1, 'One.'))
    await settle()
    e.enqueue(unit(2, 'Two.'))
    await settle()
    e.enqueue(unit(3, 'Three.'))
    await settle()
    expect(t.calls).toHaveLength(1)
    expect(e.pairs[1]).toMatchObject({ state: 'failed', note: PAIR_NOTE.cap })
    expect(e.pairs[2]).toMatchObject({ state: 'failed', note: PAIR_NOTE.cap })
    expect(statuses).toContainEqual({ severity: 'warn', text: STATUS_TEXT.llmCapTranslate })
  })

  it('daily cap is rechecked per new unit: a raised cap translates the next unit and clears the warning', async () => {
    let cap = 1
    const { e, t, statuses } = engine({ cap: () => cap })
    t.replies = ['一', '三']
    e.enqueue(unit(1, 'One.'))
    await settle()
    e.enqueue(unit(2, 'Two.'))
    await settle()
    expect(e.pairs[1]).toMatchObject({ state: 'failed', note: PAIR_NOTE.cap })
    expect(statuses.at(-1)).toEqual({ severity: 'warn', text: STATUS_TEXT.llmCapTranslate })
    cap = 5
    e.enqueue(unit(3, 'Three.'))
    await settle()
    expect(t.calls).toHaveLength(2)
    expect(e.pairs[2]).toMatchObject({ state: 'done', translation: '三' })
    expect(statuses.at(-1)).toBeNull()
  })

  it('daily cap: a new day allowance translates the next unit without a restart', async () => {
    let day = 0
    const used = new Map<number, number>()
    const t = new StubTransport()
    const statuses: (Status | null)[] = []
    const e = new TranslationEngine({
      transport: t,
      reserveCall: async () => {
        const n = used.get(day) ?? 0
        if (n >= 1) return false
        used.set(day, n + 1)
        return true
      },
      maxTokens: () => 400,
      onChange: () => {},
      onStatus: (s) => statuses.push(s),
      now: () => 0,
    })
    t.replies = ['一', '三']
    e.enqueue(unit(1, 'One.'))
    await settle()
    e.enqueue(unit(2, 'Two.'))
    await settle()
    expect(e.pairs[1]?.state).toBe('failed')
    day = 1
    e.enqueue(unit(3, 'Three.'))
    await settle()
    expect(e.pairs[2]).toMatchObject({ state: 'done', translation: '三' })
    expect(statuses.at(-1)).toBeNull()
  })

  it('overload: waiting units are bounded; the oldest are skipped with a note and a warning', async () => {
    let clock = 0
    const { e, t, statuses } = engine({ now: () => clock })
    const d1 = deferred()
    const d2 = deferred()
    t.replies = [d1.promise, d2.promise]
    for (let i = 1; i <= 1000; i++) e.enqueue(unit(i, `Sentence ${i}.`))
    await settle()
    expect(t.calls).toHaveLength(2)
    expect(e.pairs.filter((p) => p.state === 'queued')).toHaveLength(MAX_QUEUED)
    expect(e.pairs.length).toBeLessThanOrEqual(MAX_PAIRS)
    expect(e.pairs.filter((p) => p.state === 'cancelled').every((p) => p.note === PAIR_NOTE.skipped)).toBe(true)
    expect(statuses.at(-1)).toEqual({ severity: 'warn', text: STATUS_TEXT.llmBehind })
    // The newest units are the ones kept; a freed slot merges them into one request.
    d1.resolve('一')
    await settle()
    expect(t.calls[2]?.call.user).toContain('Sentence 1000.')
    // A success soon after a skip keeps the warning; later successes clear it.
    expect(statuses.at(-1)).toEqual({ severity: 'warn', text: STATUS_TEXT.llmBehind })
    clock = SKIP_WARN_MS
    d2.resolve('二')
    await settle()
    expect(statuses.at(-1)).toBeNull()
  })

  it('storage failure is distinct from a cap and survives older results and queue overflow', async () => {
    let fault = false
    const { e, t, statuses } = engine({
      cap: () => {
        if (fault) throw new Error('private')
        return 10
      },
    })
    const first = deferred()
    t.replies = [first.promise]
    e.enqueue(unit(1, 'One.'))
    await settle()
    fault = true
    for (let i = 2; i < 14; i++) e.enqueue(unit(i, 'Test.'))
    await settle()
    expect(e.pairs[1]?.note).toBe(PAIR_NOTE.usage)
    expect(statuses.at(-1)?.text).toBe(STATUS_TEXT.usageFailed)
    first.resolve('一')
    await settle()
    expect(t.calls).toHaveLength(1)
    expect(statuses.at(-1)?.text).toBe(STATUS_TEXT.usageFailed)
    fault = false
    e.enqueue(unit(14, 'Last.'))
    await settle()
    expect(t.calls).toHaveLength(2)
    expect(statuses.at(-1)?.text).not.toBe(STATUS_TEXT.usageFailed)
  })

  it('shows the current missing key above an old storage error even if an earlier stream finishes', async () => {
    let denied = false
    const { e, t, statuses } = engine({
      cap: () => {
        if (denied) throw new Error('storage')
        return 10
      },
    })
    const d = deferred()
    t.replies = [d.promise]
    e.enqueue(unit(1, 'First.'))
    await settle()
    denied = true
    e.enqueue(unit(2, 'Second.'))
    await settle()
    expect(statuses.at(-1)?.text).toBe(STATUS_TEXT.usageFailed)
    t.pre = 'noKey'
    e.enqueue(unit(3, 'Third.'))
    expect(statuses.at(-1)?.text).toBe(STATUS_TEXT.keyNeeded)
    d.resolve('一')
    await settle()
    expect(statuses.at(-1)?.text).toBe(STATUS_TEXT.keyNeeded)
    t.pre = null
    denied = false
    e.enqueue(unit(4, 'Fourth.'))
    await settle()
    expect(t.calls).toHaveLength(2)
    expect(statuses.at(-1)).toBeNull()
  })

  it('daily cap reached while an earlier request streams: its success keeps the cap warning', async () => {
    const { e, t, statuses } = engine({ cap: 1 })
    const d1 = deferred()
    t.replies = [d1.promise]
    e.enqueue(unit(1, 'One.'))
    e.enqueue(unit(2, 'Two.'))
    await settle()
    expect(statuses.at(-1)).toEqual({ severity: 'warn', text: STATUS_TEXT.llmCapTranslate })
    d1.resolve('一')
    await settle()
    expect(e.pairs[0]?.state).toBe('done')
    expect(statuses.at(-1)).toEqual({ severity: 'warn', text: STATUS_TEXT.llmCapTranslate })
  })

  it('failures: note on the pair, warn then error after 3 in a row; success clears the status', async () => {
    const { e, t, statuses } = engine()
    t.replies = [new LlmError('network'), new LlmError('network'), new LlmError('network'), '']
    for (let i = 1; i <= 4; i++) {
      e.enqueue(unit(i, `S${i}.`))
      await settle()
    }
    expect(e.pairs.map((p) => p.state)).toEqual(['failed', 'failed', 'failed', 'failed'])
    expect(e.pairs[0]?.note).toBe(PAIR_NOTE.failed)
    const sev = statuses.filter((s): s is Status => s !== null).map((s) => s.severity)
    expect(sev.slice(0, 3)).toEqual(['warn', 'warn', 'error'])
    t.replies = ['OK']
    e.enqueue(unit(5, 'Five.'))
    await settle()
    expect(statuses.at(-1)).toBeNull()
  })

  it('missing key / auth failures ask for the key (error)', async () => {
    const { e, t, statuses } = engine()
    t.replies = [new LlmError('auth')]
    e.enqueue(unit(1, 'One.'))
    await settle()
    expect(statuses.at(-1)).toEqual({ severity: 'error', text: STATUS_TEXT.llmAuthTranslate })
  })

  it('keeps historic auth notes descriptive after the translation key is fixed', async () => {
    const { e, t, statuses } = engine()
    t.replies = [new LlmError('auth')]
    e.enqueue(unit(1, 'One.'))
    await settle()
    e.targetChanged()
    expect(statuses.at(-1)).toBeNull()
    expect(e.pairs[0]?.note).toBe('認証エラーで翻訳を省略')
  })

  it('does not hide a usage write failure when an older call returns 429 and new speech arrives', async () => {
    const { e, t, statuses } = engine({
      cap: () => {
        if (t.calls.length === 1) throw new Error('write failed')
        return 100
      },
    })
    const first = deferred()
    t.replies = [
      first.promise.then(() => {
        throw new LlmError('rateLimit')
      }),
    ]
    e.enqueue(unit(1, 'First.'))
    await settle()
    e.enqueue(unit(2, 'Failed write.'))
    await settle()
    first.resolve('')
    await settle()
    expect(statuses.at(-1)?.text).toBe(STATUS_TEXT.usageFailed)
    e.enqueue(unit(3, 'Skip.'))
    expect(statuses.at(-1)?.text).toBe(STATUS_TEXT.usageFailed)
    e.targetChanged()
    expect(statuses.at(-1)?.text).toBe(STATUS_TEXT.usageFailed)
    expect(t.calls).toHaveLength(1)
  })

  it('expires a rate warning in silence, respecting a later 429 without replay or leaked timers', async () => {
    vi.useFakeTimers()
    const { e, t, statuses, used } = engine({ now: Date.now })
    try {
      const late = deferred()
      t.replies = [
        new LlmError('rateLimit'),
        late.promise.then(() => {
          throw new LlmError('rateLimit')
        }),
      ]
      e.enqueue(unit(1, 'One.'))
      e.enqueue(unit(2, 'Two.'))
      await vi.advanceTimersByTimeAsync(1_000)
      late.resolve('')
      await vi.advanceTimersByTimeAsync(29_999)
      expect(statuses.at(-1)?.text).toBe(STATUS_TEXT.llmRateTranslate)
      await vi.advanceTimersByTimeAsync(1)
      expect(statuses.at(-1)).toBeNull()
      expect(used()).toBe(2)
      expect(t.calls).toHaveLength(2)
      t.replies = [new LlmError('rateLimit')]
      e.enqueue(unit(3, 'Three.'))
      await vi.advanceTimersByTimeAsync(1)
      expect(statuses.at(-1)?.text).toBe(STATUS_TEXT.llmQuotaTranslate)
      expect(vi.getTimerCount()).toBe(0)
      e.reset()
      t.replies = [new LlmError('rateLimit')]
      e.enqueue(unit(4, 'Four.'))
      await vi.advanceTimersByTimeAsync(1)
      expect(vi.getTimerCount()).toBe(1)
      e.stop()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['auth', 'rateLimit', 'success'] as const)(
    'auth stops the backlog and new reservations even after a late %s',
    async (late) => {
      let now = 0
      const { e, t, statuses, used } = engine({ now: () => now })
      const slow = deferred()
      t.replies = [
        slow.promise.then(() => {
          if (late !== 'success') throw new LlmError(late)
          return '完了'
        }),
        new LlmError('auth', 403),
      ]
      for (let id = 1; id <= 8; id++) e.enqueue(unit(id, `Waiting ${id}.`))
      await settle()
      expect(e.pairs.slice(2)).toHaveLength(6)
      expect(e.pairs.slice(2).every((p) => p.state === 'failed' && p.note === PAIR_NOTE.auth)).toBe(true)
      slow.resolve('')
      await settle()
      now += 600_000
      e.enqueue(unit(9, 'New.'))
      await settle()
      expect(used()).toBe(2)
      expect(t.calls).toHaveLength(2)
      expect(e.inFlightCount).toBe(0)
      expect(e.pairs[0]?.state).toBe(late === 'success' ? 'done' : 'failed')
      expect(e.pairs.at(-1)).toMatchObject({ source: 'New.', state: 'failed', note: PAIR_NOTE.auth })
      expect(statuses.at(-1)?.text).toBe(STATUS_TEXT.llmAuthTranslate)
      e.reset()
      e.enqueue(unit(1, 'Again.'))
      await settle()
      expect(t.calls[2]?.call.user).toBe(translationUser('Again.', []))
    },
  )

  it('429 waits for new speech after 30 s and ignores late success and skipped context', async () => {
    let now = 50
    const { e, t, statuses, used } = engine({ now: () => now })
    const slow = deferred()
    t.replies = [slow.promise, new LlmError('rateLimit', 429)]
    e.enqueue(unit(1, 'Earlier.'))
    e.enqueue(unit(2, 'Rejected.'))
    e.enqueue(unit(3, 'Queued.'))
    await settle()
    slow.resolve('前の訳')
    await settle()
    now += 29_999
    e.enqueue(unit(4, 'Skipped.'))
    await settle()
    expect(used()).toBe(2)
    expect(e.pairs[3]).toMatchObject({ state: 'failed', note: PAIR_NOTE.rateLimit })
    expect(statuses.at(-1)).toEqual({ severity: 'warn', text: STATUS_TEXT.llmRateTranslate })
    now++
    e.enqueue(unit(5, 'Next.'))
    await settle()
    expect(t.calls.map(({ call }) => call.user).at(-1)).toBe(translationUser('Next.', []))
    expect(used()).toBe(3)
    expect(statuses.at(-1)).toBeNull()
  })

  it.each(['chat', 'responses'] as const)('a truncated %s trial does not reset the 429 stop rule', async (api) => {
    let now = 0
    const { e, t, statuses, used } = engine({ now: () => now })
    const interrupted = interruptedStream(api)
    const stream = t.stream.bind(t)
    t.replies = [new LlmError('rateLimit'), new LlmError('rateLimit')]
    try {
      e.enqueue(unit(1, 'First.'))
      await settle()
      now += 30_001
      t.stream = interrupted.stream
      e.enqueue(unit(2, 'Trial.'))
      await vi.waitFor(() => expect(e.inFlightCount).toBe(0))
      expect(interrupted.calls()).toBe(1)
      expect(e.pairs.at(-1)).toMatchObject({ state: 'failed', translation: '', note: PAIR_NOTE.failed })
      expect(statuses.at(-1)?.text).toBe(STATUS_TEXT.llmError)
      t.stream = stream
      e.enqueue(unit(3, 'Next.'))
      await settle()
      expect(t.calls.at(-1)?.call.user).toBe(translationUser('Next.', []))
      now += 30_001
      e.enqueue(unit(4, 'Later.'))
      await settle()
      expect(statuses.at(-1)?.text).toBe(STATUS_TEXT.llmQuotaTranslate)
      expect(used()).toBe(3)
    } finally {
      e.stop()
    }
  })

  it('stops on 402 or another 429 after the pause without spending any more calls', async () => {
    let now = 0
    const { e, t, statuses, used } = engine({ now: () => now })
    const trial = deferred()
    t.replies = [
      new LlmError('rateLimit'),
      new LlmError('rateLimit'),
      trial.promise.then(() => {
        throw new LlmError('rateLimit')
      }),
      new LlmError('badRequest', 402),
    ]
    e.enqueue(unit(1, 'First.'))
    e.enqueue(unit(2, 'Second.'))
    await settle()
    expect(statuses.at(-1)?.text).toBe(STATUS_TEXT.llmRateTranslate)
    now += 30_000
    e.enqueue(unit(3, 'Trial.'))
    e.enqueue(unit(4, 'Waiting.'))
    await settle()
    expect(used()).toBe(3)
    trial.resolve('')
    await settle()
    expect(statuses.at(-1)?.text).toBe(STATUS_TEXT.llmQuotaTranslate)
    now += 600_000
    e.enqueue(unit(5, 'Later.'))
    await settle()
    expect(e.pairs.at(-1)?.note).toBe(PAIR_NOTE.quota)
    expect(used()).toBe(3)
    e.targetChanged()
    e.enqueue(unit(6, 'New target.'))
    await settle()
    expect(statuses.at(-1)?.text).toBe(STATUS_TEXT.llmQuotaTranslate)
    now += 600_000
    e.enqueue(unit(7, 'Still stopped.'))
    await settle()
    expect(used()).toBe(4)
    expect(t.calls).toHaveLength(4)
  })

  it('restores two concurrent calls after a successful trial and gives a fresh 429 one pause', async () => {
    let now = 0
    const { e, t, statuses } = engine({ now: () => now })
    const slow = deferred()
    t.replies = [new LlmError('rateLimit'), '訳', slow.promise, new LlmError('rateLimit')]
    e.enqueue(unit(1, 'One.'))
    await settle()
    now += 30_000
    e.enqueue(unit(2, 'Trial.'))
    await settle()
    e.enqueue(unit(3, 'Three.'))
    e.enqueue(unit(4, 'Four.'))
    await settle()
    expect(t.calls).toHaveLength(4)
    expect(statuses.at(-1)?.text).toBe(STATUS_TEXT.llmRateTranslate)
    slow.resolve('成功')
    await settle()
    expect(statuses.at(-1)?.text).toBe(STATUS_TEXT.llmRateTranslate)
    e.stop()
  })

  it.each(['auth', 'rateLimit'] as const)('a %s response after a 429 controls the next pause', async (reason) => {
    let now = 0
    const { e, t, statuses } = engine({ now: () => now })
    const late = deferred()
    t.replies = [
      late.promise.then(() => {
        throw new LlmError(reason)
      }),
      new LlmError('rateLimit'),
    ]
    e.enqueue(unit(1, 'Earlier.'))
    e.enqueue(unit(2, 'Next.'))
    await settle()
    now += 1000
    late.resolve('')
    await settle()
    now = 30_000
    e.enqueue(unit(3, 'Still paused.'))
    await settle()
    expect(t.calls).toHaveLength(2)
    expect(statuses.at(-1)?.text).toBe(reason === 'auth' ? STATUS_TEXT.llmAuthTranslate : STATUS_TEXT.llmRateTranslate)
    now += 1000
    e.enqueue(unit(4, 'Next.'))
    await settle()
    expect(t.calls).toHaveLength(reason === 'auth' ? 2 : 3)
  })

  it.each(['auth', 'rateLimit'] as const)('%s aborts the other pending reservation', async (reason) => {
    const transport = new StubTransport()
    transport.replies = [new LlmError(reason)]
    const pending = deferred()
    const reservations: AbortSignal[] = []
    const e = new TranslationEngine({
      transport,
      reserveCall: async (signal) => {
        if (reservations.push(signal) === 2) await pending.promise
        return true
      },
      maxTokens: () => 400,
      onChange: () => {},
      onStatus: () => {},
    })
    e.enqueue(unit(1, 'First.'))
    e.enqueue(unit(2, 'Second.'))
    e.enqueue(unit(3, 'Waiting.'))
    await settle()
    pending.resolve('')
    await settle()
    expect(reservations[1]?.aborted).toBe(true)
    expect(reservations).toHaveLength(2)
    expect(transport.calls).toHaveLength(1)
    expect(e.pairs[1]).toMatchObject({ state: 'failed', note: PAIR_NOTE[reason] })
    expect(e.inFlightCount).toBe(0)
  })

  it('a stopped reservation cannot release a slot in a new run with the same pair id', async () => {
    const { e, t } = engine()
    const wait = deferred()
    t.replies = [wait.promise, wait.promise, wait.promise]
    e.enqueue(unit(1, 'Old.'))
    e.reset()
    e.enqueue(unit(1, 'New.'))
    e.enqueue(unit(2, 'Two.'))
    await settle()
    e.enqueue(unit(3, 'Three.'))
    await settle()
    expect(e.inFlightCount).toBe(2)
    expect(t.calls).toHaveLength(2)
    expect(e.pairs[2]?.state).toBe('queued')
    e.stop()
    wait.resolve('完了')
  })

  it('stop drops only provisional translations, even when the stream ignores abort', async () => {
    const { e, t, used } = engine()
    t.replies = ['完了']
    e.enqueue(unit(1, 'One.'))
    await settle()
    const late = deferred()
    t.stream = async (_call, _signal, show) => {
      show('途中')
      await late.promise
      show('遅い返答')
      return '遅い返答'
    }
    e.enqueue(unit(2, 'Two.'))
    await settle()
    expect(e.pairs[1]?.translation).toBe('途中')
    e.stop()
    expect(e.pairs[1]).toMatchObject({ state: 'cancelled', source: 'Two.', translation: '' })
    late.resolve('')
    await settle()
    expect(e.pairs.map((p) => p.translation)).toEqual(['完了', ''])
    expect(used()).toBe(2)
  })

  it('stop aborts in-flight requests and cancels queued pairs; reset clears all', async () => {
    const { e, t } = engine()
    t.replies = [deferred().promise, deferred().promise]
    e.enqueue(unit(1, 'One.'))
    e.enqueue(unit(2, 'Two.', 'ja-en'))
    e.enqueue(unit(3, 'Three.'))
    await settle()
    e.stop()
    await settle()
    expect(t.calls.every((c) => c.signal.aborted)).toBe(true)
    expect(e.pairs.map((p) => p.state)).toEqual(['cancelled', 'cancelled', 'cancelled'])
    expect(e.inFlightCount).toBe(0)
    e.reset()
    expect(e.pairs).toEqual([])
  })

  it('cleanTranslation strips wrapping quotes only', () => {
    expect(cleanTranslation('「こんにちは」')).toBe('こんにちは')
    expect(cleanTranslation('"Hello"')).toBe('Hello')
    expect(cleanTranslation('「A」と「B」')).toBe('「A」と「B」')
  })
})

const pair = (id: number, p: Partial<Pair> = {}): Pair => ({
  id,
  direction: 'x-ja',
  source: `Source sentence number ${id}.`,
  translation: `訳文${id}です。`,
  state: 'done',
  note: '',
  at: 0,
  ...p,
})

function checkFrame(f: ReturnType<typeof composeTranslateFrame>) {
  const texts = f.layout.boxes.filter((b) => b.kind === 'text')
  expect(texts.length).toBeLessThanOrEqual(LIMITS.text)
  expect(f.layout.boxes.filter((b) => b.kind !== 'image' && b.capture)).toHaveLength(1)
  expect(validateEvenHubPageContainer(createPayload(f.layout, f.text))).toEqual({ valid: true })
  expect(validateEvenHubPageContainer(rebuildPayload(f.layout, f.text))).toEqual({ valid: true })
  const total = Object.values(f.text).reduce((n, s) => n + (s?.length ?? 0), 0)
  expect(total).toBeLessThanOrEqual(LIMITS.createChars)
  for (const b of texts) {
    if (b.kind !== 'text') continue
    const content = f.text[b.role] ?? ''
    const lines = content === '' ? [] : content.split('\n')
    expect(lines.length, b.role).toBeLessThanOrEqual(b.lines)
    for (const l of lines) expect(fits(l, b.w - 8), `${b.role}: ${l}`).toBe(true)
  }
}

describe('translation lens', () => {
  it.each(['auth', 'rateLimit', 'quota', 'changed', 'cap', 'usage'] as const)(
    'shows the source across four lines after %s',
    (reason) => {
      const pairs = Array.from({ length: 200 }, (_, i) =>
        pair(i, {
          state: 'failed',
          translation: '',
          note: PAIR_NOTE[reason],
          source: i === 199 ? `${'A long sentence about this project. '.repeat(8)}Monday.` : 'Earlier.',
        }),
      )
      const f = composeTranslateFrame({
        screen: 'running',
        pairs,
        pendingSource: '',
        partial: '',
        status: STATUS_TEXT.llmRateTranslate,
      })
      checkFrame(f)
      expect(f.text.trSource).toBe(PAIR_NOTE[reason])
      expect(f.text.trText?.split('\n')).toHaveLength(TR_LINES.text)
      expect(f.text.trText).toContain('Monday.')
      expect(f.text.trHistory).toContain('Earlier.')
      expect(f.text.trHistory).toContain('原文')
      expect(f.text.trHistory).not.toContain('省略')
    },
  )

  it('start screen: title, directions and gestures; one capture container', () => {
    const f = composeTranslateFrame({ screen: 'start', pairs: [], pendingSource: '', partial: '', status: null })
    expect(f.layout.screen).toBe('translateStart')
    expect(f.text.main).toContain('翻訳')
    checkFrame(f)
  })

  it('close-error screen: what failed and the 再試行 gesture, with the status; fits', () => {
    const f = composeTranslateFrame({
      screen: 'closeError',
      pairs: [],
      pendingSource: '',
      partial: '',
      status: STATUS_TEXT.micCloseError,
    })
    expect(f.text.main).toContain(LENS_TEXT.translateCloseError)
    expect(f.text.main).toContain(LENS_TEXT.translateCloseRetry)
    expect(f.text.status).toContain(STATUS_TEXT.micCloseError)
    checkFrame(f)
  })

  it('running: newest translation bright and big, its source dim, older history, live partial', () => {
    const pairs = [pair(1), pair(2), pair(3, { translation: '', state: 'streaming' })]
    const f = composeTranslateFrame({
      screen: 'running',
      pairs,
      pendingSource: 'and then',
      partial: 'we found',
      status: '● 翻訳中',
    })
    expect(f.layout.screen).toBe('translate')
    expect(f.text.trText).toBe('訳文2です。')
    expect(f.text.trSource).toBe('Source sentence number 2.')
    expect(f.text.trHistory).toContain('訳文1です。')
    expect(f.text.trPartial).toContain('Source sentence number 3.')
    expect(f.text.trPartial).toContain('we found')
    const bright = (role: string) => f.layout.boxes.find((b) => b.kind === 'text' && b.role === role)
    expect(bright('trText')).toMatchObject({ lines: TR_LINES.text })
    checkFrame(f)
  })

  it('japanese speech shows the japanese source and the english translation', () => {
    const f = composeTranslateFrame({
      screen: 'running',
      pairs: [
        pair(1, { direction: 'ja-en', source: '本日はありがとうございます。', translation: 'Thank you for today.' }),
      ],
      pendingSource: '',
      partial: '',
      status: null,
    })
    expect(f.text.trSource).toBe('本日はありがとうございます。')
    expect(f.text.trText).toBe('Thank you for today.')
    checkFrame(f)
  })

  it('stays within limits with very long texts and many pairs', () => {
    const long = (i: number) =>
      pair(i, {
        source: 'This is a very long sentence that keeps going '.repeat(8),
        translation: 'とても長い翻訳文がここに続きます。'.repeat(10),
      })
    const pairs = Array.from({ length: 50 }, (_, i) => long(i + 1))
    const f = composeTranslateFrame({
      screen: 'running',
      pairs,
      pendingSource: 'pending '.repeat(40),
      partial: 'あ'.repeat(200),
      status: STATUS_TEXT.llmCapTranslate,
    })
    checkFrame(f)
    expect(f.text.trPartial?.endsWith('あ')).toBe(true)
  })

  it('failed pairs show their note; cancelled empty pairs are hidden', () => {
    const pairs = [pair(1), pair(2, { translation: '', state: 'failed', note: PAIR_NOTE.failed })]
    expect(shownIndex(pairs)).toBe(1)
    const f = composeTranslateFrame({
      screen: 'running',
      pairs: [...pairs, pair(3, { translation: '', state: 'cancelled' })],
      pendingSource: '',
      partial: '',
      status: null,
    })
    expect(f.text.trText).toBe(PAIR_NOTE.failed)
    expect(f.text.trPartial).toBe('')
  })

  it('fitTail keeps the end of the text with a leading ellipsis', () => {
    const t = fitTail(`${'word '.repeat(100)}END`, 200)
    expect(t.startsWith('…')).toBe(true)
    expect(t.endsWith('END')).toBe(true)
    expect(fits(t, 200)).toBe(true)
    expect(fitTail('short', 200)).toBe('short')
  })
})

describe('translation across browser pairings', () => {
  it('does not reuse tab text for microphone requests or another browser pairing', async () => {
    const { e, t } = engine()
    e.enqueue({ ...unit(1, 'Private words'), tabSession: 1 })
    await settle()
    e.enqueue(unit(2, 'Local words'))
    await settle()
    e.enqueue({ ...unit(3, 'Fresh browser'), tabSession: 2 })
    await settle()
    expect(t.calls[1]?.call.user).toBe(translationUser('Local words', []))
    expect(t.calls[2]?.call.user).toBe(translationUser('Fresh browser', []))
    expect(e.pairs[2]?.tabSession).toBe(2)
  })
  it('cancels pending and active tab requests without a late write or a lost microphone slot', async () => {
    const { e, t } = engine()
    const late = deferred()
    const stream = vi.spyOn(t, 'stream').mockImplementationOnce(async (_, signal, onText) => {
      const result = await late.promise
      expect(signal.aborted).toBe(true)
      onText(result)
      return result
    })
    t.fallback = deferred().promise
    e.enqueue({ ...unit(1, 'Tab active'), tabSession: 1 })
    e.enqueue(unit(2, 'Microphone active'))
    e.enqueue({ ...unit(3, 'Tab waiting'), tabSession: 1 })
    e.enqueue(unit(4, 'Microphone waiting'))
    await settle()
    expect(stream).toHaveBeenCalledTimes(2)
    e.cancelTab(1)
    await settle()
    expect(stream).toHaveBeenCalledTimes(3)
    expect(stream.mock.calls[0]?.[1].aborted).toBe(true)
    expect(stream.mock.calls[1]?.[1].aborted).toBe(false)
    expect(stream.mock.calls[2]?.[0].user).toContain('Microphone waiting')
    late.resolve('遅れた訳')
    await settle()
    expect(e.pairs.map((p) => p.state)).toEqual(['cancelled', 'streaming', 'cancelled', 'streaming'])
    expect(e.pairs[0]?.translation).toBe('')
    e.stop()
  })
})

import { DEFAULT_SETTINGS } from '../src/config'
import { LiveTranslation } from '../src/translate/live'

function livePairing() {
  const t = new StubTransport()
  let clock = 100
  const settings = { ...DEFAULT_SETTINGS, display: { ...DEFAULT_SETTINGS.display, liveLanguage: 'all' as const } }
  const live = new LiveTranslation(
    () => settings,
    () => clock,
    t,
    { reserveTranslation: async () => null },
    () => {},
  )
  live.configure(true)
  const speech = (text: string) => ({ text, speaker: 'other' as const, language: 'en', startMs: clock, endMs: clock })
  return { t, live, speech, advance: (ms = 100) => (clock += ms) }
}

it('revokes unsent speech without disturbing the microphone or accepting stale events', async () => {
  const { t, live, speech, advance } = livePairing()
  const old = live.allowTab()
  old.final(speech('Remote pending'), [])
  old.stop()
  advance()
  const next = live.allowTab()
  old.final(speech('Old response.'), [])
  old.stop()
  live.final(speech('Local words waiting'), [])
  next.gap()
  next.utteranceEnd(300)
  await settle()
  expect(t.calls).toHaveLength(0)
  next.final(speech('New remote words'), [])
  live.gap()
  await settle()
  expect(t.calls.map((c) => c.call.user)).toEqual([translationUser('Local words waiting', [])])
  next.gap()
  await settle()
  expect(t.calls.at(-1)?.call.user).toBe(translationUser('New remote words', []))
  expect(live.engine.pairs.map((p) => p.tabSession)).toEqual([undefined, 2])
  live.configure(false)
})

it('refuses audio captured before consent and invalidates a grant on pause', async () => {
  const { t, live, speech, advance } = livePairing()
  const early = speech('Before capture.')
  advance()
  const tab = live.allowTab()
  tab.final(early, [])
  live.configure(false)
  live.configure(true)
  tab.final(speech('After pause.'), [])
  await settle()
  expect(t.calls).toHaveLength(0)
  expect(live.engine.pairs).toHaveLength(0)
  live.configure(false)
})

it('cannot send after consent is withdrawn during the shared budget reservation', async () => {
  const transport = new StubTransport()
  const gate = deferred()
  const signals: AbortSignal[] = []
  const e = new TranslationEngine({
    transport,
    separateUnits: true,
    reserveCall: async (signal) => {
      if (signals.push(signal) === 1) await gate.promise
      return true
    },
    maxTokens: () => 400,
    onChange: () => {},
    onStatus: () => {},
  })
  e.enqueue({ ...unit(1, 'Withdrawn.'), tabSession: 1 })
  e.cancelTab(1)
  e.enqueue(unit(2, 'Microphone.'))
  gate.resolve('')
  await settle()
  expect(signals[0]?.aborted).toBe(true)
  expect(transport.calls.map((x) => x.call.user)).toEqual([translationUser('Microphone.', [])])
  expect(e.pairs.map((p) => p.state)).toEqual(['cancelled', 'done'])
  expect(e.inFlightCount).toBe(0)
})

it('shares the provider cooldown and gives the next microphone phrase the cancelled tab trial', async () => {
  let now = 0
  const { e, t, used, statuses } = engine({ now: () => now })
  t.replies = [new LlmError('rateLimit'), deferred().promise, new LlmError('rateLimit')]
  try {
    e.enqueue({ ...unit(1, 'First.'), tabSession: 1 })
    await settle()
    e.cancelTab(1)
    e.enqueue(unit(2, 'Blocked.'))
    expect(used()).toBe(1)
    expect(e.pairs.at(-1)?.note).toBe(PAIR_NOTE.rateLimit)
    now += 30001
    e.enqueue({ ...unit(3, 'Retry.'), tabSession: 2 })
    await settle()
    e.enqueue(unit(4, 'Waiting.'))
    expect(used()).toBe(2)
    e.cancelTab(2)
    await settle()
    expect(t.calls[1]?.signal.aborted).toBe(true)
    expect(t.calls[2]?.call.user).toBe(translationUser('Waiting.', []))
    expect(statuses.at(-1)?.text).toBe(STATUS_TEXT.llmQuotaTranslate)
    expect(e.inFlightCount).toBe(0)
  } finally {
    e.stop()
  }
})

it('cancels every remaining chunk if tab consent ends during the first pair update', async () => {
  const transport = new StubTransport()
  const settings = { ...DEFAULT_SETTINGS, display: { ...DEFAULT_SETTINGS.display, liveLanguage: 'all' as const } }
  let stop: (() => void) | undefined
  const live = new LiveTranslation(
    () => settings,
    () => 100,
    transport,
    { reserveTranslation: async () => null },
    () => {
      const revoke = stop
      stop = undefined
      revoke?.()
    },
  )
  live.configure(true)
  const tab = live.allowTab()
  stop = tab.stop
  tab.final(
    { text: 'A long remote lecture. '.repeat(60), speaker: 'other', startMs: 100, endMs: 100, language: 'en' },
    [],
  )
  await settle()
  expect(transport.calls).toHaveLength(0)
  expect(live.engine.pairs.map((p) => p.state)).toEqual(['cancelled'])
  expect(live.tabEnabled).toBe(false)
  live.configure(false)
})

it('ignores the end of a pre-consent tab final until the current phrase reaches idle', async () => {
  vi.useFakeTimers()
  const { t, live, speech, advance } = livePairing()
  try {
    const tab = live.allowTab()
    advance()
    tab.final(speech('Current phrase still in progress'), [])
    tab.final({ ...speech('Earlier words'), startMs: 90 }, [])
    tab.utteranceEnd(300)
    await vi.advanceTimersByTimeAsync(IDLE_FLUSH_MS - 1)
    expect(t.calls).toHaveLength(0)
    advance(IDLE_FLUSH_MS)
    await vi.advanceTimersByTimeAsync(1)
    expect(t.calls.map((c) => c.call.user)).toEqual([translationUser('Current phrase still in progress', [])])
  } finally {
    live.configure(false)
    vi.useRealTimers()
  }
})
