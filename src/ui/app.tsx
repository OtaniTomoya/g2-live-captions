import { render } from 'preact'
import { useEffect, useReducer } from 'preact/hooks'
import type { AppController } from './controller'
import { type Env, EnvProvider, type Overlays, type Tab, useController, useData, useEnv } from './env'
import { HomePage } from './home'
import { createTabNav, type TabNav } from './nav'
import { openOnboarding } from './onboarding'
import { SessionsPage } from './sessions'
import { SettingsPage } from './settings'
import type { AppStore } from './store'

/** Phone UI shell: tabs ホーム / 会話 / 設定, each with its own navigation stack (SPEC §11). */

export interface AppDeps {
  store: AppStore
  controller: AppController
  overlays: (getEnv: () => Env) => Overlays
  version: string
  /** 外観 hook (Ionic dark palette); no-op in tests. */
  applyAppearance?: (pref: 'light' | 'dark' | 'auto') => void
}

const TABS: readonly { tab: Tab; label: string; icon: string }[] = [
  { tab: 'home', label: 'ホーム', icon: 'home-outline' },
  { tab: 'sessions', label: '会話', icon: 'chatbubbles-outline' },
  { tab: 'settings', label: '設定', icon: 'settings-outline' },
]

const ROOTS = { home: <HomePage />, sessions: <SessionsPage />, settings: <SettingsPage /> } as const

function Shell({ nav, applyAppearance }: { nav: TabNav; applyAppearance?: AppDeps['applyAppearance'] }) {
  const env = useEnv()
  const { settings } = useData()
  const { live } = useController()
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
  return (
    <ion-app>
      <ion-tabs
        ref={(el: HTMLElement | null) => el && nav.attachTabs(el)}
        onionTabsDidChange={(e: Event) => {
          const t = (e as CustomEvent<{ tab?: string }>).detail?.tab
          if ((t === 'home' || t === 'sessions' || t === 'settings') && t !== nav.current()) nav.onTabChange(t)
        }}
      >
        {TABS.map(({ tab }) => (
          <ion-tab tab={tab} key={tab} hidden={ionic ? undefined : current !== tab} data-tab={tab}>
            <ion-nav
              ref={(el: HTMLElement | null) => {
                if (el && !el.dataset.attached) {
                  el.dataset.attached = '1'
                  nav.attach(tab, el, ROOTS[tab])
                }
              }}
            />
          </ion-tab>
        ))}
        <ion-tab-bar slot="bottom" selectedTab={current}>
          {TABS.map(({ tab, label, icon }) => (
            <ion-tab-button
              tab={tab}
              key={tab}
              data-tab-button={tab}
              onClick={ionic ? undefined : () => nav.selectTab(tab)}
            >
              <ion-icon name={icon} />
              <ion-label>{label}</ion-label>
              {tab === 'home' && live && current !== 'home' ? <ion-badge color="primary">●</ion-badge> : null}
            </ion-tab-button>
          ))}
        </ion-tab-bar>
      </ion-tabs>
    </ion-app>
  )
}

export function mountApp(root: HTMLElement, deps: AppDeps): Env {
  let env: Env | null = null
  const getEnv = () => {
    if (!env) throw new Error('env not ready')
    return env
  }
  const nav = createTabNav(getEnv)
  env = { store: deps.store, controller: deps.controller, overlays: deps.overlays(getEnv), nav, version: deps.version }
  render(
    <EnvProvider env={env}>
      <Shell nav={nav} applyAppearance={deps.applyAppearance} />
    </EnvProvider>,
    root,
  )
  return env
}
