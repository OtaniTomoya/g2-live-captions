// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as channels from '../src/browser-channel'
import { AppDB } from '../src/db'
import { currentSources, eligibleSpeech, lookup } from '../src/history'
import * as providers from '../src/providers'
import * as shortcuts from '../src/shortcut-photo'
import { jpeg } from './browser-jpeg'
import { session } from './helpers/lifecycle'
import { $, click, harness, input, ion, settle, top } from './helpers/ui'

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
    { sessionId: 'B', at: 200, text: '青 空 展の原稿の締め切りは', speaker: 'other' },
    { sessionId: 'B', at: 210, text: '火曜から木曜に変更です', speaker: 'other' },
    { sessionId: 'C', at: 300, text: '星空展の原稿は火曜のままです', speaker: 'unknown' },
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
  return { ...h, find: (q: string) => lookup(db, q, new AbortController().signal).then((r) => r.hits) }
}
describe('retained sources', () => {
  it('finds a correction across modes and split finals ahead of a similarly named project and AI', async () => {
    const { find, db } = await corpus()
    const hits = await find('青空展の原稿の締め切りは？')
    expect(hits[0]).toMatchObject({ source: { id: 'B' }, label: '相手', after: expect.stringContaining('木曜') })
    expect((await find('青空展')).map((h) => h.source.id)).toEqual(['B', 'A', 'C'])
    expect((await find('星空展')).map((h) => h.source.id)).toEqual(['C'])
    expect((await find('白雲展'))[0]?.kind).toBe('metadata')
    expect((await find('天体観測'))[0]?.kind).toBe('summary')
    expect((await find('abcホール'))[0]?.kind).toBe('minute')
    expect((await find('展示日'))[0]?.kind).toBe('hint')
    expect(await find('準備専用')).toEqual([])
    expect(await find('孤立行')).toEqual([])
    await db.sessions.delete('B')
    expect((await currentSources(db, hits))?.length ?? 0).toBeLessThan(hits.length)
    expect((await find('青空展'))[0]?.source.id).toBe('A')
    expect(await db.usage.count()).toBe(0)
  })
  it('never joins across gaps or speakers and invalidates on pending deletion', async () => {
    const { find, db } = await corpus()
    await db.sessions.update('B', { gaps: [{ from: 202, to: 209 }] })
    expect((await find('青空展'))[0]?.ids).toHaveLength(1)
    expect((await find('青空展'))[0]?.after).toBeUndefined()
    await db.sessions.update('B', { gaps: [] })
    await db.segments.update(3, { speaker: 'self' })
    const hits = await find('青空展')
    expect(hits[0]?.ids).toHaveLength(1)
    expect(hits[0]?.after).toBeUndefined()
    await db.deletion.add({ scope: 'all', id: 'pending' })
    expect((await currentSources(db, hits))?.length ?? 0).toBeLessThan(hits.length)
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
async function enter(origin: 'sessions' | 'ask' = 'sessions') {
  const h = await corpus()
  h.env.nav.selectTab(origin)
  await settle()
  if (origin === 'sessions') await click($('[data-testid=history-open]'))
  await input($('[data-testid=history-query]'), '青空展')
  return h
}
it('searches only on submit, marks AI, and discards visible results when the source is removed', async () => {
  const { db } = await enter()
  expect(top().textContent).not.toContain('木曜')
  await click($('[data-testid=history-submit]'))
  await vi.waitFor(() => expect(top().textContent).toContain('木曜'))
  expect(top().textContent).toContain('AI生成')
  expect(top().textContent).toContain('直後の発言')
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
    const { hits } = await lookup(db, q, new AbortController().signal)
    expect(hits[0]?.source.id, q).toBe(String(expected))
  }
})

it('ranks previously unseen fictional sources first across independent topics', async () => {
  const { db } = await harness()
  const examples = [
    ['北町図書館 返却', '北町図書館の返却期限は明日です', '南町図書館の返却期限です'],
    ['虹色バスの発車はいつ？', '虹色バスは八時に発車します', '青色バスの発車は九時です'],
    ['みかん農園', 'みかん農園の発送日', 'りんご農園の発送日'],
    ['研究会の資料は誰？', '研究会で使う資料は佐藤さん担当', '読書会の資料は山田さん担当'],
    ['春の音楽会 会場', '春の音楽会の会場は講堂', '秋の音楽会の会場は体育館'],
    ['ＡＢ１２の納入先', 'AB12の納入先は本社', 'AB13の納入先は支社'],
    ['カモメ便 集荷', 'カモメ便は午後に集荷', 'ツバメ便は午前に集荷'],
    ['森田さん 出張', '森田さんの出張は今週', '森本さんの出張は来週'],
  ] as const
  const records = examples.flatMap(([, yes, no]) => [yes, no])
  await db.sessions.bulkAdd(records.map((_, i) => session(String(i))))
  await db.segments.bulkAdd(
    records.map((text, i) => ({ text, sessionId: String(i), at: i, speaker: 'other' as const })),
  )
  const failures = []
  for (const [q, expected] of examples) {
    const { hits } = await lookup(db, q, new AbortController().signal)
    if (hits[0]?.text !== expected) failures.push([q, hits[0]?.text])
  }
  expect(failures).toEqual([])
})

it('keeps single-letter names and separates Latin identifiers and internal summary boundaries', async () => {
  const { find, db } = await corpus()
  await db.segments.bulkAdd([
    { sessionId: 'A', at: 300, speaker: 'self', text: '森さん、A 案の納期は12日' },
    { sessionId: 'C', at: 500, speaker: 'self', text: '林さん、BA 案の納期は22日' },
  ])
  for (const q of ['森 納期', 'A 納期']) expect((await find(q))[0]?.source.id).toBe('A')
  expect(await find('2日')).toEqual([])
  await db.sessions.update('B', { 'state.summary': '灯台\n-- last recap --\n風車' })
  expect(await find('recap')).toEqual([])
  const hits = await find('風車')
  expect(hits[0]?.text).toBe('風車')
  expect(await currentSources(db, hits)).toEqual(hits)
  await db.sessions.update('B', { 'state.summary': '新しい文' })
  expect((await currentSources(db, hits))?.length ?? 0).toBeLessThan(hits.length)
})
it('keeps preceding context, respects unknown speakers and matches across a batch boundary', async () => {
  const { db, find } = await corpus()
  expect((await find('木曜'))[0]?.before).toContain('原稿')
  await db.segments.bulkAdd(
    Array.from({ length: 129 }, (_, i) => ({
      sessionId: 'D',
      speaker: 'self' as const,
      at: i,
      text: i === 127 ? '銀河' : i === 128 ? '劇場' : 'その他',
    })),
  )
  expect((await find('銀河劇場'))[0]?.ids).toHaveLength(2)
  await db.segments.add({ sessionId: 'C', at: 310, speaker: 'unknown', text: '隣の発言' })
  expect((await find('星空展'))[0]).toMatchObject({ label: '話者不明' })
  expect((await find('星空展'))[0]?.after).toBeUndefined()
})
it.each(['tab', 'ask', 'edit', 'hidden'])(
  'aborts an outstanding read on %s and ignores its late completion',
  async (why) => {
    const { env, db } = await enter(why === 'ask' ? 'ask' : 'sessions')
    let finish = () => {}
    vi.spyOn(db.deletion, 'get').mockImplementationOnce(
      () =>
        new Dexie.Promise<undefined>((resolve) => {
          finish = () => resolve(undefined)
        }),
    )
    const scan = vi.spyOn(db.sessions, 'orderBy')
    await click($('[data-testid=history-submit]'))
    expect(top().textContent).toContain('検索しています')
    if (why === 'ask') {
      env.nav.selectTab('sessions')
      env.nav.selectTab('ask')
    } else if (why === 'tab') {
      env.nav.selectTab('home')
      env.nav.selectTab('sessions')
    } else if (why === 'edit') await input($('[data-testid=history-query]'), '新しい検索')
    else {
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
      document.dispatchEvent(new Event('visibilitychange'))
      hidden.mockRestore()
    }
    finish()
    await settle()
    expect(scan).not.toHaveBeenCalled()
    expect(top().textContent).not.toContain('検索しています')
    expect(top().textContent).not.toContain('木曜')
  },
)
it('invalidates results on a pending reset, never presents an empty hit list on failure', async () => {
  const { db } = await enter()
  await click($('[data-testid=history-submit]'))
  await vi.waitFor(() => expect(top().textContent).toContain('木曜'))
  await db.deletion.put({ scope: 'all', id: 'reset' })
  await vi.waitFor(() => expect(top().textContent).not.toContain('木曜'))
  await click($('[data-testid=history-submit]'))
  await vi.waitFor(() => expect(top().textContent).toContain('読み込めません'))
  expect(top().textContent).not.toContain('一致する記録はありません')
})
it('finds individual nouns, discriminates promises and avoids English false matches', async () => {
  const { find, db } = await corpus()
  await db.segments.bulkAdd(
    ['鍵は玄関の棚に置いた', '田中さんに送ると約束した', '田中さんと話したことがある', 'great eagle'].map(
      (text, i) => ({ sessionId: 'A', at: 30000 * i, speaker: 'self' as const, text }),
    ),
  )
  expect((await find('鍵はどこ？'))[0]?.text).toContain('玄関')
  expect((await find('田中さんに約束したこと'))[0]?.text).toContain('送る')
  expect(await find('tea')).toEqual([])
  await db.modes.update('conversation', { noSave: true })
  const spy = vi.spyOn(Intl, 'Segmenter', 'get').mockReturnValue(undefined as never)
  try {
    expect((await find('玄関'))[0]?.source.id).toBe('A')
  } finally {
    spy.mockRestore()
  }
})
it('keeps an original visible when a running summary changes and opens its finished session', async () => {
  const { db } = await enter()
  await db.sessions.update('C', {
    'state.summary': '青空展の要約',
    gaps: [{ from: 301, to: 320 }],
    endMinutesLimited: true,
  })
  const field = $('[data-testid=history-query]')
  field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true }))
  await settle()
  expect(top().textContent).not.toContain('木曜')
  await click($('[data-testid=history-submit]'))
  await vi.waitFor(() => expect(top().textContent).toContain('青空展の要約'))
  expect(top().textContent).toContain('録音の中断')
  expect(top().textContent).toContain('議事録に抜け')
  await db.sessions.update('C', { 'state.summary': '更新済み' })
  await vi.waitFor(() => expect(top().textContent).not.toContain('青空展の要約'))
  expect(top().textContent).toContain('火曜日')
  const hit = Array.from($('[data-testid=history-results]').querySelectorAll('ion-item')).find((item) =>
    item.textContent?.includes('火曜日'),
  )
  if (!hit) throw new Error('missing source')
  await click(hit)
  await vi.waitFor(() => expect($('[data-testid=detail-transcript]').textContent).toContain('火曜日'))
})
it('keeps a joined match only once when both halves scored separately', async () => {
  const { find, db } = await corpus()
  await db.segments.bulkAdd([
    { sessionId: 'D', at: 1, speaker: 'self', text: '海辺の町で' },
    { sessionId: 'D', at: 2, speaker: 'self', text: '陶芸教室を開く' },
  ])
  const hits = await find('海辺 陶芸教室')
  expect(hits).toHaveLength(1)
  expect(hits[0]?.ids).toHaveLength(2)
})
it('finds a split alphanumeric reference without matching a substring in a different reference', async () => {
  const { find, db } = await corpus()
  await db.segments.bulkAdd([
    { sessionId: 'D', at: 1, speaker: 'self', text: '案件番号はＡＢ' },
    { sessionId: 'D', at: 2, speaker: 'self', text: '12です' },
    { sessionId: 'A', at: 1000, speaker: 'self', text: '案件番号はAB123です' },
  ])
  const hits = await find('AB12')
  expect(hits.map((h) => h.source.id)).toEqual(['D'])
  expect(hits[0]?.ids).toHaveLength(2)
})
it('does not promote separate numeric statements into a date', async () => {
  const { find, db } = await corpus()
  await db.segments.bulkAdd([
    { sessionId: 'D', at: 1001, speaker: 'self', text: '候補は1' },
    { sessionId: 'D', at: 1002, speaker: 'self', text: '2日に決定です' },
    { sessionId: 'A', at: 1000, speaker: 'self', text: '開催は12日' },
  ])
  expect((await find('12日')).map((h) => h.source.id)).toEqual(['A'])
})
it('normalizes mixed-script spaces and invalidates when gap history rolls over', async () => {
  const { find, db } = await corpus()
  const gaps = Array.from({ length: 100 }, (_, from) => ({ from, to: from + 1 }))
  await db.sessions.update('D', { gaps })
  await db.segments.add({ sessionId: 'D', speaker: 'self', at: 900, text: 'Ａ 案、会議 Ｂ、時々 会う、〇 〇、㐀 町' })
  for (const q of ['A案', '会議B', '時々会う', '〇〇', '㐀町']) expect((await find(q))[0]?.source.id, q).toBe('D')
  const hits = await find('Ａ案')
  await db.sessions.update('D', { gaps: [...gaps.slice(1), { from: 910, to: 920 }] })
  expect(await currentSources(db, hits)).toEqual([])
})
it('returns the unchanged source even when normalization changes its length', async () => {
  const { find, db } = await corpus()
  const text = 'ｶﾞｲﾄﾞ ABC123'
  await db.segments.add({ sessionId: 'D', speaker: 'self', at: 1, text })
  for (const q of ['abc123', 'ＡＢＣ１２３']) expect((await find(q))[0]?.text).toBe(text)
})
it('ranks literal IDs ahead of punctuated finals and spaced IDs, retaining exact source text', async () => {
  const { db, find } = await corpus()
  await db.segments.bulkAdd([
    { sessionId: 'A', at: 1, speaker: 'self', text: 'AB12' },
    { sessionId: 'D', at: 500, speaker: 'self', text: '案件番号はＡＢ。' },
    { sessionId: 'D', at: 501, speaker: 'self', text: ' 12です' },
    { sessionId: 'B', at: 800, speaker: 'self', text: '案件番号はAB 12です' },
    { sessionId: 'C', at: 900, speaker: 'self', text: 'AB 123、XAB 12、3 4日' },
  ])
  const hits = await find('AB12')
  expect(hits.map((h) => h.source.id)).toEqual(['A', 'B', 'D'])
  expect(hits[2]?.text).toBe('案件番号はＡＢ。\n 12です')
  expect((await find('34日')).map((h) => h.source.id)).not.toContain('C')
})
it('avoids linking finals before a full gap log but still searches both sides', async () => {
  const { db, find } = await corpus()
  await db.sessions.update('D', { gaps: Array.from({ length: 100 }, (_, i) => ({ from: 100 + i, to: 101 + i })) })
  await db.segments.bulkAdd(
    ['AB、', '12です', 'AB、', '12です'].map((text, i) => ({
      sessionId: 'D',
      at: [1, 2, 300, 301][i] ?? 0,
      speaker: 'self' as const,
      text,
    })),
  )
  expect((await find('AB12')).map((h) => h.at)).toEqual([300])
  expect((await find('AB')).map((h) => h.at)).toContain(1)
})
it('puts inferred identifiers below direct partial matches and labels the inference', async () => {
  const { db, find } = await enter()
  await db.segments.bulkAdd([
    { sessionId: 'A', at: 100000, speaker: 'self', text: '納期を出しました' },
    { sessionId: 'D', at: 200000, speaker: 'self', text: 'ビタミンB 2回分、AB1 2人' },
    { sessionId: 'C', at: 300000, speaker: 'self', text: 'B2の資料、AB12' },
  ])
  expect((await find('B2')).map((h) => h.source.id)).toEqual(['C'])
  const hits = await find('AB12 納期')
  expect(hits.map((h) => h.source.id)).toEqual(['C', 'A', 'D'])
  await input($('[data-testid=history-query]'), 'AB12')
  await click($('[data-testid=history-submit]'))
  await vi.waitFor(() => expect(top().textContent).toContain('ビタミンB'))
  const items = Array.from($('[data-testid=history-results]').querySelectorAll('ion-item'))
  expect(items[0]?.textContent).not.toContain('推定')
  expect(items[1]?.textContent).toContain('推定')
})
it('searches retained tasks without treating them as speech, then invalidates edits and deletion', async () => {
  const db = new AppDB('retained-tasks')
  try {
    const abort = new AbortController()
    const query = '橙色の表紙'
    const find = () => lookup(db, query, abort.signal)
    const draft = { title: query, category: '勉強' as const, urgent: false, due: null, revision: 1, createdAt: 1000 }
    const states = ['open', 'done', 'dismissed', 'dismissedDone'] as const
    await db.tasks.bulkAdd(states.map((status) => ({ ...draft, id: status, status })))
    const { hits, candidates } = await find()
    expect(hits.map((h) => h.kind)).toEqual(states.map(() => 'task'))
    expect(candidates).toEqual([])
    expect(hits.some(eligibleSpeech)).toBe(false)
    expect(await currentSources(db, hits)).toHaveLength(4)
    await db.tasks.update('done', { revision: 2, title: '確認済み' })
    await db.tasks.delete('open')
    expect(await currentSources(db, hits)).toHaveLength(2)
    expect((await find()).hits).toHaveLength(2)
    await db.deletion.put({ scope: 'all', id: 'retry' })
    expect(await currentSources(db, hits)).toBeNull()
    await expect(find()).rejects.toThrow()
  } finally {
    await db.delete()
  }
})
it('matches complete task states and calendar dates without confusing adjacent digits', async () => {
  const { db, find } = await corpus()
  const task = { createdAt: 1, category: '仕事' as const, urgent: false, title: '提出', revision: 1 }
  await db.tasks.bulkAdd([
    { ...task, id: 'one', status: 'done', due: '2026-01-02' },
    { ...task, id: 'two', status: 'open', due: '2026-11-20' },
    { ...task, id: 'three', status: 'dismissed', due: null },
    { ...task, id: 'four', status: 'dismissedDone', due: null },
  ])
  expect(
    (await find('対象外'))
      .filter((h) => h.kind === 'task')
      .map((h) => h.source.id)
      .sort(),
  ).toEqual(['four', 'three'])
  for (const query of ['完了', '完了済み', '１月２日', '01/02', '2026-01-02']) {
    expect((await find(query)).filter((h) => h.kind === 'task').map((h) => h.source.id)).toEqual(['one'])
  }
  expect((await find('未完了')).filter((h) => h.kind === 'task').map((h) => h.source.id)).toEqual(['two'])
})

it('explains retention failures before exposing history and recovers on retry', async () => {
  const { db } = await enter()
  await db.retention.put({ id: 'local', days: 30, revision: crypto.randomUUID(), pending: [], checked: Date.now() })
  vi.spyOn(db.retention, 'put').mockRejectedValueOnce(new Error('private'))
  await click($('[data-testid=history-submit]'))
  await vi.waitFor(() => expect(top().textContent).toContain('「会話の保存期間」'))
  expect(top().textContent).not.toContain('private')
  expect(top().textContent).not.toContain('木曜')
  await click($('[data-testid=history-submit]'))
  await vi.waitFor(() => expect(top().textContent).toContain('木曜'))
})
it('keeps the deletion guard when erase starts during the retention check', async () => {
  const { db } = await enter()
  await db.retention.put({ id: 'local', days: 30, revision: crypto.randomUUID(), pending: [], checked: Date.now() })
  await db.deletion.put({ scope: 'all', id: 'erase' })
  vi.spyOn(db.deletion, 'get').mockResolvedValueOnce(undefined)
  await click($('[data-testid=history-submit]'))
  await vi.waitFor(() => expect(top().textContent).toContain('履歴を読み込めません'))
  expect(top().textContent).not.toContain('保存期間を確認できない')
  expect(top().textContent).not.toContain('木曜')
})
it('§66 opens the source in Ask and returns only its stack to root after deletion', async () => {
  const { env, store, overlays } = await enter('ask')
  await click($('[data-testid=history-submit]'))
  await vi.waitFor(() => expect(top().textContent).toContain('火曜日'))
  await click(
    [...top().querySelectorAll<HTMLElement>('[data-testid=history-results] ion-item')].find((el) =>
      el.textContent?.includes('火曜日'),
    )!,
  )
  await vi.waitFor(() => expect($('[data-testid=delete-session]')).toBeTruthy())
  const remove = store.deleteSession.bind(store)
  let resume = () => {}
  const gate = new Promise<void>((resolve) => {
    resume = resolve
  })
  vi.spyOn(store, 'deleteSession').mockImplementationOnce(async (id) => {
    await gate
    await remove(id)
  })
  await click($('[data-testid=delete-session]'))
  env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=history-open]'))
  const page = top()
  resume()
  await vi.waitFor(() => expect(overlays.toasts.at(-1)?.message).toBe('削除しました'))
  expect(top()).toBe(page)
  env.nav.selectTab('ask')
  await settle()
  expect($('[data-testid=history-query]')).toBeTruthy()
  expect(top().querySelector('ion-back-button')).toBeNull()
})

it('§66 cancels preparation and chat on leaving an Ask source even for Conversations', async () => {
  const { env } = await enter('ask')
  await click($('[data-testid=history-submit]'))
  await vi.waitFor(() => expect(top().textContent).toContain('火曜日'))
  await click(
    [...top().querySelectorAll<HTMLElement>('[data-testid=history-results] ion-item')].find((el) =>
      el.textContent?.includes('火曜日'),
    )!,
  )
  await vi.waitFor(() => expect($('[data-testid=make-pdf]')).toBeTruthy())
  const terminate = vi.fn()
  const postMessage = vi.fn()
  vi.stubGlobal(
    'Worker',
    class {
      terminate = terminate
      postMessage = postMessage
    },
  )
  try {
    await click($('[data-testid=open-chat]'))
    await click($('[data-testid=make-pdf]'))
    expect(postMessage).toHaveBeenCalledOnce()
    expect(top().textContent).toContain('質問を閉じて')
    env.nav.selectTab('sessions')
    await settle()
    expect(terminate).toHaveBeenCalledOnce()
    env.nav.selectTab('ask')
    await settle()
    expect(top().textContent).not.toContain('質問を閉じて')
  } finally {
    vi.unstubAllGlobals()
  }
})

it('§66 starts with lazy roots and clears all tab stacks on reset without translation', async () => {
  const { root, env } = await harness()
  expect([...root.querySelectorAll('[data-tab-button]')].map((b) => b.textContent)).toEqual([
    'ホーム',
    '今日',
    '質問',
    '記憶',
    '会話',
    '設定',
  ])
  expect(root.querySelector('[data-testid=history-query],[data-testid=memory-tabs]')).toBeNull()
  for (const tab of ['today', 'ask', 'memory'] as const) {
    env.nav.selectTab(tab)
    await settle()
    expect(top().querySelector('ion-back-button')).toBeNull()
    env.nav.push(<div data-test-old={tab}>以前の画面</div>)
  }
  expect(root.querySelectorAll('[data-test-old]')).toHaveLength(3)
  await env.deleteAll()
  await settle()
  expect(root.querySelectorAll('[data-test-old]')).toHaveLength(0)
  expect(env.nav.current()).toBe('home')
})

it.each(['new', 'tab', 'hide'])(
  'keeps chat separate from retained records and drops late answers on %s',
  async (why) => {
    const { env } = await enter('ask')
    const ask = vi.fn<NonNullable<typeof env.controller.askPhone>>()
    env.controller.askPhone = ask
    await click($('[data-testid=chat-open]'))
    const send = async (q: string) => {
      await input($('[data-testid=chat-input]'), q)
      await click($('[data-testid=chat-send]'))
    }
    ask.mockResolvedValueOnce({ turn: { question: '例', answer: { text: '説明', code: 'const n=1' } } })
    await send('例')
    expect(ask.mock.calls[0]?.[0].previous).toEqual([])
    expect(top().textContent).toContain('コードをコピー')
    let release = () => {}
    ask.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ turn: { question: '次', answer: { text: '遅着' } } })
        }),
    )
    await send('次')
    expect(ask.mock.calls[1]?.[0].previous[0]?.question).toBe('例')
    if (why === 'new') await click($('[data-testid=chat-new]'))
    else if (why === 'hide') window.dispatchEvent(new Event('pagehide'))
    else env.nav.selectTab('home')
    expect(ask.mock.calls[1]?.[1].aborted).toBe(true)
    release()
    env.nav.selectTab('ask')
    await settle()
    expect(top().textContent).not.toContain('遅着')
    if (why === 'new') expect(top().textContent).not.toContain('説明')
  },
)

it('keeps copy feedback with its own response at the display limit and resets on model change', async () => {
  const { env, store } = await enter('ask')
  const model = 'meta-llama/llama-4-maverick-17b-128e-instruct'
  const change = (model: string) =>
    store.update((s) => ({ ...s, llmProviders: s.llmProviders.map((r) => ({ ...r, model })) }))
  await change(model)
  const ask = vi
    .fn<NonNullable<typeof env.controller.askPhone>>()
    .mockResolvedValue({ turn: { question: '例', answer: { text: '説明', code: 'const n=1' } } })
  env.controller.askPhone = ask
  await click($('[data-testid=chat-open]'))
  const send = async () => {
    await input($('[data-testid=chat-input]'), '例')
    await click($('[data-testid=chat-send]'))
  }
  expect(top().textContent).toContain(model)
  for (let i = 0; i < 20; i++) await send()
  expect(ask).toHaveBeenCalledTimes(20)
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  try {
    await click($('[data-testid=copy-code]'))
    expect(write).toHaveBeenCalledWith('const n=1')
    expect($('[data-testid=copy-code]').parentElement?.textContent).toContain('コピーしました')
    await send()
    expect($('[data-testid=copy-code]').parentElement?.textContent).not.toContain('コピーしました')
  } finally {
    write.mockRestore()
  }
  await change('next-model')
  await settle()
  expect(top().textContent).toContain('next-model')
  await send()
  expect(ask.mock.calls.at(-1)?.[0].previous).toEqual([])
})

it('§68 chat history is opt-in, resets on new chat and is unavailable for new private exchanges', async () => {
  const { env, store } = await enter('ask')
  const ask = vi
    .fn<NonNullable<typeof env.controller.askPhone>>()
    .mockResolvedValue({ turn: { question: '例', answer: { text: '説明' } } })
  env.controller.askPhone = ask
  await click($('[data-testid=chat-open]'))
  const send = async () => {
    await input($('[data-testid=chat-input]'), '例')
    await click($('[data-testid=chat-send]'))
  }
  await send()
  await ion($('[data-testid=chat-save]'), 'ionChange', { checked: true })
  await send()
  await click($('[data-testid=chat-new]'))
  await send()
  await store.update((s) => ({ ...s, privateMode: true }))
  await settle()
  await send()
  expect(ask.mock.calls.map((c) => c[0].save)).toEqual([false, true, false, false])
})
it('§68 chat history groups by day, deletes only after confirmation and drops expired rows after suspension', async () => {
  const { env, db, overlays } = await enter('ask')
  const t = new Date(2026, 11, 16, 0, 0, 1).getTime()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(t)
  try {
    const ask = vi.fn()
    env.controller.askPhone = ask
    await db.chats.bulkAdd([
      { id: '1', at: t - 2000, question: '昨日の文', answer: { text: '前日' } },
      { id: '2', at: t, question: '今日の文', answer: { text: '本日', code: 'const n=1' } },
    ])
    await click($('[data-testid=chat-open]'))
    await click($('[data-testid=chat-history]'))
    await vi.waitFor(() => expect(top().textContent).toContain('昨日の文'))
    expect(top().textContent).toMatch(/2026-12-16.*今日の文.*2026-12-15.*昨日の文/s)
    const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
    try {
      await click($('[data-testid=copy-code]'))
      expect(copy).toHaveBeenCalledWith('const n=1')
    } finally {
      copy.mockRestore()
    }
    overlays.confirmAnswers.push(false, true)
    await click($('[data-testid=chat-delete]'))
    expect(await db.chats.count()).toBe(2)
    await click($('[data-testid=chat-delete]'))
    await vi.waitFor(async () => expect(await db.chats.count()).toBe(1))
    window.dispatchEvent(new Event('pagehide'))
    clock.mockReturnValue(t + 48 * 3600000)
    window.dispatchEvent(new Event('pageshow'))
    await vi.waitFor(async () => expect(await db.chats.count()).toBe(0))
    await vi.waitFor(() => expect(top().textContent).toContain('保存した履歴はありません'))
    expect(ask).not.toHaveBeenCalled()
  } finally {
    clock.mockRestore()
  }
})

it('§69 renders only inert Markdown in chat and saved history', async () => {
  const { env, db } = await enter('ask')
  const text = [
    '# 資料',
    '**重要**、*強調*、~~変更~~、`a < b`  \n次の行',
    '> 引用',
    '3. 三\n4. 四',
    '- [x] 確認',
    '|担当|日付|\n|---|---|\n|例|月曜|',
    '[参照](https://example.invalid/) ![画像](https://example.invalid/test)',
    '<img src="https://example.invalid/raw">',
  ].join('\n\n')
  const turn = { question: '**質問**', answer: { text, code: '  const n = 1' } }
  const ask = vi.fn().mockResolvedValue({ turn })
  env.controller.askPhone = ask
  await db.chats.add({ ...turn, at: Date.now(), id: 'saved' })
  await click($('[data-testid=chat-open]'))
  await input($('[data-testid=chat-input]'), turn.question)
  await click($('[data-testid=chat-send]'))
  for (const history of [false, true]) {
    if (history) await click($('[data-testid=chat-history]'))
    await vi.waitFor(() => expect(top().querySelector('.answer-markdown table')).toBeTruthy())
    const el = $('.answer-markdown')
    expect(el.querySelector('h3')?.textContent).toBe('資料')
    expect(el.querySelector('strong')?.textContent).toBe('重要')
    expect(el.querySelector('em')?.textContent).toBe('強調')
    expect(el.querySelector('del')?.textContent).toBe('変更')
    expect(el.querySelector('code')?.textContent).toBe('a < b')
    expect(el.querySelector('br')).toBeTruthy()
    expect(el.querySelector('ol')?.start).toBe(3)
    expect(el.querySelector('ul')?.textContent).toContain('確認')
    expect(el.querySelector('blockquote')?.textContent).toContain('引用')
    expect(el.querySelector('td')?.textContent).toBe('例')
    expect(el.querySelector('img,a,iframe,script,[src],[href],input')).toBeNull()
    expect(el.textContent).toContain('参照 画像')
    expect(el.textContent).toContain('<img src=')
    expect(top().textContent).toContain('**質問**')
    expect($('.answer-code code').textContent).toBe('  const n = 1')
  }
  expect(ask).toHaveBeenCalledTimes(1)
})
it('§69 rechecks old history for formatted keys and shows large answers intact as plain text', async () => {
  const { db } = await enter('ask')
  const large = '| 左 | 右 |\n|---|---|\n' + '| **記録** | 例 |\n'.repeat(128)
  await db.chats.bulkAdd(
    ['sk-**test**-xxxx-llm-0000', large, '> '.repeat(25) + '深い'].map((text, i) => ({
      question: '確認',
      answer: { text },
      at: Date.now() - i,
      id: String(i),
    })),
  )
  await click($('[data-testid=chat-open]'))
  await click($('[data-testid=chat-history]'))
  await vi.waitFor(() => expect(top().querySelectorAll('.answer-markdown')).toHaveLength(3))
  expect(top().textContent).toContain('キーを含む可能性')
  expect(top().textContent).not.toContain('xxxx-llm')
  expect(top().textContent).toContain(large)
  expect(top().querySelector('table,blockquote')).toBeNull()
})

it('§69 separates visible blocks and hides destinations even for empty labels', async () => {
  const { db } = await enter('ask')
  const rows = [
    '- JavaScript\n- TypeScript\n- PostgreSQL\n- Python',
    '| JavaScript | TypeScript |\n|---|---|\n| PostgreSQL | Python |',
    '![](https://example.invalid/private)',
    '[](https://example.invalid/path)',
    '前\n\n---\n\n後',
    '---',
    '> ---',
  ]
  await db.chats.bulkAdd(
    rows.map((text, i) => ({
      question: '確認',
      answer: { text },
      at: Date.now() - i,
      id: String(i),
    })),
  )
  await click($('[data-testid=chat-open]'))
  await click($('[data-testid=chat-history]'))
  await vi.waitFor(() => expect(top().querySelectorAll('.answer-markdown')).toHaveLength(rows.length))
  expect(top().querySelectorAll('.answer-markdown li')).toHaveLength(4)
  expect(top().querySelector('.answer-markdown td')?.textContent).toBe('PostgreSQL')
  expect(top().textContent).not.toContain('example.invalid')
  expect(top().textContent).toContain('画像の説明なし')
  expect(top().textContent).toContain('リンクの説明なし')
  expect(top().querySelectorAll('.answer-markdown hr')).toHaveLength(3)
  expect(top().querySelector('.answer-markdown blockquote hr')).toBeTruthy()
})

it('§69 omits the explanation when the entire reply is code', async () => {
  const { env, db } = await enter('ask')
  const turn = { question: 'コードだけ', answer: { text: '', code: 'let n = 1' } }
  env.controller.askPhone = vi.fn().mockResolvedValue({ turn })
  await db.chats.add({ ...turn, at: Date.now(), id: 'code' })
  await click($('[data-testid=chat-open]'))
  await input($('[data-testid=chat-input]'), turn.question)
  await click($('[data-testid=chat-send]'))
  for (const history of [false, true]) {
    if (history) await click($('[data-testid=chat-history]'))
    await vi.waitFor(() => expect(top().querySelector('.answer-code code')?.textContent).toBe('let n = 1'))
    expect(top().querySelector('.answer-markdown')).toBeNull()
  }
})

it.each(['revision', 'delete', 'detach'])(
  '§70 confines questions and quotes to the attachment on %s',
  async (change) => {
    const { env, db } = await enter('ask')
    await db.sessions.update('B', { endedAt: 5500 })
    await db.sessions.update('D', { endedAt: 6000 })
    const general = vi.fn<NonNullable<typeof env.controller.askPhone>>()
    const attached = vi.fn<NonNullable<typeof env.controller.makeDraft>>()
    env.controller.askPhone = general
    env.controller.makeDraft = attached
    await click($('[data-testid=chat-open]'))
    await ion($('[data-testid=chat-save]'), 'ionChange', { checked: true })
    await input($('[data-testid=chat-input]'), 'いつに変更？')
    await click($('[data-testid=chat-attach]'))
    await vi.waitFor(() => expect(top().querySelector('[data-chat-session=B]')).toBeTruthy())
    expect(top().querySelector('[data-chat-session=D]')).toBeNull()
    expect(top().querySelector('[data-chat-session=C]')).toBeNull()
    await click($('[data-chat-session=B]'))
    await vi.waitFor(() => expect(top().querySelector('[data-testid=chat-send]')).toBeTruthy())
    expect(top().querySelector('[data-testid=chat-mode]')).toBeNull()
    expect(top().querySelector('[data-testid=chat-save]')).toBeNull()
    expect(attached).not.toHaveBeenCalled()
    const reply = {
      busy: false,
      spent: 2,
      total: 2,
      message: '発言と照合しました。',
      answer: [
        {
          kind: 'decision' as const,
          text: '木曜になりました。',
          sources: [{ turn: 2, quote: '火曜から木曜に変更です' }],
        },
      ],
    }
    attached.mockResolvedValueOnce(reply)
    await click($('[data-testid=chat-send]'))
    expect(attached.mock.calls[0]?.[0]).toMatchObject({
      sessionId: 'B',
      revision: 0,
      chat: { kind: 'ask', question: 'いつに変更？', context: [] },
    })
    expect(top().textContent).toContain('木曜になりました。')
    expect(top().textContent).toContain('相手「火曜から木曜に変更です」')
    expect(top().textContent).toContain('発言2')
    let finish = () => {}
    attached.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ ...reply, answer: [{ ...reply.answer[0]!, text: '古い結果' }] })
        }),
    )
    await input($('[data-testid=chat-input]'), '誰の発言？')
    await click($('[data-testid=chat-send]'))
    expect(attached.mock.calls[1]?.[0].chat?.context).toHaveLength(1)
    if (change === 'revision') await db.sessions.update('B', { transcriptRevision: 1 })
    else if (change === 'delete') await db.sessions.delete('B')
    else await click($('[data-testid=chat-detach]'))
    await vi.waitFor(() => expect(attached.mock.calls[1]?.[1].aborted).toBe(true))
    finish()
    await settle()
    expect(top().textContent).not.toContain('古い結果')
    expect(top().textContent).not.toContain('木曜になりました。')
    expect(top().textContent).not.toContain('火曜から木曜に変更です')
    expect(general).not.toHaveBeenCalled()
    expect(await db.chats.count()).toBe(0)
    if (change === 'detach') {
      general.mockResolvedValueOnce({ turn: { question: '別件', answer: { text: '一般回答' } } })
      await input($('[data-testid=chat-input]'), '別件')
      await click($('[data-testid=chat-send]'))
      expect(general.mock.calls[0]?.[0]).toMatchObject({ previous: [], save: false })
    }
  },
)

it('§70 pages older eligible sessions locally, cancels selection, and clears attachments on tab exit', async () => {
  const { env, db } = await enter('ask')
  const attached = vi.fn<NonNullable<typeof env.controller.makeDraft>>()
  env.controller.makeDraft = attached
  for (let n = 1; n <= 10; n++) {
    const id = 'entry' + n
    await db.sessions.add({ ...session(id), startedAt: n, endedAt: n + 100, title: '会話' + n })
    await db.segments.add({ sessionId: id, at: n, speaker: 'self', text: '保存した発言' })
  }
  await click($('[data-testid=chat-open]'))
  await input($('[data-testid=chat-input]'), '入力中の質問')
  await click($('[data-testid=chat-attach]'))
  await vi.waitFor(() => expect(top().querySelectorAll('[data-chat-session]')).toHaveLength(10))
  expect(top().querySelector('[data-chat-session=A]')).toBeNull()
  await click($('[data-testid=attach-older]'))
  await vi.waitFor(() => expect(top().querySelector('[data-chat-session=A]')).toBeTruthy())
  await click($('[data-testid=attach-cancel]'))
  expect($('[data-testid=chat-input]').getAttribute('value')).toBe('入力中の質問')
  await click($('[data-testid=chat-attach]'))
  await vi.waitFor(() => expect(top().querySelector('[data-chat-session=entry10]')).toBeTruthy())
  await click($('[data-chat-session=entry10]'))
  await vi.waitFor(() => expect(top().querySelector('[data-testid=chat-send]')).toBeTruthy())
  await input($('[data-testid=chat-input]'), 'あ'.repeat(1001))
  expect($('[data-testid=chat-send]').hasAttribute('disabled')).toBe(true)
  env.nav.selectTab('home')
  await settle()
  env.nav.selectTab('ask')
  await settle()
  expect(top().querySelector('[data-testid=chat-detach]')).toBeNull()
  expect(db.retentionHolds.size).toBe(0)
  expect(attached).not.toHaveBeenCalled()
})

it.each(['list', 'pick', 'open'])('§70 stops attachments when retention fails at %s', async (stage) => {
  const { env, db } = await enter('ask')
  await db.sessions.update('A', { title: '確認が必要な会話' })
  env.controller.makeDraft = vi.fn()
  await click($('[data-testid=chat-open]'))
  const fail = () => vi.spyOn(db.retention, 'get').mockRejectedValue(new Error('private'))
  if (stage === 'list') fail()
  await click($('[data-testid=chat-attach]'))
  if (stage !== 'list') {
    await vi.waitFor(() => expect(top().querySelector('[data-chat-session=A]')).toBeTruthy())
    if (stage === 'pick') fail()
    await click($('[data-chat-session=A]'))
    if (stage === 'open') {
      await vi.waitFor(() => expect(top().querySelector('[data-testid=chat-send]')).toBeTruthy())
      db.retentionChanges.dispatchEvent(new Event('failed'))
    }
  }
  await vi.waitFor(() => expect(top().textContent).toContain('保存期間'))
  expect(top().textContent).not.toContain('確認が必要な会話')
  expect(top().querySelector('[data-testid=chat-send]')).toBeNull()
  expect(db.retentionHolds.size).toBe(0)
  expect(env.controller.makeDraft).not.toHaveBeenCalled()
})

it.each(['general', 'attached'])(
  '§71 reviews %s speech before replacing the typed draft and sending',
  async (scope) => {
    const { env, db } = await enter('ask')
    const general = vi.fn().mockResolvedValue({ turn: { question: '音声の質問', answer: { text: '回答' } } })
    const attached = vi.fn().mockResolvedValue({ busy: false, spent: 0, total: 0, message: '該当なし' })
    env.controller.askPhone = general
    env.controller.makeDraft = attached
    let finish!: () => void
    const result = new Promise<{ text: string }>((resolve) => {
      finish = () => resolve({ text: '音声の質問' })
    })
    const voice = vi.fn(() => ({ finish, cancel: vi.fn(), result }))
    env.controller.dictatePhone = voice
    await click($('[data-testid=chat-open]'))
    if (scope === 'attached') {
      await click($('[data-testid=chat-attach]'))
      await vi.waitFor(() => expect(top().querySelector('[data-chat-session=A]')).toBeTruthy())
      await click($('[data-chat-session=A]'))
    }
    await vi.waitFor(() => expect(top().querySelector('[data-testid=begin-voice]')).toBeTruthy())
    const editor = () => $('[data-testid=chat-input]')
    const send = () => $('[data-testid=chat-send]')
    expect(top().textContent).toContain('スマホのマイク')
    await input(editor(), '手入力の下書き')
    await click($('[data-testid=begin-voice]'))
    expect(voice).toHaveBeenCalledOnce()
    expect(send().hasAttribute('disabled')).toBe(true)
    await click(send())
    finish()
    await settle()
    expect((editor() as HTMLTextAreaElement).value).toBe('手入力の下書き')
    expect(top().textContent).toContain('音声の質問')
    expect($('[data-testid=voice-question]').style.overflowWrap).toBe('anywhere')
    await click($('[data-testid=use-voice]'))
    expect((editor() as HTMLTextAreaElement).value).toBe('音声の質問')
    expect(general).not.toHaveBeenCalled()
    expect(attached).not.toHaveBeenCalled()
    expect(await db.chats.count()).toBe(0)
    await click(send())
    if (scope === 'general') expect(general.mock.calls[0]?.[0].question).toBe('音声の質問')
    else expect(attached.mock.calls[0]?.[0].chat.question).toBe('音声の質問')
  },
)

it.each(['new', 'tab', 'hide'])('§71 ignores a late voice preview after %s', async (why) => {
  const { env } = await enter('ask')
  const cancel = vi.fn()
  let finish!: () => void
  const result = new Promise<{ text: string }>((resolve) => {
    finish = () => resolve({ text: '古い認識結果' })
  })
  env.controller.dictatePhone = () => ({ finish, cancel, result })
  env.controller.askPhone = vi.fn()
  await click($('[data-testid=chat-open]'))
  await click($('[data-testid=begin-voice]'))
  if (why === 'new') await click($('[data-testid=chat-new]'))
  else if (why === 'tab') env.nav.selectTab('home')
  else window.dispatchEvent(new Event('pagehide'))
  await settle()
  expect(cancel).toHaveBeenCalledOnce()
  finish()
  env.nav.selectTab('ask')
  await settle()
  expect(top().textContent).not.toContain('古い認識結果')
  expect(top().querySelector('[data-testid=use-voice]')).toBeNull()
  expect(env.controller.askPhone).not.toHaveBeenCalled()
})

describe('§72 phone voice mode', () => {
  async function chat() {
    const h = await enter('ask')
    const ask = vi.fn<NonNullable<typeof h.env.controller.askPhone>>()
    const speak = vi.fn<NonNullable<typeof h.env.controller.speakPhone>>().mockResolvedValue('')
    h.env.controller.askPhone = ask
    h.env.controller.speakPhone = speak
    await click($('[data-testid=chat-open]'))
    async function send() {
      await input($('[data-testid=chat-input]'), '質問です')
      await click($('[data-testid=chat-send]'))
    }
    return { ...h, ask, speak, send }
  }
  const enable = () => click($('[data-testid=voice-enable]'))
  const response = { turn: { question: '質問です', answer: { text: '新しい回答', code: 'const example = 1' } } }
  it('reads only new requested answers, never code or previous turns', async () => {
    const { ask, speak, send, store } = await chat()
    ask.mockResolvedValue(response)
    await send()
    expect(speak).not.toHaveBeenCalled()
    await enable()
    expect(speak.mock.calls.map(([text]) => text)).toEqual([null])
    await send()
    expect(speak.mock.calls.map(([text]) => text)).toEqual([null, response.turn.answer.text])
    expect(speak.mock.calls[1]?.[1]).toBe(store.get().settings)
    expect(top().textContent).toContain('新しい回答')
    expect(top().textContent).toContain('コードをコピー')
    expect(ask).toHaveBeenCalledTimes(2)
  })
  it.each(['tab', 'pagehide', 'new', 'session', 'off', 'settings'])(
    'never reads a delayed reply after %s',
    async (why) => {
      const { ask, speak, send, env, controller, store } = await chat()
      let finish = () => {}
      ask.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve(response)
          }),
      )
      await enable()
      await send()
      expect(ask).toHaveBeenCalledOnce()
      if (why === 'tab') env.nav.selectTab('home')
      if (why === 'pagehide') window.dispatchEvent(new Event('pagehide'))
      if (why === 'new') await click($('[data-testid=chat-new]'))
      if (why === 'session') await controller.startSession({ modeId: 'conversation', mic: 'phone' })
      if (why === 'settings') await store.update((s) => ({ ...s, mic: s.mic === 'phone' ? 'glasses' : 'phone' }))
      if (why === 'off') await click($('[data-testid=voice-disable]'))
      await settle()
      env.nav.selectTab('ask')
      finish()
      await settle()
      expect(speak.mock.calls.map(([text]) => text)).toEqual([null])
    },
  )
  it('stops playback on tab departure without losing the displayed reply', async () => {
    const { ask, speak, send, env } = await chat()
    ask.mockResolvedValue(response)
    await enable()
    speak.mockImplementationOnce(
      (_text, _settings, signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve('中断'), { once: true })
        }),
    )
    await send()
    expect(top().textContent).toContain('新しい回答')
    const signal = speak.mock.calls[1]?.[2]
    expect(signal?.aborted).toBe(false)
    env.nav.selectTab('home')
    await settle()
    expect(signal?.aborted).toBe(true)
    env.nav.selectTab('ask')
    await settle()
    expect(top().textContent).toContain('新しい回答')
    expect(speak).toHaveBeenCalledTimes(2)
  })

  it('permits voice after device check completion but not while stopping', async () => {
    const { controller, speak } = await chat()
    controller.setState({ selfCheck: { phrase: '確認', stages: [], done: true }, selfCheckStopping: true })
    await settle()
    expect(top().querySelector('[data-testid=voice-enable]')).toBeNull()
    controller.setState({ selfCheckStopping: false })
    await settle()
    await enable()
    expect(speak).toHaveBeenCalledOnce()
  })
  it('offers mic retry when a manual stop leaves capture unconfirmed', async () => {
    const { controller } = await chat()
    await enable()
    await click($('[data-testid=voice-disable]'))
    controller.setState({ micCloseError: true, micCloseSource: 'phone' })
    await settle()
    expect(top().textContent).toContain('スマホのマイクがオンのまま')
    expect($('[data-testid=mic-close-retry]')).toBeTruthy()
  })
  it.each(['ionNavWillChange', 'ionTabsWillChange'])('aborts before first %s completes', async (event) => {
    const { speak } = await chat()
    await enable()
    const el = $('[data-testid=voice-disable]')
    el.closest(event === 'ionNavWillChange' ? 'ion-nav' : 'ion-tabs')!.dispatchEvent(new Event(event))
    expect(speak.mock.calls[0]?.[2].aborted).toBe(true)
  })
  it('keeps an unaccepted dictation preview during greeting', async () => {
    const { env, speak } = await chat()
    env.controller.dictatePhone = () => ({
      finish: vi.fn(),
      cancel: vi.fn(),
      result: Promise.resolve({ text: '下書きの候補' }),
    })
    await click($('[data-testid=begin-voice]'))
    expect(top().textContent).toContain('下書きの候補')
    let finish = () => {}
    speak.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve('')
        }),
    )
    await enable()
    finish()
    await settle()
    expect(top().textContent).toContain('下書きの候補')
  })
})

describe('§73 photo attachment', () => {
  async function openPhoto() {
    const h = await enter('ask')
    const ask = vi
      .fn<NonNullable<typeof h.env.controller.askPhone>>()
      .mockResolvedValue({ turn: { question: '質問', answer: { text: '回答' } } })
    h.env.controller.askPhone = ask
    await click($('[data-testid=chat-open]'))
    await input($('[data-testid=chat-input]'), '質問')
    return { ...h, ask }
  }
  function pick(picker: HTMLElement, file: File) {
    Object.defineProperty(picker, 'files', { configurable: true, value: [file] })
    picker.dispatchEvent(new Event('change', { bubbles: true }))
  }
  function fakeImage() {
    const bytes = new Uint8Array(32)
    bytes.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 120, 0, 0, 0, 150])
    const file = new File([bytes], '非公開の名前.png', { type: 'image/png' })
    const close = vi.fn()
    const bitmap = { width: 120, height: 150, close }
    const decode = vi.fn(async () => bitmap)
    vi.stubGlobal('createImageBitmap', decode)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(),
      fillRect: vi.fn(),
    } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb) =>
      cb(new Blob([new Uint8Array([255, 216, 255, 217])], { type: 'image/jpeg' })),
    )
    return { file, decode, bitmap, close }
  }
  const preview = () => top().querySelector('[data-testid=photo-preview]')
  const picker = () => $('[data-testid=photo-input]')
  const send = () => $('[data-testid=chat-send]')
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })
  it('§172 wraps a long receiver hostname on narrow screens', async () => {
    const host = 'a'.repeat(63) + '.photo.invalid'
    vi.spyOn(providers, 'shortcutOrigin').mockReturnValue('https://' + host)
    await openPhoto()
    await click($('[data-testid=shortcut-open]'))
    const label = Array.from(top().querySelectorAll('span')).find((el) => el.textContent === host)
    expect(label?.style.overflowWrap).toBe('anywhere')
  })
  it('§172 keeps the receipt out of chat and requires explicit submission after preview', async () => {
    vi.spyOn(providers, 'shortcutOrigin').mockReturnValue('https://photo.invalid')
    const request = vi
      .spyOn(shortcuts, 'receiveShortcut')
      .mockResolvedValue({ photo: 'data:image/jpeg;base64,/9j/2Q==', warning: '削除を確認できません。' })
    const { ask } = await openPhoto()
    await click($('[data-testid=shortcut-open]'))
    expect(send().hasAttribute('disabled')).toBe(true)
    await input($('[data-testid=shortcut-code]'), 'g2pw_' + 'a'.repeat(42) + 'A')
    await click($('[data-testid=shortcut-get]'))
    expect(request).not.toHaveBeenCalled()
    const code = 'g2pr_' + 'a'.repeat(42) + 'A'
    await input($('[data-testid=shortcut-code]'), code)
    await click($('[data-testid=shortcut-get]'))
    expect(request).toHaveBeenCalledOnce()
    expect(ask).not.toHaveBeenCalled()
    preview()!.dispatchEvent(new Event('load'))
    await settle()
    expect(top().textContent).toContain('削除を確認できません')
    expect(top().textContent).not.toContain(code)
    await click(send())
    expect(ask).toHaveBeenCalledOnce()
    expect(JSON.stringify(ask.mock.calls)).not.toContain(code)
  })
  it.each(['close', 'leave', 'hide', 'tab'])('§172 ignores a late result after %s', async (why) => {
    vi.spyOn(providers, 'shortcutOrigin').mockReturnValue('https://photo.invalid')
    let resolve = () => {}
    const request = vi.spyOn(shortcuts, 'receiveShortcut').mockImplementation(
      () =>
        new Promise((done) => {
          resolve = () => done({ photo: 'data:image/jpeg;base64,/9j/2Q==' })
        }),
    )
    const { ask } = await openPhoto()
    await click($('[data-testid=shortcut-open]'))
    await input($('[data-testid=shortcut-code]'), 'g2pr_' + 'a'.repeat(42) + 'A')
    await click($('[data-testid=shortcut-get]'))
    if (why === 'close') await click($('[data-testid=shortcut-close]'))
    if (why === 'leave') top().dispatchEvent(new Event('ionViewWillLeave'))
    if (why === 'hide') window.dispatchEvent(new Event('pagehide'))
    if (why === 'tab') top().closest('ion-tabs')!.dispatchEvent(new Event('ionTabsWillChange'))
    await settle()
    expect(request.mock.calls[0]?.[3].aborted).toBe(true)
    resolve()
    await settle()
    expect(preview()).toBeNull()
    expect(ask).not.toHaveBeenCalled()
  })
  it('§172 clears expired receipts and never attaches or submits them', async () => {
    vi.spyOn(providers, 'shortcutOrigin').mockReturnValue('https://photo.invalid')
    const request = vi.fn().mockResolvedValue(new Response('private', { status: 404 }))
    const { ask } = await openPhoto()
    vi.stubGlobal('fetch', request)
    await click($('[data-testid=shortcut-open]'))
    const field = $('[data-testid=shortcut-code]')
    await input(field, 'g2pr_' + 'a'.repeat(42) + 'A')
    await click($('[data-testid=shortcut-get]'))
    await vi.waitFor(() => expect(top().textContent).toContain('写真が見つかりません'))
    expect((field as HTMLIonInputElement).value).toBe('')
    expect(preview()).toBeNull()
    expect(send().hasAttribute('disabled')).toBe(true)
    expect(request).toHaveBeenCalledOnce()
    expect(ask).not.toHaveBeenCalled()
  })
  async function connectedScreen(mail = false) {
    vi.spyOn(providers, 'BROWSER_EMAIL', 'get').mockReturnValue(mail)
    vi.stubGlobal('origin', 'https://app.invalid')
    vi.spyOn(providers, 'browserSocketUrl').mockReturnValue('wss://relay.invalid/browser')
    vi.stubGlobal('WebSocket', vi.fn(class {}))
    const lifetime = new AbortController()
    const close = vi.fn(() => lifetime.abort())
    const approve = vi.fn()
    const channel = vi
      .spyOn(channels, 'browserChannel')
      .mockReturnValue({ close, approve, send: vi.fn(), invite: vi.fn(), audio: vi.fn(), signal: lifetime.signal })
    const h = await openPhoto()
    const { bitmap, file, decode } = fakeImage()
    bitmap.width = bitmap.height = 2
    await click($('[data-testid=browser-open]'))
    expect(send().hasAttribute('disabled')).toBe(true)
    pick(picker(), file)
    await click(send())
    expect(decode).not.toHaveBeenCalled()
    expect(h.ask).not.toHaveBeenCalled()
    if (mail) await click($('[data-testid=browser-mail]'))
    else {
      expect(top().querySelector('[data-testid=browser-mail]')).toBeNull()
      const field = $('[data-testid=browser-code]')
      await input(field, 'AB01IO')
      await click($('[data-testid=browser-join]'))
      expect(channel).not.toHaveBeenCalled()
      await input(field, 'ABCDEF')
      await click($('[data-testid=browser-join]'))
    }
    expect(channel).toHaveBeenCalledOnce()
    const [, origin, role, valid, notify] = channel.mock.calls[0]!
    expect(origin).toBe('https://relay.invalid')
    if (role.kind !== 'phone' || role.media) throw Error()
    expect(role.code).toBe(mail ? null : 'ABCDEF')
    if (mail) {
      notify({ kind: 'mailPair' })
      await settle()
      expect(top().textContent).toContain('確認メールを送る')
      notify({ kind: 'mailSent' })
      await settle()
      expect(top().textContent).toContain('5分以内')
      expect(approve).not.toHaveBeenCalled()
      notify({ kind: 'exchanging' })
    }
    const compare = 'abcd'.repeat(8)
    notify({ kind: 'verify', compare })
    await settle()
    expect(top().textContent).toContain(Array(8).fill('abcd').join(' '))
    await click($('[data-testid=browser-match]'))
    expect(approve).toHaveBeenCalledWith(compare)
    notify({ kind: 'ready', received: 0 })
    notify({ kind: 'busy' })
    return { ...h, valid, notify, close, role, lifetime, decode, bitmap }
  }
  it('§159 joins a pending invitation without code entry and still compares', async () => {
    const { ask } = await connectedScreen(true)
    expect(ask).not.toHaveBeenCalled()
    await click($('[data-testid=browser-cancel]'))
  })
  it.each(['disconnect', 'cancel'])('§158 drops a late bitmap after %s during decode', async (why) => {
    const { ask, notify, role, lifetime, decode, bitmap } = await connectedScreen()
    let release = () => {}
    decode.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(bitmap)
        }),
    )
    const result = role.accept(jpeg(), lifetime.signal).catch(() => false)
    await vi.waitFor(() => expect(decode).toHaveBeenCalledOnce())
    if (why === 'disconnect') {
      lifetime.abort()
      notify({ kind: 'ended', uncertain: false })
    } else await click($('[data-testid=browser-cancel]'))
    release()
    expect(await result).toBe(false)
    await settle()
    expect(bitmap.close).toHaveBeenCalledOnce()
    expect(top().querySelector('[data-testid=browser-preview]')).toBeNull()
    expect(preview()).toBeNull()
    expect(ask).not.toHaveBeenCalled()
    if (why === 'disconnect') expect(top().textContent).toContain('画像は添付していません')
  })
  async function receiveScreen() {
    const h = await connectedScreen()
    const { role, lifetime, valid, notify, close } = h
    const receipt = role.accept(jpeg(), lifetime.signal)
    await vi.waitFor(() => expect(top().querySelector('[data-testid=browser-preview]')).toBeTruthy())
    const incoming = $('[data-testid=browser-preview]')
    const accept = $('[data-testid=browser-accept]')
    expect(accept.hasAttribute('disabled')).toBe(true)
    expect(preview()).toBeNull()
    expect(h.ask).not.toHaveBeenCalled()
    incoming.dispatchEvent(new Event('load'))
    await settle()
    return { ...h, valid, notify, receipt, incoming, accept, close }
  }
  it('§158 accepts a redrawn screenshot once and still requires explicit Ask', async () => {
    const { ask, receipt, incoming, accept, notify, close } = await receiveScreen()
    const redrawn = incoming.getAttribute('src')
    expect(redrawn).toBe('data:image/jpeg;base64,/9j/2Q==')
    await click(accept)
    expect(await receipt).toBe(true)
    notify({ kind: 'ready', received: 1 })
    await settle()
    expect(close).toHaveBeenCalledOnce()
    expect(preview()?.getAttribute('src')).toBe(redrawn)
    expect(ask).not.toHaveBeenCalled()
    preview()?.dispatchEvent(new Event('load'))
    await settle()
    await click(send())
    expect(ask).toHaveBeenCalledOnce()
    expect(ask.mock.calls[0]?.[0].photo).toBe(redrawn)
    expect(ask.mock.calls[0]?.[0].lensSession).toBeUndefined()
  })
  it.each([
    'cancel',
    'settings',
    'help',
    'new',
    'pagehide',
    'tab',
    'leave',
    'ionNavWillChange',
    'ionTabsWillChange',
    'file-error',
  ])('§158 closes and ignores late approval after %s', async (why) => {
    const { ask, env, store, receipt, accept, incoming, notify, valid, close } = await receiveScreen()
    if (why === 'cancel') await click($('[data-testid=browser-cancel]'))
    if (why === 'settings') await store.update((s) => ({ ...s, privateMode: true }))
    if (why === 'help') await input($('[data-testid=chat-input]'), '使い方 字幕')
    if (why === 'new') await click($('[data-testid=chat-new]'))
    if (why === 'pagehide') window.dispatchEvent(new Event('pagehide'))
    if (why === 'tab') env.nav.selectTab('home')
    if (why === 'ionTabsWillChange')
      top()
        .closest('ion-tabs')!
        .dispatchEvent(new CustomEvent(why, { detail: { tab: 'home' } }))
    if (why === 'ionNavWillChange') top().closest('ion-nav')!.dispatchEvent(new CustomEvent(why))
    if (why === 'leave') top().dispatchEvent(new Event('ionViewWillLeave'))
    if (why === 'file-error') incoming.dispatchEvent(new Event('error'))
    await settle()
    expect(close).toHaveBeenCalled()
    expect(await receipt).toBe(false)
    if (why !== 'file-error') expect(valid()).toBe(false)
    await click(accept)
    notify({ kind: 'ready', received: 1 })
    env.nav.selectTab('ask')
    await settle()
    expect(preview()).toBeNull()
    expect(ask).not.toHaveBeenCalled()
  })
  it('§158 keeps a cancelled photo replacement blocked until explicit removal', async () => {
    vi.spyOn(providers, 'browserSocketUrl').mockReturnValue(undefined)
    const { ask } = await openPhoto()
    const { file } = fakeImage()
    pick(picker(), file)
    await vi.waitFor(() => expect(preview()).toBeTruthy())
    preview()?.dispatchEvent(new Event('load'))
    await settle()
    await click($('[data-testid=photo-pick]'))
    picker().dispatchEvent(new Event('cancel'))
    await settle()
    expect(send().hasAttribute('disabled')).toBe(true)
    await click(send())
    expect(ask).not.toHaveBeenCalled()
    await click($('[data-testid=photo-remove]'))
    expect(send().hasAttribute('disabled')).toBe(false)
  })
  it('§158 reserves an empty attachment immediately when the native file chooser opens', async () => {
    vi.spyOn(providers, 'browserSocketUrl').mockReturnValue('wss://relay.invalid/browser')
    const { ask } = await openPhoto()
    const open = $('[data-testid=browser-open]')
    const native = picker()
    $('[data-testid=photo-pick]').click()
    open.click()
    await settle()
    expect(top().querySelector('[data-testid=browser-code]')).toBeNull()
    native.dispatchEvent(new Event('cancel'))
    await settle()
    await click($('[data-testid=browser-open]'))
    expect(top().querySelector('[data-testid=browser-code]')).toBeTruthy()
    expect(ask).not.toHaveBeenCalled()
  })
  it('§158 never starts the browser channel on an unconfigured build', async () => {
    vi.spyOn(providers, 'browserSocketUrl').mockReturnValue(undefined)
    await openPhoto()
    expect(top().querySelector('[data-testid=browser-open]')).toBeNull()
  })
  it('§158 forgets the approved image if the receipt fails', async () => {
    const { ask, accept, receipt, notify, valid, lifetime } = await receiveScreen()
    await click(accept)
    expect(await receipt).toBe(true)
    lifetime.abort()
    notify({ kind: 'ended', uncertain: false })
    await settle()
    expect(valid()).toBe(false)
    expect(top().querySelector('[data-testid=browser-preview]')).toBeNull()
    notify({ kind: 'ready', received: 1 })
    await settle()
    expect(preview()).toBeNull()
    expect(ask).not.toHaveBeenCalled()
  })
  it('§158 does not attach after cancellation between acceptance and receipt', async () => {
    const { ask, receipt, accept, notify, close } = await receiveScreen()
    await click(accept)
    expect(await receipt).toBe(true)
    await click($('[data-testid=browser-cancel]'))
    expect(close).toHaveBeenCalled()
    notify({ kind: 'ready', received: 1 })
    await settle()
    expect(preview()).toBeNull()
    expect(ask).not.toHaveBeenCalled()
  })
  it('§91 never carries a photo through a local guide request into a later AI question', async () => {
    const { ask } = await openPhoto()
    const { file } = fakeImage()
    pick(picker(), file)
    await vi.waitFor(() => expect(preview()).toBeTruthy())
    preview()?.dispatchEvent(new Event('load'))
    await settle()
    await input($('[data-testid=chat-input]'), '使い方 字幕の幅')
    expect(top().textContent).not.toContain('この写真への説明')
    await click(send())
    expect(ask).not.toHaveBeenCalled()
    expect(top().textContent).toContain('設定 → グラス表示 → 字幕の幅')
    await input($('[data-testid=chat-input]'), '次の質問')
    expect(preview()).toBeNull()
    await click(send())
    expect(ask).toHaveBeenCalledTimes(1)
    expect(ask.mock.calls[0]?.[0].photo).toBeUndefined()
  })
  it('previews the outgoing JPEG and sends it only for the confirmed question', async () => {
    const { ask } = await openPhoto()
    const { file } = fakeImage()
    pick(picker(), file)
    await vi.waitFor(() => expect(preview()).toBeTruthy())
    expect(ask).not.toHaveBeenCalled()
    expect(send().hasAttribute('disabled')).toBe(true)
    preview()?.dispatchEvent(new Event('load'))
    await settle()
    const photo = preview()?.getAttribute('src')
    expect(photo).toMatch(/^data:image\/jpeg;base64,/)
    expect(top().textContent).not.toContain(file.name)
    await click(send())
    expect(ask.mock.calls[0]?.[0].photo).toBe(photo)
    expect(preview()).toBeNull()
    await input($('[data-testid=chat-input]'), '次の質問')
    await click(send())
    expect(ask).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(ask.mock.calls[1])).not.toContain(photo)
  })
  it.each(['new', 'tab', 'pagehide', 'remove', 'settings'])('discards an in-flight decode after %s', async (why) => {
    const { ask, env, store } = await openPhoto()
    const { file, decode, bitmap, close } = fakeImage()
    let finish = () => {}
    decode.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(bitmap)
        }),
    )
    pick(picker(), file)
    await vi.waitFor(() => expect(decode).toHaveBeenCalledOnce())
    expect(send().hasAttribute('disabled')).toBe(true)
    await click(send())
    if (why === 'new') await click($('[data-testid=chat-new]'))
    if (why === 'tab') env.nav.selectTab('home')
    if (why === 'pagehide') window.dispatchEvent(new Event('pagehide'))
    if (why === 'remove') await click($('[data-testid=photo-remove]'))
    if (why === 'settings') await store.update((s) => ({ ...s, mic: s.mic === 'glasses' ? 'phone' : 'glasses' }))
    await settle()
    finish()
    env.nav.selectTab('ask')
    await settle()
    expect(close).toHaveBeenCalledOnce()
    expect(preview()).toBeNull()
    expect(ask).not.toHaveBeenCalled()
  })
  it('accepts a replacement after the native picker hides the page and blocks a failed preview', async () => {
    const { ask } = await openPhoto()
    const { file, decode } = fakeImage()
    pick(picker(), file)
    await vi.waitFor(() => expect(preview()).toBeTruthy())
    const original = picker()
    await click($('[data-testid=photo-pick]'))
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    document.dispatchEvent(new Event('visibilitychange'))
    await settle()
    expect(preview()).toBeNull()
    expect(send().hasAttribute('disabled')).toBe(true)
    pick(original, file)
    hidden.mockReturnValue(false)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.waitFor(() => expect(preview()).toBeTruthy())
    expect(decode).toHaveBeenCalledTimes(2)
    preview()?.dispatchEvent(new Event('error'))
    await settle()
    expect(top().textContent).toContain('写真を表示できません')
    await click(send())
    expect(ask).not.toHaveBeenCalled()
  })
  it('explains how to reattach after a failed photo question without retrying', async () => {
    const { ask } = await openPhoto()
    ask.mockResolvedValueOnce({ message: '回答を取得できません。' })
    pick(picker(), fakeImage().file)
    await vi.waitFor(() => expect(preview()).toBeTruthy())
    preview()?.dispatchEvent(new Event('load'))
    await settle()
    await click(send())
    expect(ask).toHaveBeenCalledOnce()
    expect(preview()).toBeNull()
    expect(top().textContent).toContain('回答を取得できません。写真を外しました')
    expect(top().textContent).toContain('もう一度添付')
  })
  it('drops previews on repeated host exits while the phone page remains mounted', async () => {
    const { env } = await openPhoto()
    let host = new AbortController()
    Object.defineProperty(env.controller, 'historySignal', { get: () => host.signal })
    await click($('[data-testid=chat-new]'))
    const { file } = fakeImage()
    for (let i = 0; i < 2; i++) {
      pick(picker(), file)
      await vi.waitFor(() => expect(preview()).toBeTruthy())
      host.abort()
      host = new AbortController()
      await settle()
      expect(preview()).toBeNull()
    }
  })
  it.each(['send', 'replace', 'pause', 'hide', 'default'])(
    '§74 binds the lens choice to one photo and live session: %s',
    async (why) => {
      const { controller, ask } = await openPhoto()
      await controller.startSession({ modeId: 'conversation', mic: 'phone' })
      await settle()
      const { file } = fakeImage()
      async function attach() {
        pick(picker(), file)
        await vi.waitFor(() => expect(preview()).toBeTruthy())
        preview()?.dispatchEvent(new Event('load'))
        await settle()
      }
      await attach()
      const toggle = $('[data-testid=photo-lens]')
      expect(toggle.hasAttribute('checked')).toBe(false)
      if (why !== 'default') await ion(toggle, 'ionChange', { checked: true })
      if (why === 'replace') {
        await click($('[data-testid=photo-pick]'))
        await attach()
      }
      if (why === 'pause' || why === 'hide') {
        controller.patchLive(why === 'pause' ? { phase: 'paused' } : { lensOff: true })
        await settle()
        expect(top().querySelector('[data-testid=photo-lens]')).toBeNull()
        controller.patchLive({ phase: 'live', lensOff: false })
        await settle()
      }
      await click(send())
      expect(ask).toHaveBeenCalledOnce()
      const request = ask.mock.calls[0]![0]
      expect(request.photo).toBeTruthy()
      expect(Reflect.get(request, 'lensSession')).toBe(why === 'send' ? controller.getState().live!.id : undefined)
    },
  )
  it('ignores the old picker after New even if the user reopens chat', async () => {
    const { ask } = await openPhoto()
    const { file, decode } = fakeImage()
    const stale = picker()
    await click($('[data-testid=chat-new]'))
    pick(stale, file)
    await settle()
    expect(decode).not.toHaveBeenCalled()
    expect(preview()).toBeNull()
    expect(ask).not.toHaveBeenCalled()
  })
  it('blocks sending text until an invalid photo is explicitly removed', async () => {
    const { ask } = await openPhoto()
    const { decode } = fakeImage()
    pick(picker(), new File(['not-a-photo'], 'test.jpg', { type: 'image/jpeg' }))
    await settle()
    expect(top().textContent).toContain('読み込めません')
    expect(decode).not.toHaveBeenCalled()
    expect(send().hasAttribute('disabled')).toBe(true)
    await click(send())
    expect(ask).not.toHaveBeenCalled()
    await click($('[data-testid=photo-remove]'))
    await click(send())
    expect(ask).toHaveBeenCalledOnce()
    expect(ask.mock.calls[0]?.[0].photo).toBeUndefined()
  })
})

it('§88 confirms corrections independently of sending and permits cancelling', async () => {
  const { env, db } = await enter('ask')
  const ask = vi.fn()
  env.controller.askPhone = ask
  await click($('[data-testid=chat-open]'))
  await input($('[data-testid=chat-input]'), 'サラの妹はエイミー')
  const preview = async () => {
    await click($('[data-testid=fact-review]'))
    await vi.waitFor(() => expect(top().textContent).toContain('保存する内容'))
  }
  await preview()
  await click($('[data-testid=fact-cancel]'))
  expect(await db.notes.count()).toBe(0)
  await preview()
  await click($('[data-testid=fact-save]'))
  await vi.waitFor(() => expect(top().textContent).toContain('記憶を更新しました'))
  expect(await db.notes.toArray()).toMatchObject([{ title: 'サラの妹', body: 'サラの妹はエイミー' }])
  expect(ask).not.toHaveBeenCalled()
})

it('§88 removes confirmation on pagehide without saving', async () => {
  const { db } = await enter('ask')
  await click($('[data-testid=chat-open]'))
  await input($('[data-testid=chat-input]'), 'サラの妹はエイミー')
  await click($('[data-testid=fact-review]'))
  await vi.waitFor(() => expect(top().textContent).toContain('保存する内容'))
  window.dispatchEvent(new Event('pagehide'))
  await vi.waitFor(() => expect(top().textContent).not.toContain('保存する内容'))
  expect(await db.notes.count()).toBe(0)
})
it.each([
  ['ツカイカタ 字幕の幅', '設定 → グラス表示 → 字幕の幅'],
  ['ﾂｶｲｶﾀ 字幕の幅', '設定 → グラス表示 → 字幕の幅'],
  ['使い方、字幕の幅。', '設定 → グラス表示 → 字幕の幅'],
  ['使い方 未登録の架空機能', '見つかりません'],
])('§91 answers %s locally and excludes it from the next AI call', async (question, expected) => {
  const { env } = await enter('ask')
  const ask = vi.fn<NonNullable<typeof env.controller.askPhone>>()
  env.controller.askPhone = ask
  await click($('[data-testid=chat-open]'))
  await input($('[data-testid=chat-input]'), question)
  expect($('[data-testid=chat-send]').textContent).toContain('使い方')
  await click($('[data-testid=chat-send]'))
  expect(ask).not.toHaveBeenCalled()
  expect(top().textContent).toContain(expected)
  ask.mockResolvedValueOnce({ turn: { question: '例', answer: { text: '説明' } } })
  await input($('[data-testid=chat-input]'), '例')
  await click($('[data-testid=chat-send]'))
  expect(ask).toHaveBeenCalledTimes(1)
  expect(ask.mock.calls[0]?.[0]).toMatchObject({ question: '例', previous: [] })
})

it('§91 browses controls without AI and shows conditional steps and misses', async () => {
  const { env } = await enter('ask')
  await click($('[data-testid=guide-open]'))
  const guide = () => $('[data-testid=guide-results]').textContent
  expect(guide()).toContain('設定 → グラス表示 → 字幕の幅')
  await input($('[data-testid=guide-input]'), '話す言語')
  expect(guide()).toContain('Sonioxの言語で「自動（多言語）」を選択')
  expect(guide()).not.toContain('字幕の幅')
  await input($('[data-testid=guide-input]'), '未登録の架空機能')
  expect(guide()).toContain('見つかりません')
  expect(env.nav.current()).toBe('ask')
})
