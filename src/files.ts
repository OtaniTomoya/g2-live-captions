import { type AppDB, hasVisibleText, participantName } from './db'
import { abortable } from './llm/client'
import { epoch } from './notes'
import { type Result, TaskExpired } from './tasks'

export const fileLimit = 1024 * 1024
export type LocalFile = { id: string; title: string; createdAt: number; bytes: number }
export function textProblem(text: string) {
  if (text.length > fileLimit || new TextEncoder().encode(text).byteLength > fileLimit)
    return '1 MiB以下の資料を選んでください。'
  if (!hasVisibleText(text)) return '本文が空です。'
  if (/[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(text.replace(/[\r\n\t]/g, '')))
    return '本文に使用できない制御文字が含まれています。'
  return ''
}
export async function importText(file: File, signal: AbortSignal) {
  if (!/\.(?:txt|md|markdown|csv)$/i.test(file.name)) throw new Error()
  if (file.size > fileLimit) throw new Error()
  signal.throwIfAborted()
  const bytes = await abortable(file.arrayBuffer(), signal)
  signal.throwIfAborted()
  if (bytes.byteLength !== file.size) throw new Error()
  const body = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  return { title: participantName.safeParse(file.name).data ?? '', body }
}
export function library(db: AppDB) {
  return db.transaction('r', db.files, db.noteEpoch, db.deletion, async () => {
    if (await db.deletion.get('all')) throw new Error()
    return { generation: await epoch(db), items: (await db.files.toArray()).sort((a, b) => b.createdAt - a.createdAt) }
  })
}
export function fileBody(db: AppDB, id: string) {
  return db.transaction('r', db.files, db.fileBodies, db.deletion, async () => {
    if (await db.deletion.get('all')) throw new Error()
    const file = await db.files.get(id)
    if (!file) return null
    const data = await db.fileBodies.get(id)
    if (!data) throw new Error()
    return { file, body: data.body }
  })
}
export function changeFile(
  db: AppDB,
  generation: string,
  change: { id: string } | { title: string; body: string },
  active: () => boolean,
): Promise<Result> {
  return db.transaction(
    'rw',
    [db.files, db.fileBodies, db.modeFiles, db.deletion, db.noteEpoch],
    async (): Promise<Result> => {
      if ((await db.deletion.get('all')) || (await epoch(db)) !== generation) return 'changed'
      if (!active()) return 'expired'
      if ('id' in change) {
        if (!(await db.files.get(change.id))) return 'changed'
        await db.modeFiles.where({ fileId: change.id }).delete()
        await db.files.delete(change.id)
        await db.fileBodies.delete(change.id)
      } else {
        const title = participantName.safeParse(change.title)
        if (!title.success || textProblem(change.body)) return 'invalid'
        const id = crypto.randomUUID()
        await db.files.add({
          id,
          title: title.data,
          createdAt: Date.now(),
          bytes: new TextEncoder().encode(change.body).length,
        })
        await db.fileBodies.add({ id, body: change.body })
      }
      if (!active()) throw new TaskExpired()
      return 'saved'
    },
  )
}

export const referenceLimit = 5
export function modeLibrary(db: AppDB, modeId: string) {
  return db.transaction('r', [db.files, db.modes, db.modeFiles, db.noteEpoch, db.deletion], async () => {
    if (!(await db.modes.get(modeId))) return null
    const data = await library(db)
    const selected = new Set((await db.modeFiles.where({ modeId }).toArray()).map((row) => row.fileId))
    return { ...data, selected }
  })
}
export function setReference(
  db: AppDB,
  generation: string,
  modeId: string,
  fileId: string,
  add: boolean,
  active: () => boolean,
): Promise<Result> {
  return db.transaction(
    'rw',
    [db.files, db.modes, db.modeFiles, db.noteEpoch, db.deletion],
    async (): Promise<Result> => {
      if (
        (await db.deletion.get('all')) ||
        (await epoch(db)) !== generation ||
        !(await db.modes.get(modeId)) ||
        !(await db.files.get(fileId))
      )
        return 'changed'
      const links = await db.modeFiles.where({ modeId }).toArray()
      if (links.some((row) => row.fileId === fileId) === add || (add && links.length >= referenceLimit))
        return 'changed'
      if (!active()) return 'expired'
      if (add) await db.modeFiles.add({ modeId, fileId })
      else await db.modeFiles.where({ modeId, fileId }).delete()
      if (!active()) throw new TaskExpired()
      return 'saved'
    },
  )
}
