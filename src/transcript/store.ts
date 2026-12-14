export interface Segment {
  readonly text: string
  /** ms since epoch, when the final arrived */
  readonly at: number
}

/**
 * Holds finals (bounded: oldest dropped past `maxSegments`) plus the current partial.
 * Persisted snapshot lets captions survive a WebView reload.
 */
export class TranscriptStore {
  constructor(_maxSegments: number = 500) {}

  setPartial(_text: string): void {
    throw new Error('not implemented')
  }
  addFinal(_text: string, _at: number = Date.now()): void {
    throw new Error('not implemented')
  }
  /** Finals + partial, oldest first, for the caption area. */
  lines(): { readonly finals: readonly string[]; readonly partial: string } {
    throw new Error('not implemented')
  }
  /** Recent text for the LLM: within `seconds` of `now` AND at most `maxChars` (keeps the newest). */
  recent(_seconds: number, _maxChars: number, _now: number = Date.now()): string {
    throw new Error('not implemented')
  }
  toJSON(): unknown {
    throw new Error('not implemented')
  }
  static fromJSON(_raw: unknown): TranscriptStore {
    throw new Error('not implemented')
  }
}
