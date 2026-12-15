import type { Speaker } from '../db'
import { type ContextEntry, RECAP_MARK, SUMMARY_MAX_CHARS } from './prompts'

/**
 * Running context (SPEC §6): summary (≤ 1200 chars) + unsummarized buffer of finals.
 * Buffer > 1500 chars → the oldest ≥ 1000 chars are folded into the summary (by the engine's
 * summary request) before they leave. Hard cap 3000 chars: only then is the oldest text dropped
 * unsummarized (caller reports it). After a recap, folds never cross the recap boundary and speech
 * after it is folded into a separate since-recap summary, so a recap never skips folded speech;
 * once covered, it is merged into the earlier summary by a summary request (`foldJob`). A first recap
 * in flight already holds its boundary for folds (`beginRecap`); if it fails, the since part counts
 * as earlier speech again.
 * Pure data structure, no I/O.
 */

export const FOLD_AT = 1500
export const FOLD_CHUNK = 1000
export const HARD_CAP = 3000
/** Joins the two summary parts in a checkpoint (SessionState.summary is one string). */
const CHECKPOINT_SEP = `\n${RECAP_MARK}\n`
const join = (a: string, b: string) => [a, b].filter((x) => x !== '').join('\n')

export interface BufferEntry {
  readonly seq: number
  readonly text: string
  readonly speaker: Speaker
  readonly at: number
}

export type Speech = Pick<BufferEntry, 'text' | 'speaker' | 'at'>

/** Walk the newest finals first, stopping at the budget even for a very long restored session. */
export function speechTail(max: number, ...groups: (readonly Speech[])[]): { lines: Speech[]; limited: boolean } {
  const lines: Speech[] = []
  let left = max
  for (let i = groups.length - 1; i >= 0; i--) {
    const group = groups[i] as readonly Speech[]
    for (let j = group.length - 1; j >= 0; j--) {
      const s = group[j] as Speech
      if (s.text.length > left) {
        const text = left === 0 ? '' : s.text.slice(-left).replace(/^[\uDC00-\uDFFF]/, '')
        if (text) lines.push({ text, speaker: s.speaker, at: s.at })
        return { lines: lines.reverse(), limited: true }
      }
      lines.push(s)
      left -= s.text.length
    }
  }
  return { lines: lines.reverse(), limited: false }
}

export interface FoldJob {
  /** Summary the excerpt is merged into. */
  readonly base: string
  /** Buffer entries to fold, or a covered since-recap summary to merge. */
  readonly excerpt: readonly ContextEntry[] | string
  /** Entries up to this seq leave the buffer once applied (0: merge only). */
  readonly throughSeq: number
  /** `at` of the last folded entry (0: merge only); the minutes cursor after success (SPEC §18.2). */
  readonly throughAt: number
  /** Result replaces the since-recap summary (else the earlier summary). */
  readonly toSince: boolean
  /** The covered since-recap summary is in this request and is cleared on apply. */
  readonly mergesSince: boolean
}

export class ContextWindow {
  /** Folded speech up to the last recap (all of it before the first recap). */
  summary = ''
  partial = ''
  private entries: BufferEntry[] = []
  private nextSeq = 1
  /** Entries with seq > this are after the last recap. */
  private recapSeq = 0
  private recapped = false
  /** Seq captured by a first recap still in flight (null: none). */
  private pendingSeq: number | null = null
  /** Folded speech after a recap, through seq `sinceSeq`; covered once a recap reaches that seq. */
  private since = ''
  private sinceSeq = 0

  private isAfter(seq: number): boolean {
    return this.recapped ? seq > this.recapSeq : this.pendingSeq !== null && seq > this.pendingSeq
  }

  private sinceCovered(): boolean {
    return (!this.recapped && this.pendingSeq === null) || this.sinceSeq <= this.recapSeq
  }

  /** Since part shown after the marker; never before a completed recap. */
  private sinceShown(): boolean {
    return this.recapped && !this.sinceCovered()
  }

  /** Summary shown before the transcript: everything folded that the last recap covered. */
  get earlierSummary(): string {
    return this.sinceShown() ? this.summary : join(this.summary, this.since)
  }

  /** Folded speech after the last recap ('' if none). */
  get sinceSummary(): string {
    return this.sinceShown() ? this.since : ''
  }

  /** One string for SessionState.summary; `restore` splits it again. */
  get checkpoint(): string {
    const s = this.sinceSummary
    return s ? `${this.earlierSummary}${CHECKPOINT_SEP}${s}` : this.earlierSummary
  }

  restore(checkpoint: string, recapped: boolean): void {
    const i = recapped ? checkpoint.indexOf(CHECKPOINT_SEP) : -1
    this.summary = i < 0 ? checkpoint : checkpoint.slice(0, i)
    if (recapped) this.markRecap()
    if (i >= 0) {
      this.since = checkpoint.slice(i + CHECKPOINT_SEP.length)
      this.recapSeq = -1 // since (seq 0) stays uncovered until the next recap
    }
  }

  add(text: string, speaker: Speaker, at: number): BufferEntry | null {
    const t = text.trim()
    if (t === '') return null
    const e = { seq: this.nextSeq++, text: t, speaker, at }
    this.entries.push(e)
    return e
  }

  get chars(): number {
    let n = 0
    for (const e of this.entries) n += e.text.length
    return n
  }

  get lastSeq(): number {
    return this.nextSeq - 1
  }

  get size(): number {
    return this.entries.length
  }

  needsFold(): boolean {
    return this.chars > FOLD_AT
  }

  /** Oldest entries totalling ≥ FOLD_CHUNK chars (at least one), never crossing the recap boundary. */
  foldSlice(): BufferEntry[] {
    const out: BufferEntry[] = []
    let n = 0
    const after = this.entries[0] ? this.isAfter(this.entries[0].seq) : false
    for (const e of this.entries) {
      if (n >= FOLD_CHUNK || this.isAfter(e.seq) !== after) break
      out.push(e)
      n += e.text.length
    }
    return out
  }

  /**
   * Next summary request, or null if nothing to fold. A since-recap summary covered by a recap is
   * merged into the earlier summary by a summary request too (never truncated): together with an
   * earlier-side slice, or alone (excerpt = that summary, nothing leaves the buffer) before a
   * since-side fold. If that request fails, both parts stay as they are (SPEC §6 fold failure).
   */
  foldJob(): FoldJob | null {
    const slice = this.foldSlice()
    const first = slice[0]
    const last = slice[slice.length - 1]
    if (!first || !last) return null
    const toSince = this.isAfter(first.seq)
    const mergesSince = this.since !== '' && this.sinceCovered()
    if (mergesSince && toSince)
      return { base: this.summary, excerpt: this.since, throughSeq: 0, throughAt: 0, toSince: false, mergesSince }
    const base = mergesSince ? join(this.summary, this.since) : toSince ? this.since : this.summary
    return { base, excerpt: this.slice(slice), throughSeq: last.seq, throughAt: last.at, toSince, mergesSince }
  }

  /** Stores the request's summary for `job` and removes entries up to `job.throughSeq`. */
  applyFold(job: FoldJob, summary: string): void {
    const s = summary.trim().slice(0, SUMMARY_MAX_CHARS)
    if (job.toSince) {
      this.since = s
      this.sinceSeq = job.throughSeq
    } else {
      this.summary = s
      if (job.mergesSince) this.since = ''
    }
    this.entries = this.entries.filter((e) => e.seq > job.throughSeq)
  }

  /** Drops oldest entries until within HARD_CAP; returns the number of chars dropped unsummarized. */
  enforceHardCap(onDrop?: (entry: BufferEntry) => void): number {
    let dropped = 0
    let total = this.chars
    while (total > HARD_CAP && this.entries.length > 1) {
      const e = this.entries.shift() as BufferEntry
      onDrop?.(e)
      total -= e.text.length
      dropped += e.text.length
    }
    // A single entry longer than the cap keeps its newest part.
    const only = this.entries[0]
    if (total > HARD_CAP && only) {
      const cut = only.text.length - HARD_CAP
      this.entries[0] = { ...only, text: only.text.slice(cut) }
      dropped += cut
    }
    return dropped
  }

  /** A recap request covering finals up to `throughSeq` was sent; folds keep that boundary. */
  beginRecap(throughSeq: number): void {
    if (!this.recapped) this.pendingSeq = throughSeq
  }

  /** The recap request ended without `markRecap` (failed/aborted): drop its boundary. */
  endRecap(): void {
    this.pendingSeq = null
  }

  /** Marks finals up to `throughSeq` (default: all so far) as covered by a recap. */
  markRecap(throughSeq = this.lastSeq): void {
    this.recapSeq = Math.max(this.recapSeq, throughSeq)
    this.recapped = true
    this.pendingSeq = null
  }

  get hadRecap(): boolean {
    return this.recapped
  }

  /** Any final since the last recap (or ever, if none); by seq, so finals already folded count. */
  hasTextSinceRecap(): boolean {
    return this.lastSeq > this.recapSeq || (!this.recapped && this.summary !== '')
  }

  view(): ContextEntry[] {
    return this.slice(this.entries)
  }

  slice(entries: readonly BufferEntry[]): ContextEntry[] {
    return entries.map((e) => ({ text: e.text, speaker: e.speaker, afterRecap: e.seq > this.recapSeq, at: e.at }))
  }

  /** Unfolded finals after `at`, including their precise cursor for recovery. */
  entriesAfter(at: number): BufferEntry[] {
    return this.entries.filter((e) => e.at > at)
  }
}
