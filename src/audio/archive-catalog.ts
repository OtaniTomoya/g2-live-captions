import { archiveId } from '../archive-protocol'
import type { AppDB } from '../db'
import { ArchiveFailure, type ArchiveService, audioService, type RemoteInterval } from './archive-client'
import { removePendingRecording } from './archive-groups'

export type RecordingGroup = { id: string; rows: RemoteInterval[]; pending: boolean; local: boolean }
export type ArchiveCatalog = Awaited<ReturnType<typeof loadCatalog>>

export async function loadCatalog(db: AppDB, service: ArchiveService, signal: AbortSignal, active: () => boolean) {
  const bound = { ...service }
  const api = audioService(bound, signal, active)
  const check = () => {
    if (!active() || signal.aborted) throw new ArchiveFailure('cancelled')
  }
  const available = async () => {
    check()
    if (await db.deletion.count()) throw new ArchiveFailure('cancelled')
    check()
  }
  await available()
  const { revision, intervals } = await api.list()
  const groups = new Map<string, RecordingGroup>()
  const group = (id: string) => {
    const entry: RecordingGroup = groups.get(id) ?? { id, rows: [], local: false, pending: false }
    groups.set(id, entry)
    return entry
  }
  for (const row of intervals) {
    if (!Number.isFinite(new Date(row.expires).getTime())) throw new ArchiveFailure('invalid')
    group(row.group).rows.push(row)
  }
  await db.transaction('r', [db.recordingLinks, db.recordingRemovals, db.deletion], async () => {
    await available()
    for (const link of await db.recordingLinks.bulkGet([...groups.keys()])) {
      if (link?.origin === bound.origin) group(link.group).local = true
    }
    await db.recordingRemovals.each((row) => {
      if (row.origin === bound.origin && archiveId.safeParse(row.group).success) group(row.group).pending = true
    })
  })
  check()
  let used = false

  async function remove(target: string | null) {
    check()
    if (used) throw new ArchiveFailure('changed')
    if (target !== null && !groups.has(target)) throw new ArchiveFailure('invalid')
    used = true
    await available()
    if (
      target !== null &&
      (groups.get(target)?.pending || (await db.recordingRemovals.get(target))?.origin === bound.origin)
    ) {
      await removePendingRecording(db, bound, target, signal, active, revision)
      check()
      return
    }
    const acknowledged = new Set(target === null ? groups.keys() : [target])
    if (target !== null) {
      await api.remove(revision, target)
    } else {
      // A local deletion may have queued an already expired group since the list was loaded.
      await db.recordingRemovals.each((row) => {
        if (row.origin === bound.origin) acknowledged.add(row.group)
      })
      await available()
      await api.wipe(revision)
    }
    await db.transaction('rw', db.recordingRemovals, async () => {
      for (const id of acknowledged) {
        if ((await db.recordingRemovals.get(id))?.origin === bound.origin) await db.recordingRemovals.delete(id)
      }
    })
    check()
  }
  return { groups: [...groups.values()].reverse(), remove }
}

export function archiveMessage(error: unknown, removing: boolean) {
  if (error instanceof ArchiveFailure) {
    switch (error.reason) {
      case 'access':
        return '認証できませんでした。保管先と認証キーを確認してください。'
      case 'changed':
      case 'conflict':
      case 'missing':
        return '録音の一覧が変わりました。もう一度読み込んでください。'
      case 'busy':
        return '保管先の利用回数の上限に達しました。時間をおいてください。'
      case 'cancelled':
        return removing ? '削除を中断しました。一覧で結果を確認してください。' : '読み込みを中断しました。'
      case 'invalid':
        if (!removing) return '録音の一覧を確認できませんでした。'
    }
  }
  if (removing) return '削除の完了を確認できませんでした。もう一度一覧を読み込んでください。'
  return error instanceof ArchiveFailure
    ? '保管先に接続できませんでした。通信を確認してください。'
    : '端末の記録を確認できませんでした。'
}
