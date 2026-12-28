import type { AppDB } from './db'
import { type VaultNote, type VaultOwner, vaultFilename, vaultMarkdown, vaultRows } from './vault'

export type FolderHandle = FileSystemDirectoryHandle & {
  queryPermission: (options: { mode: 'readwrite' }) => Promise<PermissionState>
}
export function folderPicker() {
  const host = window as Window & { showDirectoryPicker?: (options: { mode: 'readwrite' }) => Promise<FolderHandle> }
  const pick = host.showDirectoryPicker
  if (!window.isSecureContext || typeof navigator.locks?.request !== 'function' || typeof pick !== 'function') return
  return () => pick.call(host, { mode: 'readwrite' })
}

const encoder = new TextEncoder()
function bytes(note: VaultNote, owner: VaultOwner) {
  const text = vaultMarkdown(note, owner.settings)
  if (!text || !owner.active()) throw Error()
  return encoder.encode(text)
}
async function matches(file: File, data: Uint8Array) {
  if (file.size !== data.length) return false
  const actual = new Uint8Array(await file.arrayBuffer())
  return actual.length === data.length && actual.every((b, i) => b === data[i])
}
async function status(dir: FolderHandle, name: string, data: Uint8Array) {
  let handle: FileSystemFileHandle
  try {
    handle = await dir.getFileHandle(name)
  } catch (e) {
    if (e instanceof DOMException && e.name === 'NotFoundError') return 'new'
    if (e instanceof DOMException && e.name === 'TypeMismatchError') return 'conflict'
    throw e
  }
  const existing = await handle.getFile()
  if (existing.size === 0) return 'empty'
  return (await matches(existing, data)) ? 'match' : 'conflict'
}
async function permit(dir: FolderHandle, owner: VaultOwner) {
  if (
    !owner.active() ||
    owner.settings.privateMode ||
    (await dir.queryPermission({ mode: 'readwrite' })) !== 'granted' ||
    !owner.active()
  )
    throw Error()
}
export async function scanDirectory(db: AppDB, dir: FolderHandle, owner: VaultOwner) {
  await permit(dir, owner)
  const rows = await vaultRows(db, owner)
  if (!rows.length) throw Error()
  const create: string[] = []
  let same = 0
  let empty = 0
  for (const row of rows) {
    const state = await status(dir, vaultFilename(row), bytes(row, owner))
    if (state === 'new') create.push(row.id)
    if (state === 'match') same++
    if (state === 'empty') empty++
  }
  if (!owner.active()) throw Error()
  return { dir, rows, create, same, empty, conflicts: rows.length - same - empty - create.length }
}
export type DirectoryPlan = Awaited<ReturnType<typeof scanDirectory>>

async function current(db: AppDB, row: VaultNote, owner: VaultOwner) {
  const valid = await db.transaction('r', db.vault, db.deletion, async () => {
    if (await db.deletion.count()) return false
    const saved = await db.vault.get(row.id)
    return (
      saved &&
      vaultMarkdown(saved, owner.settings) === vaultMarkdown(row, owner.settings) &&
      saved.sessionId === row.sessionId
    )
  })
  if (!valid || !owner.active()) throw Error()
}
export async function copyDirectory(
  db: AppDB,
  plan: DirectoryPlan,
  owner: VaultOwner,
  progress?: (written: number, skipped: number) => void,
) {
  return navigator.locks.request('vault-copy', { ifAvailable: true }, async (lock) => {
    if (!lock) throw Error()
    const { dir, rows, create } = plan
    await permit(dir, owner)
    if (JSON.stringify(await vaultRows(db, owner)) !== JSON.stringify(rows)) throw Error()
    let written = 0
    let skipped = 0
    for (const row of rows) {
      if (!create.includes(row.id)) continue
      const name = vaultFilename(row)
      const data = bytes(row, owner)
      await permit(dir, owner)
      await current(db, row, owner)
      if ((await status(dir, name, data)) !== 'new') {
        skipped++
        progress?.(written, skipped)
        continue
      }
      if (!owner.active()) throw Error()
      const file = await dir.getFileHandle(name, { create: true })
      if (!owner.active() || (await file.getFile()).size !== 0) throw Error()
      await current(db, row, owner)
      const options = { mode: 'exclusive', keepExistingData: true }
      const stream = await file.createWritable(options)
      try {
        if (!owner.active() || (await file.getFile()).size !== 0) throw Error()
        await current(db, row, owner)
        await permit(dir, owner)
        await stream.write(data)
        await permit(dir, owner)
        if ((await file.getFile()).size !== 0 || !owner.active()) throw Error()
        await current(db, row, owner)
        await stream.close()
      } catch (e) {
        await stream.abort().catch(() => {})
        throw e
      }
      await permit(dir, owner)
      const saved = await dir.getFileHandle(name)
      if (
        !owner.active() ||
        !(await file.isSameEntry(saved)) ||
        !owner.active() ||
        !(await matches(await saved.getFile(), data))
      )
        throw Error()
      written++
      progress?.(written, skipped)
    }
    if (!owner.active()) throw Error()
    return { written, skipped }
  })
}
