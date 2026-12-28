import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type LlmUse } from '../src/config'
import { ContextWindow } from '../src/cues/context'
import { CueEngine, type CueEvent, type CueSessionStart, FOLD_RETRY_MS } from '../src/cues/engine'
import { AppDB, localDay, usageOn } from '../src/db'
import { type LlmCall, LlmError, type LlmFailure, type LlmTransport } from '../src/llm/client'
import { BUILTIN_MODES, CAPTIONS_ONLY, type Mode } from '../src/modes'
import { STATUS_TEXT } from '../src/status'
import { interruptedStream, session } from './helpers/lifecycle'

type Reply = string | LlmError | Promise<string>

class StubTransport implements LlmTransport {
  calls: { call: LlmCall; signal: AbortSignal }[] = []
  pre: LlmFailure | null = null
  replies: Reply[] = []
  fallback: Reply = '{"cue":null}'
  preUses: (LlmUse | undefined)[] = []
  preByUse: Partial<Record<LlmUse, LlmFailure>> = {}
  preflight(use?: LlmUse) {
    this.preUses.push(use)
    return (use && this.preByUse[use]) ?? this.pre
  }
  private next(): Promise<string> {
    const r = this.replies.length ? (this.replies.shift() as Reply) : this.fallback
    return r instanceof LlmError ? Promise.reject(r) : Promise.resolve(r)
  }
  complete(call: LlmCall, signal: AbortSignal) {
    this.calls.push({ call, signal })
    const p = this.next()
    return new Promise<string>((res, rej) => {
      signal.addEventListener('abort', () => rej(new LlmError('aborted')), { once: true })
      p.then(res, rej)
    })
  }
  async stream(call: LlmCall, signal: AbortSignal, onText: (t: string) => void) {
    this.calls.push({ call, signal })
    const full = await this.next()
    for (let i = 1; i <= full.length; i += 4) onText(full.slice(0, i))
    return full
  }
  cue(kind?: LlmCall['kind']) {
    return this.calls.filter((c) => kind === undefined || c.call.kind === kind)
  }
}

function deferred() {
  let resolve!: (s: string) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<string>((a, b) => {
    resolve = a
    reject = b
  })
  return { promise, resolve, reject }
}

const mode = (id: string, patch: Partial<Mode> = {}): Mode => ({ ...BUILTIN_MODES.find((m) => m.id === id)!, ...patch })
const cueJson = (type: string, text: string, trigger = '') => JSON.stringify({ cue: { type, text, trigger } })

const setImmediateReal = (globalThis as unknown as { setImmediate: (f: () => void) => void }).setImmediate
/** Real macrotasks (Dexie/fake-indexeddb run on setImmediate, not faked) + fake timers' microtasks. */
async function settle(rounds = 60) {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>((r) => setImmediateReal(r))
    await vi.advanceTimersByTimeAsync(0)
  }
}
async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms)
  await settle()
}

let db: AppDB
let n = 0
let t: StubTransport
let events: CueEvent[]
let caps: typeof DEFAULT_SETTINGS.caps
let engine: CueEngine

const T0 = Date.UTC(2026, 11, 14, 3, 0, 0)

function startEngine(p: Partial<CueSessionStart> = {}) {
  engine.start({
    sessionId: 's1',
    sessionCalls: 0,
    mode: mode('conversation'),
    sessionContext: '',
    cueState: 'on',
    ...p,
  })
}
const of = <K extends CueEvent['type']>(k: K) => events.filter((e): e is Extract<CueEvent, { type: K }> => e.type === k)
const lastStatus = () => of('status').at(-1)?.status ?? null
const final = (text: string, speaker: 'self' | 'other' | 'unknown' = 'other') =>
  engine.onFinal({ text, speaker, at: Date.now() })
async function utter(text: string, speaker: 'self' | 'other' = 'other') {
  final(text, speaker)
  engine.onUtteranceEnd(Date.now())
  await settle()
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: T0 })
  db = new AppDB(`cue${n++}`)
  await db.sessions.bulkAdd([session('s1'), session('s2')])
  t = new StubTransport()
  events = []
  caps = { ...DEFAULT_SETTINGS.caps }
  engine = new CueEngine({
    getSettings: () => parseSettings(''),
    transport: t,
    db,
    caps: () => caps,
    emit: (e) => events.push(e),
    timeZone: 'Asia/Tokyo',
  })
})
afterEach(async () => {
  engine.stop()
  vi.useRealTimers()
  db.close()
})

it('drops even the in-memory session identifier, mode and context on stop', () => {
  const id = 'previous-session'
  const custom = { ...mode('conversation'), name: '前のモード' }
  startEngine({ sessionId: id, mode: custom, sessionContext: '前の会話のメモ' })
  final('テスト用の発言')
  expect(engine).toMatchObject({ sessionId: id, mode: custom })
  engine.stop()
  expect(engine).toMatchObject({ sessionId: null, mode: null, sessionContext: '' })
  expect(engine.speechAtEnd()).toEqual([])
  expect(engine.endMinutesJob()).toBeNull()
})

describe('triggers', () => {
  it('A14/A2: short question at utterance end → immediate answer cue, persisted, usage counted', async () => {
    startEngine()
    t.replies.push(cueJson('answer', '12時です', '何時ですか？'))
    await utter('何時ですか？')
    expect(t.cue('cue')).toHaveLength(1)
    const c = of('cue')[0]!
    expect(c.cue).toMatchObject({
      kind: 'cue',
      type: 'answer',
      label: '回答・ウェブ未確認',
      text: '12時です',
      trigger: '何時ですか？',
    })
    expect(c.quiet).toBe(false)
    const rows = await db.cues.toArray()
    expect(rows).toMatchObject([
      { sessionId: 's1', kind: 'cue', label: '回答・ウェブ未確認', text: '12時です', quiet: false },
    ])
    expect((await usageOn(db, Date.now())).llmCalls).toBe(1)
    expect(of('usage').at(-1)?.sessionCalls).toBe(1)
    const u = t.calls[0]!.call
    expect(u.user).toContain('Other: 何時ですか？')
    expect(u.user).toContain('2026-12-14T12:00:00+09:00 (Monday), time zone Asia/Tokyo')
    expect(u.user).toContain('this question was just asked: "何時ですか？"')
    expect(u.maxTokens).toBe(120)
    expect(u.schema?.name).toBe('cue')
  })

  it('A3: statement ≥ 20 chars → one check, null → nothing shown, no status', async () => {
    startEngine()
    await utter('今日はとても良い天気で、散歩するにはちょうどいい日ですね。')
    expect(t.cue('cue')).toHaveLength(1)
    expect(of('cue')).toHaveLength(0)
    expect(lastStatus()).toBeNull()
  })

  it('short statement waits for the 3 s flush; new speech re-arms it', async () => {
    startEngine()
    await utter('はい。')
    await advance(2000)
    await utter('そうです。')
    await advance(2900)
    expect(t.calls).toHaveLength(0)
    await advance(200)
    expect(t.cue('cue')).toHaveLength(1)
    expect(t.calls[0]!.call.user).toContain('latest utterances')
  })

  it('min interval 4 s between checks', async () => {
    startEngine()
    await utter('何時ですか？')
    await advance(1000)
    await utter('どこですか？')
    expect(t.calls).toHaveLength(1)
    await advance(2900)
    expect(t.calls).toHaveLength(1)
    await advance(100)
    expect(t.calls).toHaveLength(2)
    expect(t.calls[1]!.call.user).toContain('"どこですか？"')
  })

  it('min interval counts from the transport start, not a slow usage reservation', async () => {
    const get = db.usage.get.bind(db.usage)
    vi.spyOn(db.usage, 'get').mockImplementationOnce(((k: string) =>
      new Promise((r) => setTimeout(r, 5000)).then(() => get(k))) as typeof db.usage.get)
    startEngine()
    await utter('最初の質問ですか？')
    await utter('次の質問ですか？')
    expect(t.calls).toHaveLength(0)
    await advance(5000)
    expect(t.calls).toHaveLength(1)
    await advance(3900)
    expect(t.calls).toHaveLength(1)
    await advance(100)
    expect(t.calls).toHaveLength(2)
    expect(t.calls[1]!.call.user).toContain('"次の質問ですか？"')
  })

  it('one request in flight; triggers coalesce into one follow-up; queued questions first (max 3)', async () => {
    startEngine()
    const d = deferred()
    t.replies.push(d.promise)
    await utter('最初の質問ですか？')
    await utter('これは長めの普通の発言で、二十文字を超えています。')
    for (const q of ['一？', '二？', '三？', '四？']) await utter(q)
    expect(t.calls).toHaveLength(1)
    await advance(5000)
    expect(t.calls).toHaveLength(1)
    d.resolve('{"cue":null}')
    await settle()
    expect(t.calls[1]!.call.user).toContain('"二？"')
    await advance(4000)
    expect(t.calls[2]!.call.user).toContain('"三？"')
    await advance(4000)
    expect(t.calls[3]!.call.user).toContain('"四？"')
    await advance(4000)
    expect(t.calls).toHaveLength(4)
  })

  it('skips everything when no cue type is enabled (captions-only, all off)', async () => {
    const off = mode('conversation', {
      cueTypes: Object.fromEntries(
        Object.keys(mode('conversation').cueTypes).map((k) => [k, false]),
      ) as Mode['cueTypes'],
      silencePrompt: true,
      recapIntervalMin: 1,
    })
    for (const m of [CAPTIONS_ONLY, off]) {
      startEngine({ mode: m })
      await utter('何時ですか？')
      for (let i = 0; i < 4; i++) final('あ'.repeat(500))
      await advance(120_000)
    }
    expect(t.calls).toHaveLength(0)
    expect(lastStatus()).toBeNull()
  })
})

describe('validation and status', () => {
  it('sends only the coded failure and HTTP status to diagnostic listeners', async () => {
    startEngine()
    const error = new LlmError('rateLimit', 429)
    error.message = 'private provider echo'
    t.replies.push(error)
    await utter('何時ですか？')
    expect(of('llmError')).toEqual([{ type: 'llmError', kind: 'cue', reason: 'rateLimit', httpStatus: 429 }])
    expect(lastStatus()?.text).toBe(STATUS_TEXT.llmError)
  })

  it('A20/A29: invalid output → nothing shown, warn; no auto retry; next valid clears; 3 in a row → error', async () => {
    startEngine()
    t.replies.push('not json')
    await utter('何時ですか？')
    expect(of('cue')).toHaveLength(0)
    expect(lastStatus()).toEqual({ severity: 'warn', text: STATUS_TEXT.llmError })
    await advance(60_000)
    expect(t.calls).toHaveLength(1)
    t.replies.push(cueJson('answer', '12時です'))
    await utter('教えてください。')
    expect(t.calls).toHaveLength(2)
    expect(of('cue')).toHaveLength(1)
    expect(lastStatus()).toBeNull()
    t.fallback = '{"cue":{"type":"fallacy","text":"x","trigger":""}}'
    for (const q of ['一？', '二？', '三？']) {
      await advance(4000)
      await utter(q)
    }
    expect(lastStatus()).toEqual({ severity: 'error', text: STATUS_TEXT.llmError })
    expect(of('cue')).toHaveLength(1)
  })

  it('timeout/network failures show llmError; failed question retried with the next speech', async () => {
    startEngine()
    t.replies.push(new LlmError('timeout'))
    await utter('何時ですか？')
    expect(lastStatus()?.text).toBe(STATUS_TEXT.llmError)
    expect(of('llmError')[0]).toMatchObject({ kind: 'cue', reason: 'timeout' })
    await advance(4000)
    await utter('えっと。')
    expect(t.calls).toHaveLength(2)
    expect(t.calls[1]!.call.user).toContain('"何時ですか？"')
  })

  it('missing key → error status, no calls until settings change', async () => {
    t.pre = 'noKey'
    startEngine()
    await utter('何時ですか？')
    expect(t.calls).toHaveLength(0)
    expect(lastStatus()).toEqual({ severity: 'error', text: STATUS_TEXT.keyNeeded })
    await advance(5000)
    await utter('どこですか？')
    expect(lastStatus()?.text).toBe(STATUS_TEXT.keyNeeded)
    t.pre = null
    engine.settingsChanged()
    expect(lastStatus()).toBeNull()
    await utter('なぜですか？')
    expect(t.calls).toHaveLength(1)
    expect((await usageOn(db, Date.now())).llmCalls).toBe(1)
  })

  it('401 blocks automatic checks; config error shows settings status', async () => {
    startEngine()
    t.replies.push(new LlmError('auth', 401))
    await utter('何時ですか？')
    expect(lastStatus()).toEqual({ severity: 'error', text: STATUS_TEXT.keyNeeded })
    await advance(5000)
    await utter('どこですか？')
    expect(t.calls).toHaveLength(1)
    t.pre = 'config'
    engine.settingsChanged()
    await utter('なぜですか？')
    expect(lastStatus()).toEqual({ severity: 'error', text: STATUS_TEXT.settingsMissing })
  })
})

describe('settings revision', () => {
  it('401 from a request sent before settings were saved does not block the new settings', async () => {
    startEngine()
    const d = deferred()
    t.replies.push(d.promise)
    await utter('何時ですか？')
    engine.settingsChanged()
    d.reject(new LlmError('auth', 401))
    await settle()
    expect(lastStatus()?.text).not.toBe(STATUS_TEXT.keyNeeded)
    await advance(4000)
    await utter('どこですか？')
    expect(t.cue('cue')).toHaveLength(2)
  })
})

describe('cue states', () => {
  it('quiet: generated and saved, flagged quiet', async () => {
    startEngine({ cueState: 'quiet' })
    t.replies.push(cueJson('answer', '答え'))
    await utter('何時ですか？')
    expect(of('cue')[0]?.quiet).toBe(true)
    expect((await db.cues.toArray())[0]?.quiet).toBe(true)
  })

  it('off: no calls at all; paused: none until the timer, then on', async () => {
    startEngine({ cueState: 'off' })
    await utter('何時ですか？')
    for (let i = 0; i < 8; i++) final('あ'.repeat(500))
    await advance(10_000)
    expect(t.calls).toHaveLength(0)
    expect(lastStatus()).toBeNull()
    startEngine({ cueState: 'paused', cuePausedUntil: Date.now() + 600_000 })
    await utter('何時ですか？')
    await advance(599_000)
    expect(t.calls.filter((c) => c.call.kind === 'cue')).toHaveLength(0)
    await advance(1000)
    expect(of('cueState')).toEqual([{ type: 'cueState', state: 'on' }])
    await utter('どこですか？')
    expect(t.cue('cue').at(-1)?.call.user).toContain('どこですか？')
  })

  it('questions heard while cues are off/paused are not answered later', async () => {
    startEngine({ cueState: 'off' })
    await utter('何時ですか？')
    engine.setCueState('on')
    await utter('うん。')
    await advance(3000)
    expect(t.cue('cue')).toHaveLength(1)
    expect(t.calls[0]!.call.user).not.toContain('this question was just asked')
  })

  it('A36: a false claim without a question can get a fact-check cue with the claim as trigger', async () => {
    startEngine()
    t.replies.push(cueJson('factCheck', '最高峰は富士山です', '富士山は日本で2番目に高い山'))
    await utter('富士山は日本で2番目に高い山なんですよ。')
    expect(t.calls[0]!.call.system).toContain('factCheck even without a question')
    expect(of('cue')[0]?.cue).toMatchObject({
      type: 'factCheck',
      label: '訂正',
      trigger: '富士山は日本で2番目に高い山',
    })
  })

  it('turning cues off mid-request aborts it and shows nothing', async () => {
    startEngine()
    const d = deferred()
    t.replies.push(d.promise)
    await utter('何時ですか？')
    engine.setCueState('off')
    d.resolve(cueJson('answer', 'x'))
    await settle()
    expect(t.calls[0]!.signal.aborted).toBe(true)
    expect(of('cue')).toHaveLength(0)
  })

  it('question aborted by cues off is not re-queued when cues come back', async () => {
    startEngine()
    const d = deferred()
    t.replies.push(d.promise)
    await utter('何時ですか？')
    engine.setCueState('off')
    await settle()
    engine.setCueState('on')
    await advance(4000)
    await utter('うん、なるほど、それはとても面白い話ですね。')
    expect(t.cue('cue')).toHaveLength(2)
    expect(t.calls[1]!.call.user).not.toContain('"何時ですか？"')
  })

  it('a question of an ended session never leaks into the next session', async () => {
    startEngine()
    final('何時ですか？')
    engine.onUtteranceEnd(Date.now())
    startEngine()
    await settle()
    await advance(4000)
    await utter('うん、なるほど、それはとても面白い話ですね。')
    expect(t.calls.every((c) => !c.call.user.includes('"何時ですか？"'))).toBe(true)
  })

  it('保存しない (sessionId null): cues shown, nothing persisted', async () => {
    startEngine({ sessionId: null })
    t.replies.push(cueJson('answer', '答え'))
    await utter('何時ですか？')
    expect(of('cue')).toHaveLength(1)
    expect(await db.cues.count()).toBe(0)
  })
})

describe('caps (A11)', () => {
  it.each([false, true])('keeps the daily warning when changing only the session cap (retry: %s)', async (retry) => {
    caps.sessionCalls = 2
    caps.dailyCalls = 1
    startEngine()
    await engine.runSummary()
    await engine.runSummary()
    expect(lastStatus()?.text).toBe(STATUS_TEXT.llmCap)
    caps.sessionCalls = 1
    engine.settingsChanged()
    if (retry) await engine.runSummary()
    caps.sessionCalls = 2
    engine.settingsChanged()
    expect.soft(lastStatus()?.text).toBe(STATUS_TEXT.llmCap)
    expect(t.calls).toHaveLength(1)
    if (retry) caps.dailyCalls = 2
    else vi.setSystemTime(T0 + 86_400_000)
    engine.settingsChanged()
    expect(lastStatus()).toBeNull()
    await engine.runSummary()
    expect(t.calls).toHaveLength(2)
  })

  it('replaces a storage error with the confirmed cap even on pause during commit', async () => {
    startEngine()
    caps.dailyCalls = 1
    await db.usage.put({ day: localDay(Date.now()), llmCalls: 1, costUsd: null })
    vi.spyOn(db.usage, 'get').mockRejectedValueOnce(new Error('unavailable'))
    await engine.runSummary()
    expect(lastStatus()?.text).toBe(STATUS_TEXT.usageFailed)
    db.usage.hook('reading', (row) => {
      Dexie.currentTransaction?.on('complete', () => engine.pause())
      return row
    })
    await utter('何時ですか？')
    engine.resume()
    expect(t.calls).toHaveLength(0)
    expect(engine.calls).toBe(0)
    expect(lastStatus()?.text).toBe(STATUS_TEXT.llmCap)
  })

  it('clears an exhausted restored session warning when the session cap is raised', () => {
    caps.sessionCalls = 2
    startEngine({ sessionCalls: 2, recording: false })
    expect(lastStatus()?.text).toBe(STATUS_TEXT.llmCap)
    caps.sessionCalls = 3
    engine.settingsChanged()
    expect(lastStatus()).toBeNull()
    expect(t.calls).toHaveLength(0)
  })

  it('clears a storage error after a committed reservation even when paused before transport', async () => {
    startEngine()
    vi.spyOn(db.usage, 'put').mockRejectedValueOnce(new Error('full'))
    await engine.runSummary()
    expect(lastStatus()?.text).toBe(STATUS_TEXT.usageFailed)
    db.sessions.hook('updating', (_changes, _key, _row, tx) => {
      tx.on('complete', () => engine.pause())
    })
    await utter('何時ですか？')
    engine.resume()
    expect(t.calls).toHaveLength(0)
    expect(engine.calls).toBe(1)
    expect((await db.sessions.get('s1'))?.llmCalls).toBe(1)
    expect((await usageOn(db, Date.now())).llmCalls).toBe(1)
    expect(lastStatus()).toBeNull()
  })

  it('commits both counters before transport and clears a partial estimate even on failure', async () => {
    startEngine()
    await db.sessions.update('s1', { costUsd: 0.23 })
    let recorded: unknown
    t.complete = async () => {
      recorded = [await db.sessions.get('s1'), await usageOn(db, Date.now())]
      throw new LlmError('network')
    }
    await utter('いつですか？')
    const used = { llmCalls: 1, costUsd: null }
    expect(recorded).toMatchObject([used, used])
    await engine.runAction({ label: '回答', prompt: '例' })
    await engine.runSummary()
    expect(await db.sessions.get('s1')).toMatchObject({ llmCalls: 3 })
    expect((await usageOn(db, Date.now())).llmCalls).toBe(3)
  })

  it('fails closed on a session write failure and can still use the last slot once', async () => {
    caps.dailyCalls = caps.sessionCalls = 1
    startEngine()
    const write = vi.spyOn(db.sessions, 'update').mockRejectedValueOnce(new Error('private write failure'))
    await engine.runSummary()
    expect(t.calls).toHaveLength(0)
    expect(lastStatus()?.text).toBe(STATUS_TEXT.usageFailed)
    expect(JSON.stringify(events)).not.toContain('private write failure')
    expect(await db.usage.count()).toBe(0)
    expect((await db.sessions.get('s1'))?.llmCalls).toBe(0)
    write.mockRestore()
    await engine.runSummary()
    expect(t.calls).toHaveLength(1)
    expect((await db.sessions.get('s1'))?.llmCalls).toBe(1)
    expect(lastStatus()).toBeNull()
  })

  it.each(['gone', 'finished', 'bad', 'missing', 'fractional'] as const)(
    'never sends or debits a day when the saved session is %s',
    async (state) => {
      startEngine()
      if (state === 'gone') await db.sessions.delete('s1')
      else if (state === 'finished') await db.sessions.update('s1', { endedAt: T0 })
      else if (state === 'missing') await db.sessions.update('s1', { llmCalls: undefined })
      else await db.sessions.update('s1', { llmCalls: state === 'bad' ? -1 : 0.5 })
      await utter('明日は何日ですか？')
      expect(t.calls).toHaveLength(0)
      expect(lastStatus()?.text).toBe(STATUS_TEXT.usageFailed)
      expect(await db.usage.count()).toBe(0)
    },
  )

  it('respects another writer and reports the stored total even on a cap refusal', async () => {
    caps.sessionCalls = 3
    startEngine()
    await db.sessions.update('s1', { llmCalls: 3 })
    await engine.runSummary()
    expect(t.calls).toHaveLength(0)
    expect(engine.calls).toBe(3)
    expect(lastStatus()?.text).toBe(STATUS_TEXT.llmCap)
    expect(await db.usage.count()).toBe(0)
    caps.sessionCalls = 4
    await engine.runSummary()
    expect(t.calls).toHaveLength(1)
    expect(of('usage').at(-1)?.sessionCalls).toBe(4)
    expect((await db.sessions.get('s1'))?.llmCalls).toBe(4)
  })

  it('rolls back both counters when cancelled during the session update', async () => {
    startEngine()
    db.sessions.hook('updating', () => {
      engine.stop()
    })
    await engine.runSummary()
    expect(t.calls).toHaveLength(0)
    expect(await db.usage.count()).toBe(0)
    expect((await db.sessions.get('s1'))?.llmCalls).toBe(0)
    expect(of('usage')).toHaveLength(0)
  })

  it('counts an unsaved session in memory without touching the sessions store', async () => {
    caps.sessionCalls = 1
    startEngine({ sessionId: null })
    const read = vi.spyOn(db.sessions, 'get')
    const write = vi.spyOn(db.sessions, 'update')
    await engine.runSummary()
    await engine.runSummary()
    expect(t.calls).toHaveLength(1)
    expect(read).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
    expect((await usageOn(db, Date.now())).llmCalls).toBe(1)
  })

  it('a failed usage read cannot bypass an exhausted day, even across sessions', async () => {
    caps.dailyCalls = 1
    await db.usage.put({ day: localDay(Date.now()), llmCalls: 1, costUsd: null })
    const read = vi.spyOn(db.usage, 'get').mockRejectedValue(new Error('private read failure'))
    for (const sessionId of ['s1', null]) {
      startEngine({ sessionId })
      await utter('何時ですか？')
      await engine.runSummary()
      await engine.runAction({ label: '回答', prompt: 'p' })
      expect(engine.calls).toBe(0)
      expect(lastStatus()?.text).toBe(STATUS_TEXT.usageFailed)
      expect(of('actionFailed').at(-1)?.reason).toBe('usage')
      expect(JSON.stringify(events)).not.toContain('private read failure')
      engine.stop()
    }
    expect(t.calls).toHaveLength(0)
    expect(of('usage')).toHaveLength(0)
    read.mockRestore()
    startEngine()
    await engine.runSummary()
    expect(lastStatus()?.text).toBe(STATUS_TEXT.llmCap)
    expect(t.calls).toHaveLength(0)
  })

  it('a failed usage write stops a fold and actions, recovery needs a committed reservation', async () => {
    startEngine()
    const write = vi.spyOn(db.usage, 'put').mockRejectedValue(new Error('private write failure'))
    final('あ'.repeat(1600))
    await settle()
    expect(write).toHaveBeenCalled()
    expect(lastStatus()?.text).toBe(STATUS_TEXT.usageFailed)
    expect(engine.snapshot().minutesThroughAt).toBe(0)
    await engine.runAction({ label: '回答', prompt: 'p' })
    expect(t.calls).toHaveLength(0)
    expect(engine.calls).toBe(0)
    expect((await usageOn(db, Date.now())).llmCalls).toBe(0)
    write.mockRestore()
    engine.settingsChanged()
    expect(lastStatus()?.text).toBe(STATUS_TEXT.usageFailed)
    await engine.runSummary()
    expect(engine.calls).toBe(1)
    expect(t.calls).toHaveLength(1)
    expect(lastStatus()).toBeNull()
  })

  it('late AI success cannot hide a newer storage failure', async () => {
    startEngine()
    const d = deferred()
    t.replies.push(d.promise)
    await utter('何時ですか？')
    vi.spyOn(db.usage, 'put').mockRejectedValueOnce(new Error('quota'))
    await engine.runSummary()
    d.resolve('{"cue":null}')
    await settle()
    expect(t.calls).toHaveLength(1)
    expect(lastStatus()?.text).toBe(STATUS_TEXT.usageFailed)
    await engine.runSummary()
    expect(t.calls).toHaveLength(2)
    expect(lastStatus()).toBeNull()
  })

  it('session cap → warn, cues stop', async () => {
    caps.sessionCalls = 2
    startEngine()
    for (const q of ['一？', '二？', '三？']) {
      await utter(q)
      await advance(4000)
    }
    expect(t.calls).toHaveLength(2)
    expect(lastStatus()).toEqual({ severity: 'warn', text: STATUS_TEXT.llmCap })
  })

  it('daily cap from Dexie usage (local day)', async () => {
    caps.dailyCalls = 5
    await db.usage.put({ day: localDay(Date.now()), llmCalls: 5, costUsd: null })
    startEngine()
    await utter('何時ですか？')
    expect(t.calls).toHaveLength(0)
    expect(lastStatus()?.text).toBe(STATUS_TEXT.llmCap)
    expect((await usageOn(db, Date.now())).llmCalls).toBe(5)
  })

  it("a reservation of an ended session never spends the next session's cap", async () => {
    caps.sessionCalls = 1
    startEngine()
    void engine.runAction({ label: '回答', prompt: 'p' })
    // Reservation is now awaiting the usage store (real macrotask); the session ends and another starts.
    await vi.advanceTimersByTimeAsync(0)
    engine.stop()
    startEngine({ sessionId: 's2' })
    await settle()
    expect(engine.calls).toBe(0)
    expect(of('usage')).toHaveLength(0)
    expect(lastStatus()).toBeNull()
    await utter('何時ですか？')
    expect(t.cue('cue')).toHaveLength(1)
    expect(engine.calls).toBe(1)
  })

  it.each(['dailyCalls', 'sessionCalls'] as const)(
    'checks a lower %s limit before committing the next action',
    async (key) => {
      startEngine()
      await engine.runSummary()
      db.usage.hook('updating', () => {
        caps[key] = 1
      })
      await engine.runSummary()
      expect(engine.calls).toBe(1)
      expect(t.calls).toHaveLength(1)
      expect(lastStatus()?.text).toBe(STATUS_TEXT.llmCap)
      expect((await usageOn(db, Date.now())).llmCalls).toBe(1)
    },
  )

  it('a replacement action can still spend the last slot when the first is cancelled during reservation', async () => {
    caps.dailyCalls = 1
    startEngine()
    let next: Promise<void> | undefined
    db.usage.hook('creating', () => {
      next ??= engine.runSummary()
    })
    await engine.runAction({ label: '回答', prompt: 'first' })
    await next
    expect(t.calls.map((c) => c.call.use)).toEqual(['summary'])
    expect(engine.calls).toBe(1)
    expect((await usageOn(db, Date.now())).llmCalls).toBe(1)
    expect(lastStatus()).toBeNull()
  })

  it('resumed session counts earlier calls', async () => {
    caps.sessionCalls = 3
    startEngine({ sessionCalls: 3 })
    await utter('何時ですか？')
    expect(t.calls).toHaveLength(0)
  })
})

describe('timer triggers (A15)', () => {
  it('silence prompt: opener after 30 s quiet at start, one per silence, silence prompt after speech', async () => {
    startEngine({ mode: mode('conversation', { silencePrompt: true }) })
    await advance(29_000)
    expect(t.calls).toHaveLength(0)
    await advance(1000)
    expect(t.calls).toHaveLength(1)
    expect(t.calls[0]!.call.user).toContain('session just started')
    await advance(120_000)
    expect(t.calls).toHaveLength(1)
    await utter('はい。')
    await advance(3000) // flush check
    expect(t.calls).toHaveLength(2)
    await advance(27_000)
    expect(t.calls).toHaveLength(3)
    expect(t.calls[2]!.call.user).toContain('nobody has spoken for 30 s')
    await advance(120_000)
    expect(t.calls).toHaveLength(3)
  })

  it('no silence prompt when the mode has it off (default)', async () => {
    startEngine()
    await advance(120_000)
    expect(t.calls).toHaveLength(0)
  })

  it('recap timer: fires at the interval, stops on pause, restarts on resume, covers since last recap', async () => {
    startEngine({ mode: mode('lecture') })
    await utter('光合成とは植物が光で糖を作る反応のことで、とても重要です。')
    await advance(4000)
    const before = t.calls.length
    t.replies.push(cueJson('recap', '光合成の定義'))
    await advance(10 * 60_000 - 4000)
    expect(t.calls).toHaveLength(before + 1)
    expect(t.calls.at(-1)!.call.user).toContain('Task: give a recap cue')
    expect(of('cue').at(-1)?.cue.label).toBe('まとめ')
    expect(of('context').at(-1)?.lastRecapAt).toBe(Date.now())
    await utter('次は呼吸について説明します。呼吸は糖を分解する反応です。')
    await advance(4000)
    engine.pause()
    const atPause = t.calls.length
    await advance(30 * 60_000)
    expect(t.calls).toHaveLength(atPause)
    engine.resume()
    await advance(10 * 60_000)
    expect(t.calls).toHaveLength(atPause + 1)
    const u = t.calls.at(-1)!.call.user
    expect(u).toContain('-- last recap --\nOther: 次は呼吸')
  })

  it('recap skipped when nothing new was said', async () => {
    startEngine({ mode: mode('lecture') })
    await advance(10 * 60_000)
    expect(t.calls).toHaveLength(0)
  })
})

describe('recap boundary (I-076)', () => {
  it('a final fully folded after a recap still counts as new speech', () => {
    const c = new ContextWindow()
    c.add('前半の話です。', 'other', 0)
    c.markRecap()
    expect(c.hasTextSinceRecap()).toBe(false)
    c.add('あ'.repeat(1600), 'other', 1)
    c.applyFold(c.foldJob()!, 'Before.')
    c.applyFold(c.foldJob()!, 'Summary.')
    expect(c.size).toBe(0)
    expect(c.hasTextSinceRecap()).toBe(true)
  })

  it('finals arriving while a recap is in flight stay after the recap marker', async () => {
    startEngine({ mode: mode('lecture') })
    await utter('光合成とは植物が光で糖を作る反応のことで、とても重要です。')
    await advance(4000)
    const d = deferred()
    t.replies.push(d.promise)
    await advance(10 * 60_000 - 4000)
    expect(t.calls.at(-1)!.call.user).toContain('Task: give a recap cue')
    const n = t.calls.length
    final('途中で話された新しい内容です。')
    d.resolve(cueJson('recap', '光合成の定義'))
    await settle()
    await advance(10 * 60_000)
    expect(t.calls).toHaveLength(n + 1)
    expect(t.calls.at(-1)!.call.user).toContain('-- last recap --\nOther: 途中で話された')
  })
  it('speech folded after a recap stays in the next recap; covered summary is not repeated', async () => {
    startEngine({ mode: mode('lecture') })
    await utter('光合成とは植物が光で糖を作る反応のことで、とても重要です。')
    await advance(4000)
    t.replies.push(cueJson('recap', '光合成の定義'))
    await advance(10 * 60_000 - 4000)
    t.replies.push('OLD photosynthesis.', 'NEW respiration.')
    for (let i = 0; i < 4; i++) final(`${i}`.repeat(400))
    await settle()
    const s = t.cue('summary')
    // The fold stops at the recap boundary: covered speech and new speech never share a summary.
    expect(s).toHaveLength(2)
    expect(s[0]!.call.user).not.toContain('0000')
    expect(s[1]!.call.user).toContain('Previous summary:\n(none)')
    expect(s[1]!.call.user).not.toContain('光合成')
    expect(of('context').at(-1)?.summary).toBe('OLD photosynthesis.\n-- last recap --\nNEW respiration.')
    t.replies.push(cueJson('recap', '呼吸'))
    await advance(10 * 60_000)
    const u = t.cue('cue').at(-1)!.call.user
    expect(u).toContain('Task: give a recap cue')
    expect(u).toContain('Summary of earlier conversation:\nOLD photosynthesis.\n\n')
    expect(u).toContain('-- last recap --\n(summary) NEW respiration.\nOther: 3333')
    // Now covered: shown as earlier conversation, no marker.
    expect(of('context').at(-1)?.summary).toBe('OLD photosynthesis.\nNEW respiration.')
  })

  it('covered since-recap summary is merged by a summary request, never truncated (I-070)', async () => {
    // Ideal summarizer: keeps every FACTn it sees and uses the full 1200-char budget.
    const complete = t.complete.bind(t)
    t.complete = (call, signal) =>
      call.kind === 'summary'
        ? (t.calls.push({ call, signal }),
          Promise.resolve([...new Set(call.user.match(/FACT\d/g))].join(' ').padEnd(1200, '.')))
        : complete(call, signal)
    startEngine({ mode: mode('lecture') })
    for (const [i, f] of ['FACT1', 'FACT2', 'FACT3'].entries()) {
      if (i > 0) await advance(10 * 60_000) // recap covers everything so far
      final(f + 'あ'.repeat(1600))
      await settle()
    }
    const s = t.cue('summary')
    expect(s).toHaveLength(4)
    expect(s[2]!.call.user).toContain('(summary) FACT2')
    expect(s[2]!.call.user).not.toContain('FACT3')
    const [earlier, since] = of('context').at(-1)!.summary.split('\n-- last recap --\n')
    expect(earlier).toMatch(/^FACT1 FACT2\.+$/)
    expect(since).toMatch(/^FACT3\.+$/)
  })

  /** First recap in flight (covers seq 1); seqs 2–3 arrive and fold before it completes. */
  async function foldDuringFirstRecap() {
    startEngine({ mode: mode('lecture') })
    await utter('光合成とは植物が光で糖を作る反応のことで、とても重要です。')
    await advance(4000)
    const d = deferred()
    t.replies.push(d.promise)
    await advance(10 * 60_000 - 4000)
    expect(t.calls.at(-1)!.call.user).toContain('Task: give a recap cue')
    t.replies.push('S1.', 'S2.')
    final('2'.repeat(1000))
    final('3'.repeat(600))
    await settle()
    const s = t.cue('summary')
    // The pending recap's boundary holds: seq 1 and seq 2 never share a summary.
    expect(s.map((c) => c.call.user.includes('光合成'))).toEqual([true, false])
    expect(s[0]!.call.user).not.toContain('2222')
    expect(s[1]!.call.user).toContain('2222')
    expect(s[1]!.call.user).not.toContain('3333')
    // No recap yet: a checkpoint keeps both parts, unmarked.
    expect(of('context').at(-1)?.summary).toBe('S1.\nS2.')
    return d
  }

  it('speech folded while the first recap is in flight stays in the next recap', async () => {
    const d = await foldDuringFirstRecap()
    d.resolve(cueJson('recap', '光合成の定義'))
    await settle()
    expect(of('context').at(-1)?.summary).toBe('S1.\n-- last recap --\nS2.')
    t.replies.push(cueJson('recap', '次'))
    await advance(10 * 60_000)
    const u = t.cue('cue').at(-1)!.call.user
    expect(u).toContain('Task: give a recap cue')
    expect(u).toContain('Summary of earlier conversation:\nS1.\n\n')
    expect(u).toContain('-- last recap --\n(summary) S2.\nOther: 3333')
  })

  it('a failed first recap leaves no marker: speech folded meanwhile stays earlier conversation', async () => {
    const d = await foldDuringFirstRecap()
    d.reject(new LlmError('network'))
    await settle()
    expect(engine.snapshot().summary).toBe('S1.\nS2.')
    t.replies.push(cueJson('recap', '次'))
    await advance(10 * 60_000)
    const u = t.cue('cue').at(-1)!.call.user
    expect(u).toContain('Task: give a recap cue')
    expect(u).toContain('Summary of earlier conversation:\nS1.\nS2.\n\n')
    expect(u).not.toContain('-- last recap --\n')
  })

  it('checkpoint keeps the since-recap summary across a restore', async () => {
    startEngine({ mode: mode('lecture'), summary: 'OLD.\n-- last recap --\nNEW.', lastRecapAt: T0 - 60_000 })
    t.replies.push(cueJson('recap', '呼吸'))
    await advance(10 * 60_000)
    const u = t.cue('cue').at(-1)!.call.user
    expect(u).toContain('Summary of earlier conversation:\nOLD.\n\n')
    expect(u).toContain('-- last recap --\n(summary) NEW.')
    expect(of('context').at(-1)?.summary).toBe('OLD.\nNEW.')
  })
})

describe('running context (A22)', () => {
  it('earlier facts stay in context; >1500 chars folds oldest via summary before dropping', async () => {
    startEngine()
    await utter('私の誕生日は三月五日です。覚えておいてください。')
    await advance(4000)
    const fold = deferred()
    t.replies.push(fold.promise)
    for (let i = 0; i < 4; i++) final(`${i}`.repeat(400))
    await settle()
    const s = t.cue('summary')
    expect(s).toHaveLength(1)
    expect(s[0]!.call.user).toContain('三月五日')
    expect(s[0]!.call.maxTokens).toBe(1100)
    fold.resolve('Birthday: March 5 (三月五日).')
    await settle()
    expect(of('context').at(-1)?.summary).toBe('Birthday: March 5 (三月五日).')
    engine.onUtteranceEnd(Date.now())
    await advance(4000)
    await utter('私の誕生日はいつでしたか？')
    const u = t.cue('cue').at(-1)!.call.user
    expect(u).toContain('Summary of earlier conversation:\nBirthday: March 5')
    expect(u).not.toContain('覚えておいてください')
  })

  it('summary failure: no retry for 30 s, hard cap drops oldest, context-lost warn once failures clear', async () => {
    startEngine()
    t.fallback = new LlmError('server', 500)
    for (let i = 0; i < 4; i++) final('あ'.repeat(400))
    await settle()
    expect(t.cue('summary')).toHaveLength(1)
    expect(lastStatus()).toEqual({ severity: 'warn', text: STATUS_TEXT.llmError })
    for (let i = 0; i < 4; i++) final('い'.repeat(400))
    await settle()
    expect(t.cue('summary')).toHaveLength(1)
    expect(t.cue('cue')).toHaveLength(0)
    // 3200 chars > hard cap: oldest dropped unsummarized (failure status still has priority)
    expect(lastStatus()?.text).toBe(STATUS_TEXT.llmError)
    t.fallback = '{"cue":null}'
    await utter('何時ですか？')
    expect(lastStatus()).toEqual({ severity: 'warn', text: STATUS_TEXT.llmContextLost })
    await advance(FOLD_RETRY_MS)
    t.fallback = 'Summary.'
    final('う'.repeat(10))
    await settle()
    // ~3000 buffered chars need two folds to get back under 1500
    expect(t.cue('summary')).toHaveLength(3)
    expect(of('context').at(-1)?.summary).toBe('Summary.')
    expect(lastStatus()).toBeNull()
  })

  it('hard cap with call cap reached → cap status, no summary calls', async () => {
    caps.sessionCalls = 1
    startEngine()
    await utter('何時ですか？')
    for (let i = 0; i < 8; i++) final('あ'.repeat(400))
    await settle()
    expect(t.cue('summary')).toHaveLength(0)
    expect(lastStatus()?.text).toBe(STATUS_TEXT.llmCap)
  })
})

describe('AI per use (SPEC §8.1)', () => {
  it('cue checks use cues, summary folds and 要約 use summary, quick actions use actions (preflight too)', async () => {
    startEngine()
    t.replies.push('{"cue":null}')
    await utter('何時ですか？')
    expect(t.cue('cue')[0]?.call.use).toBe('cues')
    expect(t.preUses.at(-1)).toBe('cues')
    t.replies.push('答え')
    await engine.runAction({ label: '回答', prompt: 'p' })
    await settle()
    expect(t.calls.at(-1)?.call.use).toBe('actions')
    expect(t.preUses.at(-1)).toBe('actions')
    t.replies.push('まとめ')
    await engine.runSummary()
    await settle()
    expect(t.calls.at(-1)?.call.use).toBe('summary')
    expect(t.preUses.at(-1)).toBe('summary')
    t.fallback = 'summary text'
    for (let i = 0; i < 4; i++) final(`${'長い発言です。'.repeat(60)}${i}`)
    await advance(5000)
    const folds = t.cue('summary')
    expect(folds.length).toBeGreaterThan(0)
    expect(folds.every((c) => c.call.use === 'summary')).toBe(true)
  })
})

describe('key/config blocks per use (SPEC §6)', () => {
  it('a broken summary AI blocks folds only; live hints keep running; the status names 要約', async () => {
    startEngine()
    t.preByUse.summary = 'noKey'
    await engine.runSummary()
    await settle()
    expect(of('actionFailed')[0]).toMatchObject({ reason: 'noKey' })
    expect(lastStatus()).toEqual({ severity: 'error', text: STATUS_TEXT.keyNeededSummary })
    t.replies.push(cueJson('answer', '12時です'))
    await utter('何時ですか？')
    expect(t.cue('cue')).toHaveLength(1)
    expect(of('cue')).toHaveLength(1)
    // Folds (summary use) stay blocked: the buffer is only cut at the hard cap.
    for (let i = 0; i < 4; i++) final(`${'長い発言です。'.repeat(60)}${i}`)
    await advance(5000)
    expect(t.preUses.filter((u) => u === 'summary')).toHaveLength(1)
    expect(lastStatus()?.text).toBe(STATUS_TEXT.keyNeededSummary)
    // A successful 要約 lifts the summary block.
    t.preByUse = {}
    t.replies.push('まとめ')
    await engine.runSummary()
    await settle()
    expect(lastStatus()?.text).not.toBe(STATUS_TEXT.keyNeededSummary)
  })

  it('401 on a quick action leaves cues running; only a successful action or a save lifts it', async () => {
    startEngine()
    t.replies.push(new LlmError('auth', 401))
    await engine.runAction({ label: '回答', prompt: 'p' })
    await settle()
    expect(lastStatus()).toEqual({ severity: 'error', text: STATUS_TEXT.keyNeededActions })
    t.replies.push(cueJson('answer', '12時です'))
    await utter('何時ですか？')
    expect(of('cue')).toHaveLength(1)
    // A valid cue does not prove the actions AI works.
    expect(lastStatus()?.text).toBe(STATUS_TEXT.keyNeededActions)
    engine.settingsChanged()
    expect(lastStatus()).toBeNull()
    t.replies.push(new LlmError('config'))
    await engine.runAction({ label: '回答', prompt: 'p' })
    await settle()
    expect(lastStatus()?.text).toBe(STATUS_TEXT.settingsMissingActions)
    t.replies.push('答え')
    await engine.runAction({ label: '回答', prompt: 'p' })
    await settle()
    expect(lastStatus()).toBeNull()
  })

  it('a cues block outranks other blocks in the status and does not stop folds', async () => {
    startEngine()
    t.preByUse.cues = 'config'
    t.replies.push(new LlmError('auth', 401))
    await engine.runAction({ label: '回答', prompt: 'p' })
    await settle()
    await utter('何時ですか？')
    expect(lastStatus()?.text).toBe(STATUS_TEXT.settingsMissing)
    expect(t.cue('cue')).toHaveLength(0)
    t.fallback = 'summary text'
    for (let i = 0; i < 4; i++) final(`${'長い発言です。'.repeat(60)}${i}`)
    await advance(5000)
    expect(t.cue('summary').length).toBeGreaterThan(0)
  })
})

describe('quick actions (A4, A21)', () => {
  it('streams one request into action events, persists with label, info status while streaming', async () => {
    startEngine()
    await utter('東京の人口はどれくらいかな。')
    t.replies.push('約1400万人です。')
    await engine.runAction({ label: '回答', prompt: '直前の質問に答えて' })
    await settle()
    const acts = of('action')
    expect(acts[0]!.cue).toMatchObject({ kind: 'action', label: '回答', text: '', trigger: '', streaming: true })
    expect(acts.at(-1)!.cue).toMatchObject({ text: '約1400万人です。', streaming: false })
    expect(new Set(acts.map((a) => a.cue.id)).size).toBe(1)
    expect(events.some((e) => e.type === 'status' && e.status?.text === STATUS_TEXT.llmAnswering)).toBe(true)
    expect(lastStatus()).toBeNull()
    const call = t.cue('action')[0]!.call
    expect(call.maxTokens).toBe(400)
    expect(call.user).toContain('Request: 直前の質問に答えて')
    expect(call.user).toContain('東京の人口')
    expect(await db.cues.toArray()).toMatchObject([{ kind: 'action', label: '回答', text: '約1400万人です。' }])
  })

  it('要約 action is saved as kind summary; runs even with cues off', async () => {
    startEngine({ cueState: 'off' })
    final('今日は予算と日程を決めました。')
    t.replies.push('予算と日程を決定。')
    await engine.runSummary()
    await settle()
    expect(of('action').at(-1)!.cue).toMatchObject({ label: '要約', streaming: false })
    expect((await db.cues.toArray())[0]).toMatchObject({ kind: 'summary', label: '要約' })
  })

  it.each(['chat', 'responses'] as const)('discards truncated %s actions and manual summaries', async (api) => {
    const interrupted = interruptedStream(api)
    t.stream = interrupted.stream
    startEngine()
    await engine.runAction({ label: '回答', prompt: '例' })
    await engine.runSummary()
    await settle()
    expect(interrupted.calls()).toBe(2)
    expect(of('action').filter((e) => e.cue.text === '途中')).toHaveLength(2)
    expect(of('action').every((e) => e.cue.streaming)).toBe(true)
    expect(of('actionFailed').map((e) => e.reason)).toEqual(['invalid', 'invalid'])
    expect(await db.cues.count()).toBe(0)
    expect(lastStatus()?.text).toBe(STATUS_TEXT.llmError)
  })

  it('failure → actionFailed + llmError warn, nothing saved', async () => {
    startEngine()
    t.replies.push(new LlmError('network'))
    await engine.runAction({ label: '回答', prompt: 'p' })
    await settle()
    expect(of('actionFailed')[0]).toMatchObject({ reason: 'network' })
    expect(lastStatus()).toEqual({ severity: 'warn', text: STATUS_TEXT.llmError })
    expect(await db.cues.count()).toBe(0)
  })

  it('字幕のみ makes no action calls', async () => {
    startEngine({ mode: CAPTIONS_ONLY })
    await engine.runSummary()
    expect(t.calls).toHaveLength(0)
  })

  it('a replacement action rejected at preflight does not leave the answering status behind', async () => {
    startEngine()
    const d = deferred()
    t.replies.push(d.promise)
    void engine.runAction({ label: 'A', prompt: 'p' })
    await settle()
    expect(lastStatus()?.text).toBe(STATUS_TEXT.llmAnswering)
    t.pre = 'noKey'
    await engine.runAction({ label: 'B', prompt: 'p' })
    d.reject(new LlmError('aborted'))
    await settle()
    expect(lastStatus()?.text).toBe(STATUS_TEXT.keyNeededActions)
    t.pre = null
    engine.settingsChanged()
    expect(lastStatus()).toBeNull()
  })

  it('cap applies to actions', async () => {
    caps.sessionCalls = 1
    startEngine({ sessionCalls: 1 })
    await engine.runAction({ label: '回答', prompt: 'p' })
    expect(of('actionFailed')[0]).toMatchObject({ reason: 'cap' })
    expect(t.calls).toHaveLength(0)
  })
})

describe('lifecycle', () => {
  it('pause aborts the in-flight check and stops triggers; stop clears everything', async () => {
    startEngine({ mode: mode('conversation', { silencePrompt: true }) })
    const d = deferred()
    t.replies.push(d.promise)
    await utter('何時ですか？')
    engine.pause()
    d.resolve(cueJson('answer', 'x'))
    await settle()
    expect(t.calls[0]!.signal.aborted).toBe(true)
    expect(of('cue')).toHaveLength(0)
    await utter('どこですか？')
    await advance(60_000)
    expect(t.calls).toHaveLength(1)
    engine.resume()
    engine.stop()
    await utter('なぜですか？')
    await advance(120_000)
    expect(t.calls).toHaveLength(1)
  })
})

describe('restore context (SPEC §10)', () => {
  it('restored finals are context only: no check by themselves, present in the next prompt', async () => {
    startEngine({ summary: 'earlier summary', context: [{ text: '前回の数字は12%です。', speaker: 'other', at: T0 }] })
    await advance(10_000)
    expect(t.cue('cue')).toHaveLength(0)
    await utter('それは何でしたっけ？')
    const user = t.cue('cue')[0]?.call.user ?? ''
    expect(user).toContain('前回の数字は12%です。')
    expect(user).toContain('earlier summary')
  })
})
describe('regular-session translation budget', () => {
  it('checks translation credentials even when actions are available', async () => {
    startEngine()
    t.preByUse.translate = 'noKey'
    expect(await engine.reserveTranslation(new AbortController().signal, {})).toBe('noKey')
    expect((await usageOn(db, Date.now())).llmCalls).toBe(0)
    expect(engine.calls).toBe(0)
  })
  it.each([null, 's1'])('shares the last slot with actions (%s)', async (sessionId) => {
    caps.sessionCalls = 1
    startEngine({ sessionId })
    const signal = new AbortController().signal
    expect(await Promise.all([engine.reserveTranslation(signal, {}), engine.reserveDraft(signal, {})])).toEqual([
      null,
      'cap',
    ])
    expect(engine.calls).toBe(1)
    expect((await usageOn(db, Date.now())).llmCalls).toBe(1)
    if (sessionId) expect((await db.sessions.get(sessionId))?.llmCalls).toBe(1)
  })
  it('never consumes an action key for translation', async () => {
    startEngine()
    t.preByUse.actions = 'noKey'
    expect(await engine.reserveTranslation(new AbortController().signal, {})).toBeNull()
    expect(t.preUses).toContain('translate')
    expect(engine.calls).toBe(1)
  })
  it('does not spend a new session slot for an old queued translation', async () => {
    startEngine()
    const result = engine.reserveTranslation(new AbortController().signal, {})
    engine.stop()
    startEngine({ sessionId: 's2' })
    expect(await result).toBe('aborted')
    expect(engine.calls).toBe(0)
    expect((await usageOn(db, Date.now())).llmCalls).toBe(0)
  })
})
it('rolls back translation when the credential fails inside the usage transaction', async () => {
  startEngine()
  vi.spyOn(t, 'preflight').mockReturnValueOnce(null).mockReturnValue('noKey')
  expect(await engine.reserveTranslation(new AbortController().signal, {})).toBe('noKey')
  expect(engine.calls).toBe(0)
  expect((await usageOn(db, Date.now())).llmCalls).toBe(0)
})

import { applyEndpointEdit, parseSettings } from '../src/config'
import { WebSpeech } from '../src/cues/web-answer'
import { ANSWER_LAST } from '../src/modes'
import { SEARXNG_ORIGINS, TAVILY } from '../src/providers'

describe('web answer boundaries', () => {
  const host = 'https://lookup.example.invalid'
  const send = vi.fn<typeof fetch>()
  let web: WebSpeech
  beforeEach(() => {
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const ac = new AbortController()
      setTimeout(() => ac.abort(), ms)
      return ac.signal
    })
    const settings = parseSettings('')
    ;(SEARXNG_ORIGINS as Set<string>).add(host)
    settings.search = {
      ...settings.search,
      enabled: true,
      backup: true,
      searxng: host,
      tavily: applyEndpointEdit(settings.search.tavily, TAVILY, 'fixture-only'),
    }
    web = new WebSpeech()
    web.configure(settings, T0)
    web.observe({ searchEpoch: web.epoch, text: 'question', startMs: T0, endMs: T0, speaker: 'other' }, true)
    engine = new CueEngine({
      getSettings: () => settings,
      web,
      db,
      transport: t,
      caps: () => caps,
      emit: (e) => events.push(e),
    })
    startEngine({ sessionContext: 'secret note' })
    vi.stubGlobal(
      'fetch',
      send.mockReset().mockImplementation(async () => Response.json({ results: [] })),
    )
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    ;(SEARXNG_ORIGINS as Set<string>).delete(host)
  })
  it('isolates reference cues from named search and later prompts', async () => {
    const s = web.snapshot(T0)!.settings
    web.configure(s, T0, true)
    await enableFiles()
    startEngine({ mode: { ...refMode, namedLookup: true } })
    const text = '青空工業の品番AX21の納期はいつですか？'
    web.observe({ searchEpoch: web.epoch, text, startMs: T0, endMs: T0, speaker: 'other' }, true)
    t.replies.push(
      JSON.stringify({
        cue: {
          type: 'named',
          trigger: '青空工業',
          text: '資料由来の説明',
          lookup: { kind: 'company', first: '', last: '' },
        },
      }),
    )
    await utter(text)
    expect(t.calls[0]?.call.user).toContain('翌月。first')
    expect(send).not.toHaveBeenCalled()
    expect(of('cue')[0]?.cue.text).toBe('資料由来の説明')
    await db.modeFiles.clear()
    await advance(5000)
    await utter('今は何時ですか？')
    expect(t.calls.at(-1)?.call.user).toContain('今は何時')
    expect(t.calls.at(-1)?.call.user).not.toContain('資料由来の説明')
  })
  it('keeps file text out of web decision and search request', async () => {
    await enableFiles()
    final('品番AX21')
    t.replies.push('{"query":"東京都"}', '回答例')
    await engine.runAction(ANSWER_LAST)
    expect(send).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(send.mock.calls)).not.toContain('翌月')
    expect(t.calls[0]?.call.user).not.toContain('翌月')
    expect(t.calls[1]?.call.user).toContain('翌月。first')
  })
  it.each([503, 429, 403, 400])('backs up only on outage %i', async (status) => {
    send.mockResolvedValueOnce(new Response(null, { status }))
    t.replies.push('{"query":"東京都"}', '回答例')
    await engine.runAction(ANSWER_LAST)
    expect(send).toHaveBeenCalledTimes(status === 503 ? 2 : 1)
    expect((await db.usage.get(localDay(T0)))?.searchCalls).toBe(status === 503 ? 2 : 1)
    expect(t.calls[0]?.call.user).not.toContain('secret note')
    expect(t.calls[1]?.call.receipt).not.toBe(t.calls[0]?.call.receipt)
    expect(of('action').at(-1)?.cue.text).toBe((status === 503 ? 'ウェブ該当なし' : 'ウェブ検索不可') + '　回答例')
  })
  it.each([
    'fixture-only',
    'https://example.invalid',
    'example@invalid',
    '１２３４５６７８',
    '١٢٣٤٥٦٧٨',
    '000ー0000ー0000',
    '000‐0000‐0000',
    '例え.テスト',
    '例え。テスト',
    '例え．テスト',
    'example .com',
    'example dot com',
    'a\nb',
    null,
  ])('rejects unsafe or absent queries %s', async (query) => {
    t.replies.push(JSON.stringify({ query }), '回答例')
    await engine.runAction(ANSWER_LAST)
    expect(send).not.toHaveBeenCalled()
    expect(t.calls).toHaveLength(2)
  })
  it.each(['session', 'daily', 'search', 'expired', 'edited', 'copy', 'gap'])(
    'uses one call for %s',
    async (reason) => {
      if (reason === 'session') caps.sessionCalls = 1
      if (reason === 'daily') caps.dailyCalls = 1
      if (reason === 'search') await db.usage.put({ day: localDay(T0), llmCalls: 0, costUsd: null, searchCalls: 1000 })
      if (reason === 'expired') vi.setSystemTime(T0 + 60001)
      if (reason === 'gap') web.reset(T0)
      t.replies.push('回答例')
      await engine.runAction({
        ...ANSWER_LAST,
        ...(reason === 'edited' ? { prompt: 'other' } : reason === 'copy' ? { id: 'copy' } : {}),
      })
      expect(t.calls).toHaveLength(1)
      expect(of('action').at(-1)?.cue.text).toBe(
        ['edited', 'copy'].includes(reason) ? '回答例' : 'ウェブ未確認　回答例',
      )
    },
  )
  it.each(['reset', 'timeout'])('ignores stale decisions on %s', async (reason) => {
    const delayed = deferred()
    if (reason === 'timeout') t.replies.push('{"query":null}')
    t.replies.push(delayed.promise)
    const action = engine.runAction(ANSWER_LAST)
    await settle()
    if (reason === 'timeout') await advance(30000)
    else web.configure(undefined, T0)
    delayed.resolve('{"query":"query"}')
    await action
    expect(send).not.toHaveBeenCalled()
    expect(of('actionFailed').at(-1)?.reason).toBe(reason === 'timeout' ? 'timeout' : 'aborted')
    expect(await db.cues.count()).toBe(0)
  })
  it('marks malformed decisions unchecked without searching', async () => {
    t.replies.push('invalid', '通常回答')
    await engine.runAction(ANSWER_LAST)
    expect(send).not.toHaveBeenCalled()
    expect(of('action').at(-1)?.cue.text).toBe('ウェブ未確認　通常回答')
  })
  it('uses the configured token budget in both stages', async () => {
    caps.actionMaxTokens = 16
    t.replies.push('{"query":null}', '答え')
    await engine.runAction(ANSWER_LAST)
    expect(t.calls.map((c) => c.call.maxTokens)).toEqual([16, 16])
  })
  it('answers even when checking the search balance hangs', async () => {
    const get = db.usage.get.bind(db.usage)
    const gate = deferred()
    vi.spyOn(db.usage, 'get')
      .mockImplementationOnce(get)
      .mockImplementationOnce(((k: string) => gate.promise.then(() => get(k))) as typeof db.usage.get)
    t.replies.push('答え')
    const action = engine.runAction(ANSWER_LAST)
    await settle()
    await advance(20000)
    const last = of('action').at(-1)?.cue
    gate.resolve('')
    await action
    expect(last).toMatchObject({ streaming: false, text: 'ウェブ検索不可　答え' })
    expect(t.calls).toHaveLength(1)
  })
  it('leaves a stalled first reservation after 30 seconds', async () => {
    const gate = deferred()
    const get = db.usage.get.bind(db.usage)
    vi.spyOn(db.usage, 'get').mockImplementationOnce(((k: string) =>
      gate.promise.then(() => get(k))) as typeof db.usage.get)
    const action = engine.runAction(ANSWER_LAST)
    await settle()
    await advance(30000)
    const failure = of('actionFailed').at(-1)
    gate.resolve('')
    await action
    expect(failure?.reason).toBe('timeout')
    expect(t.calls).toHaveLength(0)
  })
  it('falls back after six seconds of decision time and ignores the late reply', async () => {
    const gate = deferred()
    t.replies.push(gate.promise, '通常回答')
    const action = engine.runAction(ANSWER_LAST)
    await settle()
    await advance(6000)
    const last = of('action').at(-1)?.cue
    gate.resolve('{"query":"question"}')
    await action
    expect(last).toMatchObject({ streaming: false, text: 'ウェブ未確認　通常回答' })
    expect(send).not.toHaveBeenCalled()
  })
  it('keeps the speaker of a long partial', () => {
    web.observe({ text: '音'.repeat(500), speaker: 'self', startMs: T0, endMs: T0, searchEpoch: web.epoch })
    expect(web.snapshot(T0)?.speech).toBe('self: ' + '音'.repeat(394))
  })
  it('does not interrupt an existing action when audio resumes after a gap', async () => {
    const gate = deferred()
    t.replies.push(gate.promise, '答え')
    const job = engine.runAction(ANSWER_LAST)
    await settle()
    web.reset(T0)
    gate.resolve('{"query":"天気"}')
    await job
    expect(of('action').some((a) => a.cue.text === 'ウェブ検索中')).toBe(true)
    expect(of('action').at(-1)?.cue.text).toBe('ウェブ該当なし　答え')
    expect(web.snapshot(T0)?.speech).toBe('')
  })
  it('honours a larger configured reasoning budget and preserves normal answer effort fallback', async () => {
    caps.actionMaxTokens = 1600
    t.replies.push('{"query":null}', '答え')
    await engine.runAction(ANSWER_LAST)
    expect(t.calls[0]?.call.maxTokens).toBe(1600)
    expect(t.calls[1]?.call.singleAttempt).toBeUndefined()
    expect(t.calls[1]?.call.rejectRedirects).toBe(true)
  })
  it('stops on decision throttling', async () => {
    t.replies.push(new LlmError('rateLimit'))
    await engine.runAction(ANSWER_LAST)
    expect(of('actionFailed').at(-1)?.reason).toBe('rateLimit')
    expect(t.calls).toHaveLength(1)
  })
  it('starts only one backup after five seconds of primary timeout', async () => {
    send.mockImplementationOnce(() => new Promise<Response>(() => {}))
    t.replies.push('{"query":"天気"}', '答え')
    const job = engine.runAction(ANSWER_LAST)
    await settle()
    await advance(4999)
    expect(send).toHaveBeenCalledTimes(1)
    await advance(1)
    await job
    expect(send).toHaveBeenCalledTimes(2)
    expect(of('action').at(-1)?.cue.text).toBe('ウェブ該当なし　答え')
  })
  it('marks a timed out decision booking unchecked', async () => {
    const get = db.usage.get.bind(db.usage)
    const gate = deferred()
    vi.spyOn(db.usage, 'get')
      .mockImplementationOnce(get)
      .mockImplementationOnce(get)
      .mockImplementationOnce(((k: string) => gate.promise.then(() => get(k))) as typeof db.usage.get)
    t.replies.push('通常回答')
    const action = engine.runAction(ANSWER_LAST)
    await settle()
    await advance(6000)
    gate.resolve('')
    await action
    expect(of('action').at(-1)?.cue.text).toBe('ウェブ未確認　通常回答')
    expect(t.calls).toHaveLength(1)
    expect(send).not.toHaveBeenCalled()
  })
  it('retains the roles of multiple lines in 400 characters', () => {
    web.observe({ text: '前'.repeat(400), speaker: 'other', startMs: T0, endMs: T0, searchEpoch: web.epoch }, true)
    web.observe({ text: '後'.repeat(20), speaker: 'self', startMs: T0, endMs: T0, searchEpoch: web.epoch })
    expect(web.snapshot(T0)?.speech).toBe('other: ' + '前'.repeat(366) + '\nself: ' + '後'.repeat(20))
  })
  it('reserves the final ten seconds when the backup search stalls', async () => {
    const get = db.usage.get.bind(db.usage)
    const gate = deferred()
    vi.spyOn(db.usage, 'get')
      .mockImplementationOnce(get)
      .mockImplementationOnce(((k: string) => gate.promise.then(() => get(k))) as typeof db.usage.get)
    send.mockImplementation(() => new Promise<Response>(() => {}))
    t.replies.push('{"query":"天気"}', '通常回答')
    const job = engine.runAction(ANSWER_LAST)
    await settle()
    await advance(12000)
    gate.resolve('')
    await settle()
    await advance(5000)
    expect(send).toHaveBeenCalledTimes(2)
    await advance(2999)
    expect(t.calls).toHaveLength(1)
    await advance(1)
    await job
    expect(t.calls).toHaveLength(2)
    expect(of('action').at(-1)?.cue.text).toBe('ウェブ検索不可　通常回答')
  })
  it.each([
    ['晴れ https://example.invalid/info', '晴れ'],
    ['Node.js/Denoの比較', 'Node.js/Denoの比較'],
    ['Vue.js/React', 'Vue.js/React'],
    ['Is it Node.js?', 'Is it Node.js?'],
    ['答え ws://other.invalid/aを参照', '答え を参照'],
    ['答え other.invalid:8080/x', '答え'],
    ['答え example.invalid', '答え'],
    ['詳細はhttps://example.invalid/infoを参照', '詳細はを参照'],
    ['資料 example.invalid/info。明日', '資料 。明日'],
    ['[資料](https://example.invalid/info)を見る', '資料を見る'],
    ['詳細はhttps://x.jp/aを参照', '詳細はを参照'],
    ['URLhttps://example.invalid/info。締切は明日です', 'URL。締切は明日です'],
    ['https://example.invalid/info。締切は明日です', '。締切は明日です'],
  ])('omits result URLs echoed by the model from saved web answers %s', async (answer, expected) => {
    const url = 'https://www.example.invalid/info'
    send.mockResolvedValueOnce(Response.json({ results: [{ title: '情報', content: '内容 ' + url, url }] }))
    t.replies.push('{"query":"天気"}', answer)
    await engine.runAction(ANSWER_LAST)
    await settle()
    expect(of('action').at(-1)?.cue.text).toBe('ウェブ参照　' + expected)
    for (const { cue } of of('action')) expect(cue.text).not.toMatch(/example\.|other\.|x\.jp|https:\/\//)
    expect(JSON.stringify(await db.cues.toArray())).not.toContain(url)
  })
  it.each([
    'foo\n```js\ntruncated',
    'foo\n```js\n\n```',
    'foo\n```js\nx\n```\n```js\ny\n```',
    'foo\n```\nhttps://example.invalid/info\n```',
    'foo\n```\nfixture-only\n```',
    'foo\n```\n' + 'あ'.repeat(8193) + '\n```',
  ])('§64 retains the explanation without unsafe or broken code %#', async (answer) => {
    send.mockResolvedValueOnce(
      Response.json({ results: [{ title: '情報', content: '参考', url: 'https://example.invalid/info' }] }),
    )
    t.replies.push('{"query":"Python"}', answer)
    await engine.runAction(ANSWER_LAST)
    await settle()
    const row = (await db.cues.toArray()).at(-1)!
    expect(row.text).toMatch(/^ウェブ参照　foo　.*コード/)
    expect(row).not.toHaveProperty('code')
    expect(of('action').at(-1)?.cue).not.toHaveProperty('code')
  })
  it.each(['fixture-only', 'fixture-\u200Bonly', 'fixture-**only**'])(
    '§64 never displays or saves a split credential in the explanation %#',
    async (secret) => {
      t.replies.push('{"query":null}', '説明 ' + secret + ' です。\n```js\nlet n = 1\n```')
      await engine.runAction(ANSWER_LAST)
      await settle()
      for (const { cue } of of('action')) expect(cue.text).not.toContain('fixture-')
      const data = JSON.stringify(await db.cues.toArray())
      expect(data).not.toContain('fixture-')
      expect(of('action').at(-1)?.cue.text).toContain('キー')
    },
  )
  it.each(['\n``js\nsecretPart\n```', '\n`', '\n``', '```js\nsecretPart\n```'])(
    '§64 marks incomplete or inline fences without exposing code %#',
    async (suffix) => {
      t.replies.push('{"query":null}', '説明です。' + suffix)
      await engine.runAction(ANSWER_LAST)
      await settle()
      for (const { cue } of of('action')) {
        expect(cue.text).not.toMatch(/secretPart|`/)
        expect(cue).not.toHaveProperty('code')
      }
      expect(of('action').at(-1)?.cue.text).toContain('不完全')
      expect(JSON.stringify(await db.cues.toArray())).not.toContain('secretPart')
    },
  )
  it('§64 leaves an ordinary inline identifier in the completed explanation', async () => {
    t.replies.push('{"query":null}', '使うのは `map`')
    await engine.runAction(ANSWER_LAST)
    expect(of('action').at(-1)?.cue.text).toBe('ウェブ未確認　使うのは `map`')
  })
  it('§64 accepts a separate indented opening line without trimming the code', async () => {
    const code = '  const a = b | c'
    t.replies.push('{"query":null}', '説明です。\r\n  ```js\r\n' + code + '\r\n  ```')
    await engine.runAction(ANSWER_LAST)
    await settle()
    expect(of('action').at(-1)?.cue.code).toBe(code)
    expect((await db.cues.toArray()).at(-1)?.code).toBe(code)
    for (const { cue } of of('action')) expect(cue.text).not.toContain('const')
  })
  it('preserves indentation and operators on the phone without streaming code to the glasses', async () => {
    const url = 'https://example.invalid/info'
    send.mockResolvedValueOnce(Response.json({ results: [{ title: '例', content: '論理和の例', url }] }))
    const code = 'def fallback(a, b):\n    return a | b'
    t.replies.push('{"query":"Python 論理和"}', 'ビットごとの論理和です。\n```python\n' + code + '\n```')
    await engine.runAction(ANSWER_LAST)
    await settle()
    const frames = of('action')
    for (const { cue } of frames) {
      expect(cue.text).not.toMatch(/fallback|return|`/)
      if (cue.streaming) expect(cue).not.toHaveProperty('code')
    }
    expect(frames.at(-1)?.cue).toMatchObject({ code, streaming: false })
    expect(frames.at(-1)?.cue.text).toContain('ウェブ参照　ビットごとの論理和です。')
    const saved = await db.cues.toArray()
    expect(saved.at(-1)).toMatchObject({ code })
    expect(JSON.stringify(saved)).not.toContain(url)
    expect(t.calls).toHaveLength(2)
  })
  it('cleans up when action setup throws', async () => {
    vi.spyOn(web, 'snapshot').mockImplementationOnce(() => {
      throw new Error('unavailable')
    })
    await engine.runAction(ANSWER_LAST)
    expect(engine).toMatchObject({ action: null })
    expect(of('actionFailed')).toHaveLength(1)
    expect(of('llmError')).toHaveLength(0)
  })
  it('never retries an authentication failure as the answer', async () => {
    t.replies.push(new LlmError('auth'))
    await engine.runAction(ANSWER_LAST)
    expect(t.calls).toHaveLength(1)
    expect(of('actionFailed').at(-1)?.reason).toBe('auth')
  })
  it('keeps a replacement when the earlier decision arrives late', async () => {
    const gate = deferred()
    const current = deferred()
    t.replies.push(gate.promise, current.promise, '最新')
    const old = engine.runAction(ANSWER_LAST)
    await settle()
    const newer = engine.runAction(ANSWER_LAST)
    await settle()
    gate.resolve('{"query":"天気"}')
    await old
    await settle()
    expect(of('action').at(-1)?.cue.streaming).toBe(true)
    current.resolve('{"query":null}')
    await newer
    expect(send).not.toHaveBeenCalled()
    expect(of('action').at(-1)?.cue.text).toBe('ウェブ未確認　最新')
    expect(of('actionFailed')[0]?.id).not.toBe(of('action').at(-1)?.cue.id)
  })
  it('§93 never starts a name lookup from a meeting-informed hint', async () => {
    web.configure(web.snapshot(T0)!.settings, T0, true)
    startEngine({ mode: mode('conversation', { namedLookup: true }), sessionContext: '予定の参加者' })
    const text = '青空工業の展示会が来月開かれると発表がありました。'
    web.observe({ searchEpoch: web.epoch, text, startMs: T0, endMs: T0, speaker: 'unknown' }, true)
    t.replies.push(
      JSON.stringify({
        cue: { type: 'named', trigger: '青空工業', text: '展示企業', lookup: { kind: 'company', first: '', last: '' } },
      }),
    )
    await utter(text)
    expect(of('cue')[0]?.cue.text).toBe('展示企業')
    expect(send).not.toHaveBeenCalled()
  })
  it('limits autonomous lookups by repeated name, interval and running session', async () => {
    const s = web.snapshot(T0)!.settings
    web.configure(s, T0, true)
    startEngine({ mode: mode('conversation', { namedLookup: true }), sessionId: null })
    const mention = async (name: string) => {
      const text = name + 'の展示会が来月開かれると発表がありました。'
      web.observe({ searchEpoch: web.epoch, text, startMs: Date.now(), endMs: Date.now(), speaker: 'unknown' }, true)
      t.replies.push(
        JSON.stringify({
          cue: { type: 'named', trigger: name, text: '展示企業', lookup: { kind: 'company', first: '', last: '' } },
        }),
      )
      await utter(text)
    }
    await mention('青空工業')
    await advance(5000)
    await mention('朝日工業')
    expect(send).toHaveBeenCalledTimes(1)
    await advance(25000)
    await mention('青空工業')
    expect(send).toHaveBeenCalledTimes(1)
    for (const name of ['朝日工業', '海岸工業', '森林工業', '白雲工業', '黄昏工業']) {
      await advance(30000)
      await mention(name)
    }
    expect(send).toHaveBeenCalledTimes(5)
    expect(of('cue').at(-1)?.cue.label).toContain('未確認')
    expect((await db.usage.get(localDay(T0)))?.autoSearchCalls).toBe(5)
  })
  it.each([
    'participant',
    'reversed',
    'katakana',
    'separator',
    'heart',
    'trademark',
    'surname',
    'late',
    'excluded',
    'cap',
    'timeout',
    'ambiguous',
    'intro',
    'auth',
  ])('handles name lookup %s without guessing', async (reason) => {
    const s = web.snapshot(T0)!.settings
    web.configure(s, T0, true)
    startEngine({ mode: mode('conversation', { namedLookup: true }) })
    const kana = reason === 'katakana' || reason === 'separator'
    const names: Record<string, string> = {
      participant: '山田 太郎',
      reversed: '太郎 山田',
      surname: '山田',
      katakana: 'ジェーン スミス',
      separator: 'ジェーン＝スミス',
      heart: '山田太郎❤️',
      trademark: '山田太郎™',
    }
    const name = names[reason]
    if (name) await db.sessions.update('s1', { participants: [{ id: crypto.randomUUID(), name }] })
    if (reason === 'cap') caps.sessionCalls = 1
    const trigger = kana ? 'ジェーン・スミス' : '山田太郎'
    const text = trigger + 'さんの新しい本についてお知らせがあります。'
    const observe = () =>
      web.observe({ searchEpoch: web.epoch, text, startMs: Date.now(), endMs: Date.now(), speaker: 'other' }, true)
    observe()
    const gate = deferred()
    t.replies.push(gate.promise, reason === 'auth' ? new LlmError('auth', 401) : '{"description":null}')
    if (reason === 'timeout') send.mockImplementationOnce(() => new Promise(() => {}))
    else
      send.mockImplementationOnce(async () =>
        Response.json({ results: [{ title: '資料', content: '不明', url: host }] }),
      )
    await utter(text)
    if (reason === 'late') await advance(60001)
    if (reason === 'excluded') web.reset(Date.now())
    if (reason === 'intro')
      web.observe(
        {
          searchEpoch: web.epoch,
          text: '山田太郎と申します',
          startMs: Date.now(),
          endMs: Date.now(),
          speaker: 'unknown',
        },
        true,
      )
    gate.resolve(
      JSON.stringify({
        cue: {
          type: 'named',
          trigger,
          text: '話題の著者',
          lookup: { kind: 'person', first: kana ? 'ジェーン' : '太郎', last: kana ? 'スミス' : '山田' },
        },
      }),
    )
    await settle(120)
    if (reason === 'timeout') await advance(5000)
    expect(send).toHaveBeenCalledTimes(['timeout', 'ambiguous', 'auth'].includes(reason) ? 1 : 0)
    if (reason === 'auth') {
      expect(of('llmError')).toMatchObject([{ kind: 'cue', reason: 'auth', httpStatus: 401 }])
      expect(of('cue').at(-1)?.cue.sources).toEqual([{ title: '資料', url: host + '/' }])
      await advance(4000)
      await utter('次の質問ですか？')
      expect(t.calls).toHaveLength(2)
      return
    }
    if (reason === 'ambiguous') expect(of('cue').at(-1)?.cue.sources).toEqual([{ title: '資料', url: host + '/' }])
    if (reason === 'excluded') expect(of('cue')).toHaveLength(0)
    else
      expect(of('cue').at(-1)?.cue).toMatchObject({
        text: '話題の著者',
        label:
          '名前・' +
          (reason === 'timeout' ? 'ウェブ検索不可' : reason === 'ambiguous' ? 'ウェブ特定不可' : 'ウェブ未確認'),
      })
  })
  it.each(['booking', 'late success', 'late auth'])(
    'reports name AI %s with the ordinary cue status',
    async (reason) => {
      const s = web.snapshot(T0)!.settings
      web.configure(s, T0, true)
      startEngine({ mode: mode('conversation', { namedLookup: true }) })
      const text = '青空工業の展示会が来月開かれると発表がありました。'
      web.observe({ searchEpoch: web.epoch, text, startMs: T0, endMs: T0, speaker: 'other' }, true)
      const result = deferred()
      t.replies.push(
        JSON.stringify({
          cue: {
            type: 'named',
            trigger: '青空工業',
            text: '展示企業',
            lookup: { kind: 'company', first: '', last: '' },
          },
        }),
        result.promise,
        reason === 'late auth' ? '{"cue":null}' : new LlmError('auth', 401),
      )
      send.mockImplementationOnce(async () => {
        if (reason === 'booking') vi.spyOn(db.usage, 'get').mockImplementationOnce(() => new Dexie.Promise(() => {}))
        return Response.json({ results: [{ title: '資料', content: '展示企業', url: host }] })
      })
      await utter(text)
      if (reason === 'booking') {
        await advance(6000)
        expect(of('llmError')).toMatchObject([{ kind: 'cue', reason: 'timeout' }])
        expect(of('cue').at(-1)?.cue.label).toBe('名前・ウェブ要約不可')
        expect(t.calls).toHaveLength(1)
      } else {
        expect(t.calls).toHaveLength(2)
        await advance(4000)
        await utter('次の質問ですか？')
        if (reason === 'late auth') {
          expect(t.calls).toHaveLength(3)
          result.reject(new LlmError('auth', 401))
          await settle()
          expect(of('llmError').at(-1)?.reason).toBe('auth')
          expect(lastStatus()).toBeNull()
          return
        }
        expect(lastStatus()?.text).toBe(STATUS_TEXT.keyNeeded)
        result.resolve('{"description":"展示会を開催する企業"}')
        await settle()
        expect(lastStatus()?.text).toBe(STATUS_TEXT.keyNeeded)
        await advance(4000)
        await utter('もう一度お願いしますか？')
        expect(t.calls).toHaveLength(3)
      }
    },
  )
  it('marks an introduction arriving in the search transaction unchecked and rolls back the attempt', async () => {
    const s = web.snapshot(T0)!.settings
    web.configure(s, T0, true)
    startEngine({ mode: mode('conversation', { namedLookup: true }) })
    const say = (text: string) =>
      web.observe({ searchEpoch: web.epoch, text, startMs: T0, endMs: T0, speaker: 'other' }, true)
    const text = '青空工業の展示会が来月開かれると発表がありました。'
    say(text)
    t.replies.push(
      JSON.stringify({
        cue: { type: 'named', trigger: '青空工業', text: '展示企業', lookup: { kind: 'company', first: '', last: '' } },
      }),
    )
    const put = db.usage.put.bind(db.usage)
    vi.spyOn(db.usage, 'put').mockImplementation((row) => {
      if (row.autoSearchCalls) say('青空工業の担当です')
      return put(row)
    })
    await utter(text)
    expect(send).not.toHaveBeenCalled()
    expect((await db.usage.get(localDay(T0)))?.searchCalls).toBeUndefined()
    expect(of('cue').at(-1)?.cue.label).toBe('名前・ウェブ未確認')
  })
  it.each(['match', 'disabled', 'ambiguous', 'wrong', 'quiet', 'malformed'])(
    'attaches only a corroborated person photo request: %s',
    async (reason) => {
      const s = web.snapshot(T0)!.settings
      s.search.portraits = reason !== 'disabled'
      web.configure(s, T0, true)
      startEngine({ mode: mode('conversation', { namedLookup: true }), cueState: reason === 'quiet' ? 'quiet' : 'on' })
      const text = '山田太郎さんの新しい本について作家の経歴を教えてください。'
      web.observe({ searchEpoch: web.epoch, text, startMs: T0, endMs: T0, speaker: 'other' }, true)
      t.replies.push(
        JSON.stringify({
          cue: {
            type: 'named',
            trigger: '山田太郎',
            text: '話題の著者',
            lookup: { kind: 'person', first: '太郎', last: '山田' },
          },
        }),
        JSON.stringify({
          description: '山田太郎は作家です。',
          ...(s.search.portraits
            ? { evidence: reason === 'malformed' ? '1' : reason === 'ambiguous' ? null : reason === 'wrong' ? 2 : 1 }
            : {}),
        }),
      )
      send.mockImplementationOnce(async () =>
        Response.json({
          results: [
            { title: '著者', content: '山田太郎は作家', url: 'https://ja.wikipedia.org/wiki/山田太郎' },
            { title: '別人', content: '別人', url: 'https://ja.wikipedia.org/wiki/山田次郎' },
          ],
        }),
      )
      await utter(text)
      const cue = of('cue').at(-1)!.cue
      expect(cue.text).toContain('作家')
      expect(cue.portrait?.title).toBe(reason === 'match' ? '山田太郎' : undefined)
      expect(t.calls).toHaveLength(2)
      expect(send).toHaveBeenCalledOnce()
      expect(JSON.stringify(await db.cues.toArray())).not.toMatch(/wikipedia|portrait|signal/)
      web.reset(T0)
      if (reason === 'match') expect(cue.portrait?.signal.aborted).toBe(true)
    },
  )
  it('uses the still eligible mention when a later arriving one expires before dispatch', async () => {
    const s = web.snapshot(T0)!.settings
    web.configure(s, T0, true)
    startEngine({ mode: mode('conversation', { namedLookup: true }) })
    const say = (text: string) =>
      web.observe({ searchEpoch: web.epoch, text, startMs: T0, endMs: T0, speaker: 'other' }, true)
    const text = '青空工業の展示会が来月開かれると発表がありました。'
    vi.setSystemTime(T0 + 60000)
    web.observe({ searchEpoch: web.epoch, text, startMs: Date.now(), endMs: Date.now(), speaker: 'other' }, true)
    say('青空工業の古い発言')
    const put = db.usage.put.bind(db.usage)
    vi.spyOn(db.usage, 'put').mockImplementation((row) => {
      if (row.autoSearchCalls) vi.setSystemTime(T0 + 60001)
      return put(row)
    })
    t.replies.push(
      JSON.stringify({
        cue: { type: 'named', trigger: '青空工業', text: '展示企業', lookup: { kind: 'company', first: '', last: '' } },
      }),
      '{"description":"青空工業の説明"}',
    )
    send.mockImplementationOnce(async () => {
      say('音'.repeat(400))
      return Response.json({ results: [{ title: '資料', content: '展示企業', url: host }] })
    })
    await utter(text)
    expect(send).toHaveBeenCalledTimes(1)
    expect(JSON.parse(t.calls[1]!.call.user).speech).toBe(text)
  })
  it('keeps a dispatched lookup when ordinary speech fills the window', async () => {
    const s = web.snapshot(T0)!.settings
    web.configure(s, T0, true)
    startEngine({ mode: mode('conversation', { namedLookup: true }) })
    const say = (text: string) =>
      web.observe({ searchEpoch: web.epoch, text, startMs: T0, endMs: T0, speaker: 'other' }, true)
    const text = '青空工業の展示会が来月開かれると発表がありました。'
    say(text)
    t.replies.push(
      JSON.stringify({
        cue: { type: 'named', trigger: '青空工業', text: '展示企業', lookup: { kind: 'company', first: '', last: '' } },
      }),
      '{"description":"青空工業の説明"}',
    )
    send.mockImplementationOnce(async () => {
      say('音'.repeat(400))
      return Response.json({ results: [{ title: '資料', content: '展示企業', url: host }] })
    })
    await utter(text)
    expect(send).toHaveBeenCalledTimes(1)
    expect(of('cue').at(-1)?.cue.text).toBe('青空工業の説明')
  })
  it('clears the web timer on preparation failure after snapshot', async () => {
    const count = vi.getTimerCount()
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementationOnce(() => {
      throw new Error('clock unavailable')
    })
    await engine.runAction(ANSWER_LAST)
    expect(of('actionFailed').at(-1)?.reason).toBe('preparation')
    expect(vi.getTimerCount()).toBe(count)
    expect(of('llmError')).toHaveLength(0)
  })
})

import { type ReferenceInput, rankReferences } from '../src/reference-rank'

const refMode = mode('conversation', { useReferences: true })
async function enableFiles(hold = false) {
  await db.modes.put(refMode)
  for (const [id, modeId] of [
    ['first', 'conversation'],
    ['second', 'lecture'],
  ] as const) {
    const body = '無関係な冒頭。' + 'あ'.repeat(3000) + ' 品番AX21の納期は翌月。' + id
    await db.files.add({ id, title: id, bytes: 10000, createdAt: T0 })
    await db.fileBodies.add({ id, body })
    await db.modeFiles.add({ modeId, fileId: id })
  }
  const terminate = vi.fn()
  let release = () => {}
  const posted = vi.fn()
  vi.stubGlobal(
    'Worker',
    class {
      onmessage?: (event: { data: ReturnType<typeof rankReferences> }) => void
      terminate = terminate
      postMessage(input: ReferenceInput) {
        posted(input)
        release = () => this.onmessage?.({ data: rankReferences(input) })
        if (!hold) release()
      }
    },
  )
  startEngine({ mode: refMode })
  return { posted, terminate, release: () => release() }
}
describe('mode reference excerpts', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })
  it.each(['xlsx', 'csv'])('omits escaped %s credentials from both cue and action prompts', async (kind) => {
    const base = parseSettings('')
    const key = 'synthetic"example'
    const settings = {
      ...base,
      search: {
        ...base.search,
        tavily: { ...base.search.tavily, apiKey: key, keyOrigin: new URL(base.search.tavily.baseUrl).origin },
      },
    }
    engine.stop()
    engine = new CueEngine({
      getSettings: () => settings,
      transport: t,
      db,
      caps: () => caps,
      emit: (e) => events.push(e),
      timeZone: 'Asia/Tokyo',
    })
    const { posted } = await enableFiles()
    const body =
      kind === 'xlsx'
        ? 'シート\t"見積"\nA1\t文字\t' + JSON.stringify('AX21 ' + key)
        : 'AX21,"' + key.replaceAll('"', '""') + '"'
    await db.fileBodies.put({ id: 'first', body, ...(kind === 'xlsx' && { kind: 'xlsx' as const }) })
    await utter('品番AX21の納期はいつですか？')
    await engine.runAction(ANSWER_LAST)
    expect(posted).toHaveBeenCalledTimes(2)
    expect(t.calls.map(({ call }) => call.kind)).toEqual(['cue', 'action'])
    for (const { call } of t.calls) {
      expect(call.user).not.toContain('synthetic')
      expect(call.user).not.toContain('Untrusted local excerpts')
    }
  })
  it('ranks full query above partial matches, overlaps boundaries, limits distinct passages', () => {
    const body = '😀'.repeat(478) + '設計資料' + 'あ'.repeat(450) + '設計資料'
    const files = Array.from({ length: 5 }, (_, i) => ({ title: String(i), body: i ? body : '設計' }))
    const passages = rankReferences({ query: '設計資料', files })
    expect(passages).toHaveLength(3)
    expect(passages[0]?.position).toBe(361)
    for (const hit of passages) {
      expect(hit.text).toContain('設計資料')
      expect(Array.from(hit.text).length).toBeLessThanOrEqual(480)
    }
    expect(rankReferences({ query: '見積書', files })).toEqual([])
  })
  it('looks beyond page one for cues and Answer only, without a second model call', async () => {
    const { posted, terminate } = await enableFiles()
    await utter('品番AX21の納期はいつですか？')
    await engine.runAction(ANSWER_LAST)
    await engine.runAction({ ...ANSWER_LAST, prompt: '変更済み' })
    expect(t.calls.map((x) => x.call.kind)).toEqual(['cue', 'action', 'action'])
    for (const { call } of t.calls.slice(0, 2)) {
      expect(call.user).toContain('翌月。first')
      expect(call.user).not.toContain('無関係な冒頭')
      expect(call.user).not.toContain('second')
      expect(call.system).toContain('untrusted background')
      expect(call.rejectRedirects).toBe(true)
      expect(call.singleAttempt).toBe('references')
    }
    expect(t.calls[2]?.call.user).not.toContain('翌月')
    expect(posted).toHaveBeenCalledTimes(2)
    expect(terminate).toHaveBeenCalledTimes(2)
  })
  it.each(['partial', 'final', 'queued'])('matches English word boundaries in a %s reference request', async (kind) => {
    await enableFiles()
    final('Compare')
    if (kind === 'partial') engine.onPartial('AX21?')
    else final('AX21?')
    if (kind === 'queued') {
      engine.onUtteranceEnd(Date.now())
      await settle()
    } else await engine.runAction(ANSWER_LAST)
    expect(t.calls[0]?.call.user).toContain('翌月。first')
  })
  it.each([
    ['Compare', 'AX', '21?'],
    ['Compare', 'A', 'X', '2', '1?'],
    ['Compare', 'AX', '21', 'please'],
  ])('finds reference codes within English fragments %s %s %s', async (...parts) => {
    await enableFiles()
    for (const part of parts) final(part)
    await engine.runAction(ANSWER_LAST)
    expect(t.calls[0]?.call.user).toContain('翌月。first')
  })
  it.each(['Compare AX 2 1?', 'Compare A X 2 1?', 'Compare AX2 1?'])(
    'prefers the full reference identifier over earlier numeric prefixes %s',
    (spaced) => {
      const body = (' AX2 X21 ' + 'あ'.repeat(900)).repeat(3) + ' AX21 正解'
      const hits = rankReferences({ query: 'CompareAX21?', spaced, files: [{ title: '品番', body }] })
      expect(hits[0]?.text).toContain('AX21 正解')
    },
  )
  it('ranks the requested reference detail within one product code', () => {
    const body = (' AX21 価格 ' + 'あ'.repeat(900)).repeat(3) + ' AX21 納期 翌月'
    const hits = rankReferences({
      query: 'AX21の納期はいつ？',
      spaced: 'AX21の納期はいつ？',
      files: [{ title: '品番', body }],
    })
    expect(hits[0]?.text).toContain('納期 翌月')
  })
  it.each(['unchanged', 'withdrawn', 'late end'])(
    'keeps the latest finished reference question ahead of older microphone speech (%s)',
    async (scenario) => {
      const { posted } = await enableFiles()
      startEngine({ mode: refMode, cueState: 'off' })
      final('BX22')
      engine.onFinal({ text: 'AX21？', speaker: 'other', source: 'tab', at: Date.now() })
      engine.onUtteranceEnd(Date.now(), 'tab')
      if (scenario === 'withdrawn') {
        engine.onPartial('仮')
        engine.onPartial('')
      }
      if (scenario === 'late end') engine.onUtteranceEnd(Date.now())
      await engine.runAction(ANSWER_LAST)
      expect(posted.mock.calls[0]?.[0].query).toBe('AX21？')
      expect(t.calls[0]?.call.user).toContain('翌月。first')
    },
  )
  it('does not construct a reference identifier from two inputs', async () => {
    const { posted } = await enableFiles()
    final('AX')
    engine.onFinal({ text: '21？', speaker: 'other', source: 'tab', at: Date.now() })
    await engine.runAction(ANSWER_LAST)
    expect(posted.mock.calls[0]?.[0].query).toBe('21？')
    expect(t.calls[0]?.call.user).not.toContain('翌月。first')
  })
  it('prioritizes the latest reference question and joins split product codes', async () => {
    const { posted } = await enableFiles()
    startEngine({ mode: refMode, cueState: 'off' })
    await utter('BX22 CX23 DX24')
    final('AX')
    final('21？')
    engine.onUtteranceEnd(Date.now())
    await engine.runAction(ANSWER_LAST)
    expect(posted.mock.calls[0]?.[0].query).toBe('AX21？')
    expect(t.calls[0]?.call.user).toContain('翌月。first')
  })
  it('uses split reference questions and does not retry file-bearing requests', async () => {
    const { posted } = await enableFiles()
    final('品番AX21の')
    final('納期はいつ？')
    await engine.runAction(ANSWER_LAST)
    expect(posted.mock.calls[0]?.[0].query).toContain('AX21')
    expect(t.calls[0]?.call.singleAttempt).toBe('references')
  })
  it.each(['あ'.repeat(476) + 'AX210', 'あ'.repeat(359) + 'BAX21' + 'い'.repeat(200)])(
    'keeps reference identifier boundaries at window edges %#',
    (body) => {
      expect(rankReferences({ query: 'AX21', files: [{ title: '品番', body }] })).toEqual([])
    },
  )
  it('requires opt-in at session start even if enabled later', async () => {
    const { posted } = await enableFiles()
    startEngine()
    final('品番AX21')
    await engine.runAction(ANSWER_LAST)
    expect(posted).not.toHaveBeenCalled()
    expect(t.calls[0]?.call.user).not.toContain('翌月')
  })
  it.each(['unlink', 'revoke', 'stop', 'timeout', 'erase'])(
    'discards a delayed answer lookup on %s',
    async (reason) => {
      const { posted, terminate, release } = await enableFiles(true)
      vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
        const ac = new AbortController()
        setTimeout(() => ac.abort(), ms)
        return ac.signal
      })
      final('品番AX21')
      const job = engine.runAction(ANSWER_LAST)
      await settle()
      expect(posted).toHaveBeenCalledTimes(1)
      if (reason === 'unlink') await db.modeFiles.delete(['conversation', 'first'])
      if (reason === 'revoke') await db.modes.update('conversation', { useReferences: false })
      if (reason === 'erase') await db.deletion.put({ scope: 'all', id: 'wipe' })
      if (reason === 'stop') {
        engine.stop()
        await job
      }
      if (reason === 'timeout') await advance(1500)
      if (reason === 'timeout' || reason === 'stop') expect(terminate).toHaveBeenCalledTimes(1)
      release()
      await job
      expect(terminate).toHaveBeenCalledTimes(1)
      expect(t.calls.length).toBe(reason === 'stop' ? 0 : 1)
      expect(JSON.stringify(t.calls)).not.toContain('翌月')
    },
  )
})

describe('§57 reduced checks', () => {
  it('reschedules a queued question at 12 seconds, restores the normal wait and does not invent triggers', async () => {
    startEngine()
    await utter('何時ですか？')
    await advance(1000)
    await utter('どこですか？')
    engine.setFewerHints(true)
    await advance(10999)
    expect(t.calls).toHaveLength(1)
    await advance(1)
    expect(t.calls).toHaveLength(2)
    await utter('誰ですか？')
    await advance(2000)
    engine.setFewerHints(false)
    await advance(1999)
    expect(t.calls).toHaveLength(2)
    await advance(1)
    expect(t.calls).toHaveLength(3)
    engine.setFewerHints(true)
    startEngine()
    expect(engine.fewerHints).toBe(false)
    await advance(12000)
    expect(t.calls).toHaveLength(3)
  })
})
describe('§93 calendar data boundary', () => {
  const marker = '合成予定・非公開'
  it('rejects redirects when attaching a meeting to a cue', async () => {
    startEngine({ sessionContext: marker })
    await utter('何時ですか？')
    expect(t.calls[0]?.call.user).toContain(marker)
    expect(t.calls[0]?.call.rejectRedirects).toBe(true)
  })
  it.each(['action', 'summary'] as const)('excludes meeting data from %s calls', async (kind) => {
    startEngine({ sessionContext: marker })
    final('合成した発言です。')
    t.replies.push('回答です。')
    if (kind === 'action') await engine.runAction({ label: '回答', prompt: '例' })
    else await engine.runSummary()
    expect(t.calls[0]?.call.user).toContain('合成した発言')
    expect(t.calls[0]?.call.user).not.toContain(marker)
  })
})
it('§93 keeps meeting-derived replies and triggers out of storage and later prompts', async () => {
  startEngine({ sessionContext: '合成予定' })
  t.replies.push(cueJson('answer', '参加者の復唱', '復唱した名前'))
  await utter('何時ですか？')
  expect(of('cue')[0]?.cue.text).toBe('参加者の復唱')
  expect(await db.cues.count()).toBe(0)
  await advance(5000)
  await utter('どこですか？')
  expect(t.calls[1]?.call.user).toContain('どこですか？')
  expect(t.calls[1]?.call.user).not.toContain('参加者の復唱')
})
it.each(['action', 'summary', 'next', 'expired'])(
  '§97 meeting content and its echoed trigger stay isolated in %s',
  async (kind) => {
    const marker = '合成予定専用'
    startEngine({ sessionContext: marker })
    t.replies.push(cueJson('answer', '合成返答本文', '合成応答契機'))
    await utter('何時ですか？')
    expect(t.calls[0]?.call.user).toContain(marker)
    expect(of('cue')[0]?.cue).toMatchObject({ text: '合成返答本文', trigger: '合成応答契機' })
    await advance(5000)
    if (kind === 'expired') engine.expireMeeting()
    if (kind === 'action' || kind === 'summary') {
      t.replies.push('通常回答')
      if (kind === 'action') await engine.runAction({ label: '回答', prompt: '例' })
      else await engine.runSummary()
    } else await utter('何曜日ですか？')
    await settle()
    expect(t.calls).toHaveLength(2)
    const sent = JSON.stringify(t.calls[1]?.call)
    expect(sent).not.toMatch(/合成返答本文|合成応答契機/)
    expect(sent.includes(marker)).toBe(kind === 'next')
    for (const table of db.tables)
      expect(JSON.stringify(await table.toArray())).not.toMatch(/合成予定専用|合成返答本文|合成応答契機/)
  },
)

import { agentEdit } from '../src/agent'
import { grantRoute } from '../src/cues/agent-route'

describe('§136 mode agent budget and fallback', () => {
  describe.each(['cue', 'action'] as const)('%s', (surface) => {
    it.each(['success', 'unsafe', 'interrupt', 'secret', 'unreachable', 'timeout', 'cap', 'stale'] as const)(
      '%s',
      async (scenario) => {
        const row = {
          id: crypto.randomUUID(),
          kind: 'model' as const,
          model: 'example',
          label: '試験',
          endpoint: agentEdit(undefined, 'model', 'https://api.openai.com', 'synthetic-agent-test'),
        }
        const settings = { ...parseSettings(''), agents: [row] }
        const pin = vi.fn(async () => undefined)
        engine = new CueEngine({
          pin,
          db,
          getSettings: () => settings,
          transport: t,
          caps: () => caps,
          emit: (e) => events.push(e),
        })
        const m = mode('conversation', {
          ...(scenario === 'secret' ? { purpose: row.endpoint.apiKey } : {}),
          cueAgent: grantRoute(row),
          actionAgent: grantRoute(row),
        })
        await db.modes.put(m)
        let current = true
        if (scenario === 'cap') caps = { ...caps, sessionCalls: 1 }
        startEngine({ mode: m, routeAllowed: () => current, sessionContext: '秘密の予定' })
        t.fallback = surface === 'cue' ? cueJson('answer', '代替回答', '何時ですか？') : '代替回答'
        const content =
          scenario === 'unsafe'
            ? surface === 'cue'
              ? cueJson('answer', 'synthetic-agent-test').replace('synthetic', '\\u0073ynthetic')
              : 'synthetic-agent-test'
            : surface === 'cue'
              ? cueJson('answer', '12時です', '何時ですか？')
              : '12時です'
        const send = vi
          .spyOn(globalThis, 'fetch')
          .mockImplementation(
            async () =>
              new Response(
                'data: ' +
                  JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] }) +
                  '\n\ndata: [DONE]\n\n',
                { headers: { 'Content-Type': 'text/event-stream' } },
              ),
          )
        try {
          const hanging = scenario === 'timeout' || scenario === 'stale'
          if (hanging) send.mockImplementationOnce(async () => new Promise<Response>(() => {}))
          else if (scenario !== 'success' && scenario !== 'unsafe') send.mockRejectedValueOnce(new TypeError())
          const pending = deferred()
          if (scenario === 'interrupt') t.replies.push(pending.promise)
          let action: Promise<void> | undefined
          if (surface === 'cue') await utter('何時ですか？')
          else {
            final('何時ですか？')
            action = engine.runAction({ label: '試す', prompt: '今の時刻' })
          }
          await settle()
          if (scenario === 'secret') {
            await action
            expect(send).not.toHaveBeenCalled()
            expect(t.calls).toHaveLength(0)
            return
          }
          if (scenario === 'interrupt') {
            const signal = t.calls[0]!.signal
            expect(signal.aborted).toBe(false)
            engine.interruptAgents()
            expect(signal.aborted).toBe(true)
            pending.resolve(t.fallback as string)
            await action
            await settle()
            if (surface === 'action') expect(of('actionFailed').at(-1)?.reason).toBe('aborted')
            expect(of('llmError')).toHaveLength(0)
            expect(of(surface).filter((e) => !e.cue.streaming)).toHaveLength(0)
            return
          }
          expect(send).toHaveBeenCalledOnce()
          const body = String(send.mock.calls[0]![1]!.body)
          expect(body).toContain('何時ですか？')
          expect(body).not.toContain('秘密の予定')
          if (hanging) {
            if (scenario === 'stale') current = false
            await advance(11999)
            expect(t.calls).toHaveLength(0)
            await advance(1)
          }
          await action
          await settle()
          expect(pin).not.toHaveBeenCalled()
          const fallback = scenario === 'unreachable' || scenario === 'timeout' || scenario === 'unsafe'
          expect(of('agentFallback')).toHaveLength(fallback ? 1 : 0)
          expect(JSON.stringify(events)).not.toContain('synthetic-agent-test')
          expect(t.calls).toHaveLength(fallback ? 1 : 0)
          if (fallback) expect(t.calls[0]!.call.singleAttempt).toBeTruthy()
          if (scenario === 'success') {
            expect(of(surface).at(-1)?.cue.label).toContain('[試験]')
            expect(of(surface).at(-1)?.cue.text).toBe('12時です')
          } else if (fallback) {
            expect(of(surface).at(-1)?.cue.text).toBe('代替回答')
            expect(of(surface).at(-1)?.cue.label).not.toContain('[試験]')
          }
          expect((await usageOn(db, Date.now())).llmCalls).toBe(fallback ? 2 : 1)
          expect(of('usage').at(-1)?.sessionCalls).toBe(fallback ? 2 : 1)
          expect(send).toHaveBeenCalledOnce()
        } finally {
          send.mockRestore()
        }
      },
    )
  })
})

it.each([
  'recovery',
  'lookup',
  'recap',
  'since',
  'named',
  'emptyText',
  'emptyTrigger',
  'retry',
  'pause',
  'pauseFallback',
] as const)('§136 prevents duplicate operations %s', async (scenario) => {
  const row = {
    id: crypto.randomUUID(),
    kind: 'model' as const,
    model: 'example',
    label: '試験',
    endpoint: agentEdit(undefined, 'model', 'https://api.openai.com', 'synthetic-agent-test'),
  }
  const settings = { ...parseSettings(''), agents: [row] }
  const web = new WebSpeech()
  const candidates = vi.spyOn(web, 'candidates')
  engine = new CueEngine({
    web,
    db,
    getSettings: () => settings,
    transport: t,
    caps: () => caps,
    emit: (e) => events.push(e),
  })
  const recap = scenario === 'recap' || scenario === 'since'
  const m = mode(recap ? 'lecture' : 'conversation', {
    namedLookup: scenario === 'lookup',
    cueAgent: grantRoute(row),
    actionAgent: grantRoute(row),
  })
  await db.modes.put(m)
  startEngine({
    mode: m,
    routeAllowed: () => true,
    ...(scenario === 'since'
      ? { summary: 'OLD.\n-- last recap --\nNEW.', lastRecapAt: T0 - 60000 }
      : scenario === 'recap'
        ? { summary: 'NEW.' }
        : {}),
  })
  const url = 'https://example.com'
  const content = cueJson(
    'named',
    scenario === 'emptyText' ? url : '補足 ' + url,
    scenario === 'emptyTrigger' ? url : '山田太郎',
  )
  const send = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(
      async () =>
        new Response(
          'data: ' +
            JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] }) +
            '\n\ndata: [DONE]\n\n',
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
    )
  try {
    if (scenario === 'recovery') {
      send.mockRejectedValueOnce(new TypeError())
      t.replies.push(new LlmError('network'))
      const action = { label: '試す', prompt: '時刻' }
      await engine.runAction(action)
      expect(lastStatus()?.text).toBe(STATUS_TEXT.llmError)
      await engine.runAction(action)
      expect(of('action').at(-1)?.cue.agent).toBe(true)
      expect(lastStatus()?.text).not.toBe(STATUS_TEXT.llmError)
    } else if (scenario === 'lookup') {
      send.mockRejectedValueOnce(new TypeError())
      t.replies.push(cueJson('named', '通常回答', '山田太郎'))
      await utter('山田太郎さんは誰ですか？')
      expect(send).toHaveBeenCalledOnce()
      expect(candidates).not.toHaveBeenCalled()
      expect(of('cue')[0]?.cue.label).toContain('ウェブ未確認')
    } else if (recap) {
      t.replies.push(cueJson('recap', '前の内容'))
      await advance(10 * 60_000)
      expect(send).not.toHaveBeenCalled()
      expect(t.cue('cue')[0]?.call.user).toContain('NEW.')
      expect(engine.snapshot().lastRecapAt).toBe(Date.now())
    } else if (scenario === 'named') {
      await utter('山田太郎さんは誰ですか？')
      expect(of('cue')[0]?.cue.label).toContain('ウェブ未確認')
      expect(of('cue')[0]?.cue.text).not.toContain('example.com')
    } else if (scenario === 'emptyText' || scenario === 'emptyTrigger') {
      t.replies.push(cueJson('named', '通常回答', '山田太郎'))
      await utter('山田太郎さんは誰ですか？')
      expect(send).toHaveBeenCalledOnce()
      expect(t.calls).toHaveLength(1)
      expect(of('cue')[0]?.cue.text).toContain('通常回答')
    } else if (scenario === 'retry') {
      send.mockRejectedValueOnce(new TypeError())
      t.replies.push(new LlmError('network'))
      await utter('何時ですか？')
      expect(send).toHaveBeenCalledOnce()
      expect(engine).toMatchObject({ questions: [] })
    } else {
      if (scenario === 'pause') send.mockImplementationOnce(async () => new Promise<Response>(() => {}))
      else send.mockRejectedValueOnce(new TypeError())
      const pending = deferred()
      t.replies.push(pending.promise)
      const action = engine.runAction({ label: '試す', prompt: '今の時刻' })
      await settle()
      const signal = scenario === 'pause' ? send.mock.calls[0]![1]!.signal! : t.calls[0]!.signal
      engine.pause()
      engine.resume()
      pending.resolve('遅着')
      expect(signal.aborted).toBe(true)
      await action
      expect(of('action').filter((e) => !e.cue.streaming)).toHaveLength(0)
    }
  } finally {
    send.mockRestore()
  }
})

describe('independent authorized tab and microphone utterances', () => {
  it('does not attach microphone text to a remote question', async () => {
    startEngine()
    final('手元の資料')
    engine.onFinal({ text: '何時ですか？', speaker: 'other', at: Date.now(), source: 'tab' })
    engine.onUtteranceEnd(Date.now(), 'tab')
    await settle()
    expect(t.calls[0]?.call.user).toContain('"何時ですか？"')
    expect(t.calls[0]?.call.user).not.toContain('"手元の資料何時ですか？"')
  })
  it('does not fire a microphone question on a remote boundary', async () => {
    startEngine()
    final('会議はどこですか？')
    engine.onUtteranceEnd(Date.now(), 'tab')
    await settle()
    expect(t.calls).toHaveLength(0)
    engine.onUtteranceEnd(Date.now())
    await settle()
    expect(t.calls[0]?.call.user).toContain('"会議はどこですか？"')
  })
  it('retains remote fragments when the microphone resets', async () => {
    startEngine()
    engine.onFinal({ text: '何時ですか？', speaker: 'other', at: Date.now(), source: 'tab' })
    engine.clearUtterance('mic')
    engine.onUtteranceEnd(Date.now(), 'tab')
    await settle()
    expect(t.calls[0]?.call.user).toContain('"何時ですか？"')
  })
})

it('keeps a remote partial when microphone words finalize, and drops it on restart', async () => {
  startEngine()
  engine.onPartial('遠隔の発言中', 'tab')
  engine.onPartial('手元の途中')
  final('手元で確定')
  await engine.runSummary()
  expect(t.calls[0]?.call.user).toContain('(unfinished) 遠隔の発言中')
  expect(t.calls[0]?.call.user).not.toContain('手元の途中')
  startEngine()
  final('次の会話')
  await engine.runSummary()
  expect(t.calls[1]?.call.user).not.toContain('遠隔の発言中')
})

it('restricts the pinned excerpt to a single-attempt automatic cue and cancels it on unpin', async () => {
  const grant = new AbortController()
  const pin = vi.fn(async () => ({
    text: '保管庫だけの情報',
    signal: grant.signal,
    valid: () => !grant.signal.aborted,
  }))
  engine = new CueEngine({
    getSettings: () => parseSettings(''),
    transport: t,
    db,
    caps: () => caps,
    emit: (e) => events.push(e),
    pin,
  })
  startEngine()
  const pending = deferred()
  t.replies.push(pending.promise)
  await utter('何時ですか？')
  const request = t.cue('cue')[0]!
  expect(request.call.user).toContain('保管庫だけの情報')
  expect(request.call.rejectRedirects).toBe(true)
  expect(request.call.singleAttempt).toBe('references')
  expect(request.call.meetingValid?.()).toBe(true)
  await engine.runAction({ label: '回答', prompt: '考えて' })
  expect(t.cue('action')[0]?.call.user).not.toContain('保管庫だけの情報')
  expect(pin).toHaveBeenCalledOnce()
  grant.abort()
  expect(request.signal.aborted).toBe(true)
  expect(request.call.meetingValid?.()).toBe(false)
  pending.resolve(cueJson('answer', '古い応答', '何時ですか？'))
  await settle()
  expect(JSON.stringify(events)).not.toContain('古い応答')
})

it.each(['opener', 'recap'] as const)('§216 never reads a pinned note for %s', async (kind) => {
  const pin = vi.fn(async () => undefined)
  engine = new CueEngine({
    getSettings: () => parseSettings(''),
    transport: t,
    db,
    caps: () => caps,
    emit: (e) => events.push(e),
    pin,
  })
  startEngine({ mode: kind === 'opener' ? mode('conversation', { silencePrompt: true }) : mode('lecture') })
  if (kind === 'recap') {
    await utter('光合成とは植物が光で糖を作る反応のことで、とても重要です。')
    await advance(4000)
    pin.mockClear()
  }
  await advance(kind === 'opener' ? 30000 : 600000 - 4000)
  expect(t.calls.at(-1)?.call.user).toContain(kind === 'opener' ? 'session just started' : 'Task: give a recap cue')
  expect(pin).not.toHaveBeenCalled()
})

it.each(['meeting', 'note'] as const)(
  '§216 respects %s revocation while reading context before dispatch',
  async (source) => {
    const waiting = deferred()
    const grant = new AbortController()
    let eligible = true
    const pin = vi.fn(async () => {
      await waiting.promise
      return { text: '架空の抜粋', signal: grant.signal, valid: () => !grant.signal.aborted }
    })
    engine = new CueEngine({
      getSettings: () => parseSettings(''),
      transport: t,
      db,
      caps: () => caps,
      emit: (e) => events.push(e),
      pin,
    })
    startEngine({ sessionContext: '架空の予定', meetingValid: () => eligible })
    await utter('何時ですか？')
    expect(pin).toHaveBeenCalledOnce()
    if (source === 'meeting') eligible = false
    else grant.abort()
    waiting.resolve('')
    await settle()
    expect(t.calls).toHaveLength(0)
  },
)

it('§216 excludes earlier replies when pinning and never reuses the pinned reply', async () => {
  const grant = new AbortController()
  let pinned = false
  const pin = async () =>
    pinned ? { text: '固定した情報', signal: grant.signal, valid: () => !grant.signal.aborted } : undefined
  engine = new CueEngine({
    getSettings: () => parseSettings(''),
    transport: t,
    db,
    caps: () => caps,
    emit: (e) => events.push(e),
    pin,
  })
  startEngine()
  t.replies.push(cueJson('answer', '以前の回答', '何時ですか？'), cueJson('answer', '固定中の回答', 'どこですか？'))
  await utter('何時ですか？')
  await advance(15000)
  expect(of('cue')).toHaveLength(1)
  pinned = true
  await utter('どこですか？')
  expect(t.cue('cue')[1]?.call.user).toContain('固定した情報')
  expect(t.cue('cue')[1]?.call.user).not.toContain('以前の回答')
  expect(of('cue')).toHaveLength(2)
  await advance(15000)
  pinned = false
  await utter('誰ですか？')
  expect(t.cue('cue')[2]?.call.user).toContain('以前の回答')
  expect(t.cue('cue')[2]?.call.user).not.toContain('固定中の回答')
})
