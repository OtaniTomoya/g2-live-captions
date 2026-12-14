import { describe, expect, it } from 'vitest'
import {
  BUDGET_LIMITS,
  exhausted,
  initialBudget,
  msUntilDeadline,
  onCycleEnd,
  onOpen,
  onResults,
  recoveryElapsed,
} from '../src/stt/budget'

describe('STT recovery budget (SPEC §9)', () => {
  it('gives up after 5 consecutive failed cycles', () => {
    let s = initialBudget
    let t = 0
    for (let i = 1; i <= 5; i++) {
      t += 100
      s = onOpen(s, t)
      t += 100
      s = onCycleEnd(s, t)
      expect(s.failedCycles).toBe(i)
      expect(exhausted(s, t)).toBe(i === BUDGET_LIMITS.maxFailedCycles)
    }
  })

  it('Results reset the budget', () => {
    let s = initialBudget
    for (let i = 0; i < 4; i++) s = onCycleEnd(s, i * 1000)
    s = onOpen(s, 5000)
    s = onResults(s)
    expect(s.failedCycles).toBe(0)
    expect(s.recovering).toBe(false)
    expect(exhausted(s, 10_000_000)).toBe(false)
  })

  it('60 s of not-open recovery exhausts the budget even with fewer failures', () => {
    let s = onCycleEnd(initialBudget, 0)
    expect(msUntilDeadline(s, 0)).toBe(60_000)
    s = onCycleEnd(s, 30_000)
    expect(exhausted(s, 59_999)).toBe(false)
    expect(exhausted(s, 60_000)).toBe(true)
  })

  it('time spent open does not count toward the 60 s clock', () => {
    let s = onCycleEnd(initialBudget, 0)
    s = onOpen(s, 10_000)
    expect(msUntilDeadline(s, 500_000)).toBeNull()
    expect(exhausted(s, 500_000)).toBe(false)
    s = onCycleEnd(s, 500_000)
    expect(recoveryElapsed(s, 500_000)).toBe(10_000)
    expect(s.failedCycles).toBe(2)
    expect(exhausted(s, 549_999)).toBe(false)
    expect(exhausted(s, 550_000)).toBe(true)
  })

  it('a cycle that had Results and then dropped starts recovery without a failure', () => {
    let s = onOpen(initialBudget, 0)
    s = onResults(s)
    s = onCycleEnd(s, 1000)
    expect(s.failedCycles).toBe(0)
    expect(s.recovering).toBe(true)
    expect(exhausted(s, 61_000)).toBe(true)
  })

  it('is not exhausted before any failure', () => {
    expect(exhausted(initialBudget, 1e12)).toBe(false)
    expect(msUntilDeadline(initialBudget, 0)).toBeNull()
  })
})
