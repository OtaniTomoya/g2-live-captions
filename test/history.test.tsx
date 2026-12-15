// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { describe, expect, it, vi } from 'vitest'
import { currentSources, lookup } from '../src/history'
import { session } from './helpers/lifecycle'
import { $, click, harness, input, settle, top } from './helpers/ui'

async function corpus() {
  const h = await harness()
  const { db } = h
  const b = session('B')
  await db.sessions.bulkAdd([
    { ...session('A'), endedAt: 5000 },
    { ...b, modeId: 'removed', modeName: '雑談', state: { ...b.state, prepNote: '準備専用', summary: '天体観測' } },
    session('C'),
    { ...session('D'), title: '白雲展の原稿' },
  ])
  await db.segments.bulkAdd([
    { sessionId: 'A', at: 100, text: '青空展の原稿は火曜日までです', speaker: 'other' },
    { sessionId: 'B', at: 200, text: '青 空 展の原稿の締め切りは', speaker: 'unknown' },
    { sessionId: 'B', at: 210, text: '火曜から木曜に変更です', speaker: 'unknown' },
    { sessionId: 'C', at: 300, text: '星空展の原稿は火曜のままです', speaker: 'other' },
    { sessionId: 'missing', at: 345, text: '孤立行', speaker: 'self' },
  ])
  await db.cues.add({
    sessionId: 'C',
    at: 400,
    label: '回答',
    kind: 'action',
    text: '青空展は金曜かもしれません',
    trigger: '展示日',
    quiet: true,
  })
  await db.minutes.add({ sessionId: 'A', at: 155, kind: 'qa', text: '会場は？', answer: 'ＡＢＣホール' })
  return { ...h, find: (q: string) => lookup(db, q, new AbortController().signal) }
}
describe('retained sources', () => {
  it('finds a correction across modes and split finals ahead of a similarly named project and AI', async () => {
    const { find, db } = await corpus()
    const hits = await find('青空展の原稿の締め切りは？')
    expect(hits[0]).toMatchObject({ source: { id: 'B' }, label: '話者不明', text: expect.stringContaining('木曜') })
    expect((await find('青空展')).map((h) => h.source.id)).toEqual(['B', 'A', 'C'])
    expect((await find('星空展')).map((h) => h.source.id)).toEqual(['C'])
    expect((await find('白雲展'))[0]?.kind).toBe('metadata')
    expect((await find('天体観測'))[0]?.kind).toBe('summary')
    expect((await find('abcホール'))[0]?.kind).toBe('minute')
    expect((await find('展示日'))[0]?.kind).toBe('hint')
    expect(await find('準備専用')).toEqual([])
    expect(await find('孤立行')).toEqual([])
    await db.sessions.delete('B')
    expect(await currentSources(db, hits)).toBe(false)
    expect((await find('青空展'))[0]?.source.id).toBe('A')
    expect(await db.usage.count()).toBe(0)
  })
  it('never joins across gaps or speakers and invalidates on pending deletion', async () => {
    const { find, db } = await corpus()
    await db.sessions.update('B', { gaps: [{ from: 202, to: 209 }] })
    expect((await find('青空展'))[0]?.ids).toHaveLength(1)
    await db.sessions.update('B', { gaps: [] })
    await db.segments.update(3, { speaker: 'self' })
    const hits = await find('青空展')
    expect(hits[0]?.ids).toHaveLength(1)
    await db.deletion.add({ scope: 'all', id: 'pending' })
    expect(await currentSources(db, hits)).toBe(false)
    await expect(find('青空展')).rejects.toThrow()
  })
  it('searches beyond the first page and limits displayed matches', async () => {
    const { find, db } = await corpus()
    await db.segments.bulkAdd(
      Array.from({ length: 260 }, (_, i) => ({
        sessionId: 'C',
        speaker: 'self' as const,
        at: 500 + i,
        text: i === 259 ? '固有語' : '共通文',
      })),
    )
    expect((await find('固有語'))[0]?.at).toBe(759)
    expect(await find('共通文')).toHaveLength(50)
    await expect(lookup(db, '共通文', AbortSignal.abort())).rejects.toThrow()
  })
})
async function enter() {
  const h = await corpus()
  h.env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=history-open]'))
  await input($('[data-testid=history-query]'), '青空展')
  return h
}
it('searches only on submit, marks AI, and discards visible results when the source is removed', async () => {
  const { db } = await enter()
  expect(top().textContent).not.toContain('木曜')
  await click($('[data-testid=history-submit]'))
  await vi.waitFor(() => expect(top().textContent).toContain('木曜'))
  expect(top().textContent).toContain('AI生成')
  expect(top().textContent).toContain('話者不明')
  await db.sessions.delete('B')
  await vi.waitFor(() => expect(top().textContent).toContain('記録が変更'))
  expect(top().textContent).not.toContain('木曜')
  await click($('[data-testid=history-submit]'))
  await vi.waitFor(() => expect(top().textContent).toContain('火曜日'))
  expect(top().textContent).not.toContain('木曜')
  await input($('[data-testid=history-query]'), '別の語')
  expect(top().textContent).not.toContain('火曜日')
})
it('reports failed reads and recovers on explicit retry', async () => {
  const { db } = await enter()
  vi.spyOn(db.deletion, 'get').mockRejectedValueOnce(new Error('internal'))
  await click($('[data-testid=history-submit]'))
  await vi.waitFor(() => expect(top().textContent).toContain('読み込めません'))
  expect(top().textContent).not.toContain('internal')
  await click($('[data-testid=history-submit]'))
  await vi.waitFor(() => expect(top().textContent).toContain('木曜'))
  window.dispatchEvent(new Event('pagehide'))
  await settle()
  expect(top().textContent).not.toContain('木曜')
})

it('compares first-source retrieval against normalized literal search on separate fictional records', async () => {
  const { db } = await harness()
  const records = [
    '梅の里の予約は六月です',
    '桜の里の予約は七月です',
    '海風祭の会場は北館です',
    '山風祭の会場は南館です',
    '新緑工房の納品は金曜です',
    '新緑工房の納品は月曜に延期します',
  ]
  const examples = [
    ['梅の里の予約はいつ？', 0],
    ['桜の里', 1],
    ['海風祭 会場', 2],
    ['山風祭の会場はどこ？', 3],
    ['新緑工房の納品', 5],
    ['新緑工房 延期', 5],
  ] as const
  await db.sessions.bulkAdd(records.map((_, i) => session(String(i))))
  await db.segments.bulkAdd(records.map((text, i) => ({ text, sessionId: String(i), at: i, speaker: 'self' as const })))
  const normalize = (s: string) => s.normalize('NFKC').replace(/\s+/gu, '')
  const literal = examples.filter(
    ([q, expected]) =>
      records
        .slice()
        .reverse()
        .find((text) => normalize(text).includes(normalize(q))) === records[expected],
  )
  expect(literal).toHaveLength(2)
  for (const [q, expected] of examples) {
    const hits = await lookup(db, q, new AbortController().signal)
    expect(hits[0]?.source.id, q).toBe(String(expected))
  }
})
