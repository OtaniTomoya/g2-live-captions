import { render } from 'preact'
import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'preact/hooks'
import type { Agenda } from '../agenda'
import {
  calendarClient,
  driveClient,
  googleTasksClient,
  oneDriveClient,
  revokeCalendar,
  revokeDrive,
  revokeGoogleTasks,
} from '../calendar-connection'
import { eraseMail } from '../reminder-mail'
import { watchReminders } from '../reminders'
import { useChatExpiry } from './chat-history'
import { watchDaily } from './chesly-schedule'
import type { AppController } from './controller'
import {
  type Env,
  EnvProvider,
  type Overlays,
  type Tab,
  type TranslateApi,
  useController,
  useData,
  useEnv,
} from './env'
import { FilesPage } from './files'
import { HistoryPage } from './history'
import { HomePage } from './home'
import { createTabNav, type TabNav } from './nav'
import { NotesPage } from './notes'
import { openOnboarding } from './onboarding'
import { PeoplePage } from './people'
import { useRetention } from './retention'
import { SessionDetailPage, SessionsPage } from './sessions'
import { SettingsPage } from './settings'
import { type AppStore, CALDAV_REMOVAL, DELETE_FAILURE, deletionMessage, TODOIST_REMOVAL } from './store'
import { TasksPage, useTaskVisibility } from './tasks'
import { TranslatePage } from './translate'
import { WeatherPage } from './weather'

/** A usable phone screen even before a store, controller or overlay service exists. */
export function showStartup(
  root: HTMLElement,
  message: string,
  retry?: () => void,
  reset?: () => void,
  retryLabel = '再試行',
) {
  render(
    <ion-app>
      <ion-content class="ion-padding">
        <main class="ob">
          <h1>G2 Live Captions</h1>
          <p role="status">{message}</p>
          {retry && (
            <ion-button expand="block" onClick={retry}>
              {retryLabel}
            </ion-button>
          )}
          {reset && (
            <ion-button expand="block" fill="clear" color="danger" onClick={reset}>
              設定を初期化
            </ion-button>
          )}
          {import.meta.env.DEV && (
            <ion-button href="?demo=1" fill="clear">
              開発用デモを開く
            </ion-button>
          )}
        </main>
      </ion-content>
    </ion-app>,
    root,
  )
}

/** Phone UI shell: tabs (§66), each with its own navigation stack (SPEC §11, §17.5). */

export interface AppDeps {
  lensTasks?: import('../google-task-lens').TaskLens
  agenda?: Agenda
  store: AppStore
  controller: AppController
  /** 翻訳 tab (SPEC §17.5); without it the tab is left out. */
  translate?: TranslateApi | undefined
  overlays: (getEnv: () => Env) => Overlays
  version: string
  /** 外観 hook (Ionic dark palette); no-op in tests. */
  applyAppearance?: (pref: 'light' | 'dark' | 'auto') => void
}

const TABS: readonly { tab: Tab; label: string; icon: string }[] = [
  { tab: 'home', label: 'ホーム', icon: 'home-outline' },
  { tab: 'today', label: '今日', icon: 'today-outline' },
  { tab: 'ask', label: '質問', icon: 'help-circle-outline' },
  { tab: 'memory', label: '記憶', icon: 'albums-outline' },
  { tab: 'sessions', label: '会話', icon: 'chatbubbles-outline' },
  { tab: 'translate', label: '翻訳', icon: 'language-outline' },
  { tab: 'settings', label: '設定', icon: 'settings-outline' },
]

// Ionic attaches every stack on startup. Mount the extra pages on first visit only.
function ExtraTab() {
  const { stackTab, nav } = useEnv()
  const [visited, visit] = useState(false)
  useLayoutEffect(() => {
    if (visited) return
    const show = () => {
      if (nav.current() === stackTab) visit(true)
    }
    show()
    return nav.subscribe(show)
  }, [nav, stackTab, visited])
  if (!visited) return null
  if (stackTab === 'today') return <TasksPage root />
  if (stackTab === 'ask') return <HistoryPage root open={(id) => nav.push(<SessionDetailPage id={id} />)} />
  return (
    <PeoplePage
      open={(id, focus, cueId) => nav.push(<SessionDetailPage id={id} focus={focus} cueId={cueId} />)}
      links={
        <ion-list inset={true}>
          <ion-item button={true} detail={true} data-testid="memory-notes" onClick={() => nav.push(<NotesPage />)}>
            プロフィール・ノート
          </ion-item>
          <ion-item button={true} detail={true} data-testid="memory-files" onClick={() => nav.push(<FilesPage />)}>
            資料
          </ion-item>
        </ion-list>
      }
    />
  )
}

const ROOTS = {
  today: () => <ExtraTab />,
  ask: () => <ExtraTab />,
  memory: () => <ExtraTab />,
  home: () => <HomePage />,
  translate: () => <TranslatePage />,
  sessions: () => <SessionsPage />,
  settings: () => <SettingsPage />,
} as const

function Shell({ nav, applyAppearance }: { nav: TabNav; applyAppearance?: AppDeps['applyAppearance'] }) {
  const env = useEnv()
  useLayoutEffect(() => env.agenda?.bind(env), [env])
  useLayoutEffect(() => watchReminders(env), [env])
  useLayoutEffect(() => watchDaily(env), [env])
  useLayoutEffect(
    () =>
      env.store.observeDashboard(
        env.controller,
        (reason) =>
          env.overlays.toast(
            reason === 'stale'
              ? '設定が変わりダッシュボードの更新が止まりました。削除した内容も残る場合があります。Evenアプリでカードを外し、アプリを開き直してください。'
              : 'ダッシュボードを更新できません。Evenアプリでカードを外し、表示許可を確認してください。',
            'danger',
          ),
        env.agenda,
      ),
    [env],
  )
  useTaskVisibility()
  useRetention()
  useChatExpiry()
  useEffect(() => {
    const target = env.store.db.placeErrors
    const error = () => {
      if (env.store.active())
        env.overlays.toast('会話の場所を記録できませんでした。設定と保存状態を確認してください。', 'danger')
    }
    const unreadable = () => {
      if (env.store.active())
        env.overlays.toast('場所の自動記録の設定を確認できないため、位置情報を取得しません。', 'danger')
    }
    target.addEventListener('consent', unreadable)
    target.addEventListener('error', error)
    return () => {
      target.removeEventListener('consent', unreadable)
      target.removeEventListener('error', error)
    }
  }, [env])
  const { settings, sessions } = useData()
  const { live, displayFailed, weatherRequest } = useController()
  const lastWeather = useRef(weatherRequest)
  useEffect(() => {
    if (lastWeather.current === weatherRequest) return
    lastWeather.current = weatherRequest
    if (
      weatherRequest &&
      settings.weather &&
      !settings.privateMode &&
      env.store.active() &&
      !nav.topPage()?.querySelector('[data-weather]')
    )
      nav.push(<WeatherPage />)
  }, [weatherRequest, settings, env, nav])
  useEffect(() => {
    if (displayFailed)
      env.overlays.toast('グラスの表示を更新できません。古い内容が残っている可能性があります。', 'danger')
  }, [displayFailed, env])
  const [, bump] = useReducer((n: number) => n + 1, 0)
  useEffect(() => nav.subscribe(() => bump(undefined)), [nav])
  useEffect(() => {
    applyAppearance?.(settings.appearance)
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    if (!mq || settings.appearance !== 'auto') return
    const on = () => applyAppearance?.('auto')
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [settings.appearance])
  useEffect(() => {
    if (!env.store.get().settings.onboarded) openOnboarding(env)
  }, [])
  const ionic = typeof customElements !== 'undefined' && customElements.get('ion-tabs') !== undefined
  const current = nav.current()
  useLayoutEffect(() => {
    const refresh = () => void env.store.refreshStorage()
    refresh()
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('pageshow', refresh)
    const timer = live?.persisted && live.phase === 'live' ? window.setInterval(refresh, 60000) : undefined
    return () => {
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('pageshow', refresh)
      window.clearInterval(timer)
    }
  }, [env, current, sessions, live?.phase, live?.persisted])
  const tabs = TABS.filter((t) => t.tab !== 'translate' || env.translate)
  return (
    <ion-tabs
      ref={(el: HTMLElement | null) => el && nav.attachTabs(el)}
      onionTabsDidChange={(e: Event) => {
        const t = (e as CustomEvent<{ tab?: string }>).detail?.tab
        if (t && tabs.some((x) => x.tab === t) && t !== nav.current()) nav.onTabChange(t as Tab)
      }}
    >
      {tabs.map(({ tab }) => (
        <ion-tab tab={tab} key={tab} hidden={ionic ? undefined : current !== tab} data-tab={tab}>
          <ion-nav
            ref={(el: HTMLElement | null) => {
              if (el && !el.dataset.attached) {
                el.dataset.attached = '1'
                nav.attach(tab, el, ROOTS[tab]())
              }
            }}
          />
        </ion-tab>
      ))}
      <ion-tab-bar slot="bottom" selectedTab={current}>
        {tabs.map(({ tab, label, icon }) => (
          <ion-tab-button
            tab={tab}
            key={tab}
            data-tab-button={tab}
            onClick={ionic ? undefined : () => nav.selectTab(tab)}
          >
            {import.meta.env.DEV && env.controller.demo && tab === 'home' ? (
              <span class="demo-label">デモ</span>
            ) : (
              <ion-icon name={icon} />
            )}
            <ion-label>{label}</ion-label>
            {tab === 'home' && live && current !== 'home' ? (
              <ion-badge color="primary" class="recording-dot" aria-label="会話中">
                ●
              </ion-badge>
            ) : null}
          </ion-tab-button>
        ))}
      </ion-tab-bar>
    </ion-tabs>
  )
}

export function mountApp(root: HTMLElement, deps: AppDeps): Env {
  let env: Env | null = null
  const getEnv = () => {
    if (!env) throw new Error('env not ready')
    return env
  }
  const nav = createTabNav(getEnv)
  const overlays = deps.overlays(getEnv)

  function mount(): Env {
    const screens: Env = {
      ...(deps.agenda ? { agenda: deps.agenda } : {}),
      taskScreen: { generation: 0, hidden: document.hidden, missed: 0 },
      store: deps.store.forScreens(() => env === screens),
      controller: deps.controller,
      overlays,
      nav,
      version: deps.version,
      ...(deps.translate ? { translate: deps.translate } : {}),
      deleteAll: () => erase(screens),
    }
    env = screens
    deps.lensTasks?.bind(screens.store)
    render(
      <ion-app>
        <EnvProvider env={screens}>
          <Shell nav={nav} applyAppearance={deps.applyAppearance} />
        </EnvProvider>
      </ion-app>,
      root,
    )
    return screens
  }

  async function erase(screens: Env) {
    if (screens !== env) return
    const c = deps.controller
    const tr = deps.translate?.getTranslateState()
    const busy = tr?.running || tr?.busy || tr?.closeError
    const release = busy ? null : c.holdStarts?.()
    if (!release) {
      const message = c.getState().live
        ? 'セッションを終了してから削除してください'
        : tr?.closeError || c.getState().micCloseError
          ? 'マイクを閉じ直してから削除してください。'
          : '会話の保存・議事録の作成・要約やテンプレートの作成・翻訳・動作チェック・接続テスト・履歴への質問が終わってから再試行してください。'
      overlays.toast(message, 'danger')
      return
    }
    const client = calendarClient(screens.store)
    client.stop()
    const microsoft = oneDriveClient(screens.store)
    let manualCaldav = !!deps.store.get().settings.caldav
    let manualTodoist = !!deps.store.get().settings.todoist
    let manualMicrosoft = !!microsoft.revocation
    microsoft.stop()
    const tasks = googleTasksClient(screens.store)
    tasks.stop()
    let tasksRemoval = tasks.revocation
    const drive = driveClient(screens.store)
    drive.stop()
    let driveRemoval = drive.revocation
    const removing = client.revocation
    let removal: Promise<string> | undefined = screens.taskScreen.mailRemoval
    let revocation: Promise<boolean> | undefined
    env = null
    nav.reset()
    showStartup(
      root,
      '直前の保存が終わるのを待っています。削除はまだ始まっていません。Evenアプリの接続を確認してください。',
    )
    let pending = false
    async function attempt() {
      if (pending || env) return
      pending = true
      c.clearPrivateData()
      deps.translate?.clearPrivateData()
      try {
        await deps.store.deleteAll(() => {
          const mail = deps.store.get().settings.mail
          if (mail) removal = eraseMail(mail)
          manualCaldav ||= !!deps.store.get().settings.caldav
          manualTodoist ||= !!deps.store.get().settings.todoist
          manualMicrosoft ||= !!deps.store.get().settings.onedrive
          const tasksRecord = deps.store.get().settings.googleTasks
          if (tasksRecord) tasksRemoval ??= revokeGoogleTasks(tasksRecord)
          const driveRecord = deps.store.get().settings.drive
          if (driveRecord) driveRemoval ??= revokeDrive(driveRecord)
          const record = deps.store.get().settings.calendar
          if (record) revocation ??= revokeCalendar(record)
          showStartup(root, 'データを削除しています…')
        })
      } catch (e) {
        const message = deletionMessage(e)
        if (message === DELETE_FAILURE.changed) {
          showStartup(root, message, () => location.reload(), undefined, '再読み込み')
          return
        }
        pending = false
        showStartup(root, message, attempt)
        return
      }
      c.clearPrivateData()
      deps.translate?.clearPrivateData()
      revocation ??= removing
      if (revocation) showStartup(root, 'スマホ内のデータを削除しました。カレンダーの許可を解除しています…')
      if (tasksRemoval) showStartup(root, 'スマホ内のデータを削除しました。Google Tasksの許可を解除しています…')
      if (driveRemoval) showStartup(root, 'スマホ内のデータを削除しました。ドライブの許可を解除しています…')
      if (removal) showStartup(root, 'スマホ内のデータを削除しました。通知メールの予約を取り消しています…')
      const notice = await removal
      const manual =
        (manualCaldav ? CALDAV_REMOVAL : '') +
        (manualTodoist ? TODOIST_REMOVAL : '') +
        (tasksRemoval && !(await tasksRemoval) ? 'GoogleアカウントでGoogle Tasksの許可を取り消してください。' : '') +
        (manualMicrosoft ? 'MicrosoftアカウントでOneDriveの許可を取り消してください。' : '') +
        (revocation && !(await revocation) ? 'Googleアカウントでカレンダーの許可を取り消してください。' : '') +
        (driveRemoval && !(await driveRemoval) ? 'Googleアカウントでドライブの許可を取り消してください。' : '')
      mount()
      release?.()
      if (notice) {
        overlays.toast('スマホ内のデータを削除しました。' + notice + manual, 'medium')
        return
      }
      if (manual) {
        overlays.toast('スマホ内のデータを削除しました。' + manual, 'danger')
        return
      }
      overlays.toast('スマホ内のデータを削除しました')
    }
    await attempt()
  }
  return mount()
}
