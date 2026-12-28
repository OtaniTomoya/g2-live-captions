import { type AppDB, type MinuteRow, validSessionTitle } from './db'
import { type Recap, type RecapSettings, type Template, templates } from './recap'

const key = (name: string) =>
  name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{Default_Ignorable_Code_Point}\u2800]/gu, '')
    .trim()
export function validTemplate(
  { name, guidance }: Pick<Template, 'name' | 'guidance'>,
  settings: RecapSettings,
  id?: string,
) {
  return (
    !!key(name) &&
    !!key(guidance) &&
    name.length <= 80 &&
    guidance.length <= 1200 &&
    !/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(name + guidance.replace(/\r?\n/g, '')) &&
    ![...templates, ...settings.custom].some((t) => t.id !== id && key(t.name) === key(name))
  )
}
export async function savePreferences(db: AppDB, next: RecapSettings, active: () => boolean) {
  return db.transaction('rw', [db.deletion, db.recapSettings, db.modes], async () => {
    if ((await db.deletion.get('all')) || ((await db.recapSettings.get('preferences'))?.version ?? 0) !== next.version)
      return false
    const ids = new Set([...templates, ...next.custom].map((t) => t.id))
    if (ids.size !== templates.length + next.custom.length || next.custom.some((t) => !validTemplate(t, next, t.id)))
      return false
    const modes = new Set(await db.modes.toCollection().primaryKeys())
    const defaults = next.defaults.filter((d) => modes.has(d.modeId) && ids.has(d.templateId))
    await db.recapSettings.put({ ...next, defaults, version: next.version + 1 })
    if (!active()) throw new Error('expired')
    return true
  })
}
export type Snapshot = {
  postId?: string
  sessionId: string
  revision: number
  generation: string | undefined
  settingsVersion: number
}
export async function stillCurrent(db: AppDB, version: number, snapshot?: Snapshot) {
  if ((await db.deletion.get('all')) || ((await db.recapSettings.get('preferences'))?.version ?? 0) !== version)
    return false
  if (!snapshot) return true
  const row = await db.sessions.get(snapshot.sessionId)
  return (
    !!row &&
    row.endedAt !== null &&
    (!snapshot.postId ||
      (row.post?.id === snapshot.postId && (row.post.phase === 'queued' || row.post.phase === 'sending'))) &&
    (row.transcriptRevision ?? 0) === snapshot.revision &&
    (await db.recaps.get(row.id))?.generation === snapshot.generation
  )
}
export async function publishRecap(db: AppDB, snapshot: Snapshot, recap: Recap, active: () => boolean) {
  return db.transaction('rw', [db.sessions, db.segments, db.recaps, db.deletion, db.recapSettings], async () => {
    if (
      recap.sessionId !== snapshot.sessionId ||
      recap.revision !== snapshot.revision ||
      !(await stillCurrent(db, snapshot.settingsVersion, snapshot))
    )
      return false
    const sources = recap.points.flatMap((p) => p.sources)
    const rows = await db.segments.bulkGet(sources.map((s) => s.id))
    if (
      !sources.length ||
      !sources.every(({ start, quote }, i) => {
        const row = rows[i]
        return (
          row?.sessionId === snapshot.sessionId &&
          (row.editedText ?? row.text).slice(start, start + quote.length) === quote
        )
      }) ||
      !active()
    )
      return false
    await db.recaps.put(recap)
    if ((await db.sessions.get(snapshot.sessionId))?.speakerRecapPending)
      await db.sessions.update(snapshot.sessionId, { speakerRecapPending: undefined })
    if (snapshot.postId) {
      const first =
        recap.points.find((p) => p.kind === 'overview') ??
        recap.points.find((p) => p.kind === 'key') ??
        recap.points.find((p) => p.kind !== 'uncertain')
      const chars = Array.from(first?.text.split(/[。！？\n]/u)[0]?.trim() ?? '')
      const title = chars.length > 60 ? chars.slice(0, 59).join('') + '…' : chars.join('')
      await db.sessions.update(snapshot.sessionId, {
        'post.phase': 'done',
        ...((await db.sessions.get(snapshot.sessionId))?.post?.memory && {
          'post.memory.generation': recap.generation,
        }),
        ...(title && validSessionTitle(title) && { 'post.title': title }),
      })
    }
    if (!active()) throw new Error('expired')
    return true
  })
}
export function sameAction(m: MinuteRow, recap: Recap, point: Recap['points'][number]) {
  return (
    m.kind === 'todo' &&
    m.text === point.text &&
    m.accepted?.revision === recap.revision &&
    JSON.stringify(m.accepted.sources) === JSON.stringify(point.sources)
  )
}
export async function acceptAction(db: AppDB, recap: Recap, index: number, separate: boolean, active: () => boolean) {
  return db.transaction('rw', [db.sessions, db.recaps, db.deletion, db.minutes], async () => {
    const session = await db.sessions.get(recap.sessionId)
    const latest = await db.recaps.get(recap.sessionId)
    const point = latest?.points[index]
    if (
      !session ||
      session.endedAt === null ||
      !latest ||
      latest.generation !== recap.generation ||
      (session.transcriptRevision ?? 0) !== latest.revision ||
      point?.kind !== 'action' ||
      (await db.deletion.get('all')) ||
      !active()
    )
      return 'changed'
    const minutes = (await db.minutes.where('sessionId').equals(session.id).toArray()).filter(
      (m) => m.kind === 'todo' && m.text === point.text,
    )
    const accepted = { revision: latest.revision, sources: point.sources }
    if (minutes.some((m) => sameAction(m, latest, point))) return 'existing'
    if (minutes.length && !separate) return 'confirm'
    await db.minutes.add({ sessionId: session.id, at: latest.at, kind: 'todo', text: point.text, answer: '', accepted })
    if (!active()) throw new Error('expired')
    return 'added'
  })
}
