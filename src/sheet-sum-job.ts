import type { SumInput, sumRange } from './sheet-sum'
export type Reply =
  ReturnType<typeof sumRange> | 'number' | 'range' | 'empty' | 'formula' | 'format' | 'timeout' | 'failure'

export function calculate(input: SumInput, signal: AbortSignal): Promise<Reply> {
  return new Promise<Reply>((resolve, reject) => {
    signal.throwIfAborted()
    const worker = new Worker(new URL('./sheet-sum-worker.ts', import.meta.url), { type: 'module' })
    let settled = false
    const stop = () => finish('failure')
    const timer = setTimeout(() => finish('timeout'), 15000)
    function finish(value: Reply) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      worker.onmessage = worker.onerror = worker.onmessageerror = null
      worker.terminate()
      if (signal.aborted) reject(signal.reason)
      else resolve(value)
    }
    signal.addEventListener('abort', stop, { once: true })
    worker.onmessage = ({ data }: MessageEvent<Reply>) => finish(data)
    worker.onerror = worker.onmessageerror = stop
    try {
      worker.postMessage(input)
    } catch {
      stop()
    }
  })
}
