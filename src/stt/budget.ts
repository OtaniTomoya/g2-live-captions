/**
 * STT recovery budget (SPEC §9). Pure: every function takes `now` (ms) and returns a new state.
 *
 * - A cycle = one connection attempt, ending at its close/error.
 * - A failed cycle = one that ends without any Results since it opened (or never opened).
 * - Results reset the whole budget. A connection that stays open is healthy regardless of
 *   Results: time spent open does not count toward the 60 s recovery clock.
 * - Recovery starts at the first unexpected cycle end after the last Results (a cycle that had
 *   Results and then dropped also starts the clock, so a stalled reconnect cannot hang silently).
 * - Give up after 5 consecutive failed cycles, or 60 s of recovery (not open) without a
 *   Results-producing connection.
 */
export const BUDGET_LIMITS = { maxFailedCycles: 5, maxRecoveryMs: 60_000 } as const

export interface BudgetState {
  readonly failedCycles: number
  readonly recovering: boolean
  /** Recovery time accumulated in spans that already ended (not open). */
  readonly recoveryMs: number
  /** Start of the current not-open recovery span, or null (open, or not recovering). */
  readonly spanStart: number | null
  readonly open: boolean
  readonly resultsThisCycle: boolean
}

export const initialBudget: BudgetState = {
  failedCycles: 0,
  recovering: false,
  recoveryMs: 0,
  spanStart: null,
  open: false,
  resultsThisCycle: false,
}

export function onOpen(s: BudgetState, now: number): BudgetState {
  const recoveryMs = s.spanStart === null ? s.recoveryMs : s.recoveryMs + Math.max(0, now - s.spanStart)
  return { ...s, recoveryMs, spanStart: null, open: true, resultsThisCycle: false }
}

/** Any Results message: the budget is reset. */
export function onResults(s: BudgetState): BudgetState {
  return { ...initialBudget, open: s.open, resultsThisCycle: true }
}

/** The current connection closed or errored (call once per cycle). */
export function onCycleEnd(s: BudgetState, now: number): BudgetState {
  const failed = !s.resultsThisCycle
  return {
    failedCycles: failed ? s.failedCycles + 1 : 0,
    recovering: true,
    recoveryMs: recoveryElapsed(s, now),
    spanStart: now,
    open: false,
    resultsThisCycle: false,
  }
}

export function recoveryElapsed(s: BudgetState, now: number): number {
  if (!s.recovering) return 0
  return s.recoveryMs + (s.spanStart === null ? 0 : Math.max(0, now - s.spanStart))
}

export function exhausted(s: BudgetState, now: number): boolean {
  if (!s.recovering) return false
  return s.failedCycles >= BUDGET_LIMITS.maxFailedCycles || recoveryElapsed(s, now) >= BUDGET_LIMITS.maxRecoveryMs
}

/** ms until the 60 s clock runs out, or null when it is not running (open or not recovering). */
export function msUntilDeadline(s: BudgetState, now: number): number | null {
  if (!s.recovering || s.open) return null
  return Math.max(0, BUDGET_LIMITS.maxRecoveryMs - recoveryElapsed(s, now))
}
