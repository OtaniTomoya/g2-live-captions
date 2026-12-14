/** Audio from the Even Hub bridge: PCM, 16 kHz, signed 16-bit little-endian, mono. */
export const SAMPLE_RATE = 16_000
export const BYTES_PER_SAMPLE = 2

/** Copy-free view of a bridge frame as samples. Handles odd byte lengths and unaligned offsets. */
export function toInt16(_frame: Uint8Array): Int16Array {
  throw new Error('not implemented')
}

/** Root-mean-square level in [0, 1]. Used for the simple silence detector. */
export function rms(_samples: Int16Array): number {
  throw new Error('not implemented')
}

/** Wrap raw s16le mono PCM in a WAV container (for /audio/transcriptions). */
export function encodeWav(_samples: Int16Array, _sampleRate: number = SAMPLE_RATE): Blob {
  throw new Error('not implemented')
}

/**
 * Splits a continuous stream into utterances: emits a chunk after `silenceMs` of quiet,
 * or when `maxMs` is reached. Bounded memory: never holds more than `maxMs` of audio.
 */
export interface SilenceChunkerOptions {
  readonly silenceMs: number
  readonly maxMs: number
  readonly minMs: number
  readonly threshold: number
}

export class SilenceChunker {
  constructor(_opts: SilenceChunkerOptions, _onChunk: (pcm: Int16Array) => void) {}
  push(_samples: Int16Array): void {
    throw new Error('not implemented')
  }
  /** Emit whatever is buffered (if >= minMs) and reset. */
  flush(): void {
    throw new Error('not implemented')
  }
}
