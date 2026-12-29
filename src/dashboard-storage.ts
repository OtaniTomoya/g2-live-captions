import type { KeyValueStore } from './config'
import { briefKey, versionKey } from './dashboard-package'

export type DashboardStorage = ReturnType<typeof dashboardStorage>
export const dashboardWarning =
  'ダッシュボードの保存内容を消去できません。Evenアプリでカードを外し、接続を確認して再試行してください。'
export class DashboardCleanupError extends Error {
  constructor() {
    super(dashboardWarning)
  }
}
export const dirtyKey = 'g2DashboardPending'
export function dashboardStorage(
  brief: KeyValueStore,
  version: KeyValueStore,
  marker: KeyValueStore,
  locks: LockManager | undefined,
) {
  const lock = 'g2-dashboard'
  // A runtime without Web Locks can only remove a previous installation's content.
  const cleanup = (work: () => Promise<void>) => (locks ? locks.request(lock, work) : work())
  async function put(store: KeyValueStore, key: string, text: string, stillPending?: () => Promise<boolean>) {
    if (
      (await store.get(key)) !== text &&
      !(await (stillPending ? store.set(key, text, { stillPending }) : store.set(key, text)))
    )
      throw Error()
    if ((await store.get(key, { verifyOnly: true })) !== text) throw Error()
  }
  async function erase() {
    try {
      await put(marker, dirtyKey, '1')
    } finally {
      await remove()
    }
    await put(marker, dirtyKey, '')
  }
  async function remove() {
    try {
      await put(version, versionKey, '')
    } finally {
      await put(brief, briefKey, '')
    }
  }
  async function present() {
    return (await marker.get(dirtyKey)) || (await version.get(versionKey)) || (await brief.get(briefKey))
  }
  async function recover() {
    if (await marker.get(dirtyKey)) await erase()
  }
  return {
    clear: (pending?: () => Promise<boolean>, afterClear?: () => Promise<void>, onlyIfPresent = false) =>
      cleanup(async () => {
        if (onlyIfPresent && !(await present().catch(() => true))) return
        if (pending && !(await pending())) throw Error()
        try {
          await erase()
        } catch {
          throw new DashboardCleanupError()
        }
        await afterClear?.()
      }),
    recover: () => cleanup(recover),
    publish: async (
      snapshot: () => Promise<string>,
      initial?: { prepare: () => Promise<void>; commit: () => Promise<void> },
    ) => {
      if (!locks) throw Error('この端末ではダッシュボードを更新できません')
      await locks.request(lock, async () => {
        await recover()
        await initial?.prepare()
        const value = await snapshot()
        const current = async () => (await snapshot()) === value
        if (!value || new TextEncoder().encode(value).length > 512) throw Error()
        if (
          !initial &&
          (await version.get(versionKey)) === '1' &&
          (await brief.get(briefKey)) === value &&
          (await current())
        )
          return
        try {
          await put(marker, dirtyKey, '1')
          await put(version, versionKey, '')
          if ((await snapshot()) !== value) throw Error()
          await put(brief, briefKey, value, current)
          if ((await snapshot()) !== value) throw Error()
          await put(version, versionKey, '1', current)
          if ((await snapshot()) !== value) throw Error()
          await put(marker, dirtyKey, '')
          if ((await snapshot()) !== value) throw Error()
          await initial?.commit()
        } catch {
          await erase()
          throw Error('表示の更新を中止しました')
        }
      })
    },
  }
}
