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
