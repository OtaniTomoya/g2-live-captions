/**
 * Settings: types, defaults, validation, persistence.
 *
 * Keys are stored only via bridge.setLocalStorage on the phone. Each key is bound to the
 * endpoint it was entered for (Endpoint), so code that talks to the LLM can never receive the
 * STT key by accident: the LLM client only accepts `LlmSettings`, the STT engines only
 * `SttSettings`.
 */

/** A base URL and the secret that may be sent to it — and nowhere else. */
export interface Endpoint {
  /** e.g. "https://api.openai.com/v1". No trailing slash. Must be https:// (or wss://). */
  readonly baseUrl: string
  /** Empty string = not set. Never logged, never rendered. Read it only via credentialFor(). */
  readonly apiKey: string
  /**
   * Origin of `baseUrl` at the moment `apiKey` was entered. Stored separately so that editing
   * `baseUrl` later can never silently carry the key to a new host.
   */
  readonly keyOrigin: string
}

/** Origin of an http(s)/ws(s) URL, or null if it is not one. wss:// and https:// differ. */
export function originOf(url: string): string | null {
  try {
    const u = new URL(url)
    if (!['https:', 'wss:', 'http:', 'ws:'].includes(u.protocol)) return null
    return u.origin
  } catch {
    return null
  }
}

/**
 * The ONLY way to read a key for sending. Returns the key only if the endpoint's current
 * origin is exactly the origin the key was entered for.
 */
export function credentialFor(e: Endpoint): string | null {
  if (e.apiKey === '') return null
  const origin = originOf(e.baseUrl)
  if (origin === null || origin !== e.keyOrigin) return null
  return e.apiKey
}

/**
 * Applies a settings-form edit to one endpoint.
 *  - newKey non-empty → store it bound to the new URL's origin.
 *  - newKey empty and origin unchanged → keep the old key.
 *  - newKey empty and origin changed → DROP the old key (user must re-enter it).
 */
export function applyEndpointEdit(prev: Endpoint, newBaseUrl: string, newKey: string): Endpoint {
  const baseUrl = newBaseUrl.trim().replace(/\/+$/, '')
  const origin = originOf(baseUrl) ?? ''
  const key = newKey.trim()
  if (key !== '') return { baseUrl, apiKey: key, keyOrigin: origin }
  if (origin !== '' && origin === prev.keyOrigin && originOf(prev.baseUrl) === origin) {
    return { baseUrl, apiKey: prev.apiKey, keyOrigin: prev.keyOrigin }
  }
  return { baseUrl, apiKey: '', keyOrigin: '' }
}

export type MicSource = 'glasses' | 'phone'
export type SttProvider = 'deepgram' | 'openai-chunked'
export type LlmApiStyle = 'chat' | 'responses'

export interface SttSettings {
  readonly provider: SttProvider
  readonly model: string
  readonly language: string
  readonly endpoint: Endpoint
}

export interface LlmSettings {
  readonly apiStyle: LlmApiStyle
  /** Free-form model name. This is the whole point of the app. Required. */
  readonly model: string
  readonly endpoint: Endpoint
  readonly maxOutputTokens: number
  readonly systemPrompt: string
  /** How much recent transcript to send per request (both caps apply). */
  readonly contextSeconds: number
  readonly contextMaxChars: number
}

export interface Settings {
  readonly version: 1
  readonly mic: MicSource
  readonly stt: SttSettings
  readonly llm: LlmSettings
}

export const DEFAULT_SETTINGS: Settings = {
  version: 1,
  mic: 'glasses',
  stt: {
    provider: 'deepgram',
    model: 'nova-3',
    language: 'ja',
    endpoint: { baseUrl: 'wss://api.deepgram.com/v1', apiKey: '', keyOrigin: '' },
  },
  llm: {
    apiStyle: 'chat',
    model: '',
    endpoint: { baseUrl: 'https://api.openai.com/v1', apiKey: '', keyOrigin: '' },
    maxOutputTokens: 300,
    systemPrompt:
      'あなたは会話中の私を助けるアシスタントです。日本語で、グラスに収まるよう3文以内で簡潔に答えてください。',
    contextSeconds: 60,
    contextMaxChars: 1500,
  },
}

export type ValidationIssue = { readonly field: string; readonly message: string }

/** Pure. Returns every problem that would stop captions or AI answers from working. */
export function validateSettings(_s: Settings): ValidationIssue[] {
  throw new Error('not implemented')
}

/** Storage abstraction so tests do not need the bridge. */
export interface KeyValueStore {
  get(key: string): Promise<string>
  set(key: string, value: string): Promise<boolean>
}

export const SETTINGS_STORAGE_KEY = 'g2lc.settings.v1'

/** Missing/corrupt data falls back to defaults field by field; never throws. */
export async function loadSettings(_store: KeyValueStore): Promise<Settings> {
  throw new Error('not implemented')
}

export async function saveSettings(_store: KeyValueStore, _s: Settings): Promise<void> {
  throw new Error('not implemented')
}

/** Replace every configured key in `text` (and anything key-shaped) with "***". */
export function redact(_text: string, _s: Settings): string {
  throw new Error('not implemented')
}
