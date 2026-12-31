import { type ComponentChildren, createContext, render, type VNode } from 'preact'
import { useContext, useLayoutEffect, useReducer } from 'preact/hooks'
import type { Agenda } from '../agenda'
import { type MicSource, redact } from '../config'
import type { TranslateState } from '../translate/controller'
import type { AppController, ControllerState } from './controller'
import type { AppData, AppStore } from './store'

/** Overlay services (Ionic controllers in the app, fakes in tests). */
export interface Overlays {
  toast(message: string, tone?: 'success' | 'danger' | 'medium', position?: 'top' | 'middle'): void
  confirm(o: {
    signal?: AbortSignal
    header: string
    message: string
    confirm: string
    destructive?: boolean
  }): Promise<boolean>
  /** Alert with custom buttons; resolves the chosen value or null (dismissed). */
  ask(o: {
    header: string
    message: string
    buttons: readonly { text: string; value: string }[]
  }): Promise<string | null>
  /** Action sheet; resolves the chosen value or null. */
  choose(o: { header: string; options: readonly { text: string; value: string }[] }): Promise<string | null>
  /** Modal with Preact content. `sheet` = bottom sheet at that height fraction (0–1). */
  present(content: VNode, o?: { sheet?: number; onDismiss?: () => void }): { dismiss(): void }
}

export type Tab = 'today' | 'ask' | 'memory' | 'home' | 'translate' | 'sessions' | 'settings'

export interface Nav {
  current(): Tab
  subscribe(fn: () => void): () => void
  push(page: VNode): void
  /** With a page, close only that page if it is still on top of its own tab. */
  pop(page?: Element | null): void
  /** Defaults to the selected tab. */
  popToRoot(tab?: Tab): void
  selectTab(tab: Tab): void
}

/** Translation (SPEC §16.3, §17.5): what the 翻訳 tab reads and calls. */
export interface TranslateApi {
  reminder?(id: string, label: string): boolean
  clearPrivateData(): void
  getTranslateState(): TranslateState
  subscribe(fn: () => void): () => void
  start(from?: 'phone' | 'glasses'): Promise<void>
  stop(): Promise<void>
  setMic(source: MicSource): Promise<void>
  retryStt(): Promise<void>
}

export interface Env {
  readonly agenda?: Agenda
  readonly stackTab?: Tab
  readonly taskScreen: { mailRemoval?: Promise<string>; generation: number; hidden: boolean; missed: number }
  readonly store: ReturnType<AppStore['forScreens']>
  deleteAll(): Promise<void>
  readonly controller: AppController
  readonly overlays: Overlays
  readonly nav: Nav
  readonly version: string
  /** The 翻訳 tab's controller (full app; absent in UI tests that do not need it). */
  readonly translate?: TranslateApi
}

const EnvContext = createContext<Env | null>(null)

export function EnvProvider({ env, children }: { env: Env; children: ComponentChildren }) {
  return <EnvContext.Provider value={env}>{children}</EnvContext.Provider>
}

export function useEnv(): Env {
  const env = useContext(EnvContext)
  if (!env) throw new Error('no env')
  return env
}

function useSubscription(source: { subscribe(fn: () => void): () => void }): void {
  const [, bump] = useReducer((n: number) => n + 1, 0)
  // A pending deletion can finish before the new Start sheet's first paint.
  useLayoutEffect(() => source.subscribe(() => bump(undefined)), [source])
}

export function useData(): AppData {
  const { store } = useEnv()
  useSubscription(store)
  return store.get()
}

export function useTranslate(): { api: TranslateApi; state: TranslateState } {
  const { translate } = useEnv()
  if (!translate) throw new Error('no translation controller')
  useSubscription(translate)
  return { api: translate, state: translate.getTranslateState() }
}

export function useController(): ControllerState {
  const { controller } = useEnv()
  useSubscription(controller)
  return controller.getState()
}

/** User-facing error text: never a stack, never a key. */
export function errorText(e: unknown, env: Env): string {
  const raw = e instanceof Error ? e.message : String(e)
  const firstLine = raw.split('\n')[0] ?? ''
  return redact(firstLine, env.store.get().settings).slice(0, 200) || 'エラーが発生しました'
}

/** Render a Preact tree into a detached `.ion-page` element (pages, modals). */
export function mountPage(vnode: VNode, env: Env): HTMLElement {
  const el = document.createElement('div')
  el.className = 'ion-page'
  render(<EnvProvider env={env}>{vnode}</EnvProvider>, el)
  return el
}

export function unmountPage(el: HTMLElement): void {
  render(null, el)
}
