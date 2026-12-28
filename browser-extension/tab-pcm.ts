export {}

declare const sampleRate: number
declare abstract class AudioWorkletProcessor {
  readonly port: MessagePort
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void

class TabPcm extends AudioWorkletProcessor {
  private count = 0
  private free = true
  private block = new DataView(new ArrayBuffer(1280))
  constructor() {
    super()
    if (sampleRate !== 16000) throw Error()
    this.port.onmessage = () => {
      this.free = true
    }
  }
  process(inputs: Float32Array[][]) {
    const mono = inputs[0]?.[0]
    if (!mono) return true
    for (const sample of mono) {
      const index = this.count % 640
      const value = Math.max(-32768, Math.min(32767, Math.round(sample * 32768)))
      this.block.setInt16(index * 2, value, true)
      this.count++
      if (index === 639 && this.free) {
        this.free = false
        const pcm = this.block.buffer
        this.port.postMessage({ offset: this.count - 640, pcm }, [pcm])
        this.block = new DataView(new ArrayBuffer(1280))
      }
    }
    return true
  }
}
registerProcessor('tab-pcm', TabPcm)
