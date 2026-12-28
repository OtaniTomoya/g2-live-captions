export type VoiceProgress = 'quiet' | 'noise' | 'mixed' | number
export function normalizeVoice(v: Float32Array) {
  const n = Math.hypot(...v)
  if (v.length !== 256 || !Number.isFinite(n) || !n) throw new Error()
  return v.map((x) => x / n)
}
export function similarity(a: Float32Array, b: Float32Array) {
  return a.reduce((sum, x, i) => sum + x * (b[i] ?? 0), 0)
}

// Silero v6 consumes exactly 512 samples. Retain only accepted samples, never its endpoint padding.
export class VoiceSamples {
  private frame = new Float32Array(512)
  private used = 0
  private ambient = 0
  private noise = 0
  private speech = new Float32Array(48000)
  private count = 0
  private vectors: Float32Array[] = []
  constructor(
    private readonly self: boolean,
    private readonly detect: (pcm: Float32Array) => Promise<number>,
    private readonly embed: (pcm: Float32Array) => Promise<Float32Array>,
  ) {}
  async push(samples: Int16Array): Promise<VoiceProgress | Float32Array> {
    for (const sample of samples) {
      this.frame[this.used++] = sample / 32768
      if (this.used < 512) continue
      this.used = 0
      const level = Math.sqrt(this.frame.reduce((s, v) => s + v * v, 0) / 512)
      const speech = await this.detect(this.frame)
      if (!Number.isFinite(speech)) throw new Error()
      if (this.ambient < 63) {
        this.noise += (level * level) / 63
        if (speech >= 0.5 || level > 0.05 || (++this.ambient === 63 && this.noise > 0.0001)) return 'noise'
        continue
      }
      if (
        speech < 0.5 ||
        level < Math.max(0.005, Math.sqrt(this.noise) * 3.2) ||
        this.frame.some((x) => Math.abs(x) >= 0.999)
      )
        continue
      const n = Math.min(512, 48000 - this.count)
      this.speech.set(this.frame.subarray(0, n), this.count)
      this.count += n
      if (this.count < 48000) continue
      const vector = normalizeVoice(await this.embed(this.speech))
      this.speech.fill(0)
      this.vectors.push(vector)
      this.count = 512 - n
      this.speech.set(this.frame.subarray(n), 0)
      if (this.vectors.length === (this.self ? 30 : 5)) {
        return combineVoice(this.vectors)
      }
    }
    return this.ambient < 63 ? 'quiet' : Math.floor(this.vectors.length * 3 + this.count / 16000)
  }
}

export function combineVoice(vectors: readonly Float32Array[]) {
  const total = new Float32Array(256)
  for (const v of vectors)
    v.forEach((x, i) => {
      total[i] = (total[i] ?? 0) + x
    })
  if (Math.hypot(...total) < 0.6 * vectors.length) return 'mixed'
  // Two unrelated speakers can each resemble the pooled average.
  for (const [index, v] of vectors.entries()) {
    const peers = vectors.filter((w, i) => i !== index && similarity(v, w) >= 0.15)
    if (peers.length * 2 <= vectors.length - 1) return 'mixed'
  }
  const mean = normalizeVoice(total)
  return vectors.every((v) => similarity(v, mean) >= 0.45) ? mean : 'mixed'
}
