import { type AppDB, type Folder, type FolderChange, folderKey, participantName } from './db'
import { fileLimit, textProblem } from './file-text'
import { abortable } from './llm/client'
import { epoch } from './notes'
import { type Result, TaskExpired } from './tasks'

export { fileLimit, textProblem }
export type LocalFile = {
  vaultId?: string
  id: string
  title: string
  createdAt: number
  bytes: number
  folderId?: string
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
  return db.transaction('r', [db.files, db.fileFolders, db.noteEpoch, db.deletion], async () => {
    if (await db.deletion.get('all')) throw new Error()
    return {
      folders: await db.fileFolders.orderBy('key').toArray(),
      generation: await epoch(db),
      items: (await db.files.toArray()).sort((a, b) => b.createdAt - a.createdAt),
    }
  })
}
export function fileBody(db: AppDB, id: string) {
  return db.transaction('r', db.files, db.fileBodies, db.deletion, async () => {
    if (await db.deletion.get('all')) throw new Error()
    const file = await db.files.get(id)
    if (!file) return null
    const data = await db.fileBodies.get(id)
    if (!data) throw new Error()
    return { file, body: data.body, ...(data.kind === 'xlsx' && { kind: data.kind }) }
  })
}
// Called inside the caller's files + fileBodies transaction. Never overwrite either row.
export async function addDocument(
  db: AppDB,
  id: string,
  change: { title: string; body: string; kind?: 'xlsx'; folder?: Folder | null },
  vaultId?: string,
) {
  const title = participantName.safeParse(change.title)
  if (!title.success || textProblem(change.body)) return false

  await db.files.add({
    id,
    ...(vaultId ? { vaultId } : {}),
    title: title.data,
    ...(change.folder && { folderId: change.folder.id }),
    createdAt: Date.now(),
    bytes: new TextEncoder().encode(change.body).length,
  })
  await db.fileBodies.add({ id, body: change.body, ...(change.kind === 'xlsx' && { kind: change.kind }) })
  return true
}
export function changeFile(
  db: AppDB,
  generation: string,
  change: LocalFile | { title: string; body: string; kind?: 'xlsx'; folder?: Folder | null },
  active: () => boolean,
): Promise<Result> {
  return db.transaction(
    'rw',
    [db.files, db.fileFolders, db.fileBodies, db.modeFiles, db.deletion, db.noteEpoch],
    async (): Promise<Result> => {
      if ((await db.deletion.get('all')) || (await epoch(db)) !== generation) return 'changed'
      if (!active()) return 'expired'
      if ('id' in change) {
        const saved = await db.files.get(change.id)
        if (!saved || saved.title !== change.title || saved.folderId !== change.folderId) return 'changed'
        await db.modeFiles.where({ fileId: change.id }).delete()
        await db.files.delete(change.id)
        await db.fileBodies.delete(change.id)
      } else {
        if (change.folder && !(await matches(db, change.folder))) return 'changed'
        if (!(await addDocument(db, crypto.randomUUID(), change))) return 'invalid'
      }
      if (!active()) throw new TaskExpired()
      return 'saved'
    },
  )
}

export const referenceLimit = 5
export function modeLibrary(db: AppDB, modeId: string) {
  return db.transaction(
    'r',
    [db.files, db.fileFolders, db.modes, db.modeFiles, db.noteEpoch, db.deletion],
    async () => {
      if (!(await db.modes.get(modeId))) return null
      const data = await library(db)
      const selected = new Set((await db.modeFiles.where({ modeId }).toArray()).map((row) => row.fileId))
      return { ...data, selected }
    },
  )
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

async function matches(db: AppDB, folder: Folder) {
  const current = await db.fileFolders.get(folder.id)
  return current?.name === folder.name && current?.revision === folder.revision
}
export function changeFileFolder(
  db: AppDB,
  generation: string,
  change: Exclude<FolderChange, { type: 'save' }>,
  active: () => boolean,
): Promise<Result>
export function changeFileFolder(
  db: AppDB,
  generation: string,
  change: FolderChange,
  active: () => boolean,
): Promise<Result | 'duplicate'>
export function changeFileFolder(
  db: AppDB,
  generation: string,
  change: FolderChange,
  active: () => boolean,
): Promise<Result | 'duplicate'> {
  return db.transaction(
    'rw',
    [db.fileFolders, db.files, db.noteEpoch, db.deletion],
    async (): Promise<Result | 'duplicate'> => {
      if ((await db.deletion.get('all')) || (await epoch(db)) !== generation) return 'changed'
      if (!active()) return 'expired'
      const folder = change.type === 'move' ? change.destination : change.before
      if (folder && !(await matches(db, folder))) return 'changed'
      if (change.type === 'save') {
        const name = change.name.trim()
        const key = folderKey(name)
        if (!key) return 'invalid'
        const existing = await db.fileFolders.get({ key })
        if (existing && existing.id !== folder?.id) return 'duplicate'
        await db.fileFolders.put({ id: folder?.id ?? crypto.randomUUID(), name, key, revision: crypto.randomUUID() })
      } else if (change.type === 'delete') {
        await db.files
          .where('folderId')
          .equals(change.before.id)
          .modify((f) => {
            delete f.folderId
          })
        await db.fileFolders.delete(change.before.id)
      } else {
        const ids = change.rows.map((r) => r.id)
        if (!ids.length || new Set(ids).size !== ids.length) return 'changed'
        const documents = await db.files.bulkGet(ids)
        if (
          documents.some((f, i) => !f || f.folderId !== change.rows[i]?.folderId || f.title !== change.rows[i]?.title)
        )
          return 'changed'
        await db.files
          .where('id')
          .anyOf(ids)
          .modify((f) => {
            if (folder) f.folderId = folder.id
            else delete f.folderId
          })
      }
      if (!active()) throw new TaskExpired()
      return 'saved'
    },
  )
}

export async function importOffice(file: File, signal: AbortSignal) {
  signal.throwIfAborted()
  const excel = /[.]xlsx$/i.test(file.name)
  if (!file.size || file.size > 16 * fileLimit || (!excel && !/[.]docx$/i.test(file.name))) throw new Error()
  const worker = excel
    ? new Worker(new URL('./excel-worker.ts', import.meta.url), { type: 'module' })
    : new Worker(new URL('./word-worker.ts', import.meta.url), { type: 'module' })
  try {
    const body = await abortable(
      new Promise<string>((resolve, reject) => {
        worker.onmessage = ({ data }) => (typeof data === 'string' ? resolve(data) : reject(new Error()))
        worker.onmessageerror = () => reject(new Error())
        worker.onerror = (e) => {
          e.preventDefault()
          reject(new Error())
        }
        worker.postMessage(file.slice())
      }),
      signal,
    )
    return { title: participantName.safeParse(file.name).data ?? '', body }
  } finally {
    worker.terminate()
  }
}
