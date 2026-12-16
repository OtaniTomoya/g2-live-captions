import type { Agenda } from '../../src/agenda'
import 'fake-indexeddb/auto'
import { render, type VNode } from 'preact'
import { afterEach } from 'vitest'
import {
  DEFAULT_SETTINGS,
  deleteRecord,
  editRecordEndpoint,
  type KeyValueStore,
  type LlmUse,
  putRecord,
  SETTINGS_STORAGE_KEY,
  type Settings,
  SettingsSchema,
} from '../../src/config'
import { AppDB } from '../../src/db'
import { mountApp } from '../../src/ui/app'
import { type Env, mountPage, type Overlays, unmountPage } from '../../src/ui/env'
import { FakeController } from '../../src/ui/fake-controller'
import type { TabNav } from '../../src/ui/nav'
import { AppStore } from '../../src/ui/store'

/** Test harness: the real UI shell over fake controller/overlays, fake-indexeddb and an in-memory store. */

export const FAKE_LLM_KEY = 'sk-test-xxxx-llm-0000'
export const FAKE_STT_KEY = 'sk-test-xxxx-stt-0000'

export function memStore(init: Record<string, string> = {}): KeyValueStore & { data: Record<string, string> } {
  const data = { ...init }
  return {
    data,
    get: async (k) => data[k] ?? '',
    set: async (k, v) => {
      data[k] = v
      return true
    },
  }
}

/** Defaults with both default records configured (fake keys) and onboarding done. */
export function configured(patch: Partial<Settings> = {}): Settings {
  let s: Settings = SettingsSchema.parse({
    ...structuredClone(DEFAULT_SETTINGS),
    onboarded: true,
    lastSeenVersion: '9.9.9',
  })
  const llm = s.llmProviders[0]
  const stt = s.sttProviders[0]
  if (!llm || !stt) throw new Error('defaults')
  s = putRecord(s, 'llm', { ...editRecordEndpoint(llm, llm.endpoint.baseUrl, FAKE_LLM_KEY), model: 'test-model' })
  s = putRecord(s, 'stt', editRecordEndpoint(stt, stt.endpoint.baseUrl, FAKE_STT_KEY))
  return { ...s, ...patch }
}

/**
 * `use` on its own record (copy of the default AI, id `llm-own`, key cleared when `keyless`);
 * `dropDefault` deletes the default record (activeLlmId → null). SPEC §8.1.
 */
export function ownUseRecord(s: Settings, use: LlmUse, o: { keyless?: boolean; dropDefault?: boolean } = {}): Settings {
  const def = s.llmProviders.find((r) => r.id === s.activeLlmId)
  if (!def) throw new Error('no default llm')
  const own = {
    ...def,
    id: 'llm-own',
    label: '専用',
    endpoint: o.keyless ? { ...def.endpoint, apiKey: '' } : def.endpoint,
  }
  let next = putRecord(s, 'llm', own)
  next = { ...next, llmUse: { ...next.llmUse, [use]: { recordId: own.id, model: null, effort: null } } }
  return o.dropDefault ? deleteRecord(next, 'llm', def.id) : next
}

export interface FakeOverlays extends Overlays {
  toasts: { message: string; tone: string }[]
  confirms: string[]
  confirmMessages: string[]
  asks: string[]
  /** Next answers (shifted); default true / null. */
  confirmAnswers: boolean[]
  chooseAnswers: (string | null)[]
  askAnswers: (string | null)[]
}

export function fakeOverlays(getEnv: () => Env): FakeOverlays {
  const o: FakeOverlays = {
    toasts: [],
    confirms: [],
    confirmMessages: [],
    asks: [],
    confirmAnswers: [],
    chooseAnswers: [],
    askAnswers: [],
    toast(message, tone = 'medium') {
      o.toasts.push({ message, tone })
    },
    async confirm({ header, message }) {
      o.confirms.push(header)
      o.confirmMessages.push(message ?? '')
      return o.confirmAnswers.shift() ?? true
    },
    async ask({ header }) {
      o.asks.push(header)
      return o.askAnswers.shift() ?? null
    },
    async choose() {
      return o.chooseAnswers.shift() ?? null
    },
    present(content: VNode, opts = {}) {
      const el = mountPage(content, getEnv())
      el.dataset.modal = '1'
      document.body.append(el)
      return {
        dismiss() {
          unmountPage(el)
          el.remove()
          opts.onDismiss?.()
        },
      }
    },
  }
  return o
}

export interface Harness {
  env: Env
  store: AppStore
  controller: FakeController
  overlays: FakeOverlays
  kv: ReturnType<typeof memStore>
  db: AppDB
  root: HTMLElement
}

// Removing DOM nodes alone leaves the shell and independent page roots subscribed.
let unmount: (() => void) | undefined
function disposePhone() {
  unmount?.()
  unmount = undefined
}
afterEach(disposePhone)

let n = 0
export async function harness(settings: Settings = configured(), version = '9.9.9', agenda?: Agenda): Promise<Harness> {
  disposePhone()
  document.body.innerHTML = ''
  const kv = memStore({ [SETTINGS_STORAGE_KEY]: JSON.stringify(settings) })
  const db = new AppDB(`ui-${n++}-${Date.now()}`)
  const store = await AppStore.open(kv, db)
  const controller = new FakeController({
    getSettings: () => store.get().settings,
    getModes: () => store.get().modes,
    db,
  })
  const root = document.createElement('div')
  document.body.append(root)
  let overlays: FakeOverlays | null = null
  const env = mountApp(root, {
    ...(agenda ? { agenda } : {}),
    store,
    controller,
    overlays: (getEnv) => {
      overlays = fakeOverlays(getEnv)
      return overlays
    },
    version,
  })
  await settle()
  if (!overlays) throw new Error('overlays')
  unmount = () => {
    for (const modal of document.querySelectorAll<HTMLElement>('[data-modal]')) unmountPage(modal)
    const nav = env.nav as TabNav
    nav.reset()
    render(null, root)
    root.remove()
  }
  return { env, store, controller, overlays, kv, db, root }
}

/** Let Preact renders, Dexie promises and timers run. */
export async function settle(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setTimeout(r, 0))
}

/** The visible top page of the current tab (or the open modal). */
export function top(): HTMLElement {
  const modal = [...document.querySelectorAll<HTMLElement>('[data-modal]')].at(-1)
  if (modal) return modal
  const tab = [...document.querySelectorAll<HTMLElement>('ion-tab')].find((t) => !t.hidden)
  const pages = [...(tab?.querySelectorAll<HTMLElement>('ion-nav > .ion-page') ?? [])].filter((p) => !p.hidden)
  const p = pages.at(-1)
  if (!p) throw new Error('no page')
  return p
}

export function $(sel: string, scope: ParentNode = top()): HTMLElement {
  const el = scope.querySelector<HTMLElement>(sel)
  if (!el) throw new Error(`not found: ${sel}`)
  return el
}

export function byText(text: string, sel = '*', scope: ParentNode = top()): HTMLElement {
  const els = [...scope.querySelectorAll<HTMLElement>(sel)].filter((e) => e.textContent?.trim() === text)
  const el = els.at(-1)
  if (!el) throw new Error(`no element with text: ${text}`)
  return el
}

export async function click(el: HTMLElement): Promise<void> {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  await settle()
}

/** Ionic input/change event with `detail` (value / checked). */
export async function ion(el: HTMLElement, name: string, detail: Record<string, unknown>): Promise<void> {
  if ('value' in detail) (el as unknown as { value: unknown }).value = detail.value
  el.dispatchEvent(new CustomEvent(name, { detail, bubbles: true }))
  await settle()
}

export const input = (el: HTMLElement, value: string) => ion(el, 'ionInput', { value })

export const disabled = (el: HTMLElement): boolean =>
  el.hasAttribute('disabled') || (el as unknown as { disabled?: boolean }).disabled === true

export const errorOf = (el: HTMLElement): string | null =>
  el.getAttribute('errortext') ?? (el as unknown as { errorText?: string }).errorText ?? null
