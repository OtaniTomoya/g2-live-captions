import type { RecipientContext, SenderContext } from '@hpke/core'
import { openAudio, sealAudio } from './browser-image'
import { audioFrameBytes, audioReceiptMs, audioSamples, audioWindow } from './browser-protocol'

export type AudioSink = (pcm: ArrayBuffer, offset: number, gap: number, signal: AbortSignal) => Promise<boolean>
type Life = {
  current: () => boolean
  close: () => void
  now: () => number
  arm: (until: number) => void
  signal: AbortSignal
  post: (data: ArrayBuffer | { type: 'ack'; id: number }) => boolean
}
export function audioSender(tx: SenderContext, life: Life, buffered: () => number) {
  let next = 1,
    minimum = 0,
    sealingUntil = Infinity
  const deadlines: number[] = []
  type Item = { pcm: ArrayBuffer; offset: number; until: number; allowed: () => Promise<boolean> }
  let pending: Item | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let stalledUntil = Infinity
  life.signal.addEventListener(
    'abort',
    () => {
      clearTimeout(retry)
      pending = undefined
      deadlines.length = 0
    },
    { once: true },
  )
  function arm() {
    life.arm(Math.min(deadlines[0] ?? Infinity, sealingUntil, stalledUntil))
  }
  function flush() {
    if (!life.current() || !pending || sealingUntil !== Infinity || deadlines.length >= audioWindow) return
    if (buffered() > audioFrameBytes * audioWindow) {
      if (retry === undefined)
        retry = setTimeout(() => {
          retry = undefined
          try {
            flush()
          } catch {
            life.close()
          }
        }, 40)
      stalledUntil = Math.min(stalledUntil, life.now() + audioReceiptMs)
      arm()
      return
    }
    clearTimeout(retry)
    retry = undefined
    stalledUntil = Infinity
    const item = pending
    pending = undefined
    sealingUntil = item.until
    arm()
    void sealAudio(tx, next, item.offset, item.pcm)
      .then(async (frame) => {
        if (!life.current() || !(await item.allowed())) throw Error()
        if (!life.current() || !life.post(frame)) return
        next++
        deadlines.push(life.now() + audioReceiptMs)
        sealingUntil = Infinity
        arm()
        flush()
      })
      .catch(life.close)
  }
  return {
    submit(pcm: ArrayBuffer, offset: number, allowed: () => Promise<boolean>) {
      if (!life.current()) return false
      if (
        !Number.isInteger(offset) ||
        offset < minimum ||
        offset % audioSamples !== 0 ||
        offset >= 16000 * 4 * 3600 ||
        pcm.byteLength !== audioSamples * 2
      )
        throw Error()
      minimum = offset + audioSamples
      pending = { allowed, pcm: pcm.slice(0), offset, until: life.now() + audioReceiptMs }
      flush()
      return true
    },
    receipt(id: number) {
      if (!deadlines.length || id !== next - deadlines.length) throw Error()
      deadlines.shift()
      arm()
      flush()
    },
    outstanding: () => deadlines.length > 0,
  }
}

export function audioReceiver(rx: RecipientContext, life: Life, accept: AudioSink) {
  const queue: { frame: ArrayBuffer; until: number }[] = []
  let next = 1,
    minimum = 0
  life.signal.addEventListener(
    'abort',
    () => {
      queue.length = 0
    },
    { once: true },
  )
  async function drain() {
    while (queue.length && life.current()) {
      const item = queue[0]!
      const { pcm, offset } = await openAudio(rx, next, minimum, item.frame)
      if (!life.current() || !(await accept(pcm, offset, offset - minimum, life.signal))) throw Error()
      if (!life.current() || !life.post({ type: 'ack', id: next++ })) return
      minimum = offset + audioSamples
      queue.shift()
      life.arm(queue[0]?.until ?? Infinity)
    }
  }
  return (frame: ArrayBuffer) => {
    if (
      frame.byteLength !== audioFrameBytes ||
      queue.length >= audioWindow ||
      new DataView(frame).getUint32(0) !== next + queue.length
    )
      throw Error()
    queue.push({ frame, until: life.now() + audioReceiptMs })
    if (queue.length === 1) {
      life.arm(queue[0]!.until)
      void drain().catch(life.close)
    }
  }
}
