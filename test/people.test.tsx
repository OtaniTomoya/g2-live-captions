// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { deleteSession, saveTranscript } from '../src/db'
import { changePerson, duplicateNames, personDetails, readDirectory, readMemory, toggleMark } from '../src/people'
import { templates } from '../src/recap'
import { session } from './helpers/lifecycle'
import { $, click, harness, input, ion, settle, top } from './helpers/ui'

async function fixture() {
  const h = await harness()
  const db = h.db
  const id = crypto.randomUUID()
  const other = crypto.randomUUID()
  const person = { id, name: '同名' }
  await db.sessions.bulkAdd(
    ['a', 'b'].map((key, i) => ({
      ...session(key),
      title: '会議' + key,
      startedAt: i * 100,
      endedAt: 500,
      modeName: 'モード' + key,
      participants: i ? [person] : [person, { id: other, name: '同名' }],
    })),
  )
  const first = await db.segments.add({
    sessionId: 'a',
    at: 50,
    participantId: id,
    text: '火曜',
    editedText: '木曜',
    speaker: 'other',
  })
  const second = await db.segments.add({ sessionId: 'a', at: 90, participantId: other, text: '別人', speaker: 'other' })
  await db.segments.add({ sessionId: 'b', at: 150, participantId: id, text: '次回', speaker: 'unknown' })
  await db.segments.add({ sessionId: 'b', at: 180, text: '話者なし', speaker: 'unknown' })
  const [b, a, c] = await readDirectory(db)
  if (!first || !second) throw new Error()
  return { h, db, id, first, second, other, a: a!, b: b!, c: c! }
}
it('keeps namesakes and local IDs separate, links explicitly and rejects stale changes', async () => {
  const { db, a, b, c } = await fixture()
  expect(a).toHaveLength(1)
  expect(await changePerson(db, a, c[0]!, true, () => true)).toBe(false)
  expect(await changePerson(db, a, b[0]!, true, () => true)).toBe(true)
  expect(await changePerson(db, c, b[0]!, true, () => true)).toBe(false)
  const v = await personDetails(db, a[0]!)
  expect(v?.last).toBe(150)
  expect(v?.sources.map((s) => s.speech.map((t) => t.text))).toEqual([['次回'], ['木曜']])
  expect(v?.candidates).toEqual([])
  expect(await changePerson(db, v!.group, v!.group[0]!, false, () => true)).toBe(true)
  expect(await readDirectory(db)).toHaveLength(3)
  expect((await db.sessions.get('a'))?.peopleLinks).toEqual({})
})
it('drops a removed participant and links while keeping other speakers', async () => {
  const { db, a, b, other } = await fixture()
  await changePerson(db, a, b[0]!, true, () => true)
  expect(await saveTranscript(db, 'a', 0, [{ id: other, name: '別名' }], [], () => true)).toBe('saved')
  expect((await db.sessions.get('a'))?.peopleLinks).toEqual({})
  expect(await personDetails(db, a[0]!)).toBeNull()
  expect((await personDetails(db, b[0]!))?.sources).toHaveLength(1)
})
it('requires current single-speaker citations and follows promoted task state', async () => {
  const { db, first, second, a } = await fixture()
  const mine = { id: first, start: 0, quote: '木曜' }
  await db.recaps.add({
    sessionId: 'a',
    revision: 0,
    at: 5,
    generation: 'g',
    template: templates[0]!,
    style: '標準',
    count: 2,
    points: [
      { kind: 'key', text: '予定', sources: [mine] },
      { kind: 'key', text: '他者も含む', sources: [mine, { id: second, start: 0, quote: '別人' }] },
      { kind: 'key', text: '古い', sources: [{ ...mine, quote: '火曜' }] },
    ],
  })
  const minuteId = await db.minutes.add({ kind: 'todo', sessionId: 'a', text: '原案', answer: '', at: 90 })
  if (!minuteId) throw new Error()
  const read = async () => (await personDetails(db, a[0]!))!.sources[0]!
  expect((await read()).facts.map((p) => p.text)).toEqual(['予定'])
  expect((await read()).open).toEqual(['原案'])
  await db.tasks.add({
    id: 'task',
    sessionId: 'a',
    minuteId,
    title: '訂正版',
    due: null,
    status: 'open',
    createdAt: 90,
    category: '仕事',
    urgent: false,
    revision: 0,
  })
  expect((await read()).open).toEqual(['訂正版'])
  await db.tasks.update('task', { status: 'done' })
  await db.sessions.update('a', { transcriptRevision: 1 })
  expect(await read()).toMatchObject({ open: [], facts: [] })
})
it('rolls back partial links when the screen expires and refuses stale names', async () => {
  const { db, a, b } = await fixture()
  let calls = 0
  await expect(changePerson(db, a, b[0]!, true, () => ++calls === 1)).rejects.toThrow()
  expect((await readDirectory(db)).every((g) => !g[0]?.group)).toBe(true)
  await db.sessions.update('b', { title: '別タイトル' })
  expect(await changePerson(db, a, b[0]!, true, () => true)).toBe(false)
})
it.each(['sessions', 'memory'] as const)(
  'opens a phone profile, shows only assigned speech, updates on deletion and opens its source (%s)',
  async (tab) => {
    const { h, db } = await fixture()
    h.env.nav.selectTab(tab)
    await settle()
    if (tab === 'sessions') await click($('[data-testid=people-open]'))
    await vi.waitFor(() => expect(top().querySelectorAll('[data-testid=person-row]')).toHaveLength(3))
    await click($('[data-testid=person-row]'))
    await vi.waitFor(() => expect(top().textContent).toContain('次回'))
    expect(top().textContent).not.toContain('話者なし')
    await click($('[data-testid=person-edit]'))
    await click($('[data-testid=person-row]'))
    await vi.waitFor(() => expect(top().textContent).toContain('木曜'))
    expect(top().textContent).not.toContain('別人')
    await deleteSession(db, 'a')
    await vi.waitFor(() => expect(top().textContent).not.toContain('木曜'))
    const page = top()
    await click($('[data-testid=person-source]'))
    expect(top()).not.toBe(page)
  },
)

it('does not link when the wearer switches tabs and returns during confirmation', async () => {
  const { h, db } = await fixture()
  h.env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=people-open]'))
  await vi.waitFor(() => expect(top().querySelectorAll('[data-testid=person-row]')).toHaveLength(3))
  await click($('[data-testid=person-row]'))
  await vi.waitFor(() => expect(top().textContent).toContain('次回'))
  await click($('[data-testid=person-edit]'))
  vi.spyOn(h.overlays, 'confirm').mockImplementationOnce(async () => {
    h.env.nav.selectTab('home')
    await settle()
    h.env.nav.selectTab('sessions')
    await settle()
    return true
  })
  await click($('[data-testid=person-row]'))
  await settle(30)
  expect(h.overlays.confirm).toHaveBeenCalled()
  expect(await readDirectory(db)).toHaveLength(3)
})
it('removes expired sources before opening the people list', async () => {
  const { h, db } = await fixture()
  const now = Date.now()
  await db.retention.put({
    id: 'local',
    days: 30,
    revision: crypto.randomUUID(),
    checked: now,
    pending: [{ id: 'a', end: 500, since: now - 8 * 86400000 }],
  })
  h.env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=people-open]'))
  await vi.waitFor(() => expect(top().querySelectorAll('[data-testid=person-row]')).toHaveLength(1))
  expect(await db.sessions.get('a')).toBeUndefined()
  expect(top().textContent).toContain('会議b')
})
it('rejects attribution edits during confirmation, distinguishes same-minute meetings and displays suggested titles', async () => {
  const { db, id, a, b } = await fixture()
  await db.sessions.update('b', { transcriptRevision: 1 })
  expect(await changePerson(db, a, b[0]!, true, () => true)).toBe(false)
  await db.sessions.update('a', {
    title: undefined,
    post: { id: 'x', revision: 0, phase: 'done', spent: 0, attempts: 1, title: '仮の会議名' },
  })
  const all = await readDirectory(db)
  expect(all[1]?.[0]?.title).toContain('AI案')
  expect(all[1]?.[0]?.sequence).not.toEqual(all[0]?.[0]?.sequence)
  expect(all[0]?.[0]?.id).toBe(id)
})
it('marks original open minutes after edits but preserves a replacement task title', async () => {
  const { db, a } = await fixture()
  await db.sessions.update('a', { transcriptRevision: 1 })
  await db.minutes.add({ sessionId: 'a', kind: 'todo', at: 90, text: '火曜に提出', answer: '' })
  expect((await personDetails(db, a[0]!))?.sources[0]?.open).toEqual(['（編集前）火曜に提出'])
})
it('does not rescan linked speech on a heartbeat from a live conversation', async () => {
  const { h, db } = await fixture()
  await db.sessions.add(session('live'))
  h.env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=people-open]'))
  await vi.waitFor(() => expect(top().querySelectorAll('[data-testid=person-row]')).toHaveLength(3))
  await click($('[data-testid=person-row]'))
  await vi.waitFor(() => expect(top().textContent).toContain('次回'))
  const reads = vi.spyOn(db.segments, 'where')
  await db.sessions.update('live', { aliveAt: 5000 })
  await settle(20)
  expect(reads).not.toHaveBeenCalled()
})
it('fails closed if retention cannot be checked on pageshow', async () => {
  const { h, db } = await fixture()
  h.env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=people-open]'))
  await vi.waitFor(() => expect(top().textContent).toContain('会議b'))
  vi.spyOn(db.retention, 'get').mockRejectedValue(new Error('failed'))
  window.dispatchEvent(new Event('pageshow'))
  await vi.waitFor(() => expect(top().textContent).toContain('記録を読み込めません'))
  expect(top().textContent).not.toContain('会議b')
})
it('loads recent statements first without losing older cited facts', async () => {
  const { db, a, first, id } = await fixture()
  await db.segments.bulkAdd(
    [56, 57, 58, 59].map((at) => ({
      sessionId: 'a',
      participantId: id,
      text: String(at),
      speaker: 'other' as const,
      at,
    })),
  )
  await db.recaps.add({
    sessionId: 'a',
    revision: 0,
    at: 5,
    generation: 'g',
    template: templates[0]!,
    style: '標準',
    count: 1,
    points: [{ kind: 'key', text: '予定', sources: [{ id: first, start: 0, quote: '木曜' }] }],
  })
  const v = await personDetails(db, a[0]!)
  expect(v?.sources[0]?.speech.map((s) => s.text)).toEqual(['59', '58', '57'])
  expect(v?.sources[0]?.more).toBe(true)
  expect(v?.sources[0]?.facts[0]?.text).toBe('予定')
  const expanded = await personDetails(db, a[0]!, new Map([['a', 23]]))
  expect(expanded?.sources[0]?.speech.at(-1)?.text).toBe('木曜')
  expect(expanded?.sources[0]?.more).toBe(false)
})
it('invalidates an open identity confirmation on retention failure', async () => {
  const { db, h } = await fixture()
  h.env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=people-open]'))
  await vi.waitFor(() => expect(top().querySelectorAll('[data-testid=person-row]')).toHaveLength(3))
  await click($('[data-testid=person-row]'))
  await vi.waitFor(() => expect(top().textContent).toContain('次回'))
  await click($('[data-testid=person-edit]'))
  let aborted = false
  vi.spyOn(h.overlays, 'confirm').mockImplementationOnce(async (options) => {
    db.retentionChanges.dispatchEvent(new Event('failed'))
    aborted = !!options.signal?.aborted
    return true
  })
  await click($('[data-testid=person-row]'))
  expect(await readDirectory(db)).toHaveLength(3)
  expect(aborted).toBe(true)
  expect(top().textContent).not.toContain('会議b')
})
it('keeps the current source mounted during expansion', async () => {
  const { db, h, id } = await fixture()
  await db.segments.bulkAdd(
    [201, 202, 203, 204].map((at) => ({
      sessionId: 'b',
      participantId: id,
      text: String(at),
      speaker: 'other' as const,
      at,
    })),
  )
  h.env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=people-open]'))
  await vi.waitFor(() => expect(top().querySelectorAll('[data-testid=person-row]')).toHaveLength(3))
  await click($('[data-testid=person-row]'))
  await vi.waitFor(() => expect(top().textContent).toContain('以前の発言を表示'))
  const source = $('[data-testid=person-source]')
  const button = [...top().querySelectorAll<HTMLElement>('ion-button')].find((b) =>
    b.textContent?.includes('以前の発言を表示'),
  )
  await click(button!)
  await vi.waitFor(() => expect(top().textContent).toContain('次回'))
  expect(source.isConnected).toBe(true)
})

it('withdraws a confirmation if a source disappears while it is shown', async () => {
  const { db, h } = await fixture()
  h.env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=people-open]'))
  await vi.waitFor(() => expect(top().querySelectorAll('[data-testid=person-row]')).toHaveLength(3))
  await click($('[data-testid=person-row]'))
  await vi.waitFor(() => expect(top().textContent).toContain('次回'))
  await click($('[data-testid=person-edit]'))
  let signal: AbortSignal | undefined
  vi.spyOn(h.overlays, 'confirm').mockImplementationOnce(async (options) => {
    signal = options.signal
    await deleteSession(db, 'a')
    await settle(20)
    return false
  })
  await click($('[data-testid=person-row]'))
  await vi.waitFor(() => expect(signal?.aborted).toBe(true))
})
it('keeps confirmation valid across unrelated session updates', async () => {
  const { db, h } = await fixture()
  await db.sessions.add({ ...session('unrelated'), endedAt: 1000, startedAt: 900 })
  h.env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=people-open]'))
  await vi.waitFor(() => expect(top().querySelectorAll('[data-testid=person-row]')).toHaveLength(3))
  await click($('[data-testid=person-row]'))
  await vi.waitFor(() => expect(top().textContent).toContain('次回'))
  await click($('[data-testid=person-edit]'))
  vi.spyOn(h.overlays, 'confirm').mockImplementationOnce(async (options) => {
    await db.sessions.update('unrelated', { title: '別の会議' })
    await settle(15)
    return !options.signal?.aborted
  })
  await click($('[data-testid=person-row]'))
  await vi.waitFor(async () => expect(await readDirectory(db)).toHaveLength(2))
})

it('finds matching aliases across distinct people only, without implicitly joining namesakes', async () => {
  const { a, b, c } = await fixture()
  const x = { ...a[0]!, name: 'Ａ　Ｂ' }
  const y = { ...b[0]!, name: 'ab' }
  expect(duplicateNames([[x, y], c])).toEqual([])
  expect(duplicateNames([[x, ...c], [y]]).map((r) => r.names)).toEqual([['Ａ　Ｂ'], ['ab']])
})
it('removes duplicate candidates after confirmation or source removal', async () => {
  const { h, db, a, b } = await fixture()
  h.env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=people-open]'))
  await vi.waitFor(() => expect(top().textContent).toContain('人物（3）'))
  await input($('[data-testid=memory-input]'), '別名')
  await click($('[data-testid=duplicates]'))
  await vi.waitFor(() => expect(top().querySelectorAll('[data-testid=person-row]')).toHaveLength(3))
  expect(top().textContent).toContain('一致した名前')
  expect(await changePerson(db, a, b[0]!, true, () => true)).toBe(true)
  await vi.waitFor(() => expect(top().textContent).toContain('人物（2）'))
  await deleteSession(db, 'a')
  await vi.waitFor(() => expect(top().textContent).toContain('該当する人物はいません'))
  expect(top().textContent).toContain('人物（1）')
})
it('filters saved tasks and locations locally, updates counts and opens the remaining source', async () => {
  const { db, h } = await fixture()
  await db.places.bulkPut([
    { sessionId: 'a', kind: 'area', latitude: 35.1, longitude: 139.2, version: 'a' },
    { sessionId: 'b', kind: 'label', label: 'Ａ会場', version: 'b' },
  ])
  const t = { title: 'Ｂ資料', urgent: true, category: '仕事' as const, due: null, createdAt: 1, revision: 0 }
  await db.tasks.bulkPut([
    { ...t, id: 'a', status: 'done' },
    { ...t, id: 'b', status: 'open', title: '買い物' },
    { ...t, id: 'c', status: 'dismissed', title: '除外' },
  ])
  h.env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=people-open]'))
  await vi.waitFor(() => expect(top().textContent).toContain('場所（2）'))
  const tab = (value: string) => ion($('[data-testid=memory-tabs]'), 'ionChange', { value })
  await tab('やること')
  expect(top().textContent).toContain('やること（2）')
  expect(top().textContent).not.toContain('除外')
  await input($('[data-testid=memory-input]'), 'b')
  expect(top().textContent).toContain('完了済み')
  expect(top().textContent).not.toContain('買い物')
  await tab('場所')
  expect(top().textContent).toContain('35.1°')
  await input($('[data-testid=memory-input]'), 'a')
  expect(top().textContent).not.toContain('35.1°')
  expect(top().textContent).toContain('Ａ会場')
  await deleteSession(db, 'a')
  await vi.waitFor(() => expect(top().textContent).toContain('場所（1）'))
  const before = top()
  await click($('[data-testid=memory-row]'))
  expect(top()).not.toBe(before)
  await vi.waitFor(() => expect(top().textContent).toContain('会議b'))
})
it('excludes unavailable, live, orphan places and refuses to read during erasure', async () => {
  const { db } = await fixture()
  await db.sessions.add(session('live'))
  await db.places.bulkPut([
    { sessionId: 'a', kind: 'unavailable', version: 'a' },
    ...['live', 'missing'].map((sessionId) => ({ sessionId, kind: 'label' as const, label: '未保存', version: 'x' })),
  ])
  expect((await readMemory(db)).places).toEqual([])
  await db.deletion.put({ scope: 'all', id: 'erase' })
  await expect(readMemory(db)).rejects.toThrow()
})

it('limits the first task page to 30 and lets the wearer search past it', async () => {
  const { db, h } = await fixture()
  await db.tasks.bulkPut(
    Array.from({ length: 31 }, (_, n) => ({
      title: '資料' + n,
      id: String(n),
      urgent: false,
      category: '仕事' as const,
      due: null,
      createdAt: n,
      revision: 0,
      status: 'open' as const,
    })),
  )
  h.env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=people-open]'))
  await vi.waitFor(() => expect(top().textContent).toContain('やること（31）'))
  await ion($('[data-testid=memory-tabs]'), 'ionChange', { value: 'やること' })
  expect(top().querySelectorAll('[data-testid=memory-row]')).toHaveLength(30)
  expect(top().textContent).not.toContain('資料0')
  await input($('[data-testid=memory-input]'), '資料０')
  expect(top().querySelectorAll('[data-testid=memory-row]')).toHaveLength(1)
  expect(top().textContent).toContain('資料0')
})
it.each(['expired', 'failure'])('rechecks memory after closing a held source: %s', async (kind) => {
  const { db, h } = await fixture()
  await db.places.put({ sessionId: 'a', kind: 'label', label: '保留中の場所', version: 'v' })
  h.env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=people-open]'))
  await vi.waitFor(() => expect(top().textContent).toContain('場所（1）'))
  await ion($('[data-testid=memory-tabs]'), 'ionChange', { value: '場所' })
  await click($('[data-testid=memory-row]'))
  await vi.waitFor(() => expect([...db.retentionHolds.values()]).toContain('a'))
  const now = Date.now()
  if (kind === 'failure') vi.spyOn(db.retention, 'get').mockRejectedValue(new Error('unreadable'))
  else
    await db.retention.put({
      id: 'local',
      days: 30,
      revision: crypto.randomUUID(),
      checked: now,
      pending: [{ id: 'a', end: 500, since: now - 8 * 86400000 }],
    })
  h.env.nav.pop()
  await vi.waitFor(() => expect(top().textContent).toContain(kind === 'failure' ? '記録を読み込めません' : '場所（0）'))
  expect(top().textContent).not.toContain('保留中の場所')
})
it('matches each alias separately without joining across the display separator', async () => {
  const { h, db, a, b } = await fixture()
  await changePerson(db, a, b[0]!, true, () => true)
  await db.sessions.update('b', { participants: [{ id: b[0]!.id, name: '別名' }] })
  h.env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=people-open]'))
  await vi.waitFor(() => expect(top().textContent).toContain('別名・同名'))
  await input($('[data-testid=memory-input]'), '別名・同名')
  expect(top().querySelectorAll('[data-testid=person-row]')).toHaveLength(0)
  await input($('[data-testid=memory-input]'), '別名')
  expect(top().querySelectorAll('[data-testid=person-row]')).toHaveLength(1)
})
it('keeps the query and expanded page on return after retention is rechecked', async () => {
  const { db, h } = await fixture()
  await db.tasks.bulkPut(
    Array.from({ length: 32 }, (_, n) => ({
      title: n === 31 ? 'そのほか' : '資料' + n,
      id: String(n),
      urgent: false,
      category: '仕事' as const,
      due: null,
      createdAt: n,
      revision: 0,
      status: 'open' as const,
      sessionId: 'a',
    })),
  )
  h.env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=people-open]'))
  await vi.waitFor(() => expect(top().textContent).toContain('やること（32）'))
  await ion($('[data-testid=memory-tabs]'), 'ionChange', { value: 'やること' })
  await input($('[data-testid=memory-input]'), '資料')
  await click(
    [...top().querySelectorAll<HTMLElement>('ion-button')].find((el) => el.textContent?.includes('さらに表示'))!,
  )
  expect(top().textContent).toContain('資料0')
  await click($('[data-testid=memory-row]'))
  await vi.waitFor(() => expect([...db.retentionHolds.values()]).toContain('a'))
  h.env.nav.pop()
  await settle()
  await vi.waitFor(() => expect(top().textContent).toContain('やること（32）'))
  expect(top().textContent).not.toContain('そのほか')
  expect(top().textContent).toContain('資料0')
})

it('keeps category IDs only, combines independent marks, follows corrections and drops deleted sources', async () => {
  const { db, first, second } = await fixture()
  const s = (await db.sessions.get('a'))!
  const apply = (id: number) => toggleMark(db, s, id, '出来事', () => true)
  expect(await Promise.all([apply(first), apply(second), toggleMark(db, s, first, 'アイデア', () => true)])).toEqual([
    'saved',
    'saved',
    'saved',
  ])
  expect(await apply(first)).toBe('changed')
  const saved = (await db.sessions.get('a'))!
  expect(saved.marks).toEqual({ 出来事: [first, second], アイデア: [first] })
  expect(await toggleMark(db, saved, first, '出来事', () => true)).toBe('saved')
  expect(await saveTranscript(db, 'a', 0, [], [{ id: first, editedText: '金曜' }], () => true)).toBe('saved')
  expect(await toggleMark(db, saved, first, 'アイデア', () => true)).toBe('changed')
  const { marks } = await readMemory(db)
  expect(marks.map((m) => [m.kind, m.row.editedText ?? m.row.text])).toEqual([
    ['出来事', '別人'],
    ['アイデア', '金曜'],
  ])
  await deleteSession(db, 'a')
  expect((await readMemory(db)).marks).toEqual([])
})
it('refuses unrelated, live, expired or erasing sources and rolls back on departure', async () => {
  const { db, first } = await fixture()
  const s = (await db.sessions.get('a'))!
  const other = (await db.sessions.get('b'))!
  expect(await toggleMark(db, other, first, '出来事', () => true)).toBe('changed')
  let n = 0
  await expect(toggleMark(db, s, first, '出来事', () => ++n === 1)).rejects.toThrow()
  expect(await toggleMark(db, s, first, '出来事', () => false)).toBe('expired')
  await db.sessions.update('a', { endedAt: null })
  expect(await toggleMark(db, s, first, '出来事', () => true)).toBe('changed')
  await db.sessions.update('a', { endedAt: 500 })
  await db.deletion.put({ id: 'erase', scope: 'all' })
  expect(await toggleMark(db, s, first, '出来事', () => true)).toBe('changed')
  expect((await db.sessions.get('a'))?.marks).toBeUndefined()
})
it('opens the exact marked speech from each tab, searches other utterances and removes a mark', async () => {
  const { h, db, first } = await fixture()
  const s = (await db.sessions.get('a'))!
  await toggleMark(db, s, first, '出来事', () => true)
  h.env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=people-open]'))
  await vi.waitFor(() => expect(top().textContent).toContain('出来事（1）'))
  const tab = (value: string) => ion($('[data-testid=memory-tabs]'), 'ionChange', { value })
  await tab('出来事')
  await input($('[data-testid=memory-input]'), '火曜')
  expect(top().querySelector('[data-testid=memory-row]')).toBeNull()
  await input($('[data-testid=memory-input]'), '木曜')
  await click($('[data-testid=memory-row]'))
  await vi.waitFor(() => expect($('[data-testid=mark-row]').textContent).toContain('木曜'))
  expect(top().querySelectorAll('[data-testid=mark-row]')).toHaveLength(1)
  await click($('[data-testid=mark-出来事]'))
  await vi.waitFor(() => expect($('[data-testid=mark-出来事]').textContent).toContain('に追加'))
  await click(
    [...top().querySelectorAll<HTMLElement>('ion-button')].find((el) => el.textContent === 'すべての発言を表示')!,
  )
  await input($('[data-testid=mark-query]'), '別人')
  await click($('[data-testid=mark-アイデア]'))
  await vi.waitFor(() => expect($('[data-testid=mark-アイデア]').textContent).toContain('から外す'))
  h.env.nav.pop()
  await settle()
  await vi.waitFor(() => expect(top().textContent).toContain('アイデア（1）'))
  expect(top().textContent).toContain('出来事（0）')
  await tab('アイデア')
  expect($('[data-testid=memory-row]').textContent).toContain('別人')
  await click($('[data-testid=memory-row]'))
  await vi.waitFor(() => expect($('[data-testid=mark-row]').textContent).toContain('別人'))
})

it('pages through retained speech and removes marked speech on expiry', async () => {
  const { h, db, first } = await fixture()
  await db.segments.bulkAdd(
    Array.from({ length: 19 }, (_, i) => ({
      sessionId: 'a',
      at: 100 + i,
      text: '追加' + i,
      speaker: 'unknown' as const,
    })),
  )
  await toggleMark(db, (await db.sessions.get('a'))!, first, 'アイデア', () => true)
  h.env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=people-open]'))
  await vi.waitFor(() => expect(top().textContent).toContain('アイデア（1）'))
  await ion($('[data-testid=memory-tabs]'), 'ionChange', { value: 'アイデア' })
  await click($('[data-testid=memory-row]'))
  await vi.waitFor(() => expect(top().textContent).toContain('すべての発言を表示'))
  await click(
    [...top().querySelectorAll<HTMLElement>('ion-button')].find((el) => el.textContent === 'すべての発言を表示')!,
  )
  expect(top().querySelectorAll('[data-testid=mark-row]')).toHaveLength(20)
  await click($('[data-testid=marks-next]'))
  expect($('[data-testid=mark-row]').textContent).toContain('追加18')
  const now = Date.now()
  await db.retention.put({
    id: 'local',
    days: 30,
    revision: crypto.randomUUID(),
    checked: now,
    pending: [{ id: 'a', end: 500, since: now - 8 * 86400000 }],
  })
  h.env.nav.pop()
  await vi.waitFor(() => expect(top().textContent).toContain('アイデア（0）'))
  expect(await db.segments.get(first)).toBeUndefined()
})

it('never attributes unknown speech to the other party and follows assignment and removal', async () => {
  const { h, db, id } = await fixture()
  const row = await db.segments.where('sessionId').equals('b').last()
  const key = row!.id!
  const s = (await db.sessions.get('b'))!
  await toggleMark(db, s, key, 'アイデア', () => true)
  h.env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=people-open]'))
  await vi.waitFor(() => expect(top().textContent).toContain('アイデア（1）'))
  await ion($('[data-testid=memory-tabs]'), 'ionChange', { value: 'アイデア' })
  expect($('[data-testid=memory-row]').textContent).toContain('話者不明')
  await saveTranscript(db, 'b', 0, [{ id, name: '担当者' }], [{ id: key, participantId: id }], () => true)
  await vi.waitFor(() => expect($('[data-testid=memory-row]').textContent).toContain('担当者'))
  await click($('[data-testid=memory-row]'))
  await vi.waitFor(() => expect($('[data-testid=mark-row]').textContent).toContain('担当者'))
  await saveTranscript(db, 'b', 1, [], [], () => true)
  await vi.waitFor(() => expect($('[data-testid=mark-row]').textContent).toContain('話者不明'))
})

it('keeps cue and speech IDs independent, rejects stale cue edits and follows source deletion', async () => {
  const { db, first } = await fixture()
  const source = (await db.sessions.get('a'))!
  const cue = {
    id: first,
    sessionId: 'a',
    at: 100,
    text: 'ヒント',
    kind: 'cue' as const,
    label: '情報',
    quiet: false,
    trigger: '',
  }
  await db.cues.add(cue)
  expect(await toggleMark(db, (await db.sessions.get('b'))!, first, 'cue', () => true)).toBe('changed')
  expect(await toggleMark(db, source, first, 'cue', () => true)).toBe('saved')
  expect(await toggleMark(db, source, first, 'cue', () => true)).toBe('changed')
  expect(await toggleMark(db, source, first, 'ブックマーク', () => true)).toBe('saved')
  const v = await readMemory(db)
  expect(v.keptCues.map((c) => c.cue.text)).toEqual(['ヒント'])
  expect(v.marks.map((m) => m.row.editedText)).toEqual(['木曜'])
  const latest = (await db.sessions.get('a'))!
  let n = 0
  await expect(toggleMark(db, latest, first, 'cue', () => ++n === 1)).rejects.toThrow()
  expect((await readMemory(db)).keptCues).toHaveLength(1)
  await deleteSession(db, 'a')
  expect(await readMemory(db)).toMatchObject({ keptCues: [], marks: [] })
})
it('bookmarks from the cue list, distinguishes AI from speech and opens the matching cue', async () => {
  const { h, db, first } = await fixture()
  await db.sessions.update('a', { transcriptRevision: 1 })
  await db.cues.add({
    id: first,
    sessionId: 'a',
    at: 120,
    text: '追加のヒント' + 'AB12'.repeat(25) + '末尾',
    kind: 'cue',
    label: '補足',
    quiet: false,
    trigger: '語句',
  })
  await toggleMark(db, (await db.sessions.get('a'))!, first, 'ブックマーク', () => true)
  h.env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=people-open]'))
  await vi.waitFor(() => expect(top().textContent).toContain('ブックマーク（1）'))
  await ion($('[data-testid=memory-tabs]'), 'ionChange', { value: 'ブックマーク' })
  await click($('[data-testid=memory-row]'))
  await vi.waitFor(() => expect($('[data-testid=mark-ブックマーク]').textContent).toContain('から外す'))
  await ion($('[data-testid=detail-tabs]'), 'ionChange', { value: 'cues' })
  const cueText = $('.cue-item .cue-text')
  expect(cueText.textContent).toContain('末尾')
  expect(cueText.closest('.session-title')).toBeTruthy()
  await click($('[data-testid=cue-bookmark]'))
  await vi.waitFor(() => expect($('[data-testid=cue-bookmark]').textContent).toContain('から外す'))
  h.env.nav.pop()
  await settle()
  await vi.waitFor(() => expect(top().textContent).toContain('ブックマーク（2）'))
  const rows = top().querySelectorAll('[data-testid=memory-row]')
  expect(rows[0]?.textContent).toContain('AIキュー［補足］')
  expect(rows[0]?.textContent).toContain('文字起こしの編集前')
  expect(rows[1]?.textContent).toContain('木曜')
  await input($('[data-testid=memory-input]'), 'ヒント')
  expect(top().querySelectorAll('[data-testid=memory-row]')).toHaveLength(1)
  await click($('[data-testid=memory-row]'))
  await vi.waitFor(() => expect($('[data-testid=kept-cue]').textContent).toContain('追加のヒント'))
  expect($('[data-testid=kept-cue] .session-title .cue-text').textContent).toContain('末尾')
  await click($('[data-testid=cue-bookmark]'))
  await vi.waitFor(() => expect($('[data-testid=cue-bookmark]').textContent).toContain('に追加'))
  expect((await readMemory(db)).marks).toHaveLength(1)
  expect((await readMemory(db)).keptCues).toHaveLength(0)
})
