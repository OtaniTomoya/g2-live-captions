import { expect, it, vi } from 'vitest'
import { calculate } from '../src/sheet-sum-job'

it.each(['timeout', 'abort', 'error', 'clone', 'early', 'normal'])('cleans up a calculation on %s', async (reason) => {
  const lifetime = new AbortController()
  const terminate = vi.fn()
  let worker!: Worker
  vi.useFakeTimers()
  vi.stubGlobal(
    'Worker',
    class {
      constructor() {
        worker = this as unknown as Worker
      }
      terminate = terminate
      postMessage() {
        if (reason === 'clone') throw new Error('private')
      }
    },
  )
  try {
    if (reason === 'early') lifetime.abort()
    const result = calculate({ body: '10', range: 'A1' }, lifetime.signal)
    if (reason === 'timeout') vi.advanceTimersByTime(15000)
    if (reason === 'abort') lifetime.abort()
    if (reason === 'error') worker.onmessageerror?.(new MessageEvent('messageerror'))
    const expected = { total: '10', count: 1, ignored: 0 }
    if (reason === 'normal') worker.onmessage?.(new MessageEvent('message', { data: expected }))
    if (lifetime.signal.aborted) await expect(result).rejects.toBe(lifetime.signal.reason)
    else expect(await result).toEqual(reason === 'normal' ? expected : reason === 'timeout' ? 'timeout' : 'failure')
    lifetime.abort()
    expect(terminate).toHaveBeenCalledTimes(reason === 'early' ? 0 : 1)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
