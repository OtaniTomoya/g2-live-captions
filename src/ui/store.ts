import { z } from 'zod'
import { agentIssue } from '../agent'
import { restoreDatabase } from '../backup-commit'
import { dailyForSettings, setDaily } from '../chesly-daily'
import { dailyTarget } from '../chesly-run'
import {
  agentRecord,
  caldavKeyConflict,
  caldavRecord,
  type KeyValueStore,
  llmForUse,
  loadSettings,
  type MicSource,
  newResetId,
  parseSettings,
  resetDocument,
  SETTINGS_STORAGE_KEY,
  type Settings,
  SettingsSchema,
  saveSettings,
  todoistKeyConflict,
  todoistRecord,
  validResetId,
} from '../config'
import { type DashboardAgenda, publishDashboard } from '../dashboard-data'
import { readDashboard, resetDashboard, revokeDashboard } from '../dashboard-permission'
import { bindDashboard, watchDashboard } from '../dashboard-refresh'
import { DashboardCleanupError, dashboardWarning } from '../dashboard-storage'
import {
  type AppDB,
  changeFolder,
  deleteAllData,
  deleteMode,
  deleteSession,
  type Folder,
  type FolderChange,
  listSessions,
  loadModes,
  renameSession,
  reorderModes,
  type SessionRow,
  saveMode,
} from '../db'
import { readDigest, resetMalformedDigest, setDigest } from '../digest-ledger'
import { sameDestination } from '../github-connection'
import { googleTaskAccountCurrent, replaceGoogleTaskAccount } from '../google-task-account'
import { BUILTIN_MODES, type Mode, ModeSchema, sameModeLabel } from '../modes'
import { caldavAccount, todoistAccount } from '../personal-task-account'
import { caldavOrigin, dashboardOrigin } from '../providers'
import type { Retention } from '../retention'
import { REFUSAL } from '../status'
import { type ChoiceReview, reviewChoice } from '../task-choice'
import { todoistCurrent } from '../todoist-account'
import { currentInbox, type InboxSession, matchesInbox } from './chesly-grant'
import type { AppController } from './controller'

const storageEstimate = z.object({ quota: z.number().positive(), usage: z.number().nonnegative() })

/** App data the phone UI reads and writes through config/db (SPEC §8, §10, §11). */
export interface AppData {
  readonly settings: Settings
  readonly lowStorage?: boolean
  readonly pendingLens?: boolean
  readonly pendingAI?: boolean
  readonly pendingMic?: MicSource | null
  readonly folders: readonly Folder[]
  readonly modes: readonly Mode[]
  /** null on read failure, undefined while retrying. */
  readonly sessions: readonly SessionRow[] | null | undefined
}

export const CALDAV_REMOVAL = 'CalDAVのタスクは残ります。専用パスワードをサーバーで失効させてください。'
export const TODOIST_REMOVAL = 'Todoistのタスクは残ります。連携していた場合はTodoistでトークンを失効させてください。'
export const ONEDRIVE_REMOVAL = 'OneDriveを連携していた場合はMicrosoftアカウントでOneDriveの許可を取り消してください。'
export const DELETE_FAILURE = {
  dashboard: dashboardWarning,
  changed: '削除の状態が変わりました。再読み込みして最新の状態を確認してください。',
  prepare: '削除の準備ができませんでした。スマホの空き容量を確認して再試行してください。',
  settings: '設定とキーの削除を確認できません。接続を確認して、もう一度削除してください。',
  data: '設定とキーは削除しました。会話などのデータを削除できませんでした。スマホの空き容量を確認して再試行してください。',
} as const

export function deletionMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  return Object.values(DELETE_FAILURE).find((s) => s === message) ?? DELETE_FAILURE.prepare
}

/** The database owns the pending request. The bridge marker proves this exact settings clear. */
export async function finishDeletion(kv: KeyValueStore, db: AppDB, id: string): Promise<void> {
  const stillPending = async () => (await db.deletion.get('all'))?.id === id
  if (!validResetId(id) || !(await stillPending())) throw new Error(DELETE_FAILURE.prepare)
  try {
    await kv.dashboard?.clear(stillPending)
  } catch {
    throw Error(DELETE_FAILURE.dashboard)
  }
  try {
    const key = SETTINGS_STORAGE_KEY
    const marker = resetDocument(id)
    if ((await kv.get(key)) !== marker) {
      if (!(await stillPending()) || !(await kv.set(key, marker, { reset: true, stillPending }))) throw new Error()
    }
  } catch {
    throw new Error(DELETE_FAILURE.settings)
  }
  try {
    await deleteAllData(db, BUILTIN_MODES, id)
  } catch {
    throw new Error(DELETE_FAILURE.data)
  }
}

export class ExpiredScreen extends Error {
  static readonly text = 'データ削除前の画面からは変更できません。'
  override readonly message = ExpiredScreen.text
}

export const MODE_REMOVED = '選んだモードが削除されました。モードを選び直してください。'
export class DeletedMode extends Error {}
export class DuplicateMode extends Error {
  static text = '同じ分類に同名のモードがあります。名前か分類を変更してください。'
}
export class ConsentChanged extends Error {}
export class ActionsChanged extends Error {}

export type ModeEdits = Partial<Omit<Mode, 'cueTypes' | 'quickActions' | 'order' | 'id' | 'builtin'>> & {
  cueTypes?: Partial<Mode['cueTypes']>
  quickActions?: { before: Mode['quickActions']; after: Mode['quickActions'] }
}

export function actionsChanged(mode: Mode, edits: ModeEdits): boolean {
  const actions = edits.quickActions
  return !!actions && JSON.stringify(actions.before) !== JSON.stringify(mode.quickActions)
}

export function editedMode(mode: Mode, edits: ModeEdits): Mode {
  return {
    ...mode,
    ...edits,
    cueTypes: { ...mode.cueTypes, ...edits.cueTypes },
    quickActions: edits.quickActions?.after ?? mode.quickActions,
  }
}

function sameSummary(a: Settings, b: Settings) {
  return (
    a.privateMode === b.privateMode &&
    a.display.showMinutes === b.display.showMinutes &&
    JSON.stringify(llmForUse(a, 'summary')) === JSON.stringify(llmForUse(b, 'summary'))
  )
}

function sameMemory(a: Settings, b: Settings) {
  const canonical = (s: Settings) => agentRecord.safeParse(s.agents.find((r) => r.id === s.defaultAgentId)).data
  const left = canonical(a)
  return !!left && a.defaultAgentId === b.defaultAgentId && JSON.stringify(left) === JSON.stringify(canonical(b))
}

function sameTodoist(a: Settings['todoist'], b: Settings['todoist']) {
  return a?.generation === b?.generation && a?.apiKey === b?.apiKey
}
function sameCaldav(a: Settings['caldav'], b: Settings['caldav']) {
  return a?.origin === b?.origin && sameTodoist(a, b)
}
function samePersonal(a: Settings, b: Settings) {
  return (
    JSON.stringify(a.digest) === JSON.stringify(b.digest) &&
    JSON.stringify(a.chesly) === JSON.stringify(b.chesly) &&
    JSON.stringify(a.home) === JSON.stringify(b.home) &&
    sameCaldav(a.caldav, b.caldav) &&
    sameTodoist(a.todoist, b.todoist)
  )
}
function sameTasksGrant(a: Settings['googleTasks'], b: Settings['googleTasks']) {
  return a?.generation === b?.generation && a?.origin === b?.origin && a?.envelope === b?.envelope
}

export class AppStore {
  private writingMemory = false
  memoryDestination() {
    const s = this.data.settings
    const row = s.agents.find((a) => a.id === s.defaultAgentId)
    return !this.writingMemory && this.summaryDestination() && row && row.kind !== 'model' && !agentIssue(row, s)
      ? s.memoryConsent
      : undefined
  }
  async vaultSettingsCurrent(settings: Settings) {
    if (this.deletion || settings !== this.data.settings) return false
    const saved = await loadSettings(this.kv, { verifyOnly: true })
    return (
      !this.deletion &&
      settings === this.data.settings &&
      JSON.stringify(SettingsSchema.parse(saved)) ===
        JSON.stringify(SettingsSchema.parse({ ...settings, ...this.startupOverrides }))
    )
  }
  private async connectionCurrent(settings: Settings, unlink = false) {
    return (
      (await this.vaultSettingsCurrent(settings)) &&
      !(unlink ? await this.db.deletion.get('all') : await this.db.deletion.count()) &&
      !this.deletion &&
      settings === this.data.settings
    )
  }
  updateVaultConnection(expected: Settings, active: () => boolean, fn: (s: Settings) => Settings) {
    let next: Settings
    return this.writeSettings(
      () => next,
      false,
      async () => {
        if (!active() || expected !== this.data.settings) throw new ExpiredScreen()
        next ??= fn(expected)
        const unlink =
          expected.privateMode &&
          (['digest', 'chesly', 'home', 'webdav', 'obsidian'] as const).some(
            (k) =>
              expected[k] && next[k] === null && JSON.stringify({ ...expected, [k]: null }) === JSON.stringify(next),
          )
        if (!(await this.connectionCurrent(expected, unlink)) || !active()) throw new ExpiredScreen()
      },
      active,
    )
  }
  async verifyWebdav(settings: Settings, service: 'webdav' | 'obsidian' = 'webdav') {
    const current = settings[service]
    if (!current || settings.privateMode || this.deletion || settings !== this.data.settings) return false
    const saved = await loadSettings(this.kv, { verifyOnly: true })
    return (
      !this.deletion &&
      settings === this.data.settings &&
      !saved.privateMode &&
      saved[service]?.revision === current.revision &&
      saved[service].origin === current.origin &&
      saved[service].apiKey === current.apiKey
    )
  }
  async verifyGithub(settings: Settings) {
    const current = settings.github
    if (!current || settings.privateMode || this.deletion || this.data.settings !== settings) return false
    const saved = await loadSettings(this.kv, { verifyOnly: true })
    return (
      !this.deletion &&
      this.data.settings === settings &&
      !saved.privateMode &&
      saved.github?.revision === current.revision &&
      saved.github.apiKey === current.apiKey &&
      sameDestination(saved.github.destination, current.destination) &&
      sameDestination(saved.github.actionsDisabledFor, current.actionsDisabledFor)
    )
  }
  async verifyHindsight(settings: Settings) {
    if (!settings.hindsight || settings.privateMode || this.deletion || this.data.settings !== settings) return false
    const saved = await loadSettings(this.kv, { verifyOnly: true })
    return (
      !this.deletion &&
      this.data.settings === settings &&
      !saved.privateMode &&
      saved.hindsight?.revision === settings.hindsight.revision &&
      saved.hindsight.origin === settings.hindsight.origin &&
      saved.hindsight.bank === settings.hindsight.bank &&
      saved.hindsight.apiKey === settings.hindsight.apiKey
    )
  }

  async verifyMemory(id: string) {
    if (this.memoryDestination() !== id) return false
    const saved = await loadSettings(this.kv, { verifyOnly: true })
    if ((await this.db.memoryGrants.get('agent'))?.generation !== id) return false
    return (
      this.memoryDestination() === id &&
      saved.memoryConsent === id &&
      sameMemory(saved, this.data.settings) &&
      saved.caps.dailyCalls === this.data.settings.caps.dailyCalls &&
      !saved.privateMode &&
      saved.display.showMinutes
    )
  }

  private readonly launchGeneration = newResetId()
  private writingSummary = false
  private savingMinutes = false
  summaryDestination() {
    const s = this.data.settings
    return !this.savingMinutes &&
      !this.writingSummary &&
      !this.deletion &&
      !s.privateMode &&
      s.display.showMinutes &&
      llmForUse(s, 'summary')
      ? (s.summaryGeneration ?? this.launchGeneration)
      : undefined
  }
  async verifyDestination(id: string) {
    if (this.summaryDestination() !== id) return false
    const saved = await loadSettings(this.kv, { verifyOnly: true })
    return (
      this.summaryDestination() === id &&
      (saved.summaryGeneration ?? this.launchGeneration) === id &&
      saved.caps.dailyCalls === this.data.settings.caps.dailyCalls &&
      sameSummary(saved, this.data.settings)
    )
  }

  private data: AppData
  private readonly listeners = new Set<() => void>()

  private constructor(
    private readonly kv: KeyValueStore,
    readonly db: AppDB,
    initial: AppData,
    // Compare with persisted values until a successful local write replaces them.
    // Never use these fields for permission decisions or to construct a write.
    private startupOverrides: Partial<Pick<Settings, 'memoryConsent' | 'privateMode' | 'debugLog'>>,
  ) {
    this.data = initial
  }

  static async open(kv: KeyValueStore, db: AppDB): Promise<AppStore> {
    const saved = await loadSettings(kv)
    const { memoryConsent, privateMode, debugLog } = saved
    if (
      saved.memoryConsent &&
      (saved.privateMode ||
        !saved.display.showMinutes ||
        (await db.memoryGrants.get('agent'))?.generation !== saved.memoryConsent)
    )
      saved.memoryConsent = undefined
    // An unverified opt-out can have reached native storage even when its read-back failed.
    const settings = (await db.deletion.get('privacy')) ? { ...saved, privateMode: true, debugLog: false } : saved
    const [modes, sessions, folders] = await Promise.all([
      loadModes(db),
      listSessions(db),
      db.folders.orderBy('key').toArray(),
    ])
    return new AppStore(kv, db, { settings, modes, sessions, folders }, { memoryConsent, privateMode, debugLog })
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

  private deletion: string | null = null
  private prepared = false
  private deleting = false

  private queueSettings<T>(task: () => Promise<T>, erase = false): Promise<T> {
    if (this.deletion && !erase) return Promise.reject(new ExpiredScreen())
    const p = this.settingsQueue.then(task)
    this.settingsQueue = p.catch(() => undefined)
    return p
  }

  private async persistSettings(settings: Settings, checked = false, active?: () => boolean) {
    // Settings share one native record. A stale screen must not resurrect a removed
    // token or erase a newer connection when it writes an unrelated preference.
    if (!checked && !samePersonal(await loadSettings(this.kv, { verifyOnly: true }), this.data.settings))
      throw new ExpiredScreen()
    const before = this.data.settings
    if (before.digest || settings.digest) {
      const changed = JSON.stringify(before.digest) !== JSON.stringify(settings.digest)
      if (changed && settings.digest && before.digest?.revision === settings.digest.revision) throw new ExpiredScreen()
      const row = await readDigest(this.db).catch((error) => {
        if (!(error instanceof z.ZodError)) throw error
        return resetMalformedDigest(this.db, () => true)
      })
      const target = await dailyTarget(settings)
      if (
        changed ||
        before.privateMode !== settings.privateMode ||
        JSON.stringify(before.chesly) !== JSON.stringify(settings.chesly) ||
        target !== (await dailyTarget(before)) ||
        (row?.grant &&
          (row.grant.service !== settings.digest?.revision ||
            row.grant.zone !== settings.digest.connection.zone ||
            row.grant.revision !== settings.chesly?.revision ||
            row.grant.target !== target))
      )
        await setDigest(this.db, row?.generation, null, () => true)
    }
    if (this.data.settings.chesly) {
      const row = await dailyForSettings(this.db)
      if (
        row?.grant &&
        (row.grant.revision !== settings.chesly?.revision || row.grant.target !== (await dailyTarget(settings)))
      )
        await setDaily(this.db, row.generation, null, () => true)
    }
    await saveSettings(this.kv, settings, active)
    this.startupOverrides = {}
  }

  /** `fn` runs against the latest committed settings, after every earlier queued write settled. */
  update(fn: (s: Settings) => Settings, active?: () => boolean): Promise<void> {
    return this.writeSettings(fn, false, undefined, active)
  }
  grantMemory(expected: Settings, active: () => boolean = () => true) {
    return this.writeSettings((s) => {
      if (!active() || s !== expected || !this.summaryDestination()) throw new ExpiredScreen()
      const row = s.agents.find((a) => a.id === s.defaultAgentId)
      if (!row || row.kind === 'model' || agentIssue(row, s)) throw new ExpiredScreen()
      return { ...s, memoryConsent: newResetId() }
    }, true)
  }
  private writeSettings(
    fn: (s: Settings) => Settings,
    grant = false,
    guard?: () => Promise<void>,
    active: () => boolean = () => true,
  ): Promise<void> {
    return this.queueSettings(async () => {
      if (guard) await guard()
      const proposed = fn(this.data.settings)
      let memoryConsent =
        !proposed.privateMode &&
        proposed.display.showMinutes &&
        proposed.defaultAgentId &&
        sameMemory(this.data.settings, proposed)
          ? proposed.memoryConsent
          : undefined
      if (
        memoryConsent &&
        !grant &&
        (memoryConsent !== this.data.settings.memoryConsent ||
          (await this.db.memoryGrants.get('agent'))?.generation !== memoryConsent)
      )
        memoryConsent = undefined
      const changed = !sameSummary(this.data.settings, proposed)
      const next = {
        ...proposed,
        memoryConsent,
        ...(proposed.privateMode && { debugLog: false }),
        summaryGeneration: changed ? newResetId() : (this.data.settings.summaryGeneration ?? this.launchGeneration),
      }
      this.writingMemory = memoryConsent !== this.data.settings.memoryConsent
      this.writingSummary = changed
      try {
        if (this.writingMemory && !grant)
          await this.db.transaction('rw', this.db.memoryGrants, this.db.deletion, async () => {
            if ((await this.db.memoryGrants.get('agent'))?.generation === this.data.settings.memoryConsent)
              await this.db.memoryGrants.clear()
          })
        if (next.obsidian?.revision !== this.data.settings.obsidian?.revision)
          await this.db.transaction('rw', this.db.obsEpoch, this.db.obsGrants, async () => {
            await this.db.obsEpoch.put({ id: 'current', revision: next.obsidian?.revision ?? null })
            await this.db.obsGrants.clear()
          })
        if (next.webdav?.revision !== this.data.settings.webdav?.revision)
          await this.db.transaction('rw', this.db.davEpoch, this.db.davGrants, async () => {
            await this.db.davEpoch.put({ id: 'current', revision: next.webdav?.revision ?? null })
            await this.db.davGrants.clear()
          })
        const previous = this.data.settings.github
        if (next.github?.revision !== previous?.revision)
          await this.db.transaction('rw', this.db.githubEpoch, this.db.githubGrants, async () => {
            await this.db.githubEpoch.put({ id: 'current', revision: next.github?.revision ?? null })
            await this.db.githubGrants.clear()
          })
        const baseline = this.data.settings
        const todoistChanged = !sameTodoist(baseline.todoist, next.todoist)
        const caldavChanged = !sameCaldav(baseline.caldav, next.caldav)
        const changed = todoistChanged || caldavChanged
        const service = caldavChanged ? 'caldav' : 'todoist'
        const account = caldavChanged ? caldavAccount : todoistAccount
        if (changed) {
          if (
            !active() ||
            (todoistChanged && caldavChanged) ||
            (baseline[service] && next[service]) ||
            (next[service] && next.privateMode) ||
            (todoistChanged &&
              next.todoist &&
              (!todoistRecord.safeParse(next.todoist).success || todoistKeyConflict(next.todoist.apiKey, next))) ||
            (caldavChanged &&
              next.caldav &&
              (!caldavRecord.safeParse(next.caldav).success ||
                next.caldav.origin !== caldavOrigin() ||
                caldavKeyConflict(next.caldav.apiKey, next)))
          )
            throw new ExpiredScreen()
          const epoch = caldavChanged ? this.db.caldavEpoch : this.db.todoistEpoch
          const revision = (await epoch.get('current'))?.revision ?? null
          if (!samePersonal(await loadSettings(this.kv, { verifyOnly: true }), baseline)) throw new ExpiredScreen()
          if (revision !== null || baseline[service]) await account.replace(this.db, revision, null, active)
        }
        const previousTasks = this.data.settings.googleTasks
        const tasksChanged = previousTasks?.generation !== next.googleTasks?.generation
        if (tasksChanged) {
          const revision = (await this.db.googleTasksEpoch.get('current'))?.revision ?? null
          const persisted = await loadSettings(this.kv, { verifyOnly: true })
          const saved = persisted.googleTasks
          if (!sameTasksGrant(saved, previousTasks) || !samePersonal(persisted, baseline)) throw new ExpiredScreen()
          if (revision !== null || previousTasks) await replaceGoogleTaskAccount(this.db, revision, null, () => true)
        }
        const optOut = this.data.settings.privateMode && !next.privateMode
        const id = optOut ? newResetId() : null
        if (id) await this.db.deletion.put({ scope: 'privacy', id })
        if (guard) await guard()
        if (changed && !active()) throw new ExpiredScreen()
        const persist = () => this.persistSettings(next, tasksChanged || changed)
        if (next.privateMode && !this.data.settings.privateMode && this.kv.dashboard) {
          let writing = false
          try {
            await resetDashboard(this.db, this.kv.dashboard, undefined, async () => {
              writing = true
              await persist()
            })
          } catch (error) {
            if (!writing) throw new DashboardCleanupError()
            throw error
          }
        } else if (changed && next[service]) {
          try {
            await this.persistSettings(next, tasksChanged || changed)
            const saved = await loadSettings(this.kv, { verifyOnly: true })
            if (!samePersonal(saved, next)) throw new ExpiredScreen()
            await account.replace(this.db, null, next[service].generation, active)
          } catch (error) {
            // The native bridge also compares its last verified document before writing.
            if (guard) {
              const saved = await loadSettings(this.kv, { verifyOnly: true })
              if (caldavChanged ? sameCaldav(saved.caldav, next.caldav) : sameTodoist(saved.todoist, next.todoist)) {
                // Keep the in-memory baseline (including unset summaryGeneration) usable for a retry.
                const unchanged =
                  JSON.stringify(SettingsSchema.parse(saved)) === JSON.stringify(SettingsSchema.parse(next))
                await this.persistSettings(unchanged ? this.data.settings : { ...saved, [service]: null }, true)
              }
            }
            throw error
          }
        } else
          await this.persistSettings(
            next,
            tasksChanged || changed,
            next.digest !== baseline.digest || next.chesly !== baseline.chesly || next.home !== baseline.home
              ? active
              : undefined,
          )
        if (tasksChanged && next.googleTasks) {
          const persisted = await loadSettings(this.kv, { verifyOnly: true })
          const saved = persisted.googleTasks
          if (!saved || !sameTasksGrant(saved, next.googleTasks)) throw new ExpiredScreen()
          await replaceGoogleTaskAccount(this.db, null, saved.generation, () => true)
        }
        if (grant && memoryConsent) {
          const generation = memoryConsent
          await this.db.transaction('rw', this.db.memoryGrants, this.db.deletion, async () => {
            if (await this.db.deletion.count()) throw new ExpiredScreen()
            await this.db.memoryGrants.put({ id: 'agent', generation })
          })
        }
        if (id)
          await this.db.transaction('rw', this.db.deletion, async () => {
            if ((await this.db.deletion.get('privacy'))?.id !== id) throw new ExpiredScreen()
            await this.db.deletion.delete('privacy')
          })
        this.writingMemory = false
        this.writingSummary = false
        this.set({ settings: next })
      } finally {
        this.writingMemory = false
        this.writingSummary = false
      }
    })
  }

  async saveConversationAI(field: 'showSupport' | 'showMinutes', value: boolean): Promise<void> {
    if (this.data.pendingAI) throw new Error(REFUSAL.aiSaving)
    this.savingMinutes = field === 'showMinutes'
    this.set({ pendingAI: true })
    try {
      await this.update((s) => ({ ...s, display: { ...s.display, [field]: value } }))
    } finally {
      this.savingMinutes = false
      this.set({ pendingAI: false })
    }
  }

  private async saveLensOff(value: boolean): Promise<void> {
    if (this.data.pendingLens) throw new Error('グラス表示の設定を保存中です。')
    this.set({ pendingLens: true })
    try {
      await this.update((s) => ({ ...s, lensOff: value }))
    } finally {
      this.set({ pendingLens: false })
    }
  }

  /** Reserve the selection before the queued write, including across tabs and glasses starts. */
  private async saveMic(mic: MicSource, modeId?: string): Promise<void> {
    if (this.data.pendingMic) throw new Error(REFUSAL.micSaving)
    this.set({ pendingMic: mic })
    try {
      await this.update((s) => {
        if (modeId !== undefined && !this.data.modes.some((m) => m.id === modeId)) throw new Error(MODE_REMOVED)
        return { ...s, mic, activeModeId: modeId ?? s.activeModeId }
      })
    } finally {
      this.set({ pendingMic: null })
    }
  }

  /** A failed list read must roll back the edit before we offer a retry. */
  private async changeModes(write: () => Promise<void>): Promise<void> {
    const modes = await this.db.transaction(
      'rw',
      [
        this.db.modes,
        this.db.modeFiles,
        this.db.voices,
        this.db.githubGrants,
        this.db.davGrants,
        this.db.obsGrants,
        this.db.folderGrants,
      ],
      async () => {
        await write()
        return loadModes(this.db)
      },
    )
    this.set({ modes })
  }

  private setInboxes(settings: Settings, mode: Mode, grant: Mode['inboxes'], active: () => boolean) {
    return this.queueSettings(async () => {
      if (!active() || !(await this.connectionCurrent(settings, !grant)) || !active()) throw new ExpiredScreen()
      if (grant && (settings.privateMode || !settings.chesly || grant.revision !== settings.chesly.revision))
        throw new ConsentChanged()
      const modes = await this.db.transaction('rw', [this.db.modes, this.db.deletion], async () => {
        const row = ModeSchema.parse(await this.db.modes.get(mode.id))
        if (
          JSON.stringify(row) !== JSON.stringify(mode) ||
          (grant ? await this.db.deletion.count() : await this.db.deletion.get('all')) ||
          !active()
        )
          throw new ExpiredScreen()
        const next = ModeSchema.parse({ ...row, inboxes: grant })
        if (grant && !next.inboxes) throw new ConsentChanged()
        await this.db.modes.update(mode.id, { inboxes: next.inboxes })
        const result = await loadModes(this.db)
        if (!active()) throw new ExpiredScreen()
        return result
      })
      this.set({ modes })
    })
  }
  saveMode(m: Mode, edits?: ModeEdits, generated = false): Promise<void> {
    const editing = edits !== undefined || this.data.modes.some((x) => x.id === m.id)
    return this.queueSettings(() =>
      this.changeModes(async () => {
        if (generated && (await loadModes(this.db)).some((x) => x.id === m.id || sameModeLabel(x, m)))
          throw new DuplicateMode()
        const note = edits ? edits.vaultAuto : m.vaultAuto
        if (note && (generated || this.data.settings.privateMode || m.noSave || note.mode !== m.id))
          throw new ConsentChanged()
        const grant = edits ? edits.hindsight : m.hindsight
        if (grant && (this.data.settings.privateMode || grant.revision !== this.data.settings.hindsight?.revision))
          throw new ConsentChanged()
        if (!editing) {
          if ((grant || note) && (await this.db.modes.get(m.id))) throw new DuplicateMode()
          return saveMode(this.db, { ...m, inboxes: undefined })
        }
        const current = await this.db.modes.get(m.id)
        if (!current) throw new DeletedMode()
        // A second editor may have opened while an earlier 保存しない change was pending.
        if (edits && actionsChanged(current, edits)) throw new ActionsChanged()
        const next = edits ? editedMode(current, edits) : { ...m, order: current.order }
        if (
          grant &&
          (next.name !== m.name ||
            next.noSave ||
            current.hindsight?.consent !== this.data.modes.find((x) => x.id === m.id)?.hindsight?.consent)
        )
          throw new ConsentChanged()
        if (
          note &&
          (next.name !== m.name ||
            next.noSave ||
            current.vaultAuto?.consent !== this.data.modes.find((x) => x.id === m.id)?.vaultAuto?.consent)
        )
          throw new ConsentChanged()
        await saveMode(this.db, { ...next, inboxes: current.inboxes })
      }),
    )
  }

  deleteMode(id: string): Promise<'deleted' | 'selectionFailed'> {
    return this.queueSettings(async () => {
      await this.changeModes(() => deleteMode(this.db, id))
      const { modes } = this.data
      if (this.data.settings.activeModeId === id && modes[0]) {
        const settings = { ...this.data.settings, activeModeId: modes[0].id }
        // The deletion is committed even if the separate native settings write fails.
        try {
          await this.persistSettings(settings)
        } catch {
          return 'selectionFailed'
        }
        this.set({ settings })
      }
      return 'deleted'
    })
  }

  reorderModes(ids: readonly string[], before = this.data.modes.map((m) => m.id)): Promise<void> {
    return this.queueSettings(async () => {
      const requested = new Set(ids)
      const { modes } = this.data
      if (
        requested.size !== ids.length ||
        modes.length !== ids.length ||
        modes.some((m, i) => before[i] !== m.id || !requested.has(m.id))
      )
        throw new Error('モードの一覧が変わりました。')
      await this.changeModes(() => reorderModes(this.db, ids))
    })
  }

  private sessionsRead = 0

  /** Only the latest refresh may publish a list, including after End or deletion. */
  async refreshSessions(): Promise<void> {
    if (this.deletion) return
    const read = ++this.sessionsRead
    if (this.data.sessions === null) this.set({ sessions: undefined })
    const result = await Promise.all([listSessions(this.db), this.db.folders.orderBy('key').toArray()]).catch(
      () => null,
    )
    if (read === this.sessionsRead) this.set(result ? { sessions: result[0], folders: result[1] } : { sessions: null })
  }

  async renameSession(id: string, before: string | undefined, draft: string): Promise<boolean> {
    if (this.deletion) throw new ExpiredScreen()
    const saved = await renameSession(this.db, id, before, draft)
    await this.refreshSessions()
    return saved
  }

  async deleteSession(id: string): Promise<void> {
    if (this.deletion) throw new ExpiredScreen()
    await deleteSession(this.db, id)
    if (this.data.sessions) this.set({ sessions: this.data.sessions.filter((s) => s.id !== id) })
    await this.refreshSessions()
  }

  private estimateVersion = 0

  /** An unmounted tab or a late modal callback must never save its draft after a reset. */
  forScreens(active: () => boolean) {
    const edit = <T>(fn: () => Promise<T>) => (active() ? fn() : Promise.reject(new ExpiredScreen()))
    return {
      active,
      observeDashboard: (controller: AppController, warn: (reason?: 'stale') => void, agenda?: DashboardAgenda) => {
        const native = this.kv.dashboard
        const origin = dashboardOrigin()
        if (!native || !origin || typeof navigator.locks?.request !== 'function') return
        const get = () => this.data.settings
        return bindDashboard(
          controller,
          get,
          (fn) => this.subscribe(fn),
          (signal) =>
            watchDashboard(
              this.db,
              native,
              origin,
              get,
              (settings) => this.vaultSettingsCurrent(settings),
              signal,
              warn,
              agenda,
            ),
        )
      },
      dashboardAvailable: () =>
        !!this.kv.dashboard && typeof navigator.locks?.request === 'function' && !!dashboardOrigin(),
      enableDashboard: (
        expected: string | undefined,
        origin: string,
        tasks: boolean,
        recap: boolean,
        owned: () => boolean,
        event?: { generation: string; agenda: DashboardAgenda },
      ) =>
        edit(async () => {
          const settings = this.data.settings
          if (
            !this.kv.dashboard ||
            settings.privateMode ||
            (!tasks && !recap && !event) ||
            (event && event.generation !== settings.calendar?.generation)
          )
            throw Error()
          const grant = {
            id: 'current',
            state: 'active',
            generation: crypto.randomUUID(),
            origin,
            tasks,
            recap,
            ...(event && { calendar: event.generation }),
          } as const
          const current = () =>
            active() &&
            owned() &&
            !this.deletion &&
            settings === this.data.settings &&
            origin === dashboardOrigin() &&
            !document.hidden
          await publishDashboard(
            this.db,
            this.kv.dashboard,
            settings,
            grant,
            current,
            () => this.vaultSettingsCurrent(settings),
            { expected },
            event?.agenda,
          )
        }),
      disableDashboard: (generation: string, expected: 'pending' | 'active') =>
        edit(async () => {
          if (!this.kv.dashboard) throw Error()
          const settings = this.data.settings
          await revokeDashboard(
            this.db,
            this.kv.dashboard,
            generation,
            async () =>
              active() &&
              (await readDashboard(this.db))?.state === expected &&
              (await this.vaultSettingsCurrent(settings)) &&
              active(),
          )
        }),
      refreshDashboard: (generation: string, owned: () => boolean, agenda?: DashboardAgenda) =>
        edit(async () => {
          const settings = this.data.settings
          const grant = await readDashboard(this.db)
          if (!this.kv.dashboard || grant?.state !== 'active' || grant.generation !== generation) throw Error()
          const current = () =>
            active() &&
            owned() &&
            !this.deletion &&
            settings === this.data.settings &&
            grant.origin === dashboardOrigin() &&
            !document.hidden
          await publishDashboard(
            this.db,
            this.kv.dashboard,
            settings,
            grant,
            current,
            () => this.vaultSettingsCurrent(settings),
            undefined,
            agenda,
          )
        }),
      refreshStorage: async () => {
        if (!active() || document.hidden) return
        const version = ++this.estimateVersion
        try {
          const estimate = await navigator.storage.estimate()
          if (!active() || version !== this.estimateVersion) return
          const parsed = storageEstimate.safeParse(estimate)
          if (!parsed.success) return
          const { quota, usage } = parsed.data
          const lowStorage = quota - usage <= (this.data.lowStorage ? 12 : 10) * 1024 * 1024
          if (lowStorage !== !!this.data.lowStorage) this.set({ lowStorage })
        } catch {
          // The WebView may not expose an estimate. Actual write errors are reported separately.
        }
      },
      db: this.db,
      restoreBackup: (
        bytes: Uint8Array,
        settings: Settings,
        owned: () => boolean,
        signal: AbortSignal,
        approval: () => Settings | undefined,
        policy: Retention | undefined,
      ) =>
        edit(() =>
          this.queueSettings(async () => {
            const current = () => active() && owned() && !this.deletion && this.data.settings === settings
            await restoreDatabase(this.db, bytes, settings, current, signal, approval, policy)
            try {
              if (this.deletion) return false
              const modes = await loadModes(this.db)
              if (this.deletion) return false
              this.set({ modes })
              await this.refreshSessions()
              return !this.deletion && Array.isArray(this.data.sessions)
            } catch {
              return false
            }
          }),
        ),
      get: () => this.get(),
      approveDigest: (
        settings: Settings,
        expected: string | undefined,
        grant: NonNullable<import('../digest-ledger').DigestLedger['grant']>,
        current: () => boolean,
      ) =>
        this.queueSettings(async () => {
          const valid = () => active() && current() && this.data.settings === settings && !this.data.pendingAI
          if (
            !valid() ||
            !settings.digest ||
            settings.privateMode ||
            grant.service !== settings.digest.revision ||
            grant.zone !== settings.digest.connection.zone ||
            grant.revision !== settings.chesly?.revision ||
            grant.target !== (await dailyTarget(settings)) ||
            !(await this.connectionCurrent(settings))
          )
            throw new ExpiredScreen()
          await setDigest(this.db, expected, grant, valid)
        }),
      approveDaily: (
        settings: Settings,
        expected: string | undefined,
        grant: NonNullable<import('../chesly-daily').DailyLedger['grant']>,
        current: () => boolean,
      ) =>
        this.queueSettings(async () => {
          const valid = () => active() && current() && this.data.settings === settings && !this.data.pendingAI
          if (
            !valid() ||
            grant.revision !== settings.chesly?.revision ||
            grant.target !== (await dailyTarget(settings)) ||
            !(await this.connectionCurrent(settings))
          )
            throw new ExpiredScreen()
          await setDaily(this.db, expected, grant, valid)
        }),
      verifyChesly: async (settings: Settings, live: InboxSession | null) => {
        if (!active() || settings.privateMode || !settings.chesly || !(await this.connectionCurrent(settings)))
          return false
        if (
          live &&
          (!matchesInbox(
            live.mode,
            this.data.modes.find((m) => m.id === live.mode.id),
          ) ||
            !(await currentInbox(this.db, settings, live)))
        )
          return false
        return active() && this.data.settings === settings
      },
      verifyBookmark: async (settings: Settings, service: keyof Settings['bookmarks']) => {
        const row = settings.bookmarks[service]
        if (!active() || settings.privateMode || this.data.settings !== settings || !row) return false
        const saved = await loadSettings(this.kv, { verifyOnly: true })
        const record = saved.bookmarks[service]
        return (
          active() &&
          this.data.settings === settings &&
          !saved.privateMode &&
          record?.revision === row.revision &&
          record.origin === row.origin &&
          record.apiKey === row.apiKey
        )
      },
      vaultSettingsCurrent: async (settings: Settings) =>
        active() && (await this.connectionCurrent(settings)) && active(),
      updateVaultConnection: (expected: Settings, current: () => boolean, fn: (s: Settings) => Settings) =>
        edit(() => this.updateVaultConnection(expected, () => active() && current(), fn)),
      verifyWebdav: (settings: Settings, service?: 'webdav' | 'obsidian') =>
        active() && this.verifyWebdav(settings, service),
      verifyGithub: (settings: Settings) => active() && this.verifyGithub(settings),
      verifyHindsight: (settings: Settings) => active() && this.verifyHindsight(settings),
      memoryDestination: () => this.memoryDestination(),
      summaryDestination: () => this.summaryDestination(),
      grantMemory: (s: Settings, active: () => boolean) => this.grantMemory(s, active),
      rotateCalendar: (
        previous: NonNullable<Settings['calendar']>,
        next: NonNullable<Settings['calendar']>,
        current: () => boolean,
        service: 'calendar' | 'drive' | 'onedrive' | 'googleTasks' = 'calendar',
      ) =>
        edit(() =>
          this.queueSettings(async () => {
            const settings = this.data.settings
            if (
              !active() ||
              !current() ||
              settings[service] !== previous ||
              previous.generation !== next.generation ||
              previous.origin !== next.origin
            )
              throw new ExpiredScreen()
            if (service === 'googleTasks') {
              const persisted = await loadSettings(this.kv, { verifyOnly: true })
              if (
                persisted.privateMode ||
                !sameTasksGrant(persisted.googleTasks, previous) ||
                !(await googleTaskAccountCurrent(this.db, previous.generation)) ||
                !active() ||
                !current()
              )
                throw new ExpiredScreen()
            }
            await this.persistSettings({ ...settings, [service]: next })
            // Settings identity owns drafts and in-flight work. Only the opaque credential changed.
            settings[service] = next
          }),
        ),
      verifyMail: async (record: NonNullable<Settings['mail']>) => {
        if (!active() || this.data.settings.mail !== record) return false
        const saved = (await loadSettings(this.kv, { verifyOnly: true })).mail
        return (
          active() &&
          this.data.settings.mail === record &&
          saved?.origin === record.origin &&
          saved.apiKey === record.apiKey &&
          saved.generation === record.generation
        )
      },
      updateTodoist: (expected: Settings, todoist: Settings['todoist'], owned: () => boolean) => {
        const current = () => active() && owned() && this.data.settings === expected && !this.deletion
        return edit(() =>
          this.writeSettings(
            (s) => ({ ...s, todoist }),
            false,
            async () => {
              if (!current() || !(await this.vaultSettingsCurrent(expected)) || !current()) throw new ExpiredScreen()
            },
            current,
          ),
        )
      },
      verifyTodoist: async (expected: Settings) => {
        const record = expected.todoist
        const current = () => active() && !this.data.settings.privateMode && this.data.settings === expected
        if (!current()) return false
        return (
          (!record || (await todoistCurrent(this.db, record.generation))) &&
          (await this.vaultSettingsCurrent(expected)) &&
          current()
        )
      },
      updateCaldav: (expected: Settings, caldav: Settings['caldav'], owned: () => boolean) => {
        const current = () => active() && owned() && this.data.settings === expected && !this.deletion
        return edit(() =>
          this.writeSettings(
            (s) => ({ ...s, caldav }),
            false,
            async () => {
              if (!current() || !(await this.vaultSettingsCurrent(expected)) || !current()) throw new ExpiredScreen()
            },
            current,
          ),
        )
      },
      verifyCaldav: async (expected: Settings, review?: ChoiceReview) => {
        const record = expected.caldav
        const current = () =>
          active() &&
          !this.data.settings.privateMode &&
          this.data.settings === expected &&
          !!caldavOrigin() &&
          (!record || record.origin === caldavOrigin())
        if (!current() || !(await this.vaultSettingsCurrent(expected)) || !current()) return false
        const db = this.db
        // Read all authorization state together after the native bridge has returned.
        const valid = await db.transaction(
          'r',
          [db.caldavEpoch, db.deletion, db.taskSelections, db.taskLinks],
          async () => {
            if (await db.deletion.count()) return false
            if (!record) return !review
            if (!(await caldavAccount.current(db, record.generation))) return false
            return (
              !review || JSON.stringify(review) === JSON.stringify(await reviewChoice(db, record.generation, 'caldav'))
            )
          },
        )
        return valid && current()
      },
      verifyCalendar: async (
        record: NonNullable<Settings['calendar']>,
        service: 'calendar' | 'drive' | 'onedrive' | 'googleTasks' = 'calendar',
      ) => {
        if (!active() || this.data.settings[service] !== record) return false
        const persisted = await loadSettings(this.kv, { verifyOnly: true })
        if (service !== 'calendar' && persisted.privateMode) return false
        if (service === 'googleTasks' && !(await googleTaskAccountCurrent(this.db, record.generation))) return false
        const saved = persisted[service]
        return (
          active() &&
          this.data.settings[service] === record &&
          saved?.origin === record.origin &&
          saved.generation === record.generation &&
          saved.envelope === record.envelope
        )
      },
      subscribe: (fn: () => void) => this.subscribe(fn),
      update: (fn: (s: Settings) => Settings) => edit(() => this.update(fn, active)),
      saveConversationAI: (field: 'showSupport' | 'showMinutes', value: boolean) =>
        edit(() => this.saveConversationAI(field, value)),
      saveLensOff: (value: boolean) => edit(() => this.saveLensOff(value)),
      saveMic: (mic: MicSource, modeId?: string) => edit(() => this.saveMic(mic, modeId)),
      setInboxes: (settings: Settings, mode: Mode, grant: Mode['inboxes'], current: () => boolean) =>
        edit(() => this.setInboxes(settings, mode, grant, () => active() && current())),
      saveMode: (m: Mode, edits?: ModeEdits, generated = false) => edit(() => this.saveMode(m, edits, generated)),
      deleteMode: (id: string) => edit(() => this.deleteMode(id)),
      reorderModes: (ids: readonly string[], before?: string[]) => edit(() => this.reorderModes(ids, before)),
      refreshSessions: () => (active() ? this.refreshSessions() : Promise.resolve()),
      changeFolder: (change: FolderChange) =>
        edit(async () => {
          if (this.deletion) throw new ExpiredScreen()
          const result = await changeFolder(this.db, change, () => active() && !this.deletion)
          if (active() && (result === 'saved' || result === 'changed')) await this.refreshSessions()
          return result
        }),
      renameSession: (id: string, before: string | undefined, draft: string) =>
        edit(() => this.renameSession(id, before, draft)),
      deleteSession: (id: string) => edit(() => this.deleteSession(id)),
    }
  }

  /** A failed erase stays exclusive until explicit retry. The two stores cannot commit together. */
  async deleteAll(onReady?: () => void): Promise<void> {
    if (this.deleting) throw new ExpiredScreen()
    const id = this.deletion ?? newResetId()
    this.deleting = true
    this.deletion = id
    try {
      await this.queueSettings(async () => {
        onReady?.()
        ++this.sessionsRead
        this.set({ settings: parseSettings(''), modes: structuredClone(BUILTIN_MODES), sessions: [], folders: [] })
        if (!this.prepared) {
          try {
            await this.db.deletion.add({ scope: 'all', id })
          } catch (error) {
            // The all key is reserved for pending full deletion.
            if (error instanceof Error && error.name === 'ConstraintError') throw new Error(DELETE_FAILURE.changed)
            throw error
          }
          this.prepared = true
        } else if ((await this.db.deletion.get('all'))?.id !== id) {
          throw new Error(DELETE_FAILURE.changed)
        }
        await finishDeletion(this.kv, this.db, id)
        this.startupOverrides = {}
        this.deletion = null
        this.prepared = false
      }, true)
    } finally {
      this.deleting = false
    }
  }
}
