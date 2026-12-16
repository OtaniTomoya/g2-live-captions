import type { SumInput, sumRange } from './sheet-sum'
import { workerJob } from './worker-job'
export type Reply =
  ReturnType<typeof sumRange> | 'number' | 'range' | 'empty' | 'formula' | 'format' | 'timeout' | 'failure'

export function calculate(input: SumInput, signal: AbortSignal): Promise<Reply> {
  return workerJob<Reply>(
    () => new Worker(new URL('./sheet-sum-worker.ts', import.meta.url), { type: 'module' }),
    input,
    signal,
  )
}
