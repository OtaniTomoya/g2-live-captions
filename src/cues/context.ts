import type { Speaker } from '../db'
import { type ContextEntry, SUMMARY_MAX_CHARS } from './prompts'

/**
 * Running context (SPEC §6): summary (≤ 1200 chars) + unsummarized buffer of finals.
 * Buffer > 1500 chars → the oldest ≥ 1000 chars are folded into the summary (by the engine's
 * summary request) before they leave. Hard cap 3000 chars: only then is the oldest text dropped
 * unsummarized (caller reports it). Pure data structure, no I/O.
 */

export const FOLD_AT = 1500
export const FOLD_CHUNK = 1000
export const HARD_CAP = 3000

export interface BufferEntry {
  readonly seq: number
  readonly text: string
  readonly speaker: Speaker
  readonly at: number
}

export class ContextWindow {
  summary = ''
  partial = ''
  private entries: BufferEntry[] = []
  private nextSeq = 1
  /** Entries with seq > this are after the last recap. */
  private recapSeq = 0
  private recapped = false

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

  /** Oldest entries totalling ≥ FOLD_CHUNK chars (at least one), to be folded. */
  foldSlice(): BufferEntry[] {
    const out: BufferEntry[] = []
    let n = 0
    for (const e of this.entries) {
      if (n >= FOLD_CHUNK) break
      out.push(e)
      n += e.text.length
    }
    return out
  }

  /** Replace the summary and remove entries up to `throughSeq` (they are now in the summary). */
  applyFold(throughSeq: number, summary: string): void {
    this.summary = summary.trim().slice(0, SUMMARY_MAX_CHARS)
    this.entries = this.entries.filter((e) => e.seq > throughSeq)
  }

  /** Drops oldest entries until within HARD_CAP; returns the number of chars dropped unsummarized. */
  enforceHardCap(): number {
    let dropped = 0
    let total = this.chars
    while (total > HARD_CAP && this.entries.length > 1) {
      const e = this.entries.shift() as BufferEntry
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

  /** Marks finals up to `throughSeq` (default: all so far) as covered by a recap. */
  markRecap(throughSeq = this.lastSeq): void {
    this.recapSeq = Math.max(this.recapSeq, throughSeq)
    this.recapped = true
  }

  get hadRecap(): boolean {
    return this.recapped
  }

  /** Any final since the last recap (or ever, if none); by seq, so finals already folded count. */
  hasTextSinceRecap(): boolean {
    return this.lastSeq > this.recapSeq || (!this.recapped && this.summary !== '')
  }

  view(): ContextEntry[] {
    return this.entries.map((e) => ({ text: e.text, speaker: e.speaker, afterRecap: e.seq > this.recapSeq }))
  }

  slice(entries: readonly BufferEntry[]): ContextEntry[] {
    return entries.map((e) => ({ text: e.text, speaker: e.speaker, afterRecap: e.seq > this.recapSeq }))
  }
}
