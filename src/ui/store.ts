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
  readonly sessions: readonly SessionRow[]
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
    const [settings, modes, sessions] = await Promise.all([loadSettings(kv), loadModes(db), listSessions(db)])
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

  /** Validates + persists; throws (store untouched) when saveSettings refuses. */
  async saveSettings(next: Settings): Promise<void> {
    await saveSettings(this.kv, next)
    this.set({ settings: next })
  }

  async update(fn: (s: Settings) => Settings): Promise<void> {
    await this.saveSettings(fn(this.data.settings))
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

  async refreshSessions(): Promise<void> {
    this.set({ sessions: await listSessions(this.db) })
  }

  async deleteSession(id: string): Promise<void> {
    await deleteSession(this.db, id)
    await this.refreshSessions()
  }

  /** データ削除 (I-146): sessions, modes, usage, settings and keys. Built-in modes are re-seeded. */
  async deleteAll(): Promise<void> {
    await deleteAllData(this.db)
    const ok = await this.kv.set(SETTINGS_STORAGE_KEY, '')
    if (!ok) throw new Error('settings clear failed')
    const [modes, sessions] = await Promise.all([loadModes(this.db), listSessions(this.db)])
    this.set({ settings: parseSettings(''), modes, sessions })
  }
}

/** localStorage-backed store for `npm run dev` outside the Even app. */
export const browserKeyValueStore: KeyValueStore = {
  get: async (k) => localStorage.getItem(k) ?? '',
  set: async (k, v) => {
    localStorage.setItem(k, v)
    return true
  },
}
