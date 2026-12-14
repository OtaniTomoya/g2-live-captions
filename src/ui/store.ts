import {
  type KeyValueStore,
  loadSettings,
  parseSettings,
  SETTINGS_STORAGE_KEY,
  type Settings,
  saveSettings,
} from '../config'
import {
  type AppDB,
  deleteAllData,
  deleteMode,
  deleteSession,
  listSessions,
  loadModes,
  reorderModes,
  type SessionRow,
  saveMode,
} from '../db'
import type { Mode } from '../modes'

/** App data the phone UI reads and writes through config/db (SPEC §8, §10, §11). */
export interface AppData {
  readonly settings: Settings
  readonly modes: readonly Mode[]
  /** null on read failure, undefined while retrying. */
  readonly sessions: readonly SessionRow[] | null | undefined
}

export class AppStore {
  private data: AppData
  private readonly listeners = new Set<() => void>()

  private constructor(
    private readonly kv: KeyValueStore,
    readonly db: AppDB,
    initial: AppData,
  ) {
    this.data = initial
  }

  static async open(kv: KeyValueStore, db: AppDB): Promise<AppStore> {
    const settings = await loadSettings(kv)
    const [modes, sessions] = await Promise.all([loadModes(db), listSessions(db)])
    return new AppStore(kv, db, { settings, modes, sessions })
  }

  get(): AppData {
    return this.data
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private set(patch: Partial<AppData>): void {
    this.data = { ...this.data, ...patch }
    for (const fn of [...this.listeners]) fn()
  }

  /** Settings writes run one at a time so each update sees the previous one's committed result. */
  private settingsQueue: Promise<unknown> = Promise.resolve()

  private queueSettings(task: () => Promise<void>): Promise<void> {
    const p = this.settingsQueue.then(task)
    this.settingsQueue = p.catch(() => undefined)
    return p
  }

  /** Validates + persists; throws (store untouched) when saveSettings refuses. */
  saveSettings(next: Settings): Promise<void> {
    return this.queueSettings(async () => {
      await saveSettings(this.kv, next)
      this.set({ settings: next })
    })
  }

  /** `fn` runs against the latest committed settings, after every earlier queued write settled. */
  update(fn: (s: Settings) => Settings): Promise<void> {
    return this.queueSettings(async () => {
      const next = fn(this.data.settings)
      await saveSettings(this.kv, next)
      this.set({ settings: next })
    })
  }

  async saveMode(m: Mode): Promise<void> {
    await saveMode(this.db, m)
    this.set({ modes: await loadModes(this.db) })
  }

  async deleteMode(id: string): Promise<void> {
    await deleteMode(this.db, id)
    const modes = await loadModes(this.db)
    this.set({ modes })
    if (this.data.settings.activeModeId === id && modes[0])
      await this.update((s) => ({ ...s, activeModeId: modes[0]?.id ?? s.activeModeId }))
  }

  async reorderModes(ids: readonly string[]): Promise<void> {
    await reorderModes(this.db, ids)
    this.set({ modes: await loadModes(this.db) })
  }

  private sessionsRead = 0

  /** Only the latest refresh may publish a list, including after End or deletion. */
  async refreshSessions(): Promise<void> {
    const read = ++this.sessionsRead
    if (this.data.sessions === null) this.set({ sessions: undefined })
    const sessions = await listSessions(this.db).catch(() => null)
    if (read === this.sessionsRead) this.set({ sessions })
  }

  async deleteSession(id: string): Promise<void> {
    await deleteSession(this.db, id)
    if (this.data.sessions) this.set({ sessions: this.data.sessions.filter((s) => s.id !== id) })
    await this.refreshSessions()
  }

  /** データ削除 (I-146): sessions, modes, usage, settings and keys. Built-in modes are re-seeded. */
  deleteAll(): Promise<void> {
    // Queued with settings writes so a pending auto-save cannot re-write keys after the clear.
    return this.queueSettings(async () => {
      await deleteAllData(this.db)
      ++this.sessionsRead
      this.set({ sessions: [] })
      const ok = await this.kv.set(SETTINGS_STORAGE_KEY, '')
      if (!ok) throw new Error('設定を消去できませんでした。アプリを開き直してください。')
      const modes = await loadModes(this.db)
      this.set({ settings: parseSettings(''), modes })
    })
  }
}
