import { z } from 'zod'
import type { SegmentRow, Speaker } from '../db'

/**
 * Transcript data for one session (SPEC §5.5, §6, §10): finals + current partial with speaker
 * and timestamps, gap markers, utterance boundaries. Bounded in memory (oldest finals dropped
 * past maxSegments / maxChars; the full transcript lives in Dexie via `onFinal`).
 * Display rendering (wrapping, `> ` marks, hiding) is done elsewhere; `captionLines()` supplies
 * the line structure it needs.
 */

export type SpeechSource = 'mic' | 'tab'
export interface Segment {
  readonly source?: 'tab' | undefined
  readonly joinedToPrevious?: boolean | undefined
  readonly continuation?: boolean | undefined
  /** Monotonic within the session; survives toJSON/fromJSON. */
  readonly id: number
  readonly text: string
  readonly speaker: Speaker
  readonly startMs: number
  readonly endMs: number
  /** ms epoch when the final arrived. */
  readonly at: number
}

export interface Partial {
  readonly text: string
  readonly speaker: Speaker
  readonly startMs: number
  readonly at: number
}

export interface Gap {
  readonly from: number
  readonly to: number
  /** Gap sits after the final with this id (0 = before any final). */
  readonly afterId: number
}

export interface CaptionLine {
  readonly source?: 'tab' | undefined
  readonly starts?: readonly number[]
  readonly translated?: boolean
  /** Display speaker: unknown is shown as other (§5.5). */
  readonly speaker: 'self' | 'other'
  readonly text: string
  /** Unstable trailing text of this line (current partial), drawn after `text`. */
  readonly partial: string
  /** A recording gap precedes this line. */
  readonly gapBefore: boolean
}

export interface StoreLimits {
  readonly maxSegments: number
  readonly maxChars: number
  /** Longest text per segment: a longer final is split into consecutive segments (never cut); the display-only partial is cut. */
  readonly maxSegmentChars: number
}

export const DEFAULT_LIMITS: StoreLimits = { maxSegments: 1000, maxChars: 100_000, maxSegmentChars: 2000 }

/** Sentence terminators (§5.5): one set for splitting and for "line has a sentence end". */
const TERMINATORS = '。．！？!?.…'
/** Closing quotes/brackets that stay with the sentence they end (「はい。」). */
const CLOSERS = '」』）)"\'”’'
const SENTENCE_END = new RegExp(`[${TERMINATORS}][${CLOSERS}]*$`)

const displaySpeaker = (s: Speaker): 'self' | 'other' => (s === 'self' ? 'self' : 'other')

/**
 * Splits text after sentence terminators, keeping them with any run of further terminators and
 * closers (「本当？！」「はい。」). ASCII `.` ends a sentence only before whitespace or the end, so
 * `3.5` and `U.S.A` stay whole.
 */
export function splitSentences(text: string): string[] {
  const chars = [...text]
  const out: string[] = []
  let cur = ''
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i] as string
    cur += ch
    if (!TERMINATORS.includes(ch)) continue
    let j = i + 1
    while (j < chars.length && (TERMINATORS.includes(chars[j] as string) || CLOSERS.includes(chars[j] as string))) j++
    const run = chars.slice(i + 1, j)
    const next = chars[j]
    const lastTerm = [ch, ...run].filter((c) => TERMINATORS.includes(c)).at(-1)
    if (lastTerm === '.' && next !== undefined && !/\s/.test(next)) continue
    cur += run.join('')
    i = j - 1
    out.push(cur)
    cur = ''
  }
  if (cur !== '') out.push(cur)
  return out.map((s) => s.trim()).filter((s) => s !== '')
}

const SegmentSchema = z.object({
  source: z.literal('tab').optional(),
  continuation: z.boolean().optional(),
  joinedToPrevious: z.boolean().optional(),
  id: z.number().int().positive(),
  text: z.string(),
  speaker: z.enum(['self', 'other', 'unknown']),
  startMs: z.number(),
  endMs: z.number(),
  at: z.number(),
})
const SnapshotSchema = z.object({
  v: z.literal(1),
  nextId: z.number().int().positive(),
  segments: z.array(SegmentSchema),
  gaps: z.array(z.object({ from: z.number(), to: z.number(), afterId: z.number().int().nonnegative() })),
  tabEnds: z.array(z.number().int().positive()).optional(),
  utteranceEnds: z.array(z.number().int().nonnegative()),
  dropped: z.number().int().nonnegative(),
})
export type TranscriptSnapshot = z.infer<typeof SnapshotSchema>

export class TranscriptStore {
  private segments: Segment[] = []
  private tabEnds: number[] = []
  private remote: Partial | null = null
  get tabPartial() {
    return this.remote
  }
  private partialText: Partial | null = null
  private gaps: Gap[] = []
  /** Ids of the last final of each finished utterance (ascending, bounded). */
  private utteranceEnds: number[] = []
  private nextId = 1
  private chars = 0
  private dropped = 0
  private lastActivity = 0
  private lastFinalAt = Number.NEGATIVE_INFINITY

  constructor(
    private readonly onFinal: ((s: Segment) => void) | null = null,
    private readonly limits: StoreLimits = DEFAULT_LIMITS,
  ) {}

  setPartial(
    text: string,
    speaker: Speaker,
    startMs: number,
    at: number = Date.now(),
    source: SpeechSource = 'mic',
  ): void {
    const t = text.trim().slice(0, this.limits.maxSegmentChars)
    if (source === 'tab') this.remote = t === '' ? null : { text: t, speaker: 'other', startMs, at }
    else this.partialText = t === '' ? null : { text: t, speaker, startMs, at }
    if (t !== '') this.lastActivity = at
  }

  /**
   * Adds a final, clears the partial, emits it to `onFinal`. Empty text is ignored (partial still
   * cleared). A final longer than maxSegmentChars becomes consecutive segments (times split
   * proportionally), each emitted; returns the last one. `at` is made strictly increasing per store
   * (segments of one final and finals in the same millisecond get +1 ms each), so an `at` is a
   * unique, ordered cursor for the minutes (SPEC §18.2) in memory, in Dexie and after restore.
   */
  addFinal(
    text: string,
    speaker: Speaker,
    startMs: number,
    endMs: number,
    at: number = Date.now(),
    source: SpeechSource = 'mic',
  ): Segment | null {
    if (source === 'tab') this.remote = null
    else this.partialText = null
    const t = text.trim()
    if (t === '') return null
    const msAt = (i: number) => (i >= t.length ? endMs : startMs + Math.round(((endMs - startMs) * i) / t.length))
    const base = Math.max(at, this.lastFinalAt + 1)
    const added = splitLong(t, this.limits.maxSegmentChars).map(
      (c, i): Segment => ({
        id: this.nextId++,
        ...(i > 0 && { continuation: true }),
        ...(i > 0 && !/\s/u.test(t[c.from - 1]!) && { joinedToPrevious: true }),
        text: c.text,
        ...(source === 'tab' && { source }),
        speaker: source === 'tab' ? 'other' : speaker,
        startMs: msAt(c.from),
        endMs: msAt(c.to),
        at: base + i,
      }),
    )
    this.lastFinalAt = base + added.length - 1
    for (const seg of added) {
      this.segments.push(seg)
      this.chars += seg.text.length
    }
    this.lastActivity = at
    this.trim()
    for (const seg of added) this.onFinal?.(seg)
    return added[added.length - 1] ?? null
  }

  /** Marks the end of an utterance at the newest final (§6 trigger input). */
  markUtteranceEnd(source: SpeechSource = 'mic'): void {
    const ends = source === 'tab' ? this.tabEnds : this.utteranceEnds
    let id: number | undefined
    for (let i = this.segments.length - 1; i >= 0; i--) {
      const segment = this.segments[i]!
      if ((segment.source ?? 'mic') === source) {
        id = segment.id
        break
      }
    }
    if (!id || ends.at(-1) === id) return
    ends.push(id)
    if (ends.length > this.limits.maxSegments) ends.shift()
  }

  /** Recording gap (platform suspend, §10). The partial is dropped: its audio is gone. */
  markGap(from: number, to: number, scope: 'mic' | 'all' = 'all'): void {
    this.partialText = null
    if (scope === 'all') this.remote = null
    this.gaps.push({ from, to, afterId: this.lastId })
    if (this.gaps.length > 100) this.gaps.shift()
  }

  get lastId(): number {
    return this.segments[this.segments.length - 1]?.id ?? this.nextId - 1
  }
  get partial(): Partial | null {
    return this.partialText
  }
  /** ms epoch of the newest partial/final (字幕を消す timer input, §5.3). */
  get lastActivityAt(): number {
    return this.lastActivity
  }
  /** Finals dropped from memory so far (still in Dexie when persisted). */
  get droppedCount(): number {
    return this.dropped
  }
  get gapList(): readonly Gap[] {
    return this.gaps
  }
  all(): readonly Segment[] {
    return this.segments
  }

  /**
   * Finals with id > `afterId` (the cue engine's unsummarized buffer / unchecked text).
   * `complete` is false when some of them were already dropped from memory.
   */
  finalsSince(afterId: number): { readonly segments: readonly Segment[]; readonly complete: boolean } {
    const first = this.segments[0]
    const droppedThrough = this.dropped === 0 ? 0 : first ? first.id - 1 : this.nextId - 1
    const complete = droppedThrough <= afterId
    let lo = 0
    let hi = this.segments.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if ((this.segments[mid]?.id ?? 0) <= afterId) lo = mid + 1
      else hi = mid
    }
    return { segments: this.segments.slice(lo), complete }
  }

  /** Character count of finals with id > afterId (plus the partial when asked). */
  charsSince(afterId: number, includePartial = false): number {
    let n = 0
    for (const s of this.finalsSince(afterId).segments) n += s.text.length
    return n + (includePartial ? (this.partialText?.text.length ?? 0) + (this.remote?.text.length ?? 0) : 0)
  }

  /** Plain text of finals with id > afterId, one per line, `自分:`/`相手:` speaker tags optional. */
  textSince(afterId: number, opts: { includePartial?: boolean; speakerTags?: boolean } = {}): string {
    const tag = (s: Speaker) => (opts.speakerTags ? (s === 'self' ? '自分: ' : '相手: ') : '')
    const lines = this.finalsSince(afterId).segments.map((s) => tag(s.speaker) + s.text)
    if (opts.includePartial && this.partialText) lines.push(tag(this.partialText.speaker) + this.partialText.text)
    if (opts.includePartial && this.remote) lines.push(tag(this.remote.speaker) + this.remote.text)
    return lines.join('\n')
  }

  /**
   * Text of the most recently finished utterance (finals after the previous utterance end up to
   * the last one), for question detection (§6). null when no utterance has ended.
   */
  lastUtterance(source: SpeechSource = 'mic'): {
    readonly text: string
    readonly speaker: Speaker
    readonly fromId: number
    readonly toId: number
  } | null {
    const ends = source === 'tab' ? this.tabEnds : this.utteranceEnds
    const n = ends.length
    const toId = ends[n - 1]
    if (toId === undefined) return null
    const fromExclusive = ends[n - 2] ?? 0
    const segs = this.finalsSince(fromExclusive).segments.filter((s) => s.id <= toId && (s.source ?? 'mic') === source)
    if (segs.length === 0) return null
    const last = segs[segs.length - 1] as Segment
    const text = segs.reduce((t, s) => (t === '' ? s.text : t + joiner(t, s.text) + s.text), '')
    return { text, speaker: last.speaker, fromId: (segs[0] as Segment).id, toId }
  }

  /**
   * Logical caption lines (§5.5): a new line per sentence and per speaker change; unknown shown
   * as other; `hideSelf` drops self finals/partial from display only. The partial continues the
   * last line when same speaker and that line has no sentence end; else it starts its own line.
   * Returns at most `maxLines` newest lines, each complete: the window of finals grows backward
   * until it yields more than `maxLines` visible lines (so the first kept line starts at a
   * boundary inside the window) or reaches the oldest final.
   */
  captionLines(
    opts: { hideSelf?: boolean; maxLines?: number; translation?: (seg: Segment) => string | undefined } = {},
  ): CaptionLine[] {
    const maxLines = Math.max(1, opts.maxLines ?? 50)
    const hideSelf = opts.hideSelf === true
    for (let n = maxLines * 2; ; n *= 2) {
      const start = Math.max(0, this.segments.length - n)
      const lines = this.buildLines(start, hideSelf, opts.translation)
      if (start === 0 || lines.length > maxLines) return lines.slice(-maxLines)
    }
  }

  /** Caption lines built from segments[start..] plus the partial (see captionLines). */
  private buildLines(
    start: number,
    hideSelf: boolean,
    translation?: (seg: Segment) => string | undefined,
  ): CaptionLine[] {
    type L = {
      source?: 'tab' | undefined
      starts?: number[]
      translated?: boolean
      speaker: 'self' | 'other'
      text: string
      partial: string
      gapBefore: boolean
      closed: boolean
    }
    const lines: L[] = []
    let previous: SpeechSource | undefined
    function separate(source: SpeechSource) {
      const last = lines.at(-1)
      if (last && source !== previous) last.closed = true
      previous = source
    }
    const recordStart = (line: L | undefined, at: number) => {
      if (!line || !translation) return
      line.starts ??= []
      line.starts.push(at)
    }
    let gi = 0
    const gaps = this.gaps
    let pendingGap = false
    const takeGaps = (uptoId: number) => {
      while (gi < gaps.length && (gaps[gi]?.afterId ?? 0) < uptoId) {
        pendingGap = true
        gi++
      }
    }
    while (gi < gaps.length && (gaps[gi]?.afterId ?? 0) < (this.segments[start]?.id ?? Number.POSITIVE_INFINITY) - 1)
      gi++
    for (let i = start; i < this.segments.length; i++) {
      const seg = this.segments[i] as Segment
      takeGaps(seg.id)
      separate(seg.source ?? 'mic')
      if (hideSelf && seg.speaker === 'self') {
        // Hidden self speech still separates the surrounding other-speaker turns.
        const last = lines[lines.length - 1]
        if (last) last.closed = true
        continue
      }
      const sp = displaySpeaker(seg.speaker)
      const translated = translation?.(seg)
      if (translated !== undefined) {
        if (translated) {
          lines.push({
            speaker: sp,
            ...(seg.source && { source: seg.source }),
            text: translated,
            partial: '',
            gapBefore: pendingGap,
            closed: true,
            translated: true,
            starts: [seg.startMs],
          })
          pendingGap = false
        }
        continue
      }
      for (const sentence of splitSentences(seg.text)) {
        const last = lines[lines.length - 1]
        if (last && !last.closed && last.speaker === sp && !pendingGap)
          last.text += joiner(last.text, sentence) + sentence
        else
          lines.push({
            ...(seg.source && { source: seg.source }),
            speaker: sp,
            text: sentence,
            partial: '',
            gapBefore: pendingGap,
            closed: false,
          })
        pendingGap = false
        const cur = lines[lines.length - 1] as L
        recordStart(cur, seg.startMs)
        cur.closed = SENTENCE_END.test(cur.text)
      }
    }
    takeGaps(Number.POSITIVE_INFINITY)
    for (const source of ['mic', 'tab'] as const) {
      const p = source === 'mic' ? this.partialText : this.remote
      if (!p || (hideSelf && p.speaker === 'self')) continue
      separate(source)
      const sp = displaySpeaker(p.speaker)
      const last = lines[lines.length - 1]
      if (last && !last.closed && last.speaker === sp && !pendingGap) last.partial = joiner(last.text, p.text) + p.text
      else
        lines.push({
          ...(source === 'tab' && { source }),
          speaker: sp,
          text: '',
          partial: p.text,
          gapBefore: pendingGap,
          closed: false,
        })
      recordStart(lines.at(-1), p.startMs)
      pendingGap = false
    }
    if (pendingGap && lines.length > 0) {
      // Trailing gap with nothing after it yet: shown before the next line.
      lines.push({ speaker: 'other', text: '', partial: '', gapBefore: true, closed: true })
    }
    return lines.map(({ closed, ...line }) => line)
  }

  toJSON(): TranscriptSnapshot {
    return {
      v: 1,
      nextId: this.nextId,
      segments: [...this.segments],
      gaps: [...this.gaps],
      utteranceEnds: [...this.utteranceEnds],
      ...(this.tabEnds.length && { tabEnds: [...this.tabEnds] }),
      dropped: this.dropped,
    }
  }

  /** Restores a checkpoint; invalid input yields an empty store (never throws). */
  static fromJSON(
    raw: unknown,
    onFinal: ((s: Segment) => void) | null = null,
    limits: StoreLimits = DEFAULT_LIMITS,
  ): TranscriptStore {
    const st = new TranscriptStore(onFinal, limits)
    const r = SnapshotSchema.safeParse(raw)
    if (!r.success) return st
    const segs = [...r.data.segments].sort((a, b) => a.id - b.id)
    const maxId = segs[segs.length - 1]?.id ?? 0
    st.nextId = Math.max(r.data.nextId, maxId + 1)
    st.segments = segs.map((s) => ({
      ...s,
      speaker: s.source === 'tab' ? 'other' : s.speaker,
      text: s.text.slice(0, limits.maxSegmentChars),
    }))
    st.chars = st.segments.reduce((n, s) => n + s.text.length, 0)
    st.gaps = r.data.gaps.slice(-100)
    st.tabEnds = r.data.tabEnds?.slice(-limits.maxSegments) ?? []
    st.utteranceEnds = r.data.utteranceEnds.slice(-limits.maxSegments)
    st.dropped = r.data.dropped
    st.lastActivity = segs[segs.length - 1]?.at ?? 0
    st.lastFinalAt = segs.reduce((m, s) => Math.max(m, s.at), Number.NEGATIVE_INFINITY)
    st.trim()
    return st
  }

  private trim(): void {
    while (
      this.segments.length > this.limits.maxSegments ||
      (this.chars > this.limits.maxChars && this.segments.length > 1)
    ) {
      const old = this.segments.shift()
      if (!old) break
      this.chars -= old.text.length
      this.dropped++
    }
  }
}

/** Break after these when splitting a long final ('.' excluded: `3.5`; '. ' breaks at the space). */
const BREAK_AFTER = TERMINATORS.replace('.', '') + CLOSERS

/**
 * Splits trimmed `t` into chunks of <= max UTF-16 units (no surrogate pair cut), breaking after the
 * last whitespace / sentence end / closer in the chunk's second half, else hard. `from`/`to` are
 * offsets in `t` (for proportional times).
 */
function splitLong(t: string, max: number): { text: string; from: number; to: number }[] {
  const out: { text: string; from: number; to: number }[] = []
  let pos = 0
  while (pos < t.length) {
    let end = Math.min(t.length, pos + Math.max(1, max))
    if (end < t.length) {
      const hi = t.charCodeAt(end - 1)
      if (end - pos > 1 && hi >= 0xd800 && hi <= 0xdbff) end--
      for (let i = end; i > pos + (max >> 1); i--) {
        const ch = t[i - 1] as string
        const next = t[i] as string
        if (/\s/.test(ch) || (BREAK_AFTER.includes(ch) && !BREAK_AFTER.includes(next))) {
          end = i
          break
        }
      }
    }
    const text = t.slice(pos, end).trim()
    if (text !== '') out.push({ text, from: pos, to: end })
    pos = end
    while (pos < t.length && /\s/.test(t[pos] as string)) pos++
  }
  return out
}

function joiner(prev: string, next: string): string {
  const a = prev.slice(-1)
  const b = next.slice(0, 1)
  return /[A-Za-z0-9,.!?]/.test(a) && /[A-Za-z0-9]/.test(b) ? ' ' : ''
}

/** Dexie row for a final (the lifecycle debounces writes, §10). */
export function toSegmentRow(sessionId: string, s: Segment): SegmentRow {
  return {
    sessionId,
    at: s.at,
    text: s.text,
    speaker: s.speaker,
    ...(s.source && { source: s.source }),
    ...(s.joinedToPrevious && { joinedToPrevious: true }),
  }
}
