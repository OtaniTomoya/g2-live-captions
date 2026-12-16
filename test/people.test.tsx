// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { deleteSession, saveTranscript } from '../src/db'
import { changePerson, personDetails, readDirectory } from '../src/people'
import { templates } from '../src/recap'
import { session } from './helpers/lifecycle'
import { $, click, harness, settle, top } from './helpers/ui'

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
it('opens a phone profile, shows only assigned speech, updates on deletion and opens its source', async () => {
  const { h, db } = await fixture()
  h.env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=people-open]'))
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
})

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
  await vi.waitFor(() => expect(top().textContent).toContain('人物を読み込めません'))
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
