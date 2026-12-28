import { z } from 'zod'
import { backupCredential } from './backup-credential'
import type { readConversation } from './backup-session'
import { containsStoredKey, type Settings } from './config'
import type { SessionRow } from './db'
import { cardFields } from './memory-merge'
import type { MemoryCard } from './memory-store'
import { heading, type Note, noteFields } from './notes'
import { type TaskRow, taskFields } from './tasks'

type Conversation = ReturnType<typeof readConversation>
const task = taskFields
  .extend({
    id: z.uuid(),
    imported: z.boolean().optional(),
    createdAt: z.number(),
    status: z.enum(['open', 'done', 'dismissed', 'dismissedDone']),
    sessionId: z.uuid().optional(),
    minuteId: z.int().positive().optional(),
  })
  .strict()
const note = noteFields
  .extend({
    id: z.union([z.literal('self'), z.uuid()]),
    kind: z.enum(['self', 'topic', 'note']),
    updatedAt: z.number(),
    correction: z.literal(true).optional(),
  })
  .strict()
const card = cardFields
  .extend({ id: z.uuid(), kind: z.enum(['人物', '出来事', '場所', 'アイデア']), updatedAt: z.number() })
  .strict()
const member = z.strictObject({ sessionId: z.uuid(), id: z.uuid() })
const format = z.strictObject({
  version: z.literal(1),
  tasks: z.array(task),
  notes: z.array(note),
  cards: z.array(card),
  people: z.array(z.array(member).min(2)),
})
function invalid(): never {
  throw Error('invalid personal backup')
}

export function readPersonal(value: unknown, conversations: readonly Conversation[], settings: Settings) {
  const parsed = format.safeParse(value)
  if (!parsed.success) invalid()
  const data = parsed.data
  const speakers = new Map<string, Set<string>>()
  const todos = new Map<number, string>()
  const minutes = new Set<number>()
  for (const c of conversations) {
    const id = c.info.id
    if (speakers.has(id)) invalid()
    speakers.set(id, new Set(c.speech.participants.map((p) => p.id)))
    for (const m of c.history.minutes) {
      if (minutes.has(m.id)) invalid()
      minutes.add(m.id)
      if (m.kind === 'todo' && m.status === undefined) todos.set(m.id, id)
    }
  }
  for (const table of [data.tasks, data.notes, data.cards]) {
    if (new Set(table.map((row) => row.id)).size !== table.length) invalid()
    for (const row of table) {
      if (
        containsStoredKey(row.id, settings) ||
        backupCredential(row.title, settings) ||
        ('body' in row && backupCredential(row.body, settings))
      )
        invalid()
    }
  }
  for (const n of data.notes) {
    if (
      (n.id === 'self') !== (n.kind === 'self') ||
      (n.kind === 'self' && n.title !== heading) ||
      (n.correction && n.kind !== 'note')
    )
      invalid()
  }
  for (const t of data.tasks) {
    if (t.minuteId === undefined && t.sessionId === undefined) continue
    if (t.imported || !t.sessionId || !t.minuteId || todos.get(t.minuteId) !== t.sessionId) invalid()
    todos.delete(t.minuteId)
  }
  for (const group of data.people) {
    const used = new Set<string>()
    for (const { id, sessionId } of group) {
      if (used.has(sessionId) || !speakers.get(sessionId)?.delete(id)) invalid()
      used.add(sessionId)
    }
  }
  return data
}

export function projectPersonal(
  sessions: readonly SessionRow[],
  conversations: readonly Conversation[],
  tasks: readonly TaskRow[],
  notes: readonly Note[],
  cards: readonly MemoryCard[],
  settings: Settings,
) {
  const groups = new Map<string, z.infer<typeof member>[]>()
  const remaining = new Set(conversations.map((c) => c.info.id))
  for (const s of sessions) {
    if (!remaining.delete(s.id) || !Number.isFinite(s.endedAt)) invalid()
    for (const [id, key] of Object.entries(s.peopleLinks ?? {})) {
      if (!z.uuid().safeParse(key).success || !s.participants?.some((p) => p.id === id)) invalid()
      const group = groups.get(key) ?? []
      group.push({ id, sessionId: s.id })
      groups.set(key, group)
    }
  }
  if (remaining.size) invalid()
  return readPersonal(
    {
      version: 1,
      people: [...groups.values()].filter((g) => g.length > 1),
      tasks: tasks.map(({ id, imported, createdAt, status, sessionId, minuteId, title, category, urgent, due }) => ({
        id,
        imported,
        createdAt,
        status,
        sessionId,
        minuteId,
        title,
        category,
        urgent,
        due,
      })),
      notes: notes.map(({ id, kind, title, body, updatedAt, correction }) => ({
        id,
        kind,
        title,
        body,
        updatedAt,
        correction,
      })),
      cards: cards.map(({ id, kind, title, body, updatedAt }) => ({ id, kind, title, body, updatedAt })),
    },
    conversations,
    settings,
  )
}
