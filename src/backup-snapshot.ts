import type { Table } from 'dexie'
import Dexie from 'dexie'
import { z } from 'zod'
import { projectPersonal, readPersonal } from './backup-personal'
import { projectPreferences, readPreferences } from './backup-preferences'
import { backupScope } from './backup-scope'
import { projectConversation, projectFolders, readConversation, readFolders } from './backup-session'
import { projectTemplates, readTemplates } from './backup-templates'
import type { Settings } from './config'
import type { AppDB } from './db'
import { initialRecapSettings } from './recap'
import { readPolicy } from './retention'

const limit = 8 * 1024 * 1024
const rawLimit = 32 * 1024 * 1024
const maxRows = 50000
const count = z.int().min(0).max(maxRows)
const counts = z.strictObject({
  sessions: count,
  folders: count,
  segments: count,
  cues: count,
  minutes: count,
  recaps: count,
  tasks: count,
  notes: count,
  cards: count,
  modes: count,
  custom: count,
  defaults: count,
})
const format = z.strictObject({
  version: z.literal(1),
  createdAt: z.int().nonnegative(),
  counts,
  preferences: z.unknown(),
  templates: z.unknown(),
  folders: z.unknown(),
  conversations: z.array(z.unknown()).max(maxRows),
  personal: z.unknown(),
})
const encoder = new TextEncoder()
type Conversation = ReturnType<typeof readConversation>
function date(value: number) {
  if (!Number.isFinite(new Date(value).getTime())) fail()
}
function inventory(
  c: Conversation[],
  p: ReturnType<typeof readPersonal>,
  folders: number,
  modes: number,
  t: ReturnType<typeof readTemplates>,
) {
  const summary = {
    sessions: c.length,
    folders,
    segments: 0,
    cues: 0,
    minutes: 0,
    recaps: 0,
    tasks: p.tasks.length,
    notes: p.notes.length,
    cards: p.cards.length,
    modes,
    custom: t.custom.length,
    defaults: t.defaults.length,
  }
  const ids = { segments: new Set<number>(), cues: new Set<number>(), minutes: new Set<number>() }
  for (const { createdAt } of p.tasks) date(createdAt)
  for (const rows of [p.notes, p.cards]) for (const { updatedAt } of rows) date(updatedAt)
  for (const { info, speech, history } of c) {
    date(info.startedAt)
    date(info.endedAt)
    date(info.lastActiveAt)
    for (const { from, to } of info.gaps) {
      date(from)
      date(to)
    }
    for (const { at } of info.speechContext ?? []) date(at)
    if (history.recap) {
      date(history.recap.at)
      for (const { from, to } of history.recap.uncited ?? []) {
        date(from)
        date(to)
      }
      summary.recaps++
    }
    for (const kind of ['segments', 'cues', 'minutes'] as const) {
      const rows = kind === 'segments' ? speech.segments : history[kind]
      // IndexedDB breaks ties in the [sessionId+at] index by primary key.
      let previous: { id: number; at: number } | undefined
      for (const row of rows) {
        const { id, at } = row
        if (previous && (at < previous.at || (at === previous.at && id <= previous.id))) fail()
        previous = row
        date(at)
        if (id >= 2 ** 48 || ids[kind].has(id)) fail()
        ids[kind].add(id)
        summary[kind]++
      }
    }
  }
  if (Object.values(summary).reduce((a, b) => a + b, 0) > maxRows) fail('capacity')
  return summary
}
type Reason = 'invalid' | 'capacity' | 'unavailable' | 'cancelled'
export class SnapshotError extends Error {
  constructor(readonly reason: Reason) {
    super('backup unavailable')
  }
}
function fail(reason: Reason = 'invalid'): never {
  throw new SnapshotError(reason)
}
function safe(e: unknown): never {
  if (e instanceof SnapshotError) throw e
  fail()
}
export function readSnapshot(bytes: Uint8Array, settings: Settings) {
  try {
    if (settings.privateMode) fail('unavailable')
    if (bytes.length > limit) fail('capacity')
    const raw = format.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
    date(raw.createdAt)
    const preferences = readPreferences(raw.preferences, settings)
    const templates = readTemplates(raw.templates, new Set(preferences.modes.map((m) => m.id)), settings)
    const folders = readFolders(raw.folders, settings)
    const conversations = raw.conversations.map((c) => readConversation(c, folders, settings))
    const personal = readPersonal(raw.personal, conversations, settings)
    const actual = inventory(conversations, personal, folders.size, preferences.modes.length, templates)
    for (const k of Object.keys(actual) as (keyof typeof actual)[]) if (raw.counts[k] !== actual[k]) fail()
    return { createdAt: raw.createdAt, counts: actual, preferences, templates, folders, conversations, personal }
  } catch (e) {
    return safe(e)
  }
}
function group<T extends { sessionId: string; at: number; id?: number }>(rows: T[], ids: Set<string>) {
  const result = new Map<string, T[]>()
  for (const row of rows) {
    if (!ids.has(row.sessionId)) fail()
    const list = result.get(row.sessionId) ?? []
    list.push(row)
    result.set(row.sessionId, list)
  }
  for (const list of result.values()) list.sort((a, b) => a.at - b.at)
  return result
}
export async function createSnapshot(db: AppDB, settings: Settings, active: () => boolean, signal: AbortSignal) {
  function check() {
    if (signal.aborted || !active()) fail('cancelled')
    if (settings.privateMode) fail('unavailable')
  }
  try {
    check()
    if (Dexie.currentTransaction) fail('unavailable')
    const names = Object.keys(backupScope)
    if (db.tables.length !== names.length || db.tables.some((t) => !Object.hasOwn(backupScope, t.name))) fail()
    const tables = Object.entries(backupScope)
      .filter(([, v]) => v === 'projection')
      .map(([name]) => db.table(name))
    let size = 0,
      rows = 0
    async function collect<T, K, I>(table: Table<T, K, I>) {
      check()
      const values: T[] = []
      const expected = await table.count()
      if (expected > maxRows - rows) fail('capacity')
      let failure: SnapshotError | undefined
      await table
        .toCollection()
        .until(() => failure !== undefined)
        .each((value) => {
          if (failure) return
          try {
            check()
            if (++rows > maxRows) fail('capacity')
            const text = JSON.stringify(value)
            if (text.length > rawLimit - size) fail('capacity')
            size += encoder.encode(text).length
            if (size > rawLimit) fail('capacity')
            values.push(value)
          } catch (e) {
            failure = e instanceof SnapshotError ? e : new SnapshotError('invalid')
          }
        })
      if (failure) throw failure
      if (values.length !== expected) fail()
      return values
    }
    const raw = await db.transaction('r', [...tables, db.deletion, db.retention], async () => {
      if ((await db.deletion.count()) || (await readPolicy(db))?.pending.length) fail('unavailable')
      const sessions = await collect(db.sessions)
      if (sessions.some((s) => s.endedAt === null)) fail('unavailable')
      return {
        createdAt: Date.now(),
        sessions,
        segments: await collect(db.segments),
        minutes: await collect(db.minutes),
        cues: await collect(db.cues),
        recaps: await collect(db.recaps),
        folders: await collect(db.folders),
        tasks: await collect(db.tasks),
        notes: await collect(db.notes),
        cards: await collect(db.cards),
        modes: await collect(db.modes),
        templates: await collect(db.recapSettings),
      }
    })
    check()
    const preferences = projectPreferences(settings, raw.modes)
    if (raw.templates.some((t) => t.id !== 'preferences')) fail()
    const templates = projectTemplates(
      raw.templates[0] ?? initialRecapSettings,
      new Set(preferences.modes.map((m) => m.id)),
      settings,
    )
    const folders = projectFolders(raw.folders, settings)
    const folderIndex = readFolders(folders, settings)
    const ids = new Set(raw.sessions.map((s) => s.id))
    const segments = group(raw.segments, ids)
    const cues = group(raw.cues, ids)
    const minutes = group(raw.minutes, ids)
    const recaps = new Map(raw.recaps.map((r) => [r.sessionId, r]))
    for (const id of recaps.keys()) if (!ids.has(id)) fail()
    const conversations = raw.sessions.map((session) => {
      check()
      const id = session.id
      const recap = recaps.get(id)
      return projectConversation(
        {
          session,
          segments: segments.get(id) ?? [],
          cues: cues.get(id) ?? [],
          minutes: minutes.get(id) ?? [],
          ...(recap && { recap }),
          tasks: [],
        },
        folderIndex,
        settings,
      )
    })
    const personal = projectPersonal(raw.sessions, conversations, raw.tasks, raw.notes, raw.cards, settings)
    const counts = inventory(conversations, personal, folders.length, preferences.modes.length, templates.portable)
    const bytes = encoder.encode(
      JSON.stringify({
        version: 1,
        createdAt: raw.createdAt,
        counts,
        preferences,
        templates: templates.portable,
        folders,
        conversations,
        personal,
      }),
    )
    readSnapshot(bytes, settings)
    check()
    return { bytes, counts, removedDefaults: templates.removed }
  } catch (e) {
    return safe(e)
  }
}
