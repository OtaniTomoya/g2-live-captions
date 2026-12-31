import { expect, it } from 'vitest'
import { projectPersonal, readPersonal } from '../src/backup-personal'
import { projectConversation } from '../src/backup-session'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import type { MemoryCard } from '../src/memory-store'
import type { Note } from '../src/notes'
import type { TaskRow } from '../src/tasks'
import { session } from './helpers/lifecycle'

const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const link = crypto.randomUUID()
const sessions = [1, 2].map(() => {
  const id = crypto.randomUUID()
  return {
    ...session(crypto.randomUUID()),
    endedAt: 200,
    participants: [{ id, name: '同じ名前' }],
    peopleLinks: { [id]: link },
  }
})
const sessionsData = sessions.map((s, i) =>
  projectConversation(
    {
      session: s,
      segments: [],
      cues: [],
      tasks: [],
      minutes: [{ sessionId: s.id, id: i + 1, kind: 'todo', text: '合成', answer: '', at: 1 }],
    },
    new Map(),
    settings,
  ),
)
const task: TaskRow = {
  id: crypto.randomUUID(),
  status: 'done',
  category: '仕事',
  title: '合成',
  due: '2028-02-29',
  urgent: true,
  sessionId: sessions[0]!.id,
  minuteId: 1,
  revision: 4,
  createdAt: 1,
}
const note: Note = {
  kind: 'self',
  id: 'self',
  title: '自己紹介',
  body: '例文',
  updatedAt: 2,
  version: crypto.randomUUID(),
}
const card: MemoryCard = {
  kind: '場所',
  id: crypto.randomUUID(),
  title: '公園',
  body: '合成の説明',
  updatedAt: 3,
  version: crypto.randomUUID(),
}
const data = projectPersonal(sessions, sessionsData, [task], [note], [card], settings)
it('keeps explicit groups, tasks and text without carrying local permissions or versions', () => {
  const encoded = JSON.stringify(data)
  for (const v of [link, note.version, card.version, 'revision', 'consent']) expect(encoded).not.toContain(v)
  const restored = readPersonal(JSON.parse(encoded), sessionsData, settings)
  expect(restored.tasks[0]).toMatchObject({ due: task.due, status: 'done', minuteId: 1 })
  expect(restored.people).toHaveLength(1)
  expect(restored.cards[0]?.body).toBe(card.body)
  expect(projectPersonal(sessions.slice(0, 1), sessionsData.slice(0, 1), [], [], [], settings).people).toEqual([])
  expect(
    projectPersonal(
      sessions.map((s) => ({ ...s, peopleLinks: {} })),
      sessionsData,
      [],
      [],
      [],
      settings,
    ).people,
  ).toEqual([])
})
it('rejects foreign or reused task references and unpaired references', () => {
  const t = data.tasks[0]!
  for (const tasks of [
    [{ ...t, minuteId: 2 }],
    [{ ...t, minuteId: undefined }],
    [{ ...t, sessionId: undefined }],
    [t, { ...t, id: crypto.randomUUID() }],
    [{ ...t, due: '2027-02-29' }],
  ])
    expect(() => readPersonal({ ...data, tasks }, sessionsData, settings)).toThrow()
})
it('rejects invalid self profiles, credentials, grants, repeated members and unknown people', () => {
  const n = data.notes[0]!
  const pair = data.people[0]!
  for (const bad of [
    { notes: [{ ...n, title: '別名' }] },
    { cards: [{ ...data.cards[0], body: 'Bearer test-only' }] },
    { notes: [{ ...n, allowMemory: true }] },
    { people: [pair, pair] },
    { people: [[pair[0], pair[0]]] },
    { people: [[pair[0], { ...pair[1], id: crypto.randomUUID() }]] },
  ])
    expect(() => readPersonal({ ...data, ...bad }, sessionsData, settings)).toThrow()
})
it('round trips title-only cards without relaxing validation for notes or blank-looking text', () => {
  const portable = projectPersonal(
    sessions,
    sessionsData,
    [],
    [note],
    [
      { ...card, body: '' },
      { ...card, id: crypto.randomUUID() },
    ],
    settings,
  )
  const restored = readPersonal(JSON.parse(JSON.stringify(portable)), sessionsData, settings)
  expect(restored.cards.map((c) => c.body)).toEqual(['', card.body])
  expect(() => projectPersonal(sessions, sessionsData, [], [{ ...note, body: '' }], [], settings)).toThrow()
  for (const body of [' ', '\u034f', null, undefined]) {
    expect(() =>
      readPersonal({ ...portable, cards: [{ ...portable.cards[0], body }] }, sessionsData, settings),
    ).toThrow()
  }
})
it('excludes device-local task notice state', () => {
  const local: TaskRow = { ...task, dueNotice: true, phoneDay: '2028-02-29', lensDay: '2028-02-29' }
  const result = projectPersonal(sessions, sessionsData, [local], [note], [card], settings)
  expect(result.tasks).toEqual(data.tasks)
})
