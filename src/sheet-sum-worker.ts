import { type SumInput, sumRange } from './sheet-sum'

self.onmessage = ({ data }: MessageEvent<SumInput>) => {
  try {
    self.postMessage(sumRange(data))
  } catch (e) {
    self.postMessage(
      e instanceof Error && ['range', 'number', 'formula', 'empty'].includes(e.message) ? e.message : 'format',
    )
  }
}
