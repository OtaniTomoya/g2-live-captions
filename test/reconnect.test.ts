import { describe, expect, it } from 'vitest'
import { RECONNECT_BUDGET, nextReconnect } from '../src/stt/deepgram'

describe('reconnect budget (opaque WebSocket failures)', () => {
  it('backs off then gives up after maxAttempts', () => {
    const delays: number[] = []
    let elapsed = 0
    for (let attempt = 1; ; attempt++) {
      const d = nextReconnect(attempt, elapsed)
      if (d.kind === 'giveUp') {
        expect(attempt).toBe(RECONNECT_BUDGET.maxAttempts)
        break
      }
      delays.push(d.delayMs)
      elapsed += d.delayMs
      expect(attempt).toBeLessThan(100)
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000])
  })
  it('gives up when the elapsed budget would be exceeded', () => {
    expect(nextReconnect(2, 59_000).kind).toBe('giveUp')
  })
  it('treats garbage input as giving up rather than retrying forever', () => {
    expect(nextReconnect(1, Number.NaN).kind).toBe('giveUp')
  })
})
