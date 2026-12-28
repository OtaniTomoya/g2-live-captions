import { expect, it, vi } from 'vitest'
import { requestSpeech } from '../src/stt/gemini-request'

it.each(['before', 'reserve', 'timeout', 'inFlight', 'slow', 'finish', 'denied', 'rate'])(
  'bounds %s',
  async (scenario) => {
    vi.useFakeTimers()
    const ctrl = new AbortController()
    const dispatched = vi.fn()
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const fetch = vi.fn(async (url, init) => {
      expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions')
      expect(init).toMatchObject({ credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' })
      if (scenario === 'inFlight' || scenario === 'slow') await held
      return Response.json(
        {
          choices: [
            {
              finish_reason: 'stop',
              message: { role: 'assistant', content: JSON.stringify({ text: '短い語尾', language: 'ja' }) },
            },
          ],
        },
        { status: scenario === 'rate' ? 429 : 200 },
      )
    })
    vi.stubGlobal('fetch', fetch)
    try {
      if (scenario === 'before') ctrl.abort()
      const reserve = vi.fn(async () => {
        if (scenario === 'denied') throw Error()
        if (scenario === 'reserve' || scenario === 'timeout') await held
      })
      const result = requestSpeech('fixture-speech', 'AA==', '', ctrl.signal, reserve, dispatched).catch(() => null)
      await vi.advanceTimersByTimeAsync(0)
      if (scenario === 'reserve' || scenario === 'inFlight') ctrl.abort()
      await vi.advanceTimersByTimeAsync(12000)
      expect(await result).toEqual(scenario === 'finish' ? { text: '短い語尾', language: 'ja' } : null)
      release()
      await vi.advanceTimersByTimeAsync(30000)
      const count = ['slow', 'finish', 'rate', 'inFlight'].includes(scenario) ? 1 : 0
      expect(fetch).toHaveBeenCalledTimes(count)
      expect(dispatched).toHaveBeenCalledTimes(count)
      expect(reserve).toHaveBeenCalledTimes(scenario === 'before' ? 0 : 1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  },
)
