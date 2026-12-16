export function workerJob<T>(
  create: () => Worker,
  input: unknown,
  signal: AbortSignal,
): Promise<T | 'failure' | 'timeout'> {
  return new Promise<T | 'failure' | 'timeout'>((resolve, reject) => {
    signal.throwIfAborted()
    const worker = create()
    let settled = false
    const stop = () => finish('failure')
    const timer = setTimeout(() => finish('timeout'), 15000)
    function finish(value: T | 'failure' | 'timeout') {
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
    worker.onmessage = ({ data }: MessageEvent<T>) => finish(data)
    worker.onerror = worker.onmessageerror = stop
    try {
      worker.postMessage(input)
    } catch {
      stop()
    }
  })
}
