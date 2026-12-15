import { describe, expect, it } from 'vitest'
import type { SegmentRow } from '../src/db'
import {
  anchorPoints,
  checkEvidence,
  designSchema,
  type Input,
  planRecap,
  readPoints,
  responseSchema,
  synthesize,
  templates,
} from '../src/recap'
import boundaries from './recap-boundaries.json'
import cases from './recap-cases.json'

const rows = cases.short.map((row) => ({ ...row, sessionId: 'private' })) as SegmentRow[]
const speech = planRecap(rows).windows[0]!
const result = (turn: number, quote: string) =>
  JSON.stringify({ points: [{ kind: 'overview', text: '要約', sources: [{ turn, quote }] }] })
describe('saved recap', () => {
  it('offers distinct templates across all categories', () => {
    expect(new Set(templates.map((t) => t.category)).size).toBe(5)
    expect(templates.length).toBeGreaterThanOrEqual(19)
    for (const key of ['id', 'name', 'guidance'] as const)
      expect(new Set(templates.map((t) => t[key])).size).toBe(templates.length)
  })
  it('keeps anonymous roles and corrected speech only', () => {
    for (const value of [...cases.expected.neverInPrompt, 'private'])
      expect(JSON.stringify(speech)).not.toContain(value)
    expect(speech.map((t) => t.speaker)).toEqual(['self', 'P1', 'P2', '?4', '?5', 'self', 'P1'])
  })
  it.each([...cases.expected.decision, ...cases.expected.task, ...cases.expected.uncertain])(
    'maps $quote to the original row',
    ({ id, quote }) => {
      const index = rows.findIndex((row) => row.id === id)
      const row = rows[index]!
      const points = readPoints('```json\n' + result(index + 1, quote) + '\n```', { speech })
      expect(anchorPoints(points, rows)[0]?.sources).toEqual([
        { id, quote, start: (row.editedText ?? row.text).indexOf(quote) },
      ])
    },
  )
  it.each(cases.expected.invalid)('rejects mismatched source $id $quote', ({ id, quote }) => {
    expect(() => readPoints(result(rows.findIndex((row) => row.id === id) + 1, quote), { speech })).toThrow()
  })
  it('requires the exact citation from the actual window or synthesis input', () => {
    const raw = result(7, '木曜の14時')
    expect(() => readPoints(result(7, 'の'), { speech })).toThrow()
    expect(() => readPoints(raw, { speech: speech.slice(0, 6) })).toThrow()
    const summaries = [readPoints(raw, { speech })]
    expect(() => readPoints(result(7, '木曜'), { summaries })).toThrow()
    expect(() => readPoints(result(6, '木曜の14時'), { summaries })).toThrow()
    expect(() => anchorPoints(summaries[0]!, rows.slice(0, 6))).toThrow()
    expect(() => readPoints(raw + '```', { speech })).toThrow()
  })
  it.each(boundaries)('covers $rows rows in $calls generation calls', async ({ rows: count, units, spans, calls }) => {
    const plan = planRecap(
      Array.from({ length: count }, (_, i) => ({ ...rows[0]!, id: i + 1, text: 'あ'.repeat(units) })),
    )
    expect(plan.windows.map((w) => [w[0]?.turn, w.at(-1)?.turn])).toEqual(spans)
    expect(plan.calls).toBe(calls + spans.length)
    const inputs: Input[] = []
    await synthesize(plan.windows, async (input) => {
      inputs.push(input)
      const turn = 'speech' in input ? input.speech[0]!.turn : input.summaries[0]![0]!.sources[0]!.turn
      return result(turn, 'ああ')
    })
    expect(inputs.length).toBe(calls)
  })
})
it('accepts a single character only when the full turn consists of that character', () => {
  expect(readPoints(result(1, '鍵'), { speech: [{ turn: 1, text: '鍵', speaker: 'self' }] })).toHaveLength(1)
})
it.each(['overview', 'key', 'decision', 'action', 'uncertain'])(
  'preserves the final %s across nested merges and verifies its latest source',
  async (kind) => {
    const windows = ['A館を提案', '一度撤回', '再検討', 'B館を提案', 'それで決定'].map((text, i) => [
      { text, speaker: 'P' + i, turn: i + 1 },
    ])
    const points = await synthesize(windows, async (input) => {
      const sources =
        'speech' in input
          ? input.speech.map((t) => ({ turn: t.turn, quote: t.text }))
          : input.summaries.flat().flatMap((p) => p.sources)
      return JSON.stringify({
        points: [{ kind, text: sources.length === 5 ? 'A館からB館に変更' : sources[0]!.quote, sources }],
      })
    })
    expect(points.map((p) => p.text)).toEqual(['A館からB館に変更'])
    const verify = (supportedAt: number, conflictAt = 0) =>
      checkEvidence(windows, points, async ({ speech, claims }) => {
        expect(claims[0]!.sources.map((s) => s.speaker)).toEqual(['P0', 'P1', 'P2', 'P3', 'P4'])
        const n = speech[0]!.turn
        return JSON.stringify({
          verdicts: [
            { point: 1, result: n === conflictAt ? 'conflict' : n === supportedAt ? 'supported' : 'unrelated' },
          ],
        })
      })
    await expect(verify(5)).resolves.toEqual([])
    await expect(verify(1)).rejects.toThrow('根拠')
    await expect(verify(5, 2)).rejects.toThrow('食い違い')
  },
)
it('bounds generated documents in Zod and preserves exact quotes', () => {
  const source = { turn: 1, quote: ' ' + 'あ'.repeat(239) }
  const point = { kind: 'key', text: ' ' + 'あ'.repeat(500), sources: Array(6).fill(source) }
  const parsed = responseSchema.parse({ points: Array(32).fill(point) })
  expect(parsed.points[0]?.text).toHaveLength(500)
  expect(parsed.points[0]?.sources[0]?.quote).toBe(source.quote)
  for (const points of [
    [],
    Array(33).fill(point),
    ...[
      { text: '　' },
      { text: point.text + 'あ' },
      { sources: [] },
      { sources: Array(7).fill(source) },
      { sources: [{ turn: 1, quote: '　' }] },
      { sources: [{ turn: 1, quote: source.quote + 'あ' }] },
    ].map((p) => [{ ...point, ...p }]),
  ])
    expect(responseSchema.safeParse({ points }).success).toBe(false)
  const draft = { name: 'あ'.repeat(80), guidance: 'あ'.repeat(1200) }
  expect(designSchema.parse(draft)).toEqual(draft)
  for (const field of ['name', 'guidance'] as const)
    for (const value of ['　', draft[field] + ' '])
      expect(designSchema.safeParse({ ...draft, [field]: value }).success).toBe(false)
})
