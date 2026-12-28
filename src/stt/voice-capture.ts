import { abortable } from '../llm/client'
import { verifyFile, voiceFile } from './model'
import type { VoiceProgress } from './voice-samples'

export type VoiceResult = Float32Array | string
export type VoiceCapture = { push: (pcm: Int16Array) => void; result: Promise<VoiceResult> }

export type VoiceReservation = { release: () => void; record: (task: VoiceCapture) => Promise<VoiceResult> }

export async function captureVoice(
  bytes: ArrayBuffer,
  self: boolean,
  signal: AbortSignal,
  progress: (value: VoiceProgress) => void,
  record: (task: VoiceCapture) => Promise<VoiceResult>,
): Promise<VoiceResult> {
  const setup = AbortSignal.any([signal, AbortSignal.timeout(30000)])
  await abortable(verifyFile(voiceFile, bytes), setup)
  setup.throwIfAborted()
  const worker = new Worker(new URL('./voice-worker.ts', import.meta.url), { type: 'module' })
  const terminate = () => worker.terminate()
  signal.addEventListener('abort', terminate, { once: true })
  const failed = '声を処理できませんでした。再度動作を確認してください。'
  try {
    let ready = false
    let queued = 0
    let busy = false
    let stopped = false
    const queue: Int16Array[] = []
    let last: VoiceProgress | undefined
    let start!: () => void
    const started = new Promise<void>((resolve) => {
      start = resolve
    })
    let finish!: (value: VoiceResult) => void
    const result = new Promise<VoiceResult>((resolve) => {
      finish = (value) => {
        stopped = true
        terminate()
        start()
        resolve(value)
      }
    })
    function dispatch() {
      if (stopped || signal.aborted || busy || !queue.length) return
      const chunk = new Int16Array(queued)
      let offset = 0
      for (const pcm of queue) {
        chunk.set(pcm, offset)
        offset += pcm.length
      }
      queue.length = queued = 0
      busy = true
      try {
        worker.postMessage(chunk, [chunk.buffer])
      } catch {
        finish(failed)
      }
    }
    worker.onerror = (e) => {
      e.preventDefault()
      finish(failed)
    }
    worker.onmessageerror = () => finish(failed)
    worker.onmessage = ({ data }) => {
      if (stopped || signal.aborted) return
      if (data === 'ready') {
        ready = true
        start()
        return
      }
      if (data instanceof Float32Array) return finish(data)
      if (data === 'noise') return finish('周囲の音が大きいようです。静かな場所で最初の2秒は黙ってください。')
      if (data === 'mixed') return finish('声にばらつきがあります。一人で話してやり直してください。')
      if (data !== 'quiet' && !Number.isInteger(data)) return finish(failed)
      if (last !== data) progress(data)
      last = data
      busy = false
      dispatch()
    }
    worker.postMessage({ bytes, self }, [bytes])
    await abortable(started, setup)
    setup.throwIfAborted()
    if (!ready || stopped) return failed
    return await record({
      result,
      push(pcm) {
        if (stopped || signal.aborted || !pcm.length) return
        if (queued + pcm.length > 48000) return finish('音声処理が追いつきません。ほかのアプリを閉じてお試しください。')
        queued += pcm.length
        queue.push(pcm)
        dispatch()
      },
    })
  } finally {
    signal.removeEventListener('abort', terminate)
    terminate()
  }
}
